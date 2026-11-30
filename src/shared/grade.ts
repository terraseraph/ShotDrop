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
  glow?: number // 0..100, bloom: bright areas bleed soft light (neon, dreamy)
  vignette?: Vignette
  /** Tonal focus: keep one tonal range (e.g. the highlights) and darken / desaturate everything else. */
  focus?: Focus
  // Local tools, positions normalised to the photo as shown (x 0 left .. 1 right, y 0 top .. 1 bottom).
  local?: Radial[]
  spots?: Spot[]
  strokes?: Stroke[]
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
  tint?: number // -100 (green) .. 100 (magenta)
  saturation?: number // -100..100
  clarity?: number // -100..100
  blur?: number // 0..100
  /** Colour wash: tints the area toward `hue` (0..360) by `colour` (0..100), keeping its brightness. */
  hue?: number
  colour?: number
  label?: string
  /** Hidden: kept in the recipe but not rendered or exported (the layer list's eye toggle). */
  off?: boolean
  /** Oval: stretch (the long axis is r * e, 1..8) and the long axis' angle in degrees (0 = horizontal, y down). */
  e?: number
  a?: number
}

/** Spot heal: replaces a small round area with a patch from a nearby source spot. */
/** Spot fix. 'heal' copies a nearby patch (sx, sy), colour-matched by `g`; 'fill' paints the area in from its own
 *  surroundings (best for flat areas: walls, sky, plain fabric). */
export interface Spot {
  x: number; y: number; r: number; sx: number; sy: number; mode?: 'heal' | 'fill'; g?: [number, number, number]; off?: boolean
  /** Oval: stretch (the long axis is r * e, 1..8) and the long axis' angle in degrees (0 = horizontal, y down). */
  e?: number; a?: number
}

/** A dodge (amount > 0, lighten) or burn (amount < 0, darken) brush stroke. Points normalised like Radial x/y. */
export interface Stroke { pts: [number, number][]; r: number; amount: number; soft?: number; off?: boolean }
export const MAX_STROKES = 40
/** Exposure at a full-strength dodge or burn, in EV. */
export const DB_EV = 1.2

export const MAX_LOCAL = 12
export const MAX_SPOTS = 24

/** Where a recipe came from, for the UI ("AI · claude-haiku-5-5"). */
export type FocusRange = 'shadows' | 'midtones' | 'highlights'
export interface Focus { range: FocusRange; darken: number; desat: number } // darken / desat 0..100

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
  set('glow', num(x.glow, 0, 100))
  if (x.focus && typeof x.focus === 'object' && ['shadows', 'midtones', 'highlights'].includes(x.focus.range)) {
    const darken = num(x.focus.darken, 0, 100) ?? 0, desat = num(x.focus.desat, 0, 100) ?? 0
    if (darken || desat) out.focus = { range: x.focus.range, darken, desat }
  }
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
        if (l.off === true) o.off = true
        const k = (key: 'exposure' | 'temp' | 'tint' | 'saturation' | 'clarity' | 'blur' | 'colour', lo: number, hi: number): void => {
          const v = num(l[key], lo, hi)
          if (v) o[key] = v
        }
        k('exposure', -3, 3)
        k('temp', -100, 100)
        k('tint', -100, 100)
        k('colour', 0, 100)
        if (o.colour) o.hue = Math.round((((num(l.hue, -720, 720) ?? 30) % 360) + 360) % 360)
        k('saturation', -100, 100)
        k('clarity', -100, 100)
        k('blur', 0, 100)
        if (typeof l.label === 'string' && l.label.trim()) o.label = l.label.trim().slice(0, 60)
        const st = num(l.e, 1, 8)
        if (st !== undefined && st > 1.02) {
          o.e = st
          const an = num(l.a, -180, 180)
          if (an) o.a = an
        }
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
        const o: Spot = { ...sp, sx: num(p.sx, 0, 1) ?? src.sx, sy: num(p.sy, 0, 1) ?? src.sy }
        if (p.mode === 'fill') o.mode = 'fill'
        if (p.off === true) o.off = true
        const e = num(p.e, 1, 8)
        if (e !== undefined && e > 1.02) {
          o.e = e
          const a = num(p.a, -180, 180)
          if (a) o.a = a
        }
        if (Array.isArray(p.g) && p.g.length === 3) o.g = [num(p.g[0], 0.4, 2.5) ?? 1, num(p.g[1], 0.4, 2.5) ?? 1, num(p.g[2], 0.4, 2.5) ?? 1]
        return o
      })
      .slice(0, MAX_SPOTS)
    if (spots.length) out.spots = spots
  }
  if (Array.isArray(x.strokes)) {
    const strokes = (x.strokes as any[])
      .filter((t) => t && typeof t === 'object' && Array.isArray(t.pts) && t.pts.length)
      .map((t): Stroke => ({
        pts: (t.pts as any[])
          .filter((q) => Array.isArray(q) && q.length === 2)
          .slice(0, 400)
          .map((q) => [num(q[0], 0, 1) ?? 0, num(q[1], 0, 1) ?? 0] as [number, number]),
        r: num(t.r, 0.003, 0.2) ?? 0.03,
        amount: num(t.amount, -100, 100) ?? 0,
        soft: num(t.soft, 0, 100) ?? 60,
        ...(t.off === true ? { off: true } : {})
      }))
      .filter((t) => t.pts.length && t.amount)
      .slice(0, MAX_STROKES)
    if (strokes.length) out.strokes = strokes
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
  const { exposure: _e, temp: _t, tint: _n, local: _l, spots: _s, strokes: _k, reason: _r, ...look } = r
  return look
}

/** A look at `k` (0..1) of its strength: every adjustment scaled toward neutral, curve points toward the diagonal. */
export function scaleLook(look: Recipe, k: number): Recipe {
  if (k >= 0.999) return look
  const n = (v: number | undefined): number | undefined => (v === undefined ? undefined : v * k)
  const out: Recipe = { ...look }
  for (const key of ['exposure', 'temp', 'tint', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'vibrance', 'saturation', 'sharpen', 'clarity', 'glow'] as const) out[key] = n(look[key])
  if (look.hsl) out.hsl = Object.fromEntries(Object.entries(look.hsl).map(([b, v]) => [b, { h: n(v?.h), s: n(v?.s), l: n(v?.l) }]))
  if (look.grade) {
    const w = (x: Wheel | undefined): Wheel | undefined => (x ? { hue: x.hue, sat: x.sat * k } : undefined)
    out.grade = { shadows: w(look.grade.shadows), midtones: w(look.grade.midtones), highlights: w(look.grade.highlights), balance: n(look.grade.balance) }
  }
  if (look.vignette) out.vignette = { ...look.vignette, amount: look.vignette.amount * k }
  if (look.focus) out.focus = { ...look.focus, darken: look.focus.darken * k, desat: look.focus.desat * k }
  if (look.curve) out.curve = look.curve.map(([x, y]) => [x, x + (y - x) * k] as [number, number])
  return out
}

/** Apply a look on top of a photo's own corrections and retouching. A look's temp/tint are a colour shift added to the
 *  photo's white balance (warmer, rosier...), never a replacement for it. `wb` is the photo's corrected white balance
 *  before any look (pass it so switching looks doesn't stack their shifts). */
export function withLook(current: Recipe, look: Recipe, wb: { temp?: number; tint?: number } = current): Recipe {
  const keep: Recipe = {
    exposure: current.exposure,
    temp: (wb.temp ?? 0) + (look.temp ?? 0),
    tint: (wb.tint ?? 0) + (look.tint ?? 0),
    local: current.local,
    spots: current.spots,
    strokes: current.strokes
  }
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
  /** Tonal focus: range kept (0 off, 2 shadows, 3 midtones, 4 highlights; the shader's show modes), darken 0..1, desat 0..1. */
  focus: [number, number, number]
  balance: number
  /** Radials, LOCAL_STRIDE floats each (4 vec4s): x, y, r, feather(0..1) | invert(0/1), exposure(EV), temp, saturation |
   *  clarity, blur, tint, stretch | colour wash r, g, b offsets (luminance-neutral, already scaled), angle (radians). */
  locals: Float32Array
  localCount: number
  /** Spots, SPOT_STRIDE floats each: x, y, r, mode (0 heal, 1 fill) | sx, sy, stretch, angle (radians) | gain r, g, b, 0 (three vec4s). */
  spots: Float32Array
  spotCount: number
  sharpen: number // 0..1
  clarity: number // -1..1
  vignette: [number, number, number] // amount -1..1, midpoint 0..1, feather 0..1
  /** Any blur-based step (sharpen, clarity, local clarity or blur): needs the detail passes. */
  detail: boolean
  glow: number // 0..1
  /** CPU-only cache, filled on first applyPixel. */
  linLut?: Float32Array
}

export const LOCAL_STRIDE = 16
export const SPOT_STRIDE = 12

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
  const ls = (rc.local ?? []).filter((l) => !l.off)
  ls.forEach((l, i) =>
    locals.set([l.x, l.y, l.r, (l.feather ?? 50) / 100, l.invert ? 1 : 0, l.exposure ?? 0, l.temp ?? 0, l.saturation ?? 0, l.clarity ?? 0, l.blur ?? 0, l.tint ?? 0, l.e ?? 1, ...washRgb(l.hue, l.colour), ((l.a ?? 0) * Math.PI) / 180], i * LOCAL_STRIDE)
  )
  const spots = new Float32Array(MAX_SPOTS * SPOT_STRIDE)
  const sp = (rc.spots ?? []).filter((x) => !x.off)
  sp.forEach((p, i) => spots.set([p.x, p.y, p.r, p.mode === 'fill' ? 1 : 0, p.sx, p.sy, p.e ?? 1, ((p.a ?? 0) * Math.PI) / 180, ...(p.g ?? [1, 1, 1]), 0], i * SPOT_STRIDE))
  const v = rc.vignette
  const detail = !!rc.sharpen || !!rc.clarity || !!rc.glow || ls.some((l) => l.clarity || l.blur)
  return {
    gains: [gr * ev, gg * ev, gb * ev],
    toneLut,
    bands,
    bandCount,
    vib: (rc.vibrance ?? 0) / 100,
    sat: 1 + (rc.saturation ?? 0) / 100,
    wheels,
    focus: rc.focus ? [{ shadows: 2, midtones: 3, highlights: 4 }[rc.focus.range], rc.focus.darken / 100, rc.focus.desat / 100] : [0, 0, 0],
    balance: ((rc.grade?.balance ?? 0) / 100) * 0.25,
    locals,
    localCount: ls.length,
    spots,
    spotCount: sp.length,
    sharpen: (rc.sharpen ?? 0) / 100,
    clarity: (rc.clarity ?? 0) / 100,
    vignette: v ? [v.amount / 100, (v.midpoint ?? 50) / 100, (v.feather ?? 50) / 100] : [0, 0.5, 0.5],
    detail,
    glow: (rc.glow ?? 0) / 100
  }
}

// ---------------------------------------------------------------- local tools (CPU; the shader mirrors these)

/** Blur radii as fractions of the long edge, so preview (2048px) and export (full size) look alike. */
export const SIGMA_SMALL = 0.0004 // sharpen: ~0.8px at 2048, ~2.2px at 5600
export const SIGMA_LARGE = 0.008 // clarity and local blur: ~16px at 2048

/** 0..1 weight of radial `i` at pixel (px, py) of a w x h image. */
export function radialMask(p: Prepared, i: number, px: number, py: number, w: number, h: number): number {
  const L = p.locals, o = i * LOCAL_STRIDE
  const long = Math.max(w, h), R = L[o + 2] * long
  // Oval: distance in the radial's own axes, the long one stretched by e.
  const e = Math.max(1, L[o + 11]), ca = Math.cos(L[o + 15]), sa = Math.sin(L[o + 15])
  const dx = px - L[o] * w, dy = py - L[o + 1] * h
  const d = Math.hypot((dx * ca + dy * sa) / (R * e), (-dx * sa + dy * ca) / R)
  const f = L[o + 3]
  const m = f > 0 ? 1 - smooth(1 - f, 1, d) : d <= 1 ? 1 : 0
  return L[o + 4] ? 1 - m : m
}

/** A radial's colour wash as a luminance-neutral RGB offset in display space. */
export function washRgb(hue: number | undefined, colour: number | undefined): [number, number, number] {
  if (!colour) return [0, 0, 0]
  const [r, g, b] = hslToRgb(hue ?? 30, 1, 0.5), l = lum(r, g, b), k = (colour / 100) * 0.35
  return [(r - l) * k, (g - l) * k, (b - l) * k]
}

/** Per-pixel modifiers from the radials: linear gain multipliers, a saturation factor, extra clarity, blur mix, colour wash. */
export interface Mods { gain: [number, number, number]; sat: number; clarity: number; blur: number; wash?: [number, number, number] }
export function localMods(p: Prepared, px: number, py: number, w: number, h: number, m: Mods): Mods {
  m.gain[0] = m.gain[1] = m.gain[2] = 1
  m.sat = 1
  m.clarity = 0
  m.blur = 0
  if (!m.wash) m.wash = [0, 0, 0]
  m.wash[0] = m.wash[1] = m.wash[2] = 0
  const L = p.locals
  for (let i = 0; i < p.localCount; i++) {
    const k = radialMask(p, i, px, py, w, h)
    if (k <= 0) continue
    const o = i * LOCAL_STRIDE
    const e = Math.pow(2, L[o + 5] * k)
    const t = (L[o + 6] / 100) * k
    const tn = (L[o + 10] / 100) * k
    const wr = Math.pow(2, 0.9 * t), wg = Math.pow(2, -0.5 * tn), wb = Math.pow(2, -0.9 * t), n = 1 / lum(wr, wg, wb)
    m.gain[0] *= e * wr * n
    m.gain[1] *= e * wg * n
    m.gain[2] *= e * wb * n
    m.sat *= 1 + (L[o + 7] / 100) * k
    m.clarity += (L[o + 8] / 100) * k
    m.blur += (L[o + 9] / 100) * k
    m.wash[0] += L[o + 12] * k
    m.wash[1] += L[o + 13] * k
    m.wash[2] += L[o + 14] * k
  }
  m.blur = Math.min(1, m.blur)
  return m
}

/** Reads linear RGB at image pixel (x, y) into out (the caller clamps to the image). */
export type Sampler = (x: number, y: number, out: Float32Array) => void

export const FILL_SAMPLES = 16
const ringTmp = new Float32Array(3)

/** Spot fix at pixel (px, py) given its current linear colour c (changed in place). Mirrored by the grade shader.
 *  heal: the source pixel, colour-matched; fill: Shepard interpolation from a ring just outside the spot. */
export function spotPixel(p: Prepared, px: number, py: number, w: number, h: number, sample: Sampler, c: Float32Array): void {
  const long = Math.max(w, h), S = p.spots
  for (let i = 0; i < p.spotCount; i++) {
    const o = i * SPOT_STRIDE, R = S[o + 2] * long, cx = S[o] * w, cy = S[o + 1] * h
    // Oval: distance in the spot's own axes, the long one stretched by e.
    const e = Math.max(1, S[o + 6]), ca = Math.cos(S[o + 7]), sa = Math.sin(S[o + 7])
    const dx = px - cx, dy = py - cy
    const d = Math.hypot((dx * ca + dy * sa) / (R * e), (-dx * sa + dy * ca) / R)
    if (d >= 1) continue
    let r = 0, g = 0, b = 0
    if (S[o + 3] > 0.5) {
      let ws = 0
      for (let k = 0; k < FILL_SAMPLES; k++) {
        const a = (k / FILL_SAMPLES) * Math.PI * 2, lu = Math.cos(a) * R * e * 1.15, lv = Math.sin(a) * R * 1.15
        const rx = cx + lu * ca - lv * sa, ry = cy + lu * sa + lv * ca
        const dd = (px - rx) * (px - rx) + (py - ry) * (py - ry) + 1e-3 * R * R
        const wt = 1 / dd
        sample(rx, ry, ringTmp)
        r += ringTmp[0] * wt
        g += ringTmp[1] * wt
        b += ringTmp[2] * wt
        ws += wt
      }
      r /= ws
      g /= ws
      b /= ws
    } else {
      sample(px + (S[o + 4] - S[o]) * w, py + (S[o + 5] - S[o + 1]) * h, ringTmp)
      r = ringTmp[0] * S[o + 8]
      g = ringTmp[1] * S[o + 9]
      b = ringTmp[2] * S[o + 10]
    }
    const k = 1 - smooth(S[o + 3] > 0.5 ? 0.75 : 0.6, 1, d)
    c[0] += (r - c[0]) * k
    c[1] += (g - c[1]) * k
    c[2] += (b - c[2]) * k
    return
  }
}

/**
 * Finds a heal source for a spot: around it, the patch whose surroundings best match the spot's own surroundings
 * (so wall heals from wall, not from hair beside it), preferring calm patches; then the colour gain that matches the
 * copied patch to where it lands. `sample` reads linear RGB at image pixels of a w x h image.
 */
export function planSpot(sp: { x: number; y: number; r: number; sx?: number; sy?: number; e?: number; a?: number }, w: number, h: number, sample: Sampler, keepSource = false): { sx: number; sy: number; g: [number, number, number] } {
  const long = Math.max(w, h), R = Math.max(1.5, sp.r * long), cx = sp.x * w, cy = sp.y * h
  const t = new Float32Array(3)
  // Points in the spot's own (oval) shape: (u, v) on the unit circle -> image pixels around (x, y).
  const E = Math.max(1, sp.e ?? 1), an = ((sp.a ?? 0) * Math.PI) / 180, ca = Math.cos(an), sa = Math.sin(an)
  const at = (x: number, y: number, u: number, v: number): [number, number] => [x + u * R * E * ca - v * R * sa, y + u * R * E * sa + v * R * ca]
  const RING = 24
  const ring = (x: number, y: number): Float32Array => {
    const v = new Float32Array(RING * 2 * 3)
    for (let j = 0; j < 2; j++)
      for (let k = 0; k < RING; k++) {
        const a = (k / RING) * Math.PI * 2, s = j ? 1.6 : 1.15
        const [qx, qy] = at(x, y, Math.cos(a) * s, Math.sin(a) * s)
        sample(Math.min(w - 1, Math.max(0, qx)), Math.min(h - 1, Math.max(0, qy)), t)
        v.set([Math.sqrt(t[0]), Math.sqrt(t[1]), Math.sqrt(t[2])], (j * RING + k) * 3)
      }
    return v
  }
  const busy = (x: number, y: number): number => {
    let s = 0, s2 = 0
    const n = 13
    for (let k = 0; k < n; k++) {
      const a = k * 2.399963, rr = 0.85 * Math.sqrt((k + 0.5) / n)
      const [qx, qy] = at(x, y, Math.cos(a) * rr, Math.sin(a) * rr)
      sample(qx, qy, t)
      const l = Math.sqrt(lum(t[0], t[1], t[2]))
      s += l
      s2 += l * l
    }
    return Math.sqrt(Math.max(0, s2 / n - (s / n) * (s / n)))
  }
  const target = ring(cx, cy)
  const side = at(cx, cy, 0, 2.4)
  let best = { x: sp.sx !== undefined ? sp.sx * w : side[0], y: sp.sy !== undefined ? sp.sy * h : side[1], cost: Infinity }
  if (!keepSource) {
    const m = R * E * 1.7
    // Candidates on growing ovals of the spot's own shape: an oval's source sits beside it, never overlapping.
    for (const dist of [2.2, 3, 4, 5.5])
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * Math.PI * 2, [x, y] = at(cx, cy, Math.cos(a) * dist, Math.sin(a) * dist)
        if (x < m || y < m || x > w - m || y > h - m) continue
        const c = ring(x, y)
        let e = 0
        for (let i = 0; i < c.length; i++) e += Math.abs(c[i] - target[i])
        const cost = e / c.length + busy(x, y) * 1.5 + dist * 0.004
        if (cost < best.cost) best = { x, y, cost }
      }
  }
  // Colour match: ratio of the inner rings' linear means (target / source).
  const mean = (x: number, y: number): [number, number, number] => {
    const acc = [0, 0, 0]
    for (let k = 0; k < RING; k++) {
      const a = (k / RING) * Math.PI * 2, [qx, qy] = at(x, y, Math.cos(a) * 1.15, Math.sin(a) * 1.15)
      sample(Math.min(w - 1, Math.max(0, qx)), Math.min(h - 1, Math.max(0, qy)), t)
      acc[0] += t[0]
      acc[1] += t[1]
      acc[2] += t[2]
    }
    return [acc[0] / RING, acc[1] / RING, acc[2] / RING]
  }
  const a = mean(cx, cy), b = mean(best.x, best.y)
  // Trust the colour match only as far as the surroundings matched (a spot on an edge has a mixed ring, and a big
  // correction there just paints a blob), and never by much.
  const trust = keepSource || !Number.isFinite(best.cost) ? 0.6 : Math.max(0, Math.min(1, 1 - best.cost * 8))
  const g = [0, 1, 2].map((i) => {
    const ratio = Math.min(1.33, Math.max(0.75, (a[i] + 1e-4) / (b[i] + 1e-4)))
    return 1 + (ratio - 1) * trust
  }) as [number, number, number]
  return { sx: Math.min(1, Math.max(0, best.x / w)), sy: Math.min(1, Math.max(0, best.y / h)), g }
}

/**
 * Snaps an approximate spot onto the blemish near it: within a window around (x, y), the small round area that differs
 * most from the ring around it (a difference-of-means blob detector, at a few sizes), resized to fit. Vision models give
 * positions to within a few percent; marks are often under one percent of the frame. Returns the spot unchanged when
 * nothing nearby stands out. Also says whether the spot's surroundings are busy (fill would smear: heal instead).
 */
/** (found: a mark stood out near the given position; AI spots without one are dropped.) */
export function snapSpot(sp: { x: number; y: number; r: number }, w: number, h: number, sample: Sampler, reach = 0.035): { x: number; y: number; r: number; busy: boolean; found: boolean } {
  const long = Math.max(w, h), t = new Float32Array(3)
  const R0 = Math.max(2, sp.r * long), win = Math.max(R0 * 3, reach * long)
  const cx = sp.x * w, cy = sp.y * h
  // A box-averaged luminance grid around the spot: averaging over cells removes sensor noise, which would otherwise
  // swamp a small mark (and make plain wall look "busy").
  const cell = Math.max(1, Math.round(R0 / 4))
  const half = win + R0 * 1.5 * 2.4
  const x0 = cx - half, y0 = cy - half, n = Math.ceil((2 * half) / cell)
  const map = new Float32Array(n * n)
  const stride = cell > 4 ? 2 : 1
  for (let gy = 0; gy < n; gy++)
    for (let gx = 0; gx < n; gx++) {
      let acc = 0, cnt = 0
      for (let yy = 0; yy < cell; yy += stride)
        for (let xx = 0; xx < cell; xx += stride) {
          const px = x0 + gx * cell + xx, py = y0 + gy * cell + yy
          sample(Math.min(w - 1, Math.max(0, px)), Math.min(h - 1, Math.max(0, py)), t)
          acc += Math.sqrt(lum(t[0], t[1], t[2]))
          cnt++
        }
      map[gy * n + gx] = acc / cnt
    }
  // disc mean and ring (1.5..2.2 r) mean / sd at grid position (gx, gy), radius r in cells
  const stats = (gx: number, gy: number, r: number): { disc: number; ring: number; sd: number } => {
    let ds = 0, dn = 0, rs = 0, rs2 = 0, rn = 0
    const R = Math.ceil(r * 2.2)
    for (let dy = -R; dy <= R; dy++)
      for (let dx = -R; dx <= R; dx++) {
        const x = gx + dx, y = gy + dy
        if (x < 0 || y < 0 || x >= n || y >= n) continue
        const d = Math.hypot(dx, dy), v = map[y * n + x]
        if (d <= r * 0.8) {
          ds += v
          dn++
        } else if (d >= r * 1.5 && d <= r * 2.2) {
          rs += v
          rs2 += v * v
          rn++
        }
      }
    const ring = rn ? rs / rn : 0
    return { disc: dn ? ds / dn : ring, ring, sd: rn ? Math.sqrt(Math.max(0, rs2 / rn - ring * ring)) : 1 }
  }
  const toGrid = (v: number, o: number): number => (v - o) / cell
  const gcx = toGrid(cx, x0), gcy = toGrid(cy, y0), gwin = win / cell
  let best = { gx: gcx, gy: gcy, r: R0 / cell, score: 0 }
  for (const k of [0.6, 1, 1.5]) {
    const r = Math.max(1, (R0 * k) / cell)
    for (let gy = Math.max(0, Math.floor(gcy - gwin)); gy <= Math.min(n - 1, Math.ceil(gcy + gwin)); gy++)
      for (let gx = Math.max(0, Math.floor(gcx - gwin)); gx <= Math.min(n - 1, Math.ceil(gcx + gwin)); gx++) {
        if ((gx - gcx) ** 2 + (gy - gcy) ** 2 > gwin * gwin) continue
        const px = x0 + (gx + 0.5) * cell, py = y0 + (gy + 0.5) * cell
        if (px < 0 || py < 0 || px >= w || py >= h) continue
        const st = stats(gx, gy, r)
        // How much the disc stands out from a calm ring: a mark on a wall scores high, an edge or hair does not.
        const score = Math.abs(st.disc - st.ring) / (0.008 + st.sd)
        if (score > best.score) best = { gx, gy, r, score }
      }
  }
  const found = best.score > 2
  const fin = stats(Math.round(found ? best.gx : gcx), Math.round(found ? best.gy : gcy), found ? best.r : R0 / cell)
  const px = found ? x0 + (best.gx + 0.5) * cell : cx, py = found ? y0 + (best.gy + 0.5) * cell : cy
  const rPx = found ? best.r * cell * 1.4 : R0
  return { x: px / w, y: py / h, r: Math.min(0.08, Math.max(0.003, rPx / long)), busy: fin.sd > 0.03, found }
}

/** Dodge (white = lighten) and burn (white = darken) masks as two SVGs of the same strokes, sized W x H pixels. The
 *  renderer rasterises them in the browser, export with librsvg: one definition, so preview and export agree. */
export function strokeSvgs(strokes: Stroke[] | undefined, W: number, H: number): { dodge: string; burn: string } {
  const long = Math.max(W, H)
  const svg = (sign: 1 | -1): string => {
    let body = ''
    let n = 0
    for (const s of strokes ?? []) {
      if (s.off || Math.sign(s.amount) !== sign) continue
      const pts = s.pts.length === 1 ? [s.pts[0], s.pts[0]] : s.pts
      const width = Math.max(1, 2 * s.r * long)
      const blur = Math.max(0.01, s.r * long * ((s.soft ?? 60) / 100) * 0.6)
      body += `<filter id="f${n}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${blur.toFixed(2)}"/></filter>`
      body += `<polyline filter="url(#f${n})" fill="none" stroke="#fff" stroke-opacity="${(Math.abs(s.amount) / 100).toFixed(3)}" stroke-width="${width.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round" points="${pts.map(([x, y]) => `${(x * W).toFixed(1)},${(y * H).toFixed(1)}`).join(' ')}"/>`
      n++
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#000"/>${body}</svg>`
  }
  return { dodge: svg(1), burn: svg(-1) }
}

/** Detail (sharpen, clarity, local blur, glow) from the blurred copies, then the vignette. `bs`/`bl` may be null without detail. */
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
    if (p.glow > 0) {
      // Bloom: screen the large blur back in, weighted to its bright parts, so highlights bleed soft light.
      const k = p.glow * smooth(0.45, 0.95, lum(bl[0], bl[1], bl[2])) * 0.9
      r = 1 - (1 - r) * (1 - clamp01(bl[0]) * k)
      g = 1 - (1 - g) * (1 - clamp01(bl[1]) * k)
      b = 1 - (1 - b) * (1 - clamp01(bl[2]) * k)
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
    h += dh * 0.5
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
  const w = p.wheels, wa = m?.wash
  r = clamp01(r + w[0] * ms + w[3] * mm + w[6] * mh)
  g = clamp01(g + w[1] * ms + w[4] * mm + w[7] * mh)
  b = clamp01(b + w[2] * ms + w[5] * mm + w[8] * mh)
  const fm = p.focus[0]
  if (fm) {
    // Tonal focus: outside the kept range, toward grey (desat) and darker (darken); 100/100 = the eye preview.
    const fw = fm === 2 ? ms : fm === 3 ? mm : mh, l = lum(r, g, b), d = p.focus[2], k = 1 - 0.78 * p.focus[1]
    const tr = (r + (l - r) * d) * k, tg = (g + (l - g) * d) * k, tb = (b + (l - b) * d) * k
    r = tr + (r - tr) * fw
    g = tg + (g - tg) * fw
    b = tb + (b - tb) * fw
  }
  out[o] = clamp01(r + (wa ? wa[0] : 0))
  out[o + 1] = clamp01(g + (wa ? wa[1] : 0))
  out[o + 2] = clamp01(b + (wa ? wa[2] : 0))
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

/** A recipe in plain words, one line per change (the info panel, and the note written into exported files). */
export function summarize(rc: Recipe): string[] {
  const out: string[] = []
  const sg = (v: number, d = 0): string => `${v > 0 ? '+' : ''}${v.toFixed(d)}`
  const names: [keyof Recipe, string][] = [
    ['temp', 'Temp'], ['tint', 'Tint'], ['contrast', 'Contrast'], ['highlights', 'Highlights'], ['shadows', 'Shadows'], ['whites', 'Whites'],
    ['blacks', 'Blacks'], ['vibrance', 'Vibrance'], ['saturation', 'Saturation'], ['sharpen', 'Sharpen'], ['clarity', 'Clarity'], ['glow', 'Glow']
  ]
  if (rc.exposure) out.push(`Exposure ${sg(rc.exposure, 2)} EV`)
  for (const [k, n] of names) {
    const v = rc[k] as number | undefined
    if (v) out.push(`${n} ${sg(v)}`)
  }
  const bands = HSL_BANDS.filter((b) => { const v = rc.hsl?.[b]; return v && (v.h || v.s || v.l) })
  if (bands.length) out.push(`Colour mixer: ${bands.join(', ')}`)
  const wheels = (['shadows', 'midtones', 'highlights'] as const).filter((w) => rc.grade?.[w]?.sat)
  if (wheels.length) out.push(`Colour grade: ${wheels.join(', ')}`)
  if (rc.curve) out.push('Tone curve')
  if (rc.vignette?.amount) out.push(`Vignette ${sg(rc.vignette.amount)}`)
  if (rc.focus) out.push(`Tonal focus: ${rc.focus.range} (darken ${Math.round(rc.focus.darken)}, desaturate ${Math.round(rc.focus.desat)})`)
  const n = (k: number, one: string, many: string): void => { if (k) out.push(`${k} ${k === 1 ? one : many}`) }
  n(rc.local?.length ?? 0, 'radial adjustment', 'radial adjustments')
  n(rc.spots?.length ?? 0, 'spot fix', 'spot fixes')
  n(rc.strokes?.length ?? 0, 'dodge & burn stroke', 'dodge & burn strokes')
  return out
}

/**
 * White balance picker: the Temp / Tint that make a patch of linear camera RGB neutral (what the photographer says is
 * white or grey). Null when the patch can't be trusted: too dark to read, or a channel clipped (a blown white reads
 * as neutral whatever the light was).
 */
export function neutralFrom(rgb: [number, number, number]): { temp: number; tint: number } | null {
  const [r, g, b] = rgb
  if (Math.max(r, g, b) >= 0.97) return null
  if (lum(r, g, b) < 0.004 || Math.min(r, g, b) <= 0) return null
  const t = gainsToTempTint(g / r, 1, g / b)
  return { temp: Math.max(-100, Math.min(100, t.temp)), tint: Math.max(-100, Math.min(100, t.tint)) }
}

/** The colour part of a recipe: what a 3D LUT can carry (no local tools, no neighbourhood effects). */
export function colourOnly(rc: Recipe): Recipe {
  const { local: _l, spots: _s, strokes: _k, vignette: _v, sharpen: _sh, clarity: _c, glow: _g, reason: _r, ...rest } = rc
  return rest
}

/**
 * A 3D LUT (.cube) of a recipe's colour: display-space input (sRGB / Rec.709 footage, JPEGs) to the graded output,
 * through the same per-pixel pipeline as photos (white balance, exposure, tone, curve, mixer, grade, Tonal focus).
 * Vignette, sharpening, clarity, glow and local tools need neighbouring pixels, so a LUT can't hold them.
 */
export function cubeLut(rc: Recipe, size = 33, title = 'ShotDrop look'): string {
  const p = prepare(colourOnly(rc), BASE_JPEG)
  const n = Math.max(2, Math.min(65, Math.round(size)))
  const out = new Float32Array(3)
  const lin = new Float32Array(n).map((_, i) => srgbToLinear(i / (n - 1)))
  const lines = [`TITLE "${title.replace(/"/g, "'").slice(0, 60)}"`, `# Made with ShotDrop`, `LUT_3D_SIZE ${n}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1']
  // Red changes fastest, then green, then blue (the .cube convention).
  for (let b = 0; b < n; b++)
    for (let g = 0; g < n; g++)
      for (let r = 0; r < n; r++) {
        applyPixel(p, lin[r], lin[g], lin[b], out, 0)
        lines.push(`${out[0].toFixed(6)} ${out[1].toFixed(6)} ${out[2].toFixed(6)}`)
      }
  return lines.join('\n') + '\n'
}
