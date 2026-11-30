// Edit mode: per-shot grade recipes (SQLite), the linear working image the renderer grades on the GPU, auto and AI
// grades, and full-resolution export through the same pipeline (src/shared/grade.ts). Originals are never modified.
import sharp from 'sharp'
import { exiftool } from 'exiftool-vendored'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dirname, extname, join, relative, sep } from 'node:path'
import {
  BASE_JPEG, BASE_RAW, SIGMA_LARGE, SIGMA_SMALL, DB_EV, analyse, applyPixel, autoRecipe, finishPixel, localMods, lookOf, matchRecipe, planSpot, withLook, prepare, sanitize, snapSpot, spotPixel, srgbToLinear, strokeSvgs,
  type Base, type GradeStats, type Mods, type Recipe, type RecipeMeta, type Sampler, type Spot, summarize, cubeLut } from '@shared/grade'
import type { Library } from './library'
import type { DB } from './db'
import { decodeRawLinear } from './media'
import { toolPath } from './bundled'
import { AiGrader, DEFAULT_LOOK } from './ai-grade'

/** Long edge of the working image the renderer grades live. */
const WORK_EDGE = 2048
/** Binary working image: 'SDW1', u32 width, u32 height, u32 source (1 = RAW), then u16 LE linear RGB. */
const MAGIC = 'SDW1'

export interface GradeState { recipe: Recipe; meta: RecipeMeta | null; source: 'raw' | 'jpeg' | 'video' }
/** A video being edited: its length and size, the frame shown in the editor, and the key frames the AI looks at. */
/** One of a photo's versions (e.g. "Pop art", "Boudoir"): each a complete edit, exported to its own file. */
export interface Version { id: number; name: string; active: boolean; edited: boolean }
export interface VideoState { duration: number; width: number; height: number; fps: number; t: number; keys: number[] }
/** full: the whole edit (light, white balance, colour, effects; local edits only if chosen); otherwise only the look. */
export interface Preset { id: number; name: string; recipe: Recipe; full?: boolean }
/** A bulk job (apply a look to many photos, or export many), run one photo at a time in the background. */
export interface GradeJob { id: number; kind: 'apply' | 'export'; total: number; done: number; failed: number; errors: string[]; status: 'running' | 'done' | 'cancelled'; paths: string[] }
export interface GradeExport { format: 'jpeg' | 'tiff'; quality: number }

/** Edit-mode exports live in <session>/Edited/<name>_edit.jpg|tif inside the library: tracked as kind 'edit' files of
 *  their shot, synced with it, skipped by ingest. Re-exporting replaces the file (and re-sends it). */
export const EDITED_DIR = 'Edited'

/** Hooks into the rest of Core, set after construction (sync is created later). */
export interface GradeHooks { editSaved: (fileId: number, shotId: number, replaced: boolean) => void }

const SIZE_TAGS = ['ExifImageWidth', 'ExifImageHeight', 'ImageWidth', 'ImageHeight', 'RelatedImageWidth', 'RelatedImageLength']

export class GradeService {
  readonly ai: AiGrader
  private dir: string
  private stats = new Map<string, GradeStats>()
  private inflight = new Map<string, Promise<string>>()

  hooks: GradeHooks = { editSaved: () => undefined }
  private jobs = new Map<number, GradeJob>()
  private nextJob = 1

  constructor(private db: DB, private lib: Library, dataDir: string, cacheDir: string, private libraryDir: () => string) {
    this.dir = join(cacheDir, 'grade')
    mkdirSync(this.dir, { recursive: true })
    this.ai = new AiGrader(dataDir)
    db.exec(`CREATE TABLE IF NOT EXISTS grade_presets (id INTEGER PRIMARY KEY, name TEXT NOT NULL, recipe TEXT NOT NULL, created_at INTEGER NOT NULL)`)
    try {
      db.exec(`ALTER TABLE grade_presets ADD COLUMN full INTEGER NOT NULL DEFAULT 0`)
    } catch {
      /* already there */
    }
    db.exec(`CREATE TABLE IF NOT EXISTS grade_chips (id INTEGER PRIMARY KEY, label TEXT NOT NULL, ask TEXT NOT NULL, created_at INTEGER NOT NULL)`)
    // Versions: the active one is mirrored in `grades` (so everything else edits it unchanged); the rest wait here.
    db.exec(`CREATE TABLE IF NOT EXISTS grade_versions (
      id INTEGER PRIMARY KEY, shot_id INTEGER NOT NULL, name TEXT NOT NULL, recipe TEXT NOT NULL, meta TEXT,
      active INTEGER NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    )`)
    db.exec(`CREATE INDEX IF NOT EXISTS grade_versions_shot ON grade_versions(shot_id)`)
    db.exec(`CREATE TABLE IF NOT EXISTS grades (
      shot_id INTEGER PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
      recipe TEXT NOT NULL, meta TEXT, updated_at INTEGER NOT NULL
    )`)
  }

  private files(shotId: number): { raw?: string; jpeg?: string; video?: string } {
    const f = this.lib.files(shotId)
    return { raw: f.find((x) => x.kind === 'raw')?.path, jpeg: f.find((x) => x.kind === 'jpeg')?.path, video: f.find((x) => x.kind === 'video')?.path }
  }

  source(shotId: number): 'raw' | 'jpeg' | 'video' {
    const f = this.files(shotId)
    return f.raw ? 'raw' : f.jpeg ? 'jpeg' : f.video ? 'video' : 'jpeg'
  }

  // ---- video: a frame stands in for the photo (as a JPEG would), so looks, sliders and AI work unchanged
  private videoInfoCache = new Map<string, { duration: number; width: number; height: number; fps: number }>()
  private videoT = new Map<number, number>()
  private videoKeys = new Map<number, number[]>()

  private async probe(src: string): Promise<{ duration: number; width: number; height: number; fps: number }> {
    const hit = this.videoInfoCache.get(src)
    if (hit) return hit
    // ffmpeg -i with no output prints the stream info on stderr and exits 1.
    const err: string = await new Promise((res) => execFile(toolPath('ffmpeg', 'ffmpeg'), ['-hide_banner', '-i', src], { timeout: 30_000 }, (_e, _o, se) => res(String(se))))
    const d = err.match(/Duration:\s*(\d+):(\d+):([\d.]+)/)
    const v = err.match(/Video:.*?(\d{2,5})x(\d{2,5})/)
    const f = err.match(/([\d.]+)\s*fps/)
    if (!d || !v) throw new Error('Could not read this video (is ffmpeg available?)')
    const info = { duration: +d[1] * 3600 + +d[2] * 60 + +d[3], width: +v[1], height: +v[2], fps: f ? +f[1] : 30 }
    // A rotated phone clip reports its stored size; ffmpeg rotates frames on decode.
    if (/rotate\s*:\s*-?(90|270)|displaymatrix: rotation of -?(90|270)/.test(err)) [info.width, info.height] = [info.height, info.width]
    this.videoInfoCache.set(src, info)
    return info
  }

  async video(shotId: number): Promise<VideoState> {
    const src = this.files(shotId).video
    if (!src) throw new Error('Not a video')
    const info = await this.probe(src)
    return { ...info, t: this.videoT.get(shotId) ?? defaultFrame(info.duration), keys: this.videoKeys.get(shotId) ?? [] }
  }

  async setVideo(shotId: number, o: { t?: number; keys?: number[] }): Promise<VideoState> {
    const v = await this.video(shotId)
    const clampT = (t: number): number => Math.round(Math.min(Math.max(0, v.duration - 0.05), Math.max(0, t)) * 100) / 100
    if (o.t !== undefined) this.videoT.set(shotId, clampT(o.t))
    if (o.keys) this.videoKeys.set(shotId, [...new Set(o.keys.map(clampT))].sort((a, b) => a - b).slice(0, 6))
    return this.video(shotId)
  }

  /** Key frames picked for the AI: scene changes (from the clip's keyframes, so it's quick), topped up evenly. */
  async autoKeys(shotId: number): Promise<VideoState> {
    const src = this.files(shotId).video
    if (!src) throw new Error('Not a video')
    const { duration } = await this.probe(src)
    const err: string = await new Promise((res) =>
      execFile(toolPath('ffmpeg', 'ffmpeg'), ['-hide_banner', '-skip_frame', 'nokey', '-i', src, '-an', '-vf', "select='gt(scene,0.25)',showinfo", '-f', 'null', '-'], { timeout: 90_000, maxBuffer: 32 * 1024 * 1024 }, (_e, _o, se) => res(String(se)))
    )
    const scenes = [...err.matchAll(/pts_time:([\d.]+)/g)].map((m) => +m[1]).filter((t) => t > 0.3 && t < duration - 0.3)
    const want = 4
    const picks: number[] = []
    // Spread the picks across the scene changes, then fill gaps with evenly spaced frames.
    if (scenes.length) for (let i = 0; i < Math.min(want, scenes.length); i++) picks.push(scenes[Math.floor(((i + 0.5) * scenes.length) / Math.min(want, scenes.length))])
    for (const f of [0.12, 0.38, 0.62, 0.88]) {
      if (picks.length >= want) break
      const t = f * duration
      if (picks.every((p) => Math.abs(p - t) > duration * 0.1)) picks.push(t)
    }
    return this.setVideo(shotId, { keys: picks })
  }

  /** One frame of a video as a JPEG (cached). */
  private async videoFrame(src: string, t: number, maxEdge = 0): Promise<string> {
    const key = `${src.replace(/[^\w]/g, '').slice(-60)}-${Math.round(t * 100)}-${maxEdge}`
    const out = join(this.dir, `frame-${key}.jpg`)
    if (existsSync(out)) return out
    const vf = maxEdge ? ['-vf', `scale='min(${maxEdge},iw)':-2`] : []
    await new Promise<void>((res, rej) =>
      execFile(toolPath('ffmpeg', 'ffmpeg'), ['-v', 'error', '-y', '-ss', String(t), '-i', src, '-frames:v', '1', ...vf, '-q:v', '2', out], { timeout: 60_000 }, (e) => (e ? rej(e) : res()))
    )
    if (!existsSync(out)) throw new Error(`Could not read a frame at ${t.toFixed(1)} s`)
    return out
  }
  base(shotId: number): Base {
    return this.source(shotId) === 'raw' ? BASE_RAW : BASE_JPEG
  }

  get(shotId: number): GradeState {
    const row = this.db.prepare('SELECT recipe, meta FROM grades WHERE shot_id = ?').get(shotId) as { recipe: string; meta: string | null } | undefined
    return { recipe: row ? sanitize(JSON.parse(row.recipe)) : {}, meta: row?.meta ? (JSON.parse(row.meta) as RecipeMeta) : null, source: this.source(shotId) }
  }

  /** Saves a recipe (an empty one removes the grade). Returns what was stored. */
  set(shotId: number, recipe: unknown, meta: Omit<RecipeMeta, 'at'>): GradeState {
    const rc = sanitize(recipe)
    const keys = Object.keys(rc).filter((k) => k !== 'reason')
    if (!keys.length) this.db.prepare('DELETE FROM grades WHERE shot_id = ?').run(shotId)
    else
      this.db
        .prepare('INSERT INTO grades (shot_id, recipe, meta, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(shot_id) DO UPDATE SET recipe = excluded.recipe, meta = excluded.meta, updated_at = excluded.updated_at')
        .run(shotId, JSON.stringify(rc), JSON.stringify({ ...meta, at: Date.now() }), Date.now())
    return this.get(shotId)
  }

  // ---- versions
  private versionRows(shotId: number): { id: number; name: string; recipe: string; meta: string | null; active: number }[] {
    return this.db.prepare('SELECT id, name, recipe, meta, active FROM grade_versions WHERE shot_id = ? ORDER BY pos, id').all(shotId) as { id: number; name: string; recipe: string; meta: string | null; active: number }[]
  }
  /** Copies the live edit (grades) into the active version's row. */
  private syncActive(shotId: number): void {
    const g = this.get(shotId)
    this.db.prepare('UPDATE grade_versions SET recipe = ?, meta = ?, updated_at = ? WHERE shot_id = ? AND active = 1').run(JSON.stringify(g.recipe), g.meta ? JSON.stringify(g.meta) : null, Date.now(), shotId)
  }
  /** A photo's versions. Without any saved, it has one implicit version: its edit. */
  versions(shotId: number): Version[] {
    const rows = this.versionRows(shotId)
    if (!rows.length) return [{ id: 0, name: 'Edit', active: true, edited: Object.keys(this.get(shotId).recipe).some((k) => k !== 'reason') }]
    this.syncActive(shotId)
    return this.versionRows(shotId).map((r) => ({ id: r.id, name: r.name, active: !!r.active, edited: Object.keys(JSON.parse(r.recipe)).some((k) => k !== 'reason') }))
  }
  /** The active version's name, or null while the photo has just its one edit. */
  activeVersionName(shotId: number): string | null {
    const r = this.db.prepare('SELECT name FROM grade_versions WHERE shot_id = ? AND active = 1').get(shotId) as { name: string } | undefined
    return r?.name ?? null
  }
  /** Shot id -> number of versions, for photos with more than one (the filmstrip badge). */
  versionCounts(): Record<number, number> {
    const rows = this.db.prepare('SELECT shot_id, COUNT(*) AS n FROM grade_versions GROUP BY shot_id HAVING n > 1').all() as { shot_id: number; n: number }[]
    return Object.fromEntries(rows.map((r) => [r.shot_id, r.n]))
  }
  /** New version (a copy of the current edit, or blank), made active. The first call also saves the existing edit as a version. */
  addVersion(shotId: number, name: string, from: 'current' | 'blank'): { versions: Version[]; state: GradeState } {
    const now = Date.now()
    if (!this.versionRows(shotId).length) {
      const g = this.get(shotId)
      this.db.prepare('INSERT INTO grade_versions (shot_id, name, recipe, meta, active, pos, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?)').run(shotId, 'Edit', JSON.stringify(g.recipe), g.meta ? JSON.stringify(g.meta) : null, now)
    }
    this.syncActive(shotId)
    const cur = this.get(shotId)
    const rc = from === 'blank' ? {} : cur.recipe
    const taken = new Set(this.versionRows(shotId).map((r) => r.name.toLowerCase()))
    let nm = name.trim().slice(0, 40) || 'Version'
    for (let i = 2; taken.has(nm.toLowerCase()); i++) nm = `${name.trim().slice(0, 36) || 'Version'} ${i}`
    const pos = this.versionRows(shotId).length
    this.db.prepare('UPDATE grade_versions SET active = 0 WHERE shot_id = ?').run(shotId)
    this.db.prepare('INSERT INTO grade_versions (shot_id, name, recipe, meta, active, pos, updated_at) VALUES (?, ?, ?, NULL, 1, ?, ?)').run(shotId, nm, JSON.stringify(rc), pos, now)
    const state = this.set(shotId, rc, { by: 'user' })
    return { versions: this.versions(shotId), state }
  }
  /** Shows another version: the live edit is saved into its version first. */
  switchVersion(shotId: number, vid: number): { versions: Version[]; state: GradeState } {
    const row = this.db.prepare('SELECT recipe, meta FROM grade_versions WHERE shot_id = ? AND id = ?').get(shotId, vid) as { recipe: string; meta: string | null } | undefined
    if (!row) throw new Error('No such version')
    this.syncActive(shotId)
    this.db.prepare('UPDATE grade_versions SET active = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE shot_id = ?').run(vid, shotId)
    const meta = row.meta ? (JSON.parse(row.meta) as RecipeMeta) : null
    const state = this.set(shotId, JSON.parse(row.recipe), { by: meta?.by ?? 'user', model: meta?.model })
    return { versions: this.versions(shotId), state }
  }
  renameVersion(shotId: number, vid: number, name: string): Version[] {
    const nm = name.trim().slice(0, 40)
    if (!nm) throw new Error('Give the version a name')
    if (vid === 0 && !this.versionRows(shotId).length) {
      // Naming the only edit makes it a real version (so its export gets that name).
      const g = this.get(shotId)
      this.db.prepare('INSERT INTO grade_versions (shot_id, name, recipe, meta, active, pos, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?)').run(shotId, nm, JSON.stringify(g.recipe), g.meta ? JSON.stringify(g.meta) : null, Date.now())
    } else this.db.prepare('UPDATE grade_versions SET name = ? WHERE shot_id = ? AND id = ?').run(nm, shotId, vid)
    return this.versions(shotId)
  }
  /** Deletes a version (not the last one). Deleting the shown one shows the next. Its exported file stays. */
  deleteVersion(shotId: number, vid: number): { versions: Version[]; state: GradeState } {
    const rows = this.versionRows(shotId)
    if (rows.length < 2) throw new Error('A photo keeps at least one version')
    const row = rows.find((r) => r.id === vid)
    if (!row) throw new Error('No such version')
    if (row.active) {
      const next = rows.find((r) => r.id !== vid)!
      this.switchVersion(shotId, next.id)
    }
    this.db.prepare('DELETE FROM grade_versions WHERE shot_id = ? AND id = ?').run(shotId, vid)
    if (this.versionRows(shotId).length === 1 && this.versionRows(shotId)[0].name === 'Edit') this.db.prepare('DELETE FROM grade_versions WHERE shot_id = ?').run(shotId)
    return { versions: this.versions(shotId), state: this.get(shotId) }
  }
  /** Each version's recipe and name, for exporting them all. */
  private versionRecipes(shotId: number): { name: string | null; recipe: Recipe }[] {
    const rows = this.versionRows(shotId)
    if (!rows.length) return [{ name: null, recipe: this.get(shotId).recipe }]
    this.syncActive(shotId)
    return this.versionRows(shotId).map((r) => ({ name: r.name, recipe: sanitize(JSON.parse(r.recipe)) }))
  }

  /** Ids of shots that have a grade, for the filmstrip's "edited" mark. */
  edited(): number[] {
    return (this.db.prepare('SELECT shot_id FROM grades').all() as { shot_id: number }[]).map((r) => r.shot_id)
  }

  /** Path of the cached working image, made on first use (a half-size linear RAW decode, or the linearised JPEG). */
  working(shotId: number): Promise<string> {
    const shot = this.lib.get(shotId)
    if (!shot) return Promise.reject(new Error('Shot not found'))
    const vt = this.files(shotId).video && !this.files(shotId).raw && !this.files(shotId).jpeg ? `-t${Math.round((this.videoT.get(shotId) ?? -1) * 100)}` : ''
    const path = join(this.dir, `${shotId}-${shot.importedAt}-${shot.files.length}${vt}.work`)
    if (existsSync(path)) return Promise.resolve(path)
    let p = this.inflight.get(path)
    if (!p) {
      p = this.makeWorking(shotId, path).finally(() => this.inflight.delete(path))
      this.inflight.set(path, p)
    }
    return p
  }

  private async makeWorking(shotId: number, path: string): Promise<string> {
    const f = this.files(shotId)
    const raw = f.raw
    let jpeg = f.jpeg
    if (!raw && !jpeg && f.video) {
      const v = await this.video(shotId)
      jpeg = await this.videoFrame(f.video, v.t)
    }
    let w: number, h: number, lin: Float32Array
    if (raw) {
      const d = await decodeRawLinear(raw, true)
      ;({ w, h, lin } = downscale(d.width, d.height, (i) => d.data.readUInt16BE(d.offset + i * 2) / 65535, WORK_EDGE))
    } else if (jpeg) {
      const { data, info } = await sharp(jpeg).rotate().resize(WORK_EDGE, WORK_EDGE, { fit: 'inside', withoutEnlargement: true }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      const lut = new Float32Array(256).map((_, i) => srgbToLinear(i / 255))
      w = info.width
      h = info.height
      lin = new Float32Array(w * h * 3)
      for (let i = 0; i < lin.length; i++) lin[i] = lut[data[i]]
    } else throw new Error('Nothing to edit: this shot has no RAW, JPEG or video')
    const buf = Buffer.alloc(16 + lin.length * 2)
    buf.write(MAGIC, 0, 'latin1')
    buf.writeUInt32LE(w, 4)
    buf.writeUInt32LE(h, 8)
    buf.writeUInt32LE(raw ? 1 : 0, 12)
    for (let i = 0; i < lin.length; i++) buf.writeUInt16LE(Math.round(Math.min(1, lin[i]) * 65535), 16 + i * 2)
    writeFileSync(path, buf)
    return path
  }

  private async readWorking(shotId: number): Promise<{ w: number; h: number; lin: Float32Array; key: string }> {
    const path = await this.working(shotId)
    const buf = readFileSync(path)
    const w = buf.readUInt32LE(4), h = buf.readUInt32LE(8)
    const lin = new Float32Array(w * h * 3)
    for (let i = 0; i < lin.length; i++) lin[i] = buf.readUInt16LE(16 + i * 2) / 65535
    return { w, h, lin, key: path }
  }

  async analyse(shotId: number): Promise<GradeStats> {
    const img = await this.readWorking(shotId)
    let s = this.stats.get(img.key)
    if (!s) this.stats.set(img.key, (s = analyse(img.lin)))
    return s
  }

  /** Retouching (radials, spots) belongs to the photo, not to a grade: whole-photo grades keep it. */
  private keepRetouch(shotId: number, rc: Recipe): Recipe {
    const cur = this.get(shotId).recipe
    return { ...rc, local: cur.local, spots: cur.spots }
  }

  async auto(shotId: number): Promise<GradeState> {
    const s = await this.analyse(shotId)
    return this.set(shotId, this.keepRetouch(shotId, autoRecipe(s, this.base(shotId))), { by: 'auto' })
  }

  private exif(shotId: number): Record<string, unknown> {
    const shot = this.lib.get(shotId)!
    return { camera: shot.camera, lens: shot.lens, iso: shot.iso, shutter: shot.shutter, aperture: shot.aperture, focalLength: shot.focalLength, captured: new Date(shot.capturedAt).toISOString() }
  }

  /** The photo at 1024px with all of `rc` applied, for a vision model; optionally a coordinate grid and tool outlines. */
  private async preview(shotId: number, rc: Recipe, o: { grid?: boolean; tools?: boolean } = {}): Promise<Buffer> {
    if (this.source(shotId) === 'video') {
      const v = await this.video(shotId)
      if (v.keys.length > 1) return this.contactSheet(this.files(shotId).video!, v.keys, rc)
    }
    const img = await this.readWorking(shotId)
    const k = Math.min(1, 1024 / Math.max(img.w, img.h))
    const w = Math.round(img.w * k), h = Math.round(img.h * k)
    // Downsample first (nearest is fine at this size), then run the whole pipeline on the small image.
    const lin = new Float32Array(w * h * 3)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const si = (Math.min(img.h - 1, Math.floor((y + 0.5) / k)) * img.w + Math.min(img.w - 1, Math.floor((x + 0.5) / k))) * 3
        lin.set([img.lin[si], img.lin[si + 1], img.lin[si + 2]], (y * w + x) * 3)
      }
    const out = await pipeline((i, c) => lin[i * 3 + c], w, h, rc, this.base(shotId), false)
    let jpeg: Buffer = await sharp(out, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 85 }).toBuffer()
    if (o.grid || o.tools) jpeg = await annotate(jpeg, o.tools ? rc : null, !!o.grid)
    return jpeg
  }

  /** Up to four key frames of a video, each graded with `rc`, in one numbered image for the vision model. */
  private async contactSheet(src: string, keys: number[], rc: Recipe): Promise<Buffer> {
    const ts = keys.slice(0, 4), cols = ts.length > 2 ? 2 : ts.length, rows = Math.ceil(ts.length / cols)
    const cells = await Promise.all(
      ts.map(async (t) => {
        const { data, info } = await sharp(await this.videoFrame(src, t, 960)).resize(512, 512, { fit: 'inside' }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
        const lut = new Float32Array(256).map((_, i) => srgbToLinear(i / 255))
        const out = await pipeline((i, c) => lut[data[i * 3 + c]], info.width, info.height, rc, BASE_JPEG, false)
        return { buf: out, w: info.width, h: info.height, t }
      })
    )
    const cw = Math.max(...cells.map((c) => c.w)), ch = Math.max(...cells.map((c) => c.h)), gap = 6
    const W = cols * cw + (cols - 1) * gap, H = rows * ch + (rows - 1) * gap
    const composites = cells.flatMap((c, i) => {
      const left = (i % cols) * (cw + gap), top = Math.floor(i / cols) * (ch + gap)
      const label = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="30"><rect width="120" height="30" rx="6" fill="rgba(0,0,0,0.6)"/><text x="10" y="21" font-family="sans-serif" font-size="16" font-weight="bold" fill="#fff">${i + 1} · ${fmtTime(c.t)}</text></svg>`
      return [
        { input: c.buf, raw: { width: c.w, height: c.h, channels: 3 as const }, left, top },
        { input: Buffer.from(label), left: left + 8, top: top + 8 }
      ]
    })
    return sharp({ create: { width: W, height: H, channels: 3, background: '#000' } }).composite(composites).jpeg({ quality: 85 }).toBuffer()
  }

  /** Video export: the edit's colour baked into a 3D LUT, plus vignette and sharpening, through ffmpeg into Edited. */
  exportVideo(shotId: number, version?: { name: string | null; recipe: Recipe }): GradeJob {
    const job: GradeJob = { id: this.nextJob++, kind: 'export', total: 100, done: 0, failed: 0, errors: [], status: 'running', paths: [] }
    this.jobs.set(job.id, job)
    void this.renderVideo(shotId, job, version)
      .then((dest) => {
        job.paths.push(dest)
        job.done = 100
        if (job.status === 'running') job.status = 'done'
      })
      .catch((e: Error) => {
        job.failed = 1
        job.errors.push(e.message.slice(0, 300))
        if (job.status === 'running') job.status = 'done'
      })
      .finally(() => setTimeout(() => this.jobs.delete(job.id), 10 * 60_000).unref?.())
    return job
  }

  private async renderVideo(shotId: number, job: GradeJob, version?: { name: string | null; recipe: Recipe }): Promise<string> {
    const shot = this.lib.get(shotId)
    const src = this.files(shotId).video
    if (!shot || !src) throw new Error('Not a video')
    const info = await this.probe(src)
    const rc = version?.recipe ?? this.get(shotId).recipe
    const vname = version ? version.name : this.activeVersionName(shotId)
    const work = join(tmpdir(), 'shotdrop-video', randomUUID())
    mkdirSync(work, { recursive: true })
    const dir = join(dirname(src), EDITED_DIR)
    mkdirSync(dir, { recursive: true })
    const base = `${shot.name}_${vname ? safeName(vname) : 'edit'}`
    const dest = join(dir, `${base}.mp4`)
    const part = join(dir, `.${randomUUID().slice(0, 8)}-${base}.mp4`)
    try {
      writeFileSync(join(work, 'look.cube'), cubeLut(rc, 33, `${shot.name} edit`))
      // Filter graph (relative file names: ffmpeg runs inside the work folder, so Windows paths never need escaping).
      const chain = ['lut3d=file=look.cube:interp=tetrahedral']
      if (rc.sharpen) chain.push(`unsharp=5:5:${((rc.sharpen / 100) * 1.2).toFixed(2)}:5:5:0`)
      const inputs = ['-i', src]
      let graph = `[0:v]${chain.join(',')}[g]`
      let outLabel = '[g]'
      const va = (rc.vignette?.amount ?? 0) / 100
      if (va) {
        // The vignette as a still mask at the video's size, multiplied in (darken) or screened in (lighten), like photos.
        const vw = info.width, vh = info.height, mid = (rc.vignette?.midpoint ?? 50) / 100, fe = Math.max(0.05, (rc.vignette?.feather ?? 50) / 100)
        const mask = Buffer.alloc(vw * vh)
        for (let y = 0; y < vh; y++)
          for (let x = 0; x < vw; x++) {
            const dx = (x / vw - 0.5) * 2, dy = (y / vh - 0.5) * 2, rr = Math.sqrt((dx * dx + dy * dy) / 2)
            const t = Math.min(1, Math.max(0, (rr - mid) / (Math.min(1.4, mid + fe) - mid))), e = t * t * (3 - 2 * t)
            mask[y * vw + x] = Math.round(255 * (va < 0 ? 1 + va * e : va * e))
          }
        await sharp(mask, { raw: { width: vw, height: vh, channels: 1 } }).png().toFile(join(work, 'vignette.png'))
        inputs.push('-loop', '1', '-i', 'vignette.png')
        graph += `;[1:v]format=gbrp[m];[g]format=gbrp[gg];[gg][m]blend=all_mode=${va < 0 ? 'multiply' : 'screen'}:shortest=1[v]`
        outLabel = '[v]'
      }
      graph += `;${outLabel}format=yuv420p[out]`
      const args = ['-v', 'error', '-y', ...inputs, '-filter_complex', graph, '-map', '[out]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', part]
      await new Promise<void>((res, rej) => {
        const p = spawn(toolPath('ffmpeg', 'ffmpeg'), args, { cwd: work, windowsHide: true })
        let err = ''
        p.stderr.on('data', (d) => (err += String(d)).length > 4000 && (err = err.slice(-4000)))
        p.stdout.on('data', (d) => {
          const m = String(d).match(/out_time_us=(\d+)/g)
          if (m && info.duration > 0) job.done = Math.min(99, Math.round((+m[m.length - 1].split('=')[1] / 1e6 / info.duration) * 100))
          if (job.status === 'cancelled') p.kill()
        })
        p.on('error', rej)
        p.on('close', (code) => (job.status === 'cancelled' ? rej(new Error('Stopped')) : code === 0 ? res() : rej(new Error(err.trim().split('\n').pop() || `ffmpeg exited ${code}`))))
      })
      renameSync(part, dest)
    } finally {
      rmSync(part, { force: true })
      rmSync(work, { recursive: true, force: true })
    }
    this.registerEdit(shotId, dest)
    return dest
  }

  /** Exports every version of a photo to its own file (a job: one step per version). */
  exportVersions(shotId: number, o: GradeExport): GradeJob {
    const vs = this.versionRecipes(shotId)
    if (this.source(shotId) === 'video') {
      // Videos render one after another in one job; progress is the share of versions done.
      const job: GradeJob = { id: this.nextJob++, kind: 'export', total: vs.length, done: 0, failed: 0, errors: [], status: 'running', paths: [] }
      this.jobs.set(job.id, job)
      void (async () => {
        for (const v of vs) {
          if (job.status !== 'running') break
          const sub: GradeJob = { ...job, total: 100, done: 0, paths: [] }
          try {
            job.paths.push(await this.renderVideo(shotId, sub, v))
          } catch (e) {
            job.failed++
            job.errors.push(`${v.name ?? 'Edit'}: ${(e as Error).message}`)
          }
          job.done++
        }
        if (job.status === 'running') job.status = 'done'
        setTimeout(() => this.jobs.delete(job.id), 10 * 60_000).unref?.()
      })()
      return job
    }
    let i = 0
    return this.startJob('export', vs.map(() => shotId), async (id, job) => {
      job.paths.push(await this.saveEdit(id, o, vs[i++]))
    })
  }

  /** A .cube LUT of a recipe's colour (for Premiere, Resolve, CapCut, monitors). */
  cube(recipe: unknown, title: string): string {
    return cubeLut(sanitize(recipe), 33, title)
  }

  /** Heal spots get a source that matches their surroundings and a colour match, from the working image. */
  private async planSpots(shotId: number, spots: Spot[] | undefined): Promise<Spot[] | undefined> {
    if (!spots?.length) return spots
    const img = await this.readWorking(shotId)
    const sample: Sampler = (x, y, o) => {
      const i = (Math.min(img.h - 1, Math.max(0, Math.floor(y))) * img.w + Math.min(img.w - 1, Math.max(0, Math.floor(x)))) * 3
      o[0] = img.lin[i]
      o[1] = img.lin[i + 1]
      o[2] = img.lin[i + 2]
    }
    const out: Spot[] = []
    for (const s of spots) {
      // AI positions are approximate: snap onto the actual mark (none found: nothing to fix there, so drop it), and heal
      // rather than fill where the surroundings are busy.
      const snap = snapSpot(s, img.w, img.h, sample)
      if (!snap.found) continue
      const at: Spot = { ...s, x: snap.x, y: snap.y, r: snap.r, mode: s.mode === 'fill' && !snap.busy ? 'fill' : undefined }
      out.push(at.mode === 'fill' ? at : { ...at, ...planSpot(at, img.w, img.h, sample) })
    }
    return out.length ? out : undefined
  }

  /** AI looks: named styles suited to this photo, for the gallery. Nothing is saved. */
  async aiLooks(shotId: number, o: { model?: string; theme?: string }): Promise<{ looks: { name: string; description: string; recipe: Recipe }[]; model: string }> {
    if (!this.lib.get(shotId)) throw new Error('Shot not found')
    const current = this.get(shotId).recipe
    const jpeg = await this.preview(shotId, current)
    return this.ai.looks({ modelId: o.model, jpeg, stats: await this.analyse(shotId), exif: this.exif(shotId), current, source: this.source(shotId), theme: o.theme?.trim().slice(0, 80) || undefined })
  }

  /** AI suggestions: short edit requests suited to this photo, shown as chips in the AI bar. Nothing is saved. */
  async aiSuggest(shotId: number, o: { model?: string }): Promise<{ chips: { label: string; ask: string }[]; model: string }> {
    if (!this.lib.get(shotId)) throw new Error('Shot not found')
    const current = this.get(shotId).recipe
    const jpeg = await this.preview(shotId, current)
    return this.ai.suggest({ modelId: o.model, jpeg, stats: await this.analyse(shotId), exif: this.exif(shotId), current, source: this.source(shotId) })
  }

  /**
   * AI retouch: local edits by coordinates (vignette, radials incl. blur, spot fixes, dodge & burn, detail), replacing
   * earlier ones. With passes > 1 the model then reviews its own result (rendered, with its tools outlined and numbered)
   * and returns a corrected set, keeping the photo's look.
   */
  async aiRetouch(shotId: number, o: { model?: string; note?: string; look?: string; passes?: number }): Promise<GradeState & { passes: number }> {
    if (!this.lib.get(shotId)) throw new Error('Shot not found')
    const start = this.get(shotId).recipe
    const ctx = { stats: await this.analyse(shotId), exif: this.exif(shotId), note: o.note ?? '', look: o.look ?? DEFAULT_LOOK, source: this.source(shotId) }
    const apply = async (cur: Recipe, t: Recipe): Promise<Recipe> => ({
      ...cur,
      vignette: t.vignette ?? cur.vignette,
      sharpen: t.sharpen ?? cur.sharpen,
      clarity: t.clarity ?? cur.clarity,
      local: t.local,
      spots: await this.planSpots(shotId, t.spots),
      strokes: t.strokes,
      reason: t.reason ?? cur.reason
    })
    let rc = start, model = ''
    const passes = Math.min(3, Math.max(1, o.passes ?? 2))
    let done = 0
    for (let n = 0; n < passes; n++) {
      const review = n > 0
      const jpeg = await this.preview(shotId, rc, { grid: true, tools: review })
      const r = await this.ai.retouch({ modelId: o.model, jpeg, ...ctx, current: rc, review })
      model = r.model
      done++
      if (review && r.recipe.reason === undefined && !r.recipe.local && !r.recipe.spots && !r.recipe.strokes && !r.recipe.vignette) break
      rc = await apply(rc, r.recipe)
      if (review && r.done) break
    }
    return { ...this.set(shotId, rc, { by: 'ai', model }), passes: done }
  }

  /** AI edit: a whole-photo grade, then retouching (with review passes). One button for both. */
  async aiEdit(shotId: number, o: { model?: string; look?: string; note?: string; passes?: number }): Promise<GradeState & { passes: number }> {
    const g = await this.aiGrade(shotId, { model: o.model, look: o.look })
    if (this.source(shotId) === 'video') return { ...g, passes: 1 }
    const r = await this.aiRetouch(shotId, { model: o.model, note: o.note, look: o.look, passes: o.passes })
    // One short line for the AI bar: the first sentence of each step's reason.
    const first = (t?: string): string | undefined => t?.match(/^.*?[.!?](\s|$)/)?.[0].trim() ?? t
    const reason = [first(g.recipe.reason), r.recipe.reason !== g.recipe.reason ? first(r.recipe.reason) : undefined].filter(Boolean).join(' ')
    return { ...this.set(shotId, { ...r.recipe, reason }, { by: 'ai', model: r.meta?.model }), passes: r.passes }
  }

  /** Conversation turn: change the current edit as asked (first turn with nothing edited yet: a full AI edit). */
  async aiRefine(shotId: number, o: { model?: string; look?: string; note: string; history?: string[] }): Promise<GradeState> {
    if (!this.lib.get(shotId)) throw new Error('Shot not found')
    const current = this.get(shotId).recipe
    if (!Object.keys(current).some((k) => k !== 'reason')) return this.aiEdit(shotId, { model: o.model, look: o.look, note: o.note, passes: 1 })
    const jpeg = await this.preview(shotId, current, { grid: true, tools: true })
    const r = await this.ai.refine({ modelId: o.model, jpeg, stats: await this.analyse(shotId), exif: this.exif(shotId), current, note: o.note, look: o.look ?? DEFAULT_LOOK, history: o.history ?? [], source: this.source(shotId) })
    // Spots the model added or moved snap onto marks; ones it kept stay exactly where they were.
    const same = (a: Spot, b: Spot): boolean => Math.abs(a.x - b.x) < 1e-4 && Math.abs(a.y - b.y) < 1e-4
    const kept = (r.recipe.spots ?? []).filter((s) => current.spots?.some((c) => same(c, s))).map((s) => current.spots!.find((c) => same(c, s))!)
    const fresh = await this.planSpots(shotId, (r.recipe.spots ?? []).filter((s) => !current.spots?.some((c) => same(c, s))))
    const spots = [...kept, ...(fresh ?? [])]
    return this.set(shotId, { ...r.recipe, spots: spots.length ? spots : undefined }, { by: 'ai', model: r.model })
  }

  // ---- bulk ----
  job(id: number): GradeJob | undefined {
    return this.jobs.get(id)
  }
  cancelJob(id: number): void {
    const j = this.jobs.get(id)
    if (j && j.status === 'running') j.status = 'cancelled'
  }
  private startJob(kind: GradeJob['kind'], ids: number[], fn: (id: number, job: GradeJob) => Promise<void>): GradeJob {
    const job: GradeJob = { id: this.nextJob++, kind, total: ids.length, done: 0, failed: 0, errors: [], status: 'running', paths: [] }
    this.jobs.set(job.id, job)
    void (async () => {
      for (const id of ids) {
        if (job.status !== 'running') break
        try {
          await fn(id, job)
        } catch (e) {
          job.failed++
          if (job.errors.length < 5) job.errors.push(`${this.lib.get(id)?.name ?? id}: ${(e as Error).message}`)
        }
        job.done++
      }
      if (job.status === 'running') job.status = 'done'
      setTimeout(() => this.jobs.delete(job.id), 10 * 60_000).unref?.()
    })()
    return job
  }

  /**
   * Applies one photo's edit to others. 'match' (default): its look plus exposure and white balance solved per photo so
   * each lands on the same brightness and colour (copying "+1 EV" onto a brighter frame would overcook it). 'look': only
   * the look, on top of each photo's own corrections. Retouching never travels: it belongs to its photo.
   */
  applyTo(fromId: number, ids: number[], mode: 'match' | 'look'): GradeJob {
    const hero = this.get(fromId).recipe
    let heroStats: GradeStats | null = null
    return this.startJob('apply', ids.filter((i) => i !== fromId && this.lib.get(i)), async (id) => {
      const target = this.get(id).recipe
      const keep = { local: target.local, spots: target.spots, strokes: target.strokes }
      if (mode === 'look') {
        this.set(id, withLook(target, hero, target), { by: 'user' })
        return
      }
      heroStats ??= await this.analyse(fromId)
      const m = matchRecipe({ ...lookOf(hero), exposure: hero.exposure, temp: hero.temp, tint: hero.tint }, heroStats, await this.analyse(id))
      this.set(id, { ...m, ...keep, reason: undefined }, { by: 'match' })
    })
  }

  /** Exports many photos into their sessions' Edited folders (each tracked and synced like a single export). */
  exportMany(ids: number[], o: GradeExport): GradeJob {
    return this.startJob('export', ids.filter((i) => this.lib.get(i)), async (id, job) => {
      job.paths.push(await this.saveEdit(id, o))
    })
  }

  // ---- presets (the user's own looks) ----
  presets(): Preset[] {
    return (this.db.prepare('SELECT id, name, recipe, full FROM grade_presets ORDER BY created_at').all() as { id: number; name: string; recipe: string; full: number }[]).map((r) => ({
      id: r.id,
      name: r.name,
      full: !!r.full,
      recipe: sanitize(JSON.parse(r.recipe))
    }))
  }
  addPreset(name: string, recipe: unknown, full = false, local = false): Preset {
    // Local edits (radials, spot fixes, dodge & burn) sit on one photo's places: only kept when asked for.
    const { reason: _r, ...all } = sanitize(recipe)
    const { local: _l, spots: _s, strokes: _k, ...global } = all
    const rc = !full ? lookOf(all) : local ? all : global
    const nm = name.trim().slice(0, 40) || 'My look'
    const id = Number(this.db.prepare('INSERT INTO grade_presets (name, recipe, created_at, full) VALUES (?, ?, ?, ?)').run(nm, JSON.stringify(rc), Date.now(), full ? 1 : 0).lastInsertRowid)
    return { id, name: nm, recipe: rc, full }
  }
  deletePreset(id: number): void {
    this.db.prepare('DELETE FROM grade_presets WHERE id = ?').run(id)
  }

  // ---- the user's own AI suggestions (chips in the AI bar) ----
  chips(): { id: number; label: string; ask: string }[] {
    return this.db.prepare('SELECT id, label, ask FROM grade_chips ORDER BY created_at').all() as { id: number; label: string; ask: string }[]
  }
  addChip(label: string, ask: string): { id: number; label: string; ask: string } {
    const l = label.trim().slice(0, 28) || ask.trim().slice(0, 28)
    const a = ask.trim().slice(0, 300) || l
    if (!l) throw new Error('Give the suggestion a name')
    const id = Number(this.db.prepare('INSERT INTO grade_chips (label, ask, created_at) VALUES (?, ?, ?)').run(l, a, Date.now()).lastInsertRowid)
    return { id, label: l, ask: a }
  }
  deleteChip(id: number): void {
    this.db.prepare('DELETE FROM grade_chips WHERE id = ?').run(id)
  }

  async aiGrade(shotId: number, o: { model?: string; look?: string }): Promise<GradeState> {
    const shot = this.lib.get(shotId)
    if (!shot) throw new Error('Shot not found')
    const stats = await this.analyse(shotId)
    // The model sees the as-shot rendering (base only) at 1024px: enough to judge colour and tone, little else.
    const jpeg = await this.preview(shotId, {})
    const exif = { camera: shot.camera, lens: shot.lens, iso: shot.iso, shutter: shot.shutter, aperture: shot.aperture, focalLength: shot.focalLength, captured: new Date(shot.capturedAt).toISOString() }
    const r = await this.ai.grade({ modelId: o.model, jpeg, stats, exif, current: this.get(shotId).recipe, look: o.look || DEFAULT_LOOK, source: this.source(shotId) })
    return this.set(shotId, this.keepRetouch(shotId, r.recipe), { by: 'ai', model: r.model })
  }

  /** Export into the session's Edited folder, as a tracked, synced file of the shot. Returns its path. */
  async saveEdit(shotId: number, o: GradeExport, version?: { name: string | null; recipe: Recipe }): Promise<string> {
    const shot = this.lib.get(shotId)
    const photo = this.lib.bestPreviewSource(shotId)
    if (!shot || !photo) throw new Error('Shot not found')
    const dir = join(dirname(photo.path), EDITED_DIR)
    mkdirSync(dir, { recursive: true })
    // One file per version: DSC_1234_edit.jpg for a photo's single edit, DSC_1234_Pop art.jpg for a named version.
    const vname = version ? version.name : this.activeVersionName(shotId)
    const dest = join(dir, `${shot.name}_${vname ? safeName(vname) : 'edit'}.${o.format === 'tiff' ? 'tif' : 'jpg'}`)
    // Render beside it, then swap in: sync or another program never sees a half-written file.
    // Hidden name with the real extension, so exiftool still knows the format.
    const part = join(dir, `.${randomUUID().slice(0, 8)}-${dest.split(sep).pop()}`)
    try {
      await this.renderTo(shotId, o, part, version?.recipe)
      renameSync(part, dest)
    } finally {
      rmSync(part, { force: true })
    }
    this.registerEdit(shotId, dest)
    return dest
  }

  /** Records an exported edit beside its shot (the 'edit' file kind), so it shows and syncs with the original. */
  private registerEdit(shotId: number, dest: string): void {
    const size = statSync(dest).size
    const have = this.lib.fileByPath(dest)
    if (have) {
      this.lib.setFileSize(have.id, size)
      this.hooks.editSaved(have.id, shotId, true)
    } else {
      const id = this.lib.addFile({
        shot_id: shotId,
        path: dest,
        rel_path: relative(this.libraryDir(), dest).split(sep).join('/'),
        name: dest.split(sep).pop()!,
        kind: 'edit',
        size,
        hash: `edit:${shotId}:${dest.split(sep).pop()}`
      })
      this.hooks.editSaved(id, shotId, false)
    }
  }

  /** Save as: write the edit to a path the user picked (desktop app only). Not tracked or synced. */
  async saveAs(shotId: number, o: GradeExport, file: string): Promise<string> {
    if (!this.lib.get(shotId)) throw new Error('Shot not found')
    mkdirSync(dirname(file), { recursive: true })
    await this.renderTo(shotId, o, file)
    return file
  }

  /** Renders to a temp file for a browser download (phones, remote browsers). The caller deletes it. */
  async renderTemp(shotId: number, o: GradeExport): Promise<{ path: string; name: string }> {
    const shot = this.lib.get(shotId)
    if (!shot) throw new Error('Shot not found')
    const name = `${shot.name}_edit.${o.format === 'tiff' ? 'tif' : 'jpg'}`
    const dir = join(tmpdir(), 'shotdrop-export', randomUUID())
    mkdirSync(dir, { recursive: true })
    const path = join(dir, name)
    await this.renderTo(shotId, o, path)
    return { path, name }
  }

  /** Full-resolution render of the shot's recipe through the CPU pipeline into `dest` (JPEG or 16-bit TIFF, sRGB). */
  private async renderTo(shotId: number, o: GradeExport, dest: string, recipe?: Recipe): Promise<void> {
    const rcAll = recipe ?? this.get(shotId).recipe
    const { raw, jpeg } = this.files(shotId)
    const tiff = o.format === 'tiff'
    // Linear source, as a reader of sample (pixel i, channel c).
    let w: number, h: number, read: (i: number, c: number) => number
    if (raw) {
      const d = await decodeRawLinear(raw, false)
      w = d.width
      h = d.height
      const src = d.data, off = d.offset
      read = (i, c) => src.readUInt16BE(off + i * 6 + c * 2) / 65535
    } else if (jpeg) {
      const { data, info } = await sharp(jpeg).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true })
      w = info.width
      h = info.height
      const lut = new Float32Array(256).map((_, i) => srgbToLinear(i / 255))
      read = (i, c) => lut[data[i * 3 + c]]
    } else throw new Error('Nothing to export')
    const out = await pipeline(read, w, h, rcAll, this.base(shotId), tiff)

    // 16-bit raw input must be a Uint16Array: that's how sharp knows the depth.
    const img = sharp(tiff ? new Uint16Array(out.buffer, out.byteOffset, out.length / 2) : out, { raw: { width: w, height: h, channels: 3 } }).withIccProfile('srgb')
    if (tiff) await img.toColourspace('rgb16').tiff({ compression: 'lzw' }).toFile(dest)
    else await img.jpeg({ quality: Math.min(100, Math.max(1, Math.round(o.quality))), chromaSubsampling: '4:4:4' }).toFile(dest)
    const meta = raw ?? jpeg
    if (meta) {
      const args = ['-overwrite_original', '-TagsFromFile', meta, '-all:all', ...SIZE_TAGS.flatMap((t) => ['-x', t]), '-Orientation#=1', '-ThumbnailImage=', '-PreviewImage=', '-JpgFromRaw=', '-Software=ShotDrop']
      await exiftool.write(dest, {}, args).catch(() => undefined)
    }
    // The edit travels with the file: a plain-words summary and the full recipe (to re-open or audit it later).
    const rc = rcAll
    const note = `ShotDrop edit: ${summarize(rc).join('; ') || 'no changes'} | recipe ${JSON.stringify({ ...rc, reason: undefined })}`
    await exiftool.write(dest, { UserComment: note, 'XMP-xmp:CreatorTool': 'ShotDrop' } as never, ['-overwrite_original']).catch(() => undefined)
  }
}

/** Dodge and burn masks for a w x h image, rendered (by librsvg) at `scale` of its size; bilinear readers in 0..1. */
async function strokeMasks(rc: Recipe, w: number, h: number, scale: number): Promise<((x: number, y: number) => number)[] | null> {
  if (!rc.strokes?.length) return null
  const mw = Math.max(1, Math.round(w * scale)), mh = Math.max(1, Math.round(h * scale))
  const svgs = strokeSvgs(rc.strokes, mw, mh)
  return Promise.all(
    [svgs.dodge, svgs.burn].map(async (svg) => {
      const data = await sharp(Buffer.from(svg)).resize(mw, mh).greyscale().raw().toBuffer()
      return (x: number, y: number): number => {
        const fx = Math.min(mw - 1, Math.max(0, x * scale - 0.5)), fy = Math.min(mh - 1, Math.max(0, y * scale - 0.5))
        const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(mw - 1, x0 + 1), y1 = Math.min(mh - 1, y0 + 1), ax = fx - x0, ay = fy - y0
        const v = (xx: number, yy: number): number => data[yy * mw + xx]
        return ((v(x0, y0) * (1 - ax) + v(x1, y0) * ax) * (1 - ay) + (v(x0, y1) * (1 - ax) + v(x1, y1) * ax) * ay) / 255
      }
    })
  )
}

/**
 * The full pipeline on a linear image (the shader's passes, on the CPU): spot fixes, radials, dodge & burn, per-pixel
 * grade -> blurred copies for detail -> detail + vignette. Returns display-space RGB, 8-bit or 16-bit LE.
 */
async function pipeline(read: (i: number, c: number) => number, w: number, h: number, rc: Recipe, base: Base, sixteen: boolean): Promise<Buffer> {
  const p = prepare(rc, base)
  const masks = await strokeMasks(rc, w, h, Math.min(1, 1024 / Math.max(w, h)))
  const sample: Sampler = (x, y, o) => {
    const j = Math.min(h - 1, Math.max(0, Math.floor(y))) * w + Math.min(w - 1, Math.max(0, Math.floor(x)))
    o[0] = read(j, 0)
    o[1] = read(j, 1)
    o[2] = read(j, 2)
  }

  // Pass 1 (the shader's grade pass) -> display-space 16-bit D.
  const D = Buffer.alloc(w * h * 6)
  const px = new Float32Array(3), c = new Float32Array(3)
  const m: Mods = { gain: [1, 1, 1], sat: 1, clarity: 0, blur: 0 }
  const plain: Mods = { gain: [1, 1, 1], sat: 1, clarity: 0, blur: 0 }
  await inChunks(w * h, (i) => {
    const x = (i % w) + 0.5, y = Math.floor(i / w) + 0.5
    c[0] = read(i, 0)
    c[1] = read(i, 1)
    c[2] = read(i, 2)
    if (p.spotCount) spotPixel(p, x, y, w, h, sample, c)
    let mods: Mods | undefined = p.localCount ? localMods(p, x, y, w, h, m) : undefined
    if (masks) {
      if (!mods) {
        plain.gain[0] = plain.gain[1] = plain.gain[2] = 1
        mods = plain
      }
      const e = Math.pow(2, DB_EV * (masks[0](x, y) - masks[1](x, y)))
      mods.gain[0] *= e
      mods.gain[1] *= e
      mods.gain[2] *= e
    }
    applyPixel(p, c[0], c[1], c[2], px, 0, mods)
    D.writeUInt16LE(Math.round(px[0] * 65535), i * 6)
    D.writeUInt16LE(Math.round(px[1] * 65535), i * 6 + 2)
    D.writeUInt16LE(Math.round(px[2] * 65535), i * 6 + 4)
  })

  // Pass 2: the blurred copies detail needs (libvips' Gaussian, same sigmas as the shader's relative to the long edge).
  const long = Math.max(w, h)
  const blur = async (sigma: number): Promise<Buffer> =>
    sharp(new Uint16Array(D.buffer, D.byteOffset, D.length / 2), { raw: { width: w, height: h, channels: 3 } }).blur(sigma).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer()
  const bs = p.detail ? await blur(Math.max(0.8, SIGMA_SMALL * long)) : null
  const bl = p.detail ? await blur(SIGMA_LARGE * long) : null

  // Pass 3 (the shader's final pass): detail + vignette -> output.
  const out = Buffer.alloc(w * h * 3 * (sixteen ? 2 : 1))
  const dv = new Float32Array(3), sv = new Float32Array(3), lv = new Float32Array(3)
  m.gain = [1, 1, 1]
  m.sat = 1
  m.clarity = 0
  m.blur = 0
  await inChunks(w * h, (i) => {
    const x = (i % w) + 0.5, y = Math.floor(i / w) + 0.5
    for (let k = 0; k < 3; k++) {
      dv[k] = D.readUInt16LE(i * 6 + k * 2) / 65535
      if (bs && bl) {
        sv[k] = bs.readUInt16LE(i * 6 + k * 2) / 65535
        lv[k] = bl.readUInt16LE(i * 6 + k * 2) / 65535
      }
    }
    if (p.detail && p.localCount) localMods(p, x, y, w, h, m)
    finishPixel(p, x / w, y / h, dv, bs && sv, bl && lv, m)
    writePx(out, i, dv, sixteen)
  })
  return out
}

/** Runs `fn` for 0..n-1 in slices, yielding to the event loop between them so the API stays responsive during export. */
async function inChunks(n: number, fn: (i: number) => void, slice = 400_000): Promise<void> {
  for (let start = 0; start < n; start += slice) {
    const end = Math.min(n, start + slice)
    for (let i = start; i < end; i++) fn(i)
    await new Promise<void>((r) => setImmediate(r))
  }
}

function writePx(out: Buffer, i: number, px: Float32Array, sixteen: boolean): void {
  if (sixteen) {
    out.writeUInt16LE(Math.round(px[0] * 65535), i * 6)
    out.writeUInt16LE(Math.round(px[1] * 65535), i * 6 + 2)
    out.writeUInt16LE(Math.round(px[2] * 65535), i * 6 + 4)
  } else {
    out[i * 3] = Math.round(px[0] * 255)
    out[i * 3 + 1] = Math.round(px[1] * 255)
    out[i * 3 + 2] = Math.round(px[2] * 255)
  }
}

/** Area-average downscale in linear light. `at(i)` reads sample i (interleaved RGB). */
function downscale(sw: number, sh: number, at: (i: number) => number, edge: number): { w: number; h: number; lin: Float32Array } {
  const k = Math.max(1, Math.max(sw, sh) / edge)
  const w = Math.round(sw / k), h = Math.round(sh / k), lin = new Float32Array(w * h * 3)
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * k), y1 = Math.min(sh, Math.max(y0 + 1, Math.floor((y + 1) * k)))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * k), x1 = Math.min(sw, Math.max(x0 + 1, Math.floor((x + 1) * k)))
      let r = 0, g = 0, b = 0, n = 0
      for (let yy = y0; yy < y1; yy++)
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * sw + xx) * 3
          r += at(i)
          g += at(i + 1)
          b += at(i + 2)
          n++
        }
      const o = (y * w + x) * 3
      lin[o] = r / n
      lin[o + 1] = g / n
      lin[o + 2] = b / n
    }
  }
  return { w, h, lin }
}

async function toJpeg(disp: Float32Array, w: number, h: number, edge: number, q: number): Promise<Buffer> {
  const buf = Buffer.alloc(disp.length)
  for (let i = 0; i < disp.length; i++) buf[i] = Math.round(disp[i] * 255)
  return sharp(buf, { raw: { width: w, height: h, channels: 3 } }).resize(edge, edge, { fit: 'inside' }).jpeg({ quality: q }).toBuffer()
}


/** Over a model preview: a faint labelled 10% grid (x 0..1 left to right, y top to bottom), and optionally the current
 *  tools outlined and numbered (L1.. radials, S1.. spots, D1/B1.. dodge/burn strokes) so the model can review them. */
async function annotate(jpeg: Buffer, tools: Recipe | null, grid: boolean): Promise<Buffer> {
  const m = await sharp(jpeg).metadata()
  const W = m.width ?? 1024, H = m.height ?? 683, long = Math.max(W, H)
  let lines = '', labels = '', shapes = ''
  if (grid)
    for (let i = 1; i < 10; i++) {
      const x = (W * i) / 10, y = (H * i) / 10, t = (i / 10).toFixed(1)
      lines += `<line x1="${x}" y1="0" x2="${x}" y2="${H}"/><line x1="0" y1="${y}" x2="${W}" y2="${y}"/>`
      labels += `<text x="${x + 3}" y="14">x${t}</text><text x="3" y="${y - 3}">y${t}</text>`
    }
  const tag = (x: number, y: number, t: string, colour: string): string =>
    `<text x="${x}" y="${y}" fill="${colour}" font-weight="bold">${t}</text>`
  tools?.local?.forEach((l, i) => {
    shapes += `<ellipse cx="${l.x * W}" cy="${l.y * H}" rx="${l.r * long * (l.e ?? 1)}" ry="${l.r * long}" transform="rotate(${l.a ?? 0} ${l.x * W} ${l.y * H})" fill="none" stroke="#f2b134" stroke-width="2" stroke-dasharray="${l.invert ? '8 5' : '0'}"/>`
    labels += tag(l.x * W + 4, l.y * H - 4, `L${i + 1}`, '#f2b134')
  })
  tools?.spots?.forEach((sp, i) => {
    const R = Math.max(4, sp.r * long), oval = (x: number, y: number, dash: string): string =>
      `<ellipse cx="${x}" cy="${y}" rx="${R * (sp.e ?? 1)}" ry="${R}" transform="rotate(${sp.a ?? 0} ${x} ${y})" fill="none" stroke="#5ba7f7" stroke-width="2" stroke-dasharray="${dash}"/>`
    shapes += oval(sp.x * W, sp.y * H, '0')
    if (sp.mode !== 'fill') shapes += `<line x1="${sp.x * W}" y1="${sp.y * H}" x2="${sp.sx * W}" y2="${sp.sy * H}" stroke="#5ba7f7" stroke-dasharray="3 3"/>` + oval(sp.sx * W, sp.sy * H, '3 3')
    labels += tag(sp.x * W + 6, sp.y * H + 4, `S${i + 1}`, '#5ba7f7')
  })
  tools?.strokes?.forEach((st, i) => {
    const c = st.amount > 0 ? '#ffffff' : '#ff6b6b'
    shapes += `<polyline points="${st.pts.map(([x, y]) => `${x * W},${y * H}`).join(' ')}" fill="none" stroke="${c}" stroke-width="2" stroke-dasharray="4 3"/>`
    labels += tag(st.pts[0][0] * W + 4, st.pts[0][1] * H - 4, `${st.amount > 0 ? 'D' : 'B'}${i + 1}`, c)
  })
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><g stroke="rgba(255,255,255,0.35)" stroke-width="1">${lines}</g>${shapes}<g font-family="sans-serif" font-size="12" fill="rgba(255,255,255,0.85)" stroke="rgba(0,0,0,0.6)" stroke-width="0.6" paint-order="stroke">${labels}</g></svg>`
  return sharp(jpeg).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).jpeg({ quality: 85 }).toBuffer()
}

/** The editor's first frame of a clip: a little way in (skips black fades), or the start of very short clips. */
function defaultFrame(duration: number): number {
  return duration > 4 ? Math.min(2, duration * 0.1) : 0
}
function fmtTime(t: number): string {
  const m = Math.floor(t / 60), s = t - m * 60
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`
}

/** A version name as part of a file name (Windows-safe). */
function safeName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'version'
}
