// The full-resolution CPU pipeline (the shader's passes on the CPU) used by export. It runs in a worker thread
// (render-worker.ts) so a long export never stalls the API: loading the next photo stays quick meanwhile.
import sharp from 'sharp'
import { SIGMA_LARGE, SIGMA_SMALL, DB_EV, applyPixel, finishPixel, localMods, prepare, spotPixel, strokeSvgs, type Base, type Mods, type Recipe, type Sampler } from '@shared/grade'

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
export async function pipeline(read: (i: number, c: number) => number, w: number, h: number, rc: Recipe, base: Base, sixteen: boolean): Promise<Buffer> {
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
