// Source loading, stats and output for the spike. Renders go to a scratch folder outside any repo (private photos).
import { existsSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { srgbToLinear, wbGains } from './pipeline.ts'
import type { Recipe } from './recipe.ts'

const require = createRequire(import.meta.url)
const sharp = require('sharp')
const { exiftool } = require('exiftool-vendored')

export const SCRATCH = process.env.GRADE_SCRATCH ?? join(process.env.LOCALAPPDATA ?? tmpdir(), 'ShotDrop-grade-spike')
for (const d of ['cache', 'prev', 'out', 'recipes']) mkdirSync(join(SCRATCH, d), { recursive: true })

export interface Img { w: number; h: number; lin: Float32Array; name: string; exif: Record<string, unknown> }

const ORIENT: Record<number, number> = { 1: 0, 3: 180, 6: 90, 8: 270 }

const BIN = join(import.meta.dirname, '..', '..', 'resources', 'bin', 'win-x64')
const HELPER = process.env.SHOTDROP_RAW ?? join(import.meta.dirname, '..', '..', 'native', 'shotdrop-raw', 'target', 'release', 'shotdrop-raw.exe')
/** SOURCE=jpeg forces the embedded camera JPEG; default is a real RAW decode. */
const SOURCE = process.env.SOURCE ?? 'raw'

/** NEF -> (shotdrop-raw) uncompressed DNG -> dcraw_emu 16-bit linear sRGB-primaries PPM, half size, as floats.
 *  PPM, not TIFF: sharp gamma-converts 16-bit TIFFs to 8-bit sRGB on read, which destroys the linear data. */
function rawLinear(file: string, name: string): { w: number; h: number; lin: Float32Array } {
  const dng = join(SCRATCH, 'dng', name + '.dng')
  mkdirSync(join(SCRATCH, 'dng'), { recursive: true })
  if (!existsSync(dng)) execFileSync(HELPER, ['dng', file, dng], { stdio: ['ignore', 'ignore', 'pipe'] })
  // -4: 16-bit linear, no auto-brighten; -o 1: sRGB primaries; -w: as-shot WB; -h: half size (preview); -Z -: stdout
  const ppm = execFileSync(join(BIN, 'dcraw_emu.exe'), ['-4', '-o', '1', '-w', '-h', '-Z', '-', dng], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] })
  const head = ppm.subarray(0, 64).toString('latin1').match(/^P6\s+(\d+)\s+(\d+)\s+(\d+)\s/)
  if (!head || head[3] !== '65535') throw new Error('unexpected dcraw_emu output')
  const w = +head[1], h = +head[2], off = head[0].length
  const lin = new Float32Array(w * h * 3)
  for (let i = 0; i < lin.length; i++) lin[i] = ppm.readUInt16BE(off + i * 2) / 65535
  return { w, h, lin }
}

/** Area-average downscale of linear RGB (kept in linear light, unlike an 8-bit resize). */
function downscale(src: { w: number; h: number; lin: Float32Array }, longEdge: number) {
  const k = Math.max(src.w, src.h) / longEdge
  if (k <= 1) return src
  const w = Math.round(src.w / k), h = Math.round(src.h / k), lin = new Float32Array(w * h * 3)
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * k), y1 = Math.max(y0 + 1, Math.floor((y + 1) * k))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * k), x1 = Math.max(x0 + 1, Math.floor((x + 1) * k))
      let r = 0, g = 0, b = 0, n = 0
      for (let yy = y0; yy < y1 && yy < src.h; yy++) for (let xx = x0; xx < x1 && xx < src.w; xx++) {
        const i = (yy * src.w + xx) * 3; r += src.lin[i]; g += src.lin[i + 1]; b += src.lin[i + 2]; n++
      }
      const o = (y * w + x) * 3; lin[o] = r / n; lin[o + 1] = g / n; lin[o + 2] = b / n
    }
  }
  return { w, h, lin }
}

/** A photo as linear float RGB: real RAW decode (default) or the embedded full-size JPEG. */
export async function load(file: string, longEdge = 1600): Promise<Img & { source: string }> {
  const name = basename(file).replace(/\.[^.]+$/, '')
  const tags = await exiftool.read(file)
  const exif = { Model: tags.Model, Lens: tags.LensModel ?? tags.LensID, ISO: tags.ISO, Shutter: tags.ExposureTime, FNumber: tags.FNumber, FocalLength: tags.FocalLength, WB: tags.WhiteBalance, Time: String(tags.DateTimeOriginal ?? ''), Flash: tags.Flash, PictureControl: tags.PictureControlName }
  const isRaw = /\.(nef|nrw|arw|cr[23]|raf|dng)$/i.test(file)
  if (isRaw && SOURCE === 'raw') {
    const { w, h, lin } = downscale(rawLinear(file, name), longEdge)
    return { w, h, lin, name, exif, source: 'raw' }
  }
  const jpg = join(SCRATCH, 'cache', name + '.jpg')
  if (isRaw && !existsSync(jpg)) await exiftool.extractJpgFromRaw(file, jpg)
  const src = existsSync(jpg) ? jpg : file
  const o = typeof tags.Orientation === 'number' ? tags.Orientation : 1
  const { data, info } = await sharp(src).rotate(ORIENT[o] ?? 0).resize(longEdge, longEdge, { fit: 'inside' }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const lut = new Float32Array(256).map((_, i) => srgbToLinear(i / 255))
  const lin = new Float32Array(info.width * info.height * 3)
  for (let i = 0; i < lin.length; i++) lin[i] = lut[data[i]]
  return { w: info.width, h: info.height, lin, name, exif, source: 'jpeg' }
}
export const endExif = () => exiftool.end()

export async function saveJpeg(disp: Float32Array, w: number, h: number, path: string, longEdge?: number) {
  const buf = Buffer.alloc(disp.length)
  for (let i = 0; i < disp.length; i++) buf[i] = Math.round(disp[i] * 255)
  let s = sharp(buf, { raw: { width: w, height: h, channels: 3 } })
  if (longEdge) s = s.resize(longEdge, longEdge, { fit: 'inside' })
  await s.jpeg({ quality: 90 }).toFile(path)
}

/** Side-by-side / grid of existing JPEGs, for quick review. */
export async function grid(paths: string[], out: string, cols: number, cell = 640) {
  const tiles = await Promise.all(paths.map((p) => sharp(p).resize(cell, cell, { fit: 'contain', background: '#111' }).toBuffer()))
  const rows = Math.ceil(tiles.length / cols)
  await sharp({ create: { width: cols * cell, height: rows * cell, channels: 3, background: '#111' } })
    .composite(tiles.map((t, i) => ({ input: t, left: (i % cols) * cell, top: Math.floor(i / cols) * cell })))
    .jpeg({ quality: 85 }).toFile(out)
}

export interface Stats {
  lumPct: Record<string, number> // display-space luminance percentiles
  logMeanLin: number // geometric mean of linear luminance (trimmed)
  meanRGB: [number, number, number] // trimmed linear mean (grey-world)
  skinRGB: [number, number, number] | null // linear mean of skin-like pixels
  skinFrac: number
  clipHigh: number
  clipLow: number
  castHint: string
}

export function stats(img: Img): Stats {
  const { lin } = img, n = lin.length / 3
  const L = new Float32Array(n)
  let sr = 0, sg = 0, sb = 0, sc = 0, lsum = 0, lc = 0, kr = 0, kg = 0, kb = 0, kc = 0, hi = 0, lo = 0
  for (let i = 0, j = 0; j < n; i += 3, j++) {
    const r = lin[i], g = lin[i + 1], b = lin[i + 2]
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    L[j] = y
    if (Math.max(r, g, b) > 0.97) hi++
    if (y < 0.002) lo++
    if (y > 0.01 && y < 0.8) {
      sr += r; sg += g; sb += b; sc++; lsum += Math.log2(y); lc++
      // skin-ish, tolerant of a cool cast: r is the top channel, b lowest-ish, moderate chroma
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
      if (r === mx && (mx - mn) / mx > 0.12 && (mx - mn) / mx < 0.75 && g > b * 0.85) { kr += r; kg += g; kb += b; kc++ }
    }
  }
  const sorted = Float32Array.from(L).sort()
  const pct = (p: number) => +srgbish(sorted[Math.min(n - 1, Math.floor(p * n))]).toFixed(3)
  const meanRGB: [number, number, number] = [sr / sc, sg / sc, sb / sc]
  const rb = Math.log2(meanRGB[0] / meanRGB[2])
  return {
    lumPct: { p1: pct(0.01), p5: pct(0.05), p25: pct(0.25), p50: pct(0.5), p75: pct(0.75), p95: pct(0.95), p99: pct(0.99) },
    logMeanLin: lsum / lc,
    meanRGB,
    skinRGB: kc > n * 0.02 ? [kr / kc, kg / kc, kb / kc] : null,
    skinFrac: +(kc / n).toFixed(3),
    clipHigh: +(hi / n).toFixed(4),
    clipLow: +(lo / n).toFixed(4),
    castHint: rb < -0.15 ? 'cool/blue' : rb > 0.6 ? 'warm/orange' : 'neutral-ish'
  }
}
const srgbish = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)

/** Per-channel gains -> the recipe's temp/tint (inverse of wbGains). */
export function gainsToTempTint(r: number, g: number, b: number): { temp: number; tint: number } {
  const temp = (Math.log2(r / b) / 1.8) * 100
  const tint = (-Math.log2(g / Math.sqrt(r * b)) / 0.5) * 100
  return { temp: Math.round(temp), tint: Math.round(tint) }
}

/** Algorithmic baseline: grey-world-ish WB biased warm for skin, exposure to a mid-grey median. */
export function autoRecipe(s: Stats): Recipe {
  const [r, g, b] = s.meanRGB
  // neutralise the trimmed mean, then keep a little warmth (boudoir target)
  const gr = g / r, gb = g / b
  const tt = gainsToTempTint(gr, 1, gb)
  const exp = Math.log2(0.18 / Math.pow(2, s.logMeanLin))
  return { exposure: +Math.max(-2, Math.min(2, exp * 0.7)).toFixed(2), temp: Math.max(-100, Math.min(100, tt.temp + 12)), tint: Math.max(-100, Math.min(100, tt.tint)), reason: 'auto: grey-world WB + 12 warm, exposure toward mid-grey' }
}

/** Match-look: copy the hero's creative look; solve exposure + WB per photo so its brightness/colour land on the hero's. */
export function matchRecipe(hero: Recipe, heroS: Stats, tgtS: Stats): Recipe {
  const useSkin = heroS.skinRGB && tgtS.skinRGB
  const hRGB = useSkin ? heroS.skinRGB! : heroS.meanRGB, tRGB = useSkin ? tgtS.skinRGB! : tgtS.meanRGB
  const [hr, hg, hb] = wbGains(hero.temp, hero.tint)
  // target gains so that gains_t * tRGB ∝ gains_h * hRGB
  const r = (hr * hRGB[0]) / tRGB[0], g = (hg * hRGB[1]) / tRGB[1], b = (hb * hRGB[2]) / tRGB[2]
  const tt = gainsToTempTint(r, g, b)
  const exposure = (hero.exposure ?? 0) + (heroS.logMeanLin - tgtS.logMeanLin) * 0.85 // partial: keep some of the scene's own brightness
  return { ...hero, exposure: +exposure.toFixed(2), temp: Math.max(-100, Math.min(100, tt.temp)), tint: Math.max(-100, Math.min(100, tt.tint)), reason: `matched to hero (${useSkin ? 'skin' : 'grey-world'} reference)` }
}
