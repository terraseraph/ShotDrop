// Edit mode's grade: the recipe (the bounded JSON a person or an AI produces, never pixels) and the CPU reference of
// the pipeline that renders it. Strictly per-pixel, so the renderer's WebGL2 shader (renderer/src/grade/gl.ts) is a
// 1:1 port: both consume `prepare()`'s output, and export renders full size with `render()` here.
//
// Order: linear in -> WB gains -> exposure (+ source baseline) -> highlight shoulder -> sRGB encode
//        -> tone LUT (base curve, tone sliders, recipe curve) -> HSL bands -> vibrance/saturation -> colour grade -> clamp
//
// No imports: the grade spike (scripts/grade-spike) runs this file directly under Node.

// ---------------------------------------------------------------- recipe

export type HslBand = 'red' | 'orange' | 'yellow' | 'green' | 'aqua' | 'blue' | 'purple' | 'magenta'
export const HSL_BANDS: HslBand[] = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta']
export const HSL_CENTERS: Record<HslBand, number> = { red: 0, orange: 30, yellow: 60, green: 120, aqua: 180, blue: 225, purple: 270, magenta: 315 }

export interface Wheel { hue: number; sat: number } // hue 0..360, sat 0..100

export interface Recipe {
  exposure?: number // EV, -4..4
  temp?: number // -100 (cool) .. 100 (warm), relative to as-shot
  tint?: number // -100 (green) .. 100 (magenta)
  contrast?: number // -100..100
  highlights?: number
  shadows?: number
  whites?: number
  blacks?: number
  vibrance?: number
  saturation?: number
  hsl?: Partial<Record<HslBand, { h?: number; s?: number; l?: number }>>
  grade?: { shadows?: Wheel; midtones?: Wheel; highlights?: Wheel; balance?: number }
  curve?: [number, number][] // 0..1 points in display space, applied after the sliders
  // Detail and effects (need neighbouring pixels: blur passes on the GPU, sharp's blur on export).
  sharpen?: number // 0..100, fine detail
  clarity?: number // -100..100, local (midtone) contrast; negative softens
  vignette?: Vignette
  // Local tools, positions normalised to the photo as shown (x 0 left .. 1 right, y 0 top .. 1 bottom).
  local?: Radial[]
  spots?: Spot[]
  reason?: string
}

/** Darkens (negative) or lightens (positive) the edges. midpoint/feather 0..100. */
export interface Vignette { amount: number; midpoint?: number; feather?: number }

/** A radial (elliptical by the frame's aspect: a circle in pixels) local adjustment. */
export interface Radial {
  x: number
  y: number
  /** Radius as a fraction of the photo's long edge, 0.01..1. */
  r: number
  /** Soft edge, 0 (hard) .. 100 (the whole radius fades). */
  feather?: number
  /** Adjust outside the circle instead (e.g. darken or blur the background around a subject). */
  invert?: boolean
  exposure?: number // EV, -3..3
  temp?: number // -100..100
  saturation?: number // -100..100
  clarity?: number // -100..100
  blur?: number // 0..100
  label?: string
}

/** Spot heal: replaces a small round area with a patch from a nearby source spot. */
export interface Spot { x: number; y: number; r: number; sx: number; sy: number }

export const MAX_LOCAL = 12
export const MAX_SPOTS = 24

/** Where a recipe came from, for the UI ("AI · claude-haiku-5-5"). */
export interface RecipeMeta { by: 'user' | 'auto' | 'ai' | 'match'; model?: string; at: number }

export const SLIDERS = ['exposure', 'temp', 'tint', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'vibrance', 'saturation'] as const
export type Slider = (typeof SLIDERS)[number]

const num = (v: unknown, lo: number, hi: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined

/** Clamp an untrusted recipe (model output, request body) into range; drops unknown fields and neutral values. */
export function sanitize(r: unknown): Recipe {
  const x = (r ?? {}) as Record<string, any>
  const out: Recipe = {}
  const set = <K extends keyof Recipe>(k: K, v: Recipe[K] | undefined): void => {
    if (v !== undefined && v !== 0) out[k] = v
  }
  set('exposure', num(x.exposure, -4, 4))
  for (const k of SLIDERS) if (k !== 'exposure') set(k, num(x[k], -100, 100))
  if (x.hsl && typeof x.hsl === 'object') {
    const hsl: Recipe['hsl'] = {}
    for (const b of HSL_BANDS) {
      const v = x.hsl[b]
      if (!v || typeof v !== 'object') continue
      const e = { h: num(v.h, -100, 100), s: num(v.s, -100, 100), l: num(v.l, -100, 100) }
      if (e.h || e.s || e.l) hsl[b] = Object.fromEntries(Object.entries(e).filter(([, n]) => n)) as { h?: number; s?: number; l?: number }
    }
    if (Object.keys(hsl).length) out.hsl = hsl
  }
  if (x.grade && typeof x.grade === 'object') {
    const w = (g: any): Wheel | undefined => {
      if (!g || typeof g !== 'object') return undefined
      const sat = num(g.sat, 0, 100) ?? 0
      return sat ? { hue: Math.round((((num(g.hue, -720, 720) ?? 0) % 360) + 360) % 360), sat } : undefined
    }
    const grade = { shadows: w(x.grade.shadows), midtones: w(x.grade.midtones), highlights: w(x.grade.highlights), balance: num(x.grade.balance, -100, 100) }
    const kept = Object.fromEntries(Object.entries(grade).filter(([, v]) => v !== undefined && v !== 0))
    if (Object.keys(kept).length) out.grade = kept
  }
  if (Array.isArray(x.curve)) {
    const pts = (x.curve as unknown[])
      .filter((p): p is [number, number] => Array.isArray(p) && p.length === 2)
      .map((p) => [num(p[0], 0, 1) ?? 0, num(p[1], 0, 1) ?? 0] as [number, number])
      .sort((a, b) => a[0] - b[0])
      .slice(0, 16)
    if (pts.length >= 2 && !pts.every(([a, b]) => Math.abs(a - b) < 1e-4)) out.curve = pts
  }
  set('sharpen', num(x.sharpen, 0, 100))
  set('clarity', num(x.clarity, -100, 100))
  if (x.vignette && typeof x.vignette === 'object') {
    const amount = num(x.vignette.amount, -100, 100)
    if (amount) out.vignette = { amount, midpoint: num(x.vignette.midpoint, 0, 100) ?? 50, feather: num(x.vignette.feather, 0, 100) ?? 50 }
  }
  if (Array.isArray(x.local)) {
    const local = (x.local as any[])
      .filter((l) => l && typeof l === 'object')
      .map((l): Radial => {
        const o: Radial = { x: num(l.x, 0, 1) ?? 0.5, y: num(l.y, 0, 1) ?? 0.5, r: num(l.r, 0.01, 1) ?? 0.2, feather: num(l.feather, 0, 100) ?? 50 }
        if (l.invert === true) o.invert = true
        const k = (key: 'exposure' | 'temp' | 'saturation' | 'clarity' | 'blur', lo: number, hi: number): void => {
          const v = num(l[key], lo, hi)
          if (v) o[key] = v
        }
        k('exposure', -3, 3)
        k('temp', -100, 100)
        k('saturation', -100, 100)
        k('clarity', -100, 100)
        k('blur', 0, 100)
        if (typeof l.label === 'string' && l.label.trim()) o.label = l.label.trim().slice(0, 60)
        return o
      })
      .slice(0, MAX_LOCAL)
    if (local.length) out.local = local
  }
  if (Array.isArray(x.spots)) {
    const spots = (x.spots as any[])
      .filter((p) => p && typeof p === 'object')
      .map((p): Spot => {
        const sp = { x: num(p.x, 0, 1) ?? 0.5, y: num(p.y, 0, 1) ?? 0.5, r: num(p.r, 0.003, 0.08) ?? 0.015 }
        const src = autoSource(sp)
        return { ...sp, sx: num(p.sx, 0, 1) ?? src.sx, sy: num(p.sy, 0, 1) ?? src.sy }
      })
      .slice(0, MAX_SPOTS)
    if (spots.length) out.spots = spots
  }
  if (typeof x.reason === 'string' && x.reason.trim()) out.reason = x.reason.trim().slice(0, 400)
  return out
}

/** A heal source next to the spot (about two radii away, toward the frame's centre so it stays inside the photo). */
export function autoSource(sp: { x: number; y: number; r: number }): { sx: number; sy: number } {
  const dx = sp.x < 0.5 ? 1 : -1
  return { sx: Math.min(1, Math.max(0, sp.x + dx * sp.r * 2.4)), sy: sp.y }
}

/** The look of a recipe without the per-photo corrections (exposure, white balance) or retouching. Presets store this. */
export function lookOf(r: Recipe): Recipe {
  const { exposure: _e, temp: _t, tint: _n, local: _l, spots: _s, reason: _r, ...look } = r
  return look
}

/** Apply a look on top of a photo's own corrections and retouching. */
export function withLook(current: Recipe, look: Recipe): Recipe {
  const keep: Recipe = { exposure: current.exposure, temp: current.temp, tint: current.tint, local: current.local, spots: current.spots }
  return sanitize({ ...lookOf(look), ...keep })
}

// ---------------------------------------------------------------- colour helpers

export const srgbToLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
export const linearToSrgb = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)
const lum = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
const smooth = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}

/** temp/tint -> per-channel linear gains, normalised to keep luminance. ±100 temp is about 3.5x red/blue. */
export function wbGains(temp = 0, tint = 0): [number, number, number] {
  const t = temp / 100, n = tint / 100
  const r = Math.pow(2, 0.9 * t), g = Math.pow(2, -0.5 * n), b = Math.pow(2, -0.9 * t)
  const k = 1 / lum(r, g, b)
  return [r * k, g * k, b * k]
}

/** Inverse of wbGains (ratios only). */
export function gainsToTempTint(r: number, g: number, b: number): { temp: number; tint: number } {
  return { temp: Math.round((Math.log2(r / b) / 1.8) * 100), tint: Math.round((-Math.log2(g / Math.sqrt(r * b)) / 0.5) * 100) }
}

/** Monotone cubic (Fritsch–Carlson) through `pts`, sampled into a LUT. */
export function curveLut(pts: [number, number][] | undefined, size = 1024): Float32Array {
  const lut = new Float32Array(size)
  if (!pts || pts.length < 2) {
    for (let i = 0; i < size; i++) lut[i] = i / (size - 1)
    return lut
  }
  const p = pts[0][0] > 0 ? [[0, pts[0][1]] as [number, number], ...pts] : pts.slice()
  if (p[p.length - 1][0] < 1) p.push([1, p[p.length - 1][1]])
  const n = p.length, d: number[] = [], m: number[] = new Array(n).fill(0)
  for (let i = 0; i < n - 1; i++) d.push((p[i + 1][1] - p[i][1]) / Math.max(1e-6, p[i + 1][0] - p[i][0]))
  m[0] = d[0]
  m[n - 1] = d[n - 2]
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = m[i + 1] = 0
      continue
    }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b
    if (s > 9) {
      const t = 3 / Math.sqrt(s)
      m[i] = t * a * d[i]
      m[i + 1] = t * b * d[i]
    }
  }
  let seg = 0
  for (let i = 0; i < size; i++) {
    const x = i / (size - 1)
    while (seg < n - 2 && x > p[seg + 1][0]) seg++
    const h = Math.max(1e-6, p[seg + 1][0] - p[seg][0]), t = clamp01((x - p[seg][0]) / h)
    const t2 = t * t, t3 = t2 * t
    lut[i] = clamp01((2 * t3 - 3 * t2 + 1) * p[seg][1] + (t3 - 2 * t2 + t) * h * m[seg] + (-2 * t3 + 3 * t2) * p[seg + 1][1] + (t3 - t2) * h * m[seg + 1])
  }
  return lut
}

/** Tone sliders on one display-space value. */
function tone(x: number, r: { contrast: number; highlights: number; shadows: number; whites: number; blacks: number }): number {
  const bk = r.blacks / 100, wh = r.whites / 100
  const lo = bk < 0 ? -bk * 0.08 : 0, hi = wh > 0 ? 1 - wh * 0.12 : 1
  x = (x - lo) / (hi - lo)
  const lift = bk > 0 ? bk * 0.06 : 0, roof = wh < 0 ? 1 + wh * 0.1 : 1
  x = lift + clamp01(x) * (roof - lift)
  const ws = Math.pow(1 - x, 3) * x * 4.7, wl = Math.pow(x, 3) * (1 - x) * 4.7
  x += (r.shadows / 100) * 0.35 * ws + (r.highlights / 100) * 0.35 * wl
  const c = r.contrast / 100, mid = 0.46
  if (c !== 0) {
    const s = x < mid ? mid * Math.pow(clamp01(x / mid), 1 + Math.abs(c)) : 1 - (1 - mid) * Math.pow(clamp01((1 - x) / (1 - mid)), 1 + Math.abs(c))
    x = c > 0 ? s : x + (x - s) * 0.8
  }
  return clamp01(x)
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2
  if (mx - mn < 1e-6) return [0, 0, l]
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn)
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h * 60, s, l]
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((((h % 360) + 360) % 360) / 360)
  if (s <= 0) return [l, l, l]
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q
  const f = (t: number): number => {
    t = ((t % 1) + 1) % 1
    return t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p
  }
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)]
}
const hueDist = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360
  return d > 180 ? 360 - d : d
}
/** A wheel as an RGB offset around grey (luminance-neutral), as the shader also gets it. */
export function wheelRgb(w: Wheel | undefined): [number, number, number] {
  if (!w || !w.sat) return [0, 0, 0]
  const [r, g, b] = hslToRgb(w.hue, 1, 0.5), l = lum(r, g, b), k = (w.sat / 100) * 0.3
  return [(r - l) * k, (g - l) * k, (b - l) * k]
}

// ---------------------------------------------------------------- pipeline

/** Source-dependent starting point under the recipe. A camera JPEG already has the maker's tone curve; a linear RAW
 *  decode gets a baseline exposure and a gentle default film curve, as Lightroom's defaults do. */
export interface Base { ev: number; curve?: [number, number][] }
export const BASE_JPEG: Base = { ev: 0 }
export const BASE_RAW: Base = { ev: 1.0, curve: [[0, 0], [0.1, 0.075], [0.3, 0.32], [0.55, 0.62], [0.8, 0.87], [1, 1]] }

export const TONE_LUT_SIZE = 4096

/** Everything the per-pixel stage needs, precomputed once per recipe. The shader gets exactly these as uniforms. */
export interface Prepared {
  gains: [number, number, number] // WB x exposure, linear
  toneLut: Float32Array // TONE_LUT_SIZE entries, display -> display
  bands: Float32Array // 8 x [centre, h, s, l]
  bandCount: number
  vib: number
  sat: number
  wheels: Float32Array // 3 x rgb: shadows, midtones, highlights
  balance: number
  /** Radials, LOCAL_STRIDE floats each: x, y, r, feather(0..1), invert(0/1), exposure(EV), temp, saturation, clarity, blur, 0, 0. */
  locals: Float32Array
  localCount: number
  /** Spots, 4 floats each: x, y, r, 0 and then sx, sy, 0, 0 (two vec4s per spot for the shader). */
  spots: Float32Array
  spotCount: number
  sharpen: number // 0..1
  clarity: number // -1..1
  vignette: [number, number, number] // amount -1..1, midpoint 0..1, feather 0..1
  /** Any blur-based step (sharpen, clarity, local clarity or blur): needs the detail passes. */
  detail: boolean
  /** CPU-only cache, filled on first applyPixel. */
  linLut?: Float32Array
}

export const LOCAL_STRIDE = 12

export function prepare(rc: Recipe, base: Base = BASE_JPEG): Prepared {
  const [gr, gg, gb] = wbGains(rc.temp, rc.tint)
  const ev = Math.pow(2, (rc.exposure ?? 0) + base.ev)
  const baseLut = curveLut(base.curve), BL = baseLut.length - 1
  const t = { contrast: rc.contrast ?? 0, highlights: rc.highlights ?? 0, shadows: rc.shadows ?? 0, whites: rc.whites ?? 0, blacks: rc.blacks ?? 0 }
  const lut = curveLut(rc.curve), L = lut.length - 1
  const toneLut = new Float32Array(TONE_LUT_SIZE)
  for (let i = 0; i < TONE_LUT_SIZE; i++) toneLut[i] = lut[Math.round(tone(baseLut[Math.round((i / (TONE_LUT_SIZE - 1)) * BL)], t) * L)]
  const bands = new Float32Array(32)
  let bandCount = 0
  for (const b of HSL_BANDS) {
    const v = rc.hsl?.[b]
    if (!v || !(v.h || v.s || v.l)) continue
    bands.set([HSL_CENTERS[b], v.h ?? 0, v.s ?? 0, v.l ?? 0], bandCount * 4)
    bandCount++
  }
  const wheels = new Float32Array([...wheelRgb(rc.grade?.shadows), ...wheelRgb(rc.grade?.midtones), ...wheelRgb(rc.grade?.highlights)])
  const locals = new Float32Array(MAX_LOCAL * LOCAL_STRIDE)
  const ls = rc.local ?? []
  ls.forEach((l, i) =>
    locals.set([l.x, l.y, l.r, (l.feather ?? 50) / 100, l.invert ? 1 : 0, l.exposure ?? 0, l.temp ?? 0, l.saturation ?? 0, l.clarity ?? 0, l.blur ?? 0, 0, 0], i * LOCAL_STRIDE)
  )
  const spots = new Float32Array(MAX_SPOTS * 8)
  const sp = rc.spots ?? []
  sp.forEach((p, i) => spots.set([p.x, p.y, p.r, 0, p.sx, p.sy, 0, 0], i * 8))
  const v = rc.vignette
  const detail = !!rc.sharpen || !!rc.clarity || ls.some((l) => l.clarity || l.blur)
  return {
    gains: [gr * ev, gg * ev, gb * ev],
    toneLut,
    bands,
    bandCount,
    vib: (rc.vibrance ?? 0) / 100,
    sat: 1 + (rc.saturation ?? 0) / 100,
    wheels,
    balance: ((rc.grade?.balance ?? 0) / 100) * 0.25,
    locals,
    localCount: ls.length,
    spots,
    spotCount: sp.length,
    sharpen: (rc.sharpen ?? 0) / 100,
    clarity: (rc.clarity ?? 0) / 100,
    vignette: v ? [v.amount / 100, (v.midpoint ?? 50) / 100, (v.feather ?? 50) / 100] : [0, 0.5, 0.5],
    detail
  }
}

// ---------------------------------------------------------------- local tools (CPU; the shader mirrors these)

/** Blur radii as fractions of the long edge, so preview (2048px) and export (full size) look alike. */
export const SIGMA_SMALL = 0.0004 // sharpen: ~0.8px at 2048, ~2.2px at 5600
export const SIGMA_LARGE = 0.008 // clarity and local blur: ~16px at 2048

/** 0..1 weight of radial `i` at pixel (px, py) of a w x h image. */
export function radialMask(p: Prepared, i: number, px: number, py: number, w: number, h: number): number {
  const L = p.locals, o = i * LOCAL_STRIDE
  const long = Math.max(w, h)
  const d = Math.hypot(px - L[o] * w, py - L[o + 1] * h) / (L[o + 2] * long)
  const f = L[o + 3]
  const m = f > 0 ? 1 - smooth(1 - f, 1, d) : d <= 1 ? 1 : 0
  return L[o + 4] ? 1 - m : m
}

/** Per-pixel modifiers from the radials: linear gain multipliers, a saturation factor, extra clarity, blur mix. */
export interface Mods { gain: [number, number, number]; sat: number; clarity: number; blur: number }
export function localMods(p: Prepared, px: number, py: number, w: number, h: number, m: Mods): Mods {
  m.gain[0] = m.gain[1] = m.gain[2] = 1
  m.sat = 1
  m.clarity = 0
  m.blur = 0
  const L = p.locals
  for (let i = 0; i < p.localCount; i++) {
    const k = radialMask(p, i, px, py, w, h)
    if (k <= 0) continue
    const o = i * LOCAL_STRIDE
    const e = Math.pow(2, L[o + 5] * k)
    const t = (L[o + 6] / 100) * k
    const wr = Math.pow(2, 0.9 * t), wb = Math.pow(2, -0.9 * t), n = 1 / lum(wr, 1, wb)
    m.gain[0] *= e * wr * n
    m.gain[1] *= e * n
    m.gain[2] *= e * wb * n
    m.sat *= 1 + (L[o + 7] / 100) * k
    m.clarity += (L[o + 8] / 100) * k
    m.blur += (L[o + 9] / 100) * k
  }
  m.blur = Math.min(1, m.blur)
  return m
}

/** Spot heal: where pixel (px, py) is inside a spot, the source pixel to read instead and how much (feathered edge). */
export function healSource(p: Prepared, px: number, py: number, w: number, h: number): { x: number; y: number; k: number } | null {
  const long = Math.max(w, h), S = p.spots
  for (let i = 0; i < p.spotCount; i++) {
    const o = i * 8, rr = S[o + 2] * long
    const d = Math.hypot(px - S[o] * w, py - S[o + 1] * h) / rr
    if (d >= 1) continue
    return { x: px + (S[o + 4] - S[o]) * w, y: py + (S[o + 5] - S[o + 1]) * h, k: 1 - smooth(0.6, 1, d) }
  }
  return null
}

/** Detail (sharpen, clarity, local blur) from the blurred copies, then the vignette. `bs`/`bl` may be null without detail. */
export function finishPixel(p: Prepared, nx: number, ny: number, d: Float32Array, bs: Float32Array | null, bl: Float32Array | null, m: Mods): void {
  let r = d[0], g = d[1], b = d[2]
  if (bs && bl) {
    const y = lum(r, g, b), mid = 1 - (2 * y - 1) * (2 * y - 1)
    const sa = p.sharpen * 1.5, cl = (p.clarity + m.clarity) * 0.8 * mid
    r += sa * (r - bs[0]) + cl * (r - bl[0])
    g += sa * (g - bs[1]) + cl * (g - bl[1])
    b += sa * (b - bs[2]) + cl * (b - bl[2])
    if (m.blur > 0) {
      r += (bl[0] - r) * m.blur
      g += (bl[1] - g) * m.blur
      b += (bl[2] - b) * m.blur
    }
  }
  const va = p.vignette[0]
  if (va) {
    // Elliptical with the frame, like Lightroom's: 0 at the centre, 1 at the corners' circle.
    const dx = (nx - 0.5) * 2, dy = (ny - 0.5) * 2
    const rr = Math.sqrt((dx * dx + dy * dy) / 2)
    const e = smooth(p.vignette[1], Math.min(1.4, p.vignette[1] + Math.max(0.05, p.vignette[2])), rr)
    if (va < 0) {
      const f = 1 + va * e
      r *= f
      g *= f
      b *= f
    } else {
      r += (1 - r) * va * e
      g += (1 - g) * va * e
      b += (1 - b) * va * e
    }
  }
  d[0] = clamp01(r)
  d[1] = clamp01(g)
  d[2] = clamp01(b)
}

/** Linear (after the shoulder, 0..1) -> toned display value, at 16-bit steps: linearToSrgb + the tone LUT in one lookup.
 *  Built lazily, only for full-size CPU work. The shader computes the same thing directly. */
const LIN_STEPS = 65535
function linToTone(p: Prepared): Float32Array {
  if (p.linLut) return p.linLut
  const lut = new Float32Array(LIN_STEPS + 1)
  for (let i = 0; i <= LIN_STEPS; i++) lut[i] = p.toneLut[Math.round(clamp01(linearToSrgb(i / LIN_STEPS)) * (TONE_LUT_SIZE - 1))]
  return (p.linLut = lut)
}
// soft shoulder above 0.8 so highlights roll off instead of clipping hard
const shoulder = (v: number): number => (v <= 0 ? 0 : v < 0.8 ? v : 0.8 + 0.2 * (1 - Math.exp(-(v - 0.8) / 0.2)))
const hsl = new Float64Array(3)
const rgb = new Float64Array(3)

/** One pixel, linear in, display-space out (0..1). Mirrored step for step by the fragment shader (renderer/src/grade/gl.ts). */
export function applyPixel(p: Prepared, r: number, g: number, b: number, out: Float32Array, o: number, m?: Mods): void {
  const L = linToTone(p)
  const gm = m?.gain, satMul = m?.sat ?? 1
  r = L[Math.round(shoulder(r * p.gains[0] * (gm ? gm[0] : 1)) * LIN_STEPS)]
  g = L[Math.round(shoulder(g * p.gains[1] * (gm ? gm[1] : 1)) * LIN_STEPS)]
  b = L[Math.round(shoulder(b * p.gains[2] * (gm ? gm[2] : 1)) * LIN_STEPS)]
  if (p.bandCount || p.vib || p.sat !== 1 || satMul !== 1) {
    rgbToHslInto(r, g, b, hsl)
    let h = hsl[0], s = hsl[1], l = hsl[2]
    let dh = 0, ds = 0, dl = 0
    for (let i = 0; i < p.bandCount; i++) {
      const w = Math.max(0, 1 - hueDist(h, p.bands[i * 4]) / 45)
      const ww = w * w * (3 - 2 * w)
      dh += p.bands[i * 4 + 1] * ww
      ds += p.bands[i * 4 + 2] * ww
      dl += p.bands[i * 4 + 3] * ww
    }
    h += dh * 0.3
    s *= 1 + ds / 100
    l = clamp01(l + (dl / 100) * 0.25 * Math.min(1, s * 2) * (1 - Math.abs(2 * l - 1)))
    const skin = Math.max(0, 1 - hueDist(h, 25) / 35)
    s *= 1 + p.vib * (1 - clamp01(s)) * (1 - 0.6 * skin)
    s = clamp01(s * p.sat * satMul)
    hslToRgbInto(h, s, l, rgb)
    r = rgb[0]
    g = rgb[1]
    b = rgb[2]
  }
  const y = lum(r, g, b) - p.balance
  const ms = 1 - smooth(0, 0.5, y), mh = smooth(0.5, 1, y), mm = 1 - ms - mh
  const w = p.wheels
  out[o] = clamp01(r + w[0] * ms + w[3] * mm + w[6] * mh)
  out[o + 1] = clamp01(g + w[1] * ms + w[4] * mm + w[7] * mh)
  out[o + 2] = clamp01(b + w[2] * ms + w[5] * mm + w[8] * mh)
}

function rgbToHslInto(r: number, g: number, b: number, o: Float64Array): void {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2
  if (mx - mn < 1e-6) {
    o[0] = 0
    o[1] = 0
    o[2] = l
    return
  }
  const d = mx - mn
  o[0] = (mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60
  o[1] = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn)
  o[2] = l
}
function hue2(p: number, q: number, t: number): number {
  t -= Math.floor(t)
  return t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p
}
function hslToRgbInto(h: number, s: number, l: number, o: Float64Array): void {
  if (s <= 0) {
    o[0] = o[1] = o[2] = l
    return
  }
  h = (((h % 360) + 360) % 360) / 360
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q
  o[0] = hue2(p, q, h + 1 / 3)
  o[1] = hue2(p, q, h)
  o[2] = hue2(p, q, h - 1 / 3)
}

/** Interleaved linear RGB floats -> display-space RGB floats 0..1. */
export function render(lin: Float32Array, rc: Recipe, base: Base = BASE_JPEG): Float32Array {
  const p = prepare(rc, base), out = new Float32Array(lin.length)
  for (let i = 0; i < lin.length; i += 3) applyPixel(p, lin[i], lin[i + 1], lin[i + 2], out, i)
  return out
}

// ---------------------------------------------------------------- analysis (auto grade, AI context, match look)

export interface GradeStats {
  lumPct: Record<'p1' | 'p5' | 'p25' | 'p50' | 'p75' | 'p95' | 'p99', number> // display-space luminance percentiles (as decoded, before the base)
  logMeanLin: number // log2 geometric mean of linear luminance (trimmed)
  meanRGB: [number, number, number] // trimmed linear mean (grey-world)
  clipHigh: number // share of pixels with a channel at the top
  castHint: 'cool/blue' | 'warm/orange' | 'neutral-ish'
}

export function analyse(lin: Float32Array): GradeStats {
  const n = lin.length / 3, L = new Float32Array(n)
  let sr = 0, sg = 0, sb = 0, sc = 0, lsum = 0, hi = 0
  for (let i = 0, j = 0; j < n; i += 3, j++) {
    const r = lin[i], g = lin[i + 1], b = lin[i + 2], y = lum(r, g, b)
    L[j] = y
    if (Math.max(r, g, b) > 0.97) hi++
    if (y > 0.002 && y < 0.8) {
      sr += r
      sg += g
      sb += b
      sc++
      lsum += Math.log2(y)
    }
  }
  L.sort()
  const pct = (q: number): number => +linearToSrgb(L[Math.min(n - 1, Math.floor(q * n))]).toFixed(3)
  const meanRGB: [number, number, number] = sc ? [sr / sc, sg / sc, sb / sc] : [0.18, 0.18, 0.18]
  const rb = Math.log2(meanRGB[0] / meanRGB[2])
  return {
    lumPct: { p1: pct(0.01), p5: pct(0.05), p25: pct(0.25), p50: pct(0.5), p75: pct(0.75), p95: pct(0.95), p99: pct(0.99) },
    logMeanLin: sc ? lsum / sc : Math.log2(0.18),
    meanRGB,
    clipHigh: +(hi / n).toFixed(4),
    castHint: rb < -0.15 ? 'cool/blue' : rb > 0.6 ? 'warm/orange' : 'neutral-ish'
  }
}

const clampR = (v: number, lo = -100, hi = 100): number => Math.max(lo, Math.min(hi, Math.round(v)))

/** Algorithmic baseline: grey-world WB biased a little warm, exposure toward mid-grey, soft contrast. */
export function autoRecipe(s: GradeStats, base: Base): Recipe {
  const [r, g, b] = s.meanRGB
  const tt = gainsToTempTint(g / r, 1, g / b)
  const exp = Math.log2(0.18 / Math.pow(2, s.logMeanLin)) * 0.7 - base.ev
  return sanitize({
    exposure: +Math.max(-2, Math.min(2, exp)).toFixed(2),
    // Only part of the grey-world correction: a full one turns coloured-light scenes grey, and grey-world over-reads tint.
    temp: clampR(tt.temp * 0.85 + 12),
    tint: clampR(tt.tint * 0.5, -40, 40),
    shadows: 15,
    highlights: s.clipHigh > 0.01 ? -30 : -10,
    reason: 'Auto: neutralised the colour cast, a touch warm; exposure toward mid-grey.'
  })
}

/** Match look: keep the hero's creative look, solve exposure + WB per photo so brightness and colour land on the hero's. */
export function matchRecipe(hero: Recipe, heroS: GradeStats, tgtS: GradeStats): Recipe {
  const [hr, hg, hb] = wbGains(hero.temp, hero.tint)
  const h = heroS.meanRGB, t = tgtS.meanRGB
  const tt = gainsToTempTint((hr * h[0]) / t[0], (hg * h[1]) / t[1], (hb * h[2]) / t[2])
  const exposure = (hero.exposure ?? 0) + (heroS.logMeanLin - tgtS.logMeanLin) * 0.85
  return sanitize({ ...hero, exposure: +exposure.toFixed(2), temp: clampR(tt.temp), tint: clampR(tt.tint), reason: hero.reason })
}
