import { exiftool, type Tags } from 'exiftool-vendored'
import sharp, { type Sharp } from 'sharp'
import { mkdirSync, existsSync, renameSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { join, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { FileKind, ShotSource } from '@shared/types'
import { bundledBin, toolPath } from './bundled'

const execFileP = promisify(execFile)

// libvips keeps files it has read open in its cache; on Windows that makes deleting/renaming them fail with EPERM.
sharp.cache(false)

const RAW_EXT = new Set([
  '.arw', '.cr2', '.cr3', '.nef', '.nrw', '.raf', '.dng', '.orf', '.rw2', '.pef', '.srw', '.3fr', '.iiq', '.x3f'
])
const JPEG_EXT = new Set(['.jpg', '.jpeg'])
const HEIF_EXT = new Set(['.heif', '.heic', '.hif'])
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mxf', '.mts', '.m4v'])

export function fileKind(path: string): FileKind {
  const ext = extname(path).toLowerCase()
  if (VIDEO_EXT.has(ext)) return 'video'
  if (JPEG_EXT.has(ext)) return 'jpeg'
  if (HEIF_EXT.has(ext)) return 'heif'
  if (RAW_EXT.has(ext)) return 'raw'
  return 'other'
}

export function isImage(path: string): boolean {
  return fileKind(path) !== 'other'
}

export interface Exif {
  capturedAt: number | null
  camera: string | null
  lens: string | null
  iso: number | null
  shutter: string | null
  aperture: number | null
  focalLength: number | null
  width: number | null
  height: number | null
  orientation: number | null
}

function toEpoch(v: unknown): number | null {
  if (!v || typeof v === 'number') return null
  if (typeof v === 'string') {
    const t = Date.parse(v.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3'))
    return Number.isNaN(t) ? null : t
  }
  // ExifDateTime without a zone is treated as local wall-clock time.
  const d = v as unknown as { toMillis?: () => number }
  return typeof d.toMillis === 'function' ? d.toMillis() : null
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const n = parseFloat(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export async function readExif(path: string): Promise<Exif> {
  const t = await exiftool.read(path)
  const make = t.Make?.trim()
  const model = t.Model?.trim()
  const camera = model ? (make && !model.toLowerCase().startsWith(make.toLowerCase().split(' ')[0]) ? `${make} ${model}` : model) : null
  const exposure = t.ExposureTime
  return {
    capturedAt: toEpoch(t.SubSecDateTimeOriginal ?? t.DateTimeOriginal ?? t.CreateDate),
    camera,
    lens: (t.LensModel ?? t.LensID ?? t.Lens ?? null) as string | null,
    iso: num(t.ISO),
    shutter: exposure != null ? String(exposure) : null,
    aperture: num(t.FNumber),
    focalLength: num(t.FocalLength),
    width: num(t.ImageWidth),
    height: num(t.ImageHeight),
    orientation: num(t.Orientation)
  }
}

export interface LumaStats {
  hist: number[] // 64 luminance bins, scaled so the tallest is 100
  clipped: number // % of pixels at or near pure white
  dark: number // % of pixels at or near pure black
  sharpness: number // variance of the Laplacian; higher = sharper (only comparable between similar scenes)
  hash: string // 64-bit difference hash, 16 hex chars; near-identical frames differ in few bits
}

/** Difference hash: 9x8 greyscale, one bit per "is this pixel brighter than its right neighbour". */
async function dHash(path: string): Promise<string> {
  const px = await sharp(path).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer()
  let bits = 0n
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (px[y * 9 + x] > px[y * 9 + x + 1] ? 1n : 0n)
  return bits.toString(16).padStart(16, '0')
}

/** Histogram, clipping, sharpness and hash from the already-rendered thumbnail (cheap, 480px). */
export async function lumaStats(path: string): Promise<LumaStats> {
  const [{ data: px, info }, hash] = await Promise.all([
    sharp(path).greyscale().raw().toBuffer({ resolveWithObject: true }),
    dHash(path)
  ])
  const bins = new Array<number>(64).fill(0)
  let clip = 0
  let dark = 0
  for (const v of px) {
    bins[v >> 2]++
    if (v >= 250) clip++
    else if (v <= 5) dark++
  }
  // 4-neighbour Laplacian over the interior; variance of the response is the classic blur metric.
  const w = info.width
  let sum = 0
  let sumSq = 0
  let n = 0
  for (let y = 1; y < info.height - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      const l = px[i - 1] + px[i + 1] + px[i - w] + px[i + w] - 4 * px[i]
      sum += l
      sumSq += l * l
      n++
    }
  }
  const mean = sum / Math.max(n, 1)
  const total = Math.max(px.length, 1)
  const pct = (c: number): number => Math.round((c / total) * 1000) / 10
  const max = Math.max(...bins, 1)
  return {
    hist: bins.map((b) => Math.round((b / max) * 100)),
    clipped: pct(clip),
    dark: pct(dark),
    sharpness: Math.round((sumSq / Math.max(n, 1) - mean * mean) * 10) / 10,
    hash
  }
}

const ORIENT_TO_DEG: Record<number, number> = { 3: 180, 6: 90, 8: 270 }

/**
 * Renders a small thumbnail and a screen-sized preview for a file.
 * JPEGs decode directly; RAW/HEIF use the camera's embedded JPEG (fast, and what the camera showed on its LCD).
 */
export class Previewer {
  readonly thumbDir: string
  readonly previewDir: string
  readonly proxyDir: string
  private proxying = new Set<number>()
  private proxyFailed = new Map<number, string>()
  readonly fullDir: string // full-resolution renditions made on demand: <id>.embedded.jpg, <id>.raw.jpg (+ .json size info)
  private queue: Promise<unknown> = Promise.resolve()
  private inflight = new Map<string, Promise<ShotSource>>()

  constructor(cacheDir: string) {
    this.fullDir = join(cacheDir, 'full')
    mkdirSync(this.fullDir, { recursive: true })
    this.thumbDir = join(cacheDir, 'thumbs')
    this.previewDir = join(cacheDir, 'previews')
    this.proxyDir = join(cacheDir, 'proxies')
    mkdirSync(this.thumbDir, { recursive: true })
    mkdirSync(this.previewDir, { recursive: true })
    mkdirSync(this.proxyDir, { recursive: true })
  }

  proxyPath(shotId: number): string {
    return join(this.proxyDir, `${shotId}.mp4`)
  }

  /**
   * A 720p H.264/AAC copy any browser can play, for clips the original codec won't play in (HEVC, ProRes, 10-bit, MXF).
   * Starts the transcode once and returns at once; callers poll until `ready` (long clips outlive a tunnel request).
   */
  proxy(shotId: number, src: string): { ready: boolean; error?: string } {
    const out = this.proxyPath(shotId)
    if (existsSync(out)) return { ready: true }
    const error = this.proxyFailed.get(shotId)
    if (error) return { ready: false, error }
    if (!this.proxying.has(shotId)) {
      this.proxying.add(shotId)
      const part = join(this.proxyDir, `${shotId}.part.mp4`)
      const args = ['-v', 'error', '-y', '-i', src, '-sn', '-dn', '-vf', "scale=-2:'min(720,ih)'", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', part]
      execFileP(toolPath('ffmpeg', 'ffmpeg'), args, { timeout: 30 * 60_000 })
        .then(() => renameSync(part, out))
        .catch((e: unknown) => {
          this.proxyFailed.set(shotId, e instanceof Error ? e.message.slice(0, 300) : String(e))
          rmSync(part, { force: true })
        })
        .finally(() => this.proxying.delete(shotId))
    }
    return { ready: false }
  }

  thumbPath(shotId: number): string {
    return join(this.thumbDir, `${shotId}.jpg`)
  }

  previewPath(shotId: number): string {
    return join(this.previewDir, `${shotId}.jpg`)
  }

  async render(shotId: number, sourcePath: string, orientation: number | null): Promise<LumaStats> {
    const kind = fileKind(sourcePath)
    let input = sourcePath
    let rotate: number | undefined // undefined = auto-rotate from EXIF in the input
    let tmp: string | null = null

    if (kind !== 'jpeg') {
      tmp = join(tmpdir(), `shotdrop-${randomUUID()}.jpg`)
      if (kind === 'video') await extractVideoFrame(sourcePath, tmp)
      else await extractEmbeddedJpeg(sourcePath, tmp)
      input = tmp
      // ffmpeg already applies the video's rotation. Embedded RAW previews usually lack orientation; use the RAW's.
      rotate = kind === 'video' ? 0 : (ORIENT_TO_DEG[orientation ?? 1] ?? 0)
    }

    try {
      const base = (): Sharp => (rotate === undefined ? sharp(input).rotate() : sharp(input).rotate(rotate))
      await Promise.all([
        base().resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toFile(this.previewPath(shotId)),
        base().resize({ width: 480, height: 480, fit: 'inside' }).jpeg({ quality: 75 }).toFile(this.thumbPath(shotId))
      ])
      return await lumaStats(this.thumbPath(shotId))
    } finally {
      if (tmp) rmQuiet(tmp)
    }
  }

  clear(shotId: number): void {
    rmSync(this.thumbPath(shotId), { force: true })
    rmSync(this.previewPath(shotId), { force: true })
    rmSync(this.proxyPath(shotId), { force: true })
    for (const k of ['embedded', 'raw']) for (const e of ['jpg', 'json']) rmSync(this.fullPath(shotId, k, e), { force: true })
  }

  fullPath(shotId: number, key: string, ext = 'jpg'): string {
    return join(this.fullDir, `${shotId}.${key}.${ext}`)
  }

  /** Cached size info for a developed rendition, or null if it hasn't been made. */
  cached(shotId: number, key: 'embedded' | 'raw'): ShotSource | null {
    try {
      if (!existsSync(this.fullPath(shotId, key))) return null
      return JSON.parse(readFileSync(this.fullPath(shotId, key, 'json'), 'utf8')) as ShotSource
    } catch {
      return null
    }
  }

  /** Full-size embedded JPEG of a RAW (the largest the camera stored), rotated upright. Cheap; cached. */
  embedded(shotId: number, rawPath: string, orientation: number | null): Promise<ShotSource> {
    return this.once(`${shotId}:embedded`, async () => {
      const hit = this.cached(shotId, 'embedded')
      if (hit) return hit
      const tmp = join(tmpdir(), `shotdrop-${randomUUID()}.jpg`)
      try {
        const found = await extractEmbeddedJpeg(rawPath, tmp)
        const deg = ORIENT_TO_DEG[orientation ?? 1] ?? 0
        const dest = this.fullPath(shotId, 'embedded')
        if (deg) await sharp(tmp).rotate(deg).jpeg({ quality: 95 }).toFile(dest)
        else writeFileSync(dest, readFileSync(tmp)) // lossless: keep the camera's own JPEG bytes
        const m = await sharp(dest).metadata()
        return this.remember(shotId, { key: 'embedded', label: 'Camera preview', width: m.width ?? null, height: m.height ?? null, ready: true, detail: found, bytes: statSync(dest).size })
      } finally {
        rmQuiet(tmp)
      }
    })
  }

  /** Real RAW decode (LibRaw dcraw_emu) to a full-resolution JPEG. Seconds per frame; one at a time. */
  develop(shotId: number, rawPath: string): Promise<ShotSource> {
    return this.once(`${shotId}:raw`, async () => {
      const hit = this.cached(shotId, 'raw')
      if (hit) return hit
      const t = Date.now()
      const { tiff, via } = await decodeRaw(rawPath)
      const dest = this.fullPath(shotId, 'raw')
      const info = await sharp(tiff).jpeg({ quality: 92 }).toFile(dest) // dcraw_emu already applies EXIF orientation
      return this.remember(shotId, { key: 'raw', label: 'RAW decode', width: info.width, height: info.height, ready: true, detail: `${via}, ${((Date.now() - t) / 1000).toFixed(1)}s`, bytes: info.size })
    })
  }

  private remember(shotId: number, s: ShotSource): ShotSource {
    writeFileSync(this.fullPath(shotId, s.key, 'json'), JSON.stringify(s))
    return s
  }

  /** Serialise heavy work (RAW decode is CPU/RAM hungry) and share the result between concurrent callers. */
  private once(key: string, job: () => Promise<ShotSource>): Promise<ShotSource> {
    let p = this.inflight.get(key)
    if (!p) {
      p = this.queue.then(job, job)
      this.queue = p.catch(() => undefined)
      this.inflight.set(key, p)
      const done = (): void => void this.inflight.delete(key)
      p.then(done, done)
    }
    return p
  }
}

const DCRAW_NAME = 'dcraw_emu'

/** The bundled LibRaw decoder: packaged resources/bin, a dev checkout's resources/bin/win-x64, else PATH (Linux/macOS libraw-bin). */
export function rawDecoderPath(): string | null {
  const exe = process.platform === 'win32' ? `${DCRAW_NAME}.exe` : DCRAW_NAME
  const dev = join(process.cwd(), 'resources', 'bin', 'win-x64', exe)
  const found = bundledBin(DCRAW_NAME) ?? (existsSync(dev) ? dev : null)
  if (found) return found
  return process.platform === 'win32' ? null : DCRAW_NAME
}

const HELPER_NAME = 'shotdrop-raw'

/** native/shotdrop-raw (RAWmakase's decoders): unpacks RAWs LibRaw can't read into a plain DNG. See docs/raw.md. */
export function rawHelperPath(): string | null {
  return bundledBin(HELPER_NAME)
}

/** Nikon High Efficiency / High Efficiency★ NEFs (Z 8, Z 9, Z f, Z6III, Z5II, Z50II…): LibRaw 0.22 "decodes" them as
 *  noise and exits 0, so they have to be recognised up front rather than by a failed decode. */
async function isNikonHighEfficiency(rawPath: string): Promise<boolean> {
  const ext = extname(rawPath).toLowerCase()
  if (ext !== '.nef' && ext !== '.nrw') return false
  const tags = (await exiftool.read(rawPath).catch(() => null)) as (Tags & { NEFCompression?: string }) | null
  return /high efficiency/i.test(String(tags?.NEFCompression ?? ''))
}

/** Runs `fn` on a file LibRaw can read: the RAW itself, or for an HE NEF a temp DNG made by shotdrop-raw. */
async function withLibrawInput<T>(rawPath: string, fn: (input: string, via: string) => Promise<T>): Promise<T> {
  if (!(await isNikonHighEfficiency(rawPath))) return fn(rawPath, 'LibRaw')
  const helper = rawHelperPath()
  if (!helper) throw new Error('This NEF uses Nikon High Efficiency compression, which needs the shotdrop-raw helper. Run `npm run build-raw-helper` in a dev checkout.')
  const dng = join(tmpdir(), `shotdrop-${randomUUID()}.dng`)
  try {
    await execFileP(helper, ['dng', rawPath, dng], { timeout: 120_000, windowsHide: true }).catch((e: { stderr?: string; message: string }) => {
      throw new Error(`High Efficiency NEF decode failed: ${(e.stderr || e.message).trim().slice(0, 200)}`)
    })
    return await fn(dng, 'RAWmakase + LibRaw')
  } finally {
    rmQuiet(dng)
  }
}

/** Decodes a RAW to an 8-bit sRGB TIFF (camera white balance). HE NEFs go NEF -> shotdrop-raw -> temp DNG -> dcraw_emu. */
function decodeRaw(rawPath: string): Promise<{ tiff: Buffer; via: string }> {
  return withLibrawInput(rawPath, async (input, via) => ({ tiff: await dcrawRun(input, ['-w', '-T']), via }))
}

/** A linear 16-bit decode for Edit mode: sRGB primaries, camera WB, no gamma or auto-brighten, EXIF orientation applied.
 *  `half` = LibRaw's half-size mode (fast, for the working preview). Samples are big-endian u16 RGB, `offset` bytes in. */
export interface LinearRaw { width: number; height: number; data: Buffer; offset: number }
export function decodeRawLinear(rawPath: string, half: boolean): Promise<LinearRaw> {
  // PPM, not TIFF: sharp turns a 16-bit TIFF into 8-bit sRGB when it reads it, which loses the linear data.
  return withLibrawInput(rawPath, async (input) => {
    const ppm = await dcrawRun(input, ['-4', '-o', '1', '-w', ...(half ? ['-h'] : [])])
    const head = /^P6\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(ppm.subarray(0, 64).toString('latin1'))
    if (!head || head[3] !== '65535') throw new Error('Unexpected output from the RAW decoder')
    return { width: Number(head[1]), height: Number(head[2]), data: ppm, offset: head[0].length }
  })
}

/** dcraw_emu `args` with output to stdout (always `-Z -`). Returns the bytes it wrote. */
function dcrawRun(rawPath: string, args: string[]): Promise<Buffer> {
  const bin = rawDecoderPath()
  if (!bin) return Promise.reject(new Error('RAW decoder (dcraw_emu) is not installed. Run `npm run fetch-binaries`.'))
  return new Promise((resolve, reject) => {
    const p = spawn(bin, [...args, '-Z', '-', rawPath], { windowsHide: true })
    const out: Buffer[] = []
    let err = ''
    p.stdout.on('data', (c: Buffer) => out.push(c))
    p.stderr.on('data', (c: Buffer) => (err += c))
    p.on('error', reject)
    p.on('close', (code) => {
      const buf = Buffer.concat(out)
      if (buf.length) resolve(buf)
      // 0xC0000135 = STATUS_DLL_NOT_FOUND: one of the LibRaw DLLs shipped next to dcraw_emu.exe is missing.
      else if (code === 0xc0000135 || code === -1073741515)
        reject(new Error("The RAW decoder's files are incomplete (a DLL next to dcraw_emu.exe is missing). Re-extract ShotDrop, or run npm run fetch-binaries in a dev checkout."))
      else reject(new Error(`RAW decode failed (exit ${code}): ${err.trim().slice(0, 200)}`))
    })
  })
}

/** One frame at 1 s (skips a black first frame); clips shorter than that write nothing, so retry from the start. */
async function extractVideoFrame(src: string, dest: string): Promise<void> {
  const ffmpeg = toolPath('ffmpeg', 'ffmpeg')
  for (const ss of ['1', '0']) {
    await execFileP(ffmpeg, ['-v', 'error', '-y', '-ss', ss, '-i', src, '-frames:v', '1', '-q:v', '2', dest], { timeout: 60_000 }).catch(() => undefined)
    if (existsSync(dest)) return
  }
  throw new Error(`ffmpeg could not read a frame from ${src} (is ffmpeg installed?)`)
}

/** Extracts every embedded JPEG (JpgFromRaw / PreviewImage / ThumbnailImage) and keeps the one with the most pixels. */
async function extractEmbeddedJpeg(src: string, dest: string): Promise<string> {
  const tags: [string, (d: string) => Promise<void>][] = [
    ['JpgFromRaw', (d) => exiftool.extractJpgFromRaw(src, d)],
    ['PreviewImage', (d) => exiftool.extractPreview(src, d)],
    ['ThumbnailImage', (d) => exiftool.extractThumbnail(src, d)]
  ]
  let best: { tag: string; file: string; px: number } | null = null
  let lastErr: unknown
  for (const [tag, run] of tags) {
    const file = `${dest}.${tag}`
    try {
      await run(file)
      const m = await sharp(file).metadata()
      const px = (m.width ?? 0) * (m.height ?? 0)
      if (px > (best?.px ?? 0)) {
        if (best) rmQuiet(best.file)
        best = { tag, file, px }
      } else rmQuiet(file)
    } catch (e) {
      lastErr = e
      rmQuiet(file)
    }
  }
  if (!best) throw new Error(`No embedded preview found in ${src}: ${String(lastErr)}`)
  writeFileSync(dest, readFileSync(best.file))
  rmQuiet(best.file)
  return best.tag
}

export async function shutdownMedia(): Promise<void> {
  await exiftool.end()
}

/** Temp-file cleanup must never fail the job (Windows keeps files locked while libvips still has them open). */
const rmQuiet = (p: string): void => {
  try {
    rmSync(p, { force: true })
  } catch {
    /* leaked temp file: the OS cleans %TEMP% eventually */
  }
}
