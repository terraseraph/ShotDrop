// Edit mode: per-shot grade recipes (SQLite), the linear working image the renderer grades on the GPU, auto and AI
// grades, and full-resolution export through the same pipeline (src/shared/grade.ts). Originals are never modified.
import sharp from 'sharp'
import { exiftool } from 'exiftool-vendored'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dirname, extname, join, relative, sep } from 'node:path'
import {
  BASE_JPEG, BASE_RAW, SIGMA_LARGE, SIGMA_SMALL, DB_EV, analyse, applyPixel, autoRecipe, finishPixel, localMods, lookOf, matchRecipe, planSpot, withLook, prepare, sanitize, snapSpot, spotPixel, srgbToLinear, strokeSvgs,
  type Base, type GradeStats, type Mods, type Recipe, type RecipeMeta, type Sampler, type Spot, summarize } from '@shared/grade'
import type { Library } from './library'
import type { DB } from './db'
import { decodeRawLinear } from './media'
import { AiGrader, DEFAULT_LOOK } from './ai-grade'

/** Long edge of the working image the renderer grades live. */
const WORK_EDGE = 2048
/** Binary working image: 'SDW1', u32 width, u32 height, u32 source (1 = RAW), then u16 LE linear RGB. */
const MAGIC = 'SDW1'

export interface GradeState { recipe: Recipe; meta: RecipeMeta | null; source: 'raw' | 'jpeg' }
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
    db.exec(`CREATE TABLE IF NOT EXISTS grades (
      shot_id INTEGER PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
      recipe TEXT NOT NULL, meta TEXT, updated_at INTEGER NOT NULL
    )`)
  }

  private files(shotId: number): { raw?: string; jpeg?: string } {
    const f = this.lib.files(shotId)
    return { raw: f.find((x) => x.kind === 'raw')?.path, jpeg: f.find((x) => x.kind === 'jpeg')?.path }
  }

  source(shotId: number): 'raw' | 'jpeg' {
    return this.files(shotId).raw ? 'raw' : 'jpeg'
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

  /** Ids of shots that have a grade, for the filmstrip's "edited" mark. */
  edited(): number[] {
    return (this.db.prepare('SELECT shot_id FROM grades').all() as { shot_id: number }[]).map((r) => r.shot_id)
  }

  /** Path of the cached working image, made on first use (a half-size linear RAW decode, or the linearised JPEG). */
  working(shotId: number): Promise<string> {
    const shot = this.lib.get(shotId)
    if (!shot) return Promise.reject(new Error('Shot not found'))
    const path = join(this.dir, `${shotId}-${shot.importedAt}-${shot.files.length}.work`)
    if (existsSync(path)) return Promise.resolve(path)
    let p = this.inflight.get(path)
    if (!p) {
      p = this.makeWorking(shotId, path).finally(() => this.inflight.delete(path))
      this.inflight.set(path, p)
    }
    return p
  }

  private async makeWorking(shotId: number, path: string): Promise<string> {
    const { raw, jpeg } = this.files(shotId)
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
    } else throw new Error('Nothing to edit: this shot has no RAW or JPEG')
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
  async saveEdit(shotId: number, o: GradeExport): Promise<string> {
    const shot = this.lib.get(shotId)
    const photo = this.lib.bestPreviewSource(shotId)
    if (!shot || !photo) throw new Error('Shot not found')
    const dir = join(dirname(photo.path), EDITED_DIR)
    mkdirSync(dir, { recursive: true })
    const dest = join(dir, `${shot.name}_edit.${o.format === 'tiff' ? 'tif' : 'jpg'}`)
    // Render beside it, then swap in: sync or another program never sees a half-written file.
    // Hidden name with the real extension, so exiftool still knows the format.
    const part = join(dir, `.${randomUUID().slice(0, 8)}-${dest.split(sep).pop()}`)
    try {
      await this.renderTo(shotId, o, part)
      renameSync(part, dest)
    } finally {
      rmSync(part, { force: true })
    }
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
        hash: `edit:${shotId}:${extname(dest).slice(1)}`
      })
      this.hooks.editSaved(id, shotId, false)
    }
    return dest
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
  private async renderTo(shotId: number, o: GradeExport, dest: string): Promise<void> {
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
    const out = await pipeline(read, w, h, this.get(shotId).recipe, this.base(shotId), tiff)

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
    const rc = this.get(shotId).recipe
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
