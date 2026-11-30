// Edit mode: per-shot grade recipes (SQLite), the linear working image the renderer grades on the GPU, auto and AI
// grades, and full-resolution export through the same pipeline (src/shared/grade.ts). Originals are never modified.
import sharp from 'sharp'
import { exiftool } from 'exiftool-vendored'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dirname, extname, join, relative, sep } from 'node:path'
import {
  BASE_JPEG, BASE_RAW, analyse, applyPixel, autoRecipe, prepare, render, sanitize, srgbToLinear,
  type Base, type GradeStats, type Recipe, type RecipeMeta
} from '@shared/grade'
import type { Library } from './library'
import type { DB } from './db'
import { decodeRawLinear } from './media'
import { AiGrader, DEFAULT_LOOK } from './ai-grade'

/** Long edge of the working image the renderer grades live. */
const WORK_EDGE = 2048
/** Binary working image: 'SDW1', u32 width, u32 height, u32 source (1 = RAW), then u16 LE linear RGB. */
const MAGIC = 'SDW1'

export interface GradeState { recipe: Recipe; meta: RecipeMeta | null; source: 'raw' | 'jpeg' }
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

  constructor(private db: DB, private lib: Library, dataDir: string, cacheDir: string, private libraryDir: () => string) {
    this.dir = join(cacheDir, 'grade')
    mkdirSync(this.dir, { recursive: true })
    this.ai = new AiGrader(dataDir)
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

  async auto(shotId: number): Promise<GradeState> {
    const s = await this.analyse(shotId)
    return this.set(shotId, autoRecipe(s, this.base(shotId)), { by: 'auto' })
  }

  async aiGrade(shotId: number, o: { model?: string; look?: string }): Promise<GradeState> {
    const shot = this.lib.get(shotId)
    if (!shot) throw new Error('Shot not found')
    const img = await this.readWorking(shotId)
    const stats = await this.analyse(shotId)
    // The model sees the as-shot rendering (base only) at 1024px: enough to judge colour and tone, little else.
    const disp = render(img.lin, {}, this.base(shotId))
    const jpeg = await toJpeg(disp, img.w, img.h, 1024, 85)
    const exif = { camera: shot.camera, lens: shot.lens, iso: shot.iso, shutter: shot.shutter, aperture: shot.aperture, focalLength: shot.focalLength, captured: new Date(shot.capturedAt).toISOString() }
    const r = await this.ai.grade({ modelId: o.model, jpeg, stats, exif, current: this.get(shotId).recipe, look: o.look || DEFAULT_LOOK, source: this.source(shotId) })
    return this.set(shotId, r.recipe, { by: 'ai', model: r.model })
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
    const p = prepare(this.get(shotId).recipe, this.base(shotId))
    let w: number, h: number
    const tiff = o.format === 'tiff'
    let out: Buffer
    if (raw) {
      const d = await decodeRawLinear(raw, false)
      w = d.width
      h = d.height
      out = Buffer.alloc(w * h * 3 * (tiff ? 2 : 1))
      const px = new Float32Array(3), src = d.data, off = d.offset, dst = out
      await inChunks(w * h, (i) => {
        const o3 = off + i * 6
        applyPixel(p, src.readUInt16BE(o3) / 65535, src.readUInt16BE(o3 + 2) / 65535, src.readUInt16BE(o3 + 4) / 65535, px, 0)
        writePx(dst, i, px, tiff)
      })
    } else if (jpeg) {
      const { data, info } = await sharp(jpeg).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true })
      w = info.width
      h = info.height
      const lut = new Float32Array(256).map((_, i) => srgbToLinear(i / 255))
      out = Buffer.alloc(w * h * 3 * (tiff ? 2 : 1))
      const px = new Float32Array(3), dst = out
      await inChunks(w * h, (i) => {
        applyPixel(p, lut[data[i * 3]], lut[data[i * 3 + 1]], lut[data[i * 3 + 2]], px, 0)
        writePx(dst, i, px, tiff)
      })
    } else throw new Error('Nothing to export')

    const img = sharp(out, { raw: { width: w, height: h, channels: 3, ...(tiff ? { depth: 'ushort' as const } : {}) } }).withIccProfile('srgb')
    if (tiff) await img.toColourspace('rgb16').tiff({ compression: 'lzw' }).toFile(dest)
    else await img.jpeg({ quality: Math.min(100, Math.max(1, Math.round(o.quality))), chromaSubsampling: '4:4:4' }).toFile(dest)
    const meta = raw ?? jpeg
    if (meta) {
      const args = ['-overwrite_original', '-TagsFromFile', meta, '-all:all', ...SIZE_TAGS.flatMap((t) => ['-x', t]), '-Orientation#=1', '-ThumbnailImage=', '-PreviewImage=', '-JpgFromRaw=', '-Software=ShotDrop']
      await exiftool.write(dest, {}, args).catch(() => undefined)
    }
  }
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

