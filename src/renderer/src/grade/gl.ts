// WebGL2 port of src/shared/grade.ts: the same Prepared values go in as uniforms and a tone LUT texture, so the live
// preview matches the CPU export. Keep the two in step.
//
// Passes: grade (spot heal, radials, the per-pixel pipeline) -> D (RGBA8, image size)
//         [detail only] D -> small blur Bs (full size); D -> quarter size -> large blur Bl
//         final: detail (sharpen, clarity, local blur) + vignette -> canvas
import { DB_EV, FILL_SAMPLES, LOCAL_STRIDE, MAX_LOCAL, MAX_SPOTS, SIGMA_LARGE, SIGMA_SMALL, SPOT_STRIDE, TONE_LUT_SIZE, strokeSvgs, type Prepared, type Sampler, type Stroke } from '@shared/grade'

// Source image rows are top-first; flip once when reading it so every framebuffer after is upright GL-style.
const VERT_FLIP = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5); gl_Position = vec4(aPos, 0.0, 1.0); }`
const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`

const L4 = (MAX_LOCAL * LOCAL_STRIDE) / 4

const COMMON = `
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
uniform vec2 uSize;
uniform vec4 uLocals[${L4}];
uniform int uLocalCount;
// Weight of radial i at image-space pixel p (y down), as radialMask() in grade.ts.
float radial(int i, vec2 p) {
  vec4 a = uLocals[i * 4], b = uLocals[i * 4 + 1];
  // oval: stretch in uLocals[i*4+2].w, angle in uLocals[i*4+3].w (radialMask in grade.ts)
  float R = a.z * max(uSize.x, uSize.y), e = max(uLocals[i * 4 + 2].w, 1.0), an = uLocals[i * 4 + 3].w;
  float ca = cos(an), sa = sin(an);
  vec2 dv = p - a.xy * uSize;
  float d = length(vec2((dv.x * ca + dv.y * sa) / (R * e), (-dv.x * sa + dv.y * ca) / R));
  float m = a.w > 0.0 ? 1.0 - smoothstep(1.0 - a.w, 1.0, d) : (d <= 1.0 ? 1.0 : 0.0);
  return b.x > 0.5 ? 1.0 - m : m;
}`

const FRAG_GRADE = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uImg;
uniform highp sampler2D uTone;
uniform vec3 uGains;
uniform vec4 uBands[8];
uniform int uBandCount;
uniform float uVib;
uniform float uSat;
uniform vec3 uWheels[3];
uniform float uBal;
// "Show what this affects" (preview only): x = 0 off, 1 hue band (y = its centre), 2/3/4 shadows/midtones/highlights
// (colour grade ranges), 5 whites, 6 blacks; 7+ are shown by the final pass (vignette, sharpen, clarity, glow).
// The pixels it touches keep their colour, the rest goes dark grey.
uniform vec4 uShow;
float showW = 0.0;
// Tonal focus (applyPixel in grade.ts): x = range kept (2/3/4 as uShow), y darken 0..1, z desat 0..1
uniform vec3 uFocus;
uniform vec4 uSpots[${(MAX_SPOTS * SPOT_STRIDE) / 4}];
uniform int uSpotCount;
uniform sampler2D uDB; // dodge (r) and burn (g) masks
uniform int uDBOn;
${COMMON}

float toSrgb(float v) { return v <= 0.0031308 ? v * 12.92 : 1.055 * pow(v, 1.0 / 2.4) - 0.055; }
float sh(float v) { return v < 0.8 ? v : 0.8 + 0.2 * (1.0 - exp(-(v - 0.8) / 0.2)); }
float T(float x) { return texelFetch(uTone, ivec2(int(floor(clamp(x, 0.0, 1.0) * ${TONE_LUT_SIZE - 1}.0 + 0.5)), 0), 0).r; }
float hueDist(float a, float b) { float d = mod(abs(a - b), 360.0); return d > 180.0 ? 360.0 - d : d; }

vec3 rgbToHsl(vec3 c) {
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b)), l = (mx + mn) * 0.5;
  if (mx - mn < 1e-6) return vec3(0.0, 0.0, l);
  float d = mx - mn, s = l > 0.5 ? d / (2.0 - mx - mn) : d / (mx + mn), h;
  if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
  else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
  else h = (c.r - c.g) / d + 4.0;
  return vec3(h * 60.0, s, l);
}
float hue2(float p, float q, float t) {
  t = fract(t);
  return t < 1.0 / 6.0 ? p + (q - p) * 6.0 * t : t < 0.5 ? q : t < 2.0 / 3.0 ? p + (q - p) * (2.0 / 3.0 - t) * 6.0 : p;
}
vec3 hslToRgb(float h, float s, float l) {
  h = mod(mod(h, 360.0) + 360.0, 360.0) / 360.0;
  if (s <= 0.0) return vec3(l);
  float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s, p = 2.0 * l - q;
  return vec3(hue2(p, q, h + 1.0 / 3.0), hue2(p, q, h), hue2(p, q, h - 1.0 / 3.0));
}

vec3 grade(vec3 c, vec3 gm, float satMul) {
  c *= uGains * gm;
  c = vec3(T(toSrgb(sh(max(c.r, 0.0)))), T(toSrgb(sh(max(c.g, 0.0)))), T(toSrgb(sh(max(c.b, 0.0)))));
  if (uBandCount > 0 || uVib != 0.0 || uSat != 1.0 || satMul != 1.0) {
    vec3 hsl = rgbToHsl(c);
    float h = hsl.x, s = hsl.y, l = hsl.z, dh = 0.0, ds = 0.0, dl = 0.0;
    if (uShow.x == 1.0) {
      float w0 = max(0.0, 1.0 - hueDist(h, uShow.y) / 45.0);
      showW = w0 * w0 * (3.0 - 2.0 * w0) * min(1.0, s * 2.0);
    }
    for (int i = 0; i < 8; i++) {
      if (i >= uBandCount) break;
      float w = max(0.0, 1.0 - hueDist(h, uBands[i].x) / 45.0);
      float ww = w * w * (3.0 - 2.0 * w);
      dh += uBands[i].y * ww; ds += uBands[i].z * ww; dl += uBands[i].w * ww;
    }
    h += dh * 0.5;
    s *= 1.0 + ds / 100.0;
    l = clamp(l + (dl / 100.0) * 0.25 * min(1.0, s * 2.0) * (1.0 - abs(2.0 * l - 1.0)), 0.0, 1.0);
    float skin = max(0.0, 1.0 - hueDist(h, 25.0) / 35.0);
    s *= 1.0 + uVib * (1.0 - clamp(s, 0.0, 1.0)) * (1.0 - 0.6 * skin);
    s = clamp(s * uSat * satMul, 0.0, 1.0);
    c = hslToRgb(h, s, l);
  }
  float y = lum(c) - uBal;
  float ms = 1.0 - smoothstep(0.0, 0.5, y), mh = smoothstep(0.5, 1.0, y), mm = 1.0 - ms - mh;
  if (uShow.x == 2.0) showW = ms;
  else if (uShow.x == 3.0) showW = mm;
  else if (uShow.x == 4.0) showW = mh;
  else if (uShow.x == 5.0) showW = smoothstep(0.6, 0.95, y + uBal);
  else if (uShow.x == 6.0) showW = 1.0 - smoothstep(0.05, 0.4, y + uBal);
  vec3 g = clamp(c + uWheels[0] * ms + uWheels[1] * mm + uWheels[2] * mh, 0.0, 1.0);
  if (uFocus.x > 0.0) {
    float fw = uFocus.x == 2.0 ? ms : uFocus.x == 3.0 ? mm : mh;
    vec3 t = mix(g, vec3(lum(g)), uFocus.z) * (1.0 - 0.78 * uFocus.y);
    g = mix(t, g, fw);
  }
  return g;
}

void main() {
  vec2 p = vUv * uSize; // image pixels, y down
  vec3 c = texture(uImg, vUv).rgb;
  // spot fixes (spotPixel in grade.ts): first spot that covers this pixel
  float longE = max(uSize.x, uSize.y);
  for (int i = 0; i < ${MAX_SPOTS}; i++) {
    if (i >= uSpotCount) break;
    vec4 a = uSpots[i * 3], b = uSpots[i * 3 + 1], g = uSpots[i * 3 + 2];
    vec2 cen = a.xy * uSize;
    float R = a.z * longE;
    // oval: distance in the spot's own axes, the long one stretched by b.z (angle b.w)
    float e = max(b.z, 1.0), ca = cos(b.w), sa = sin(b.w);
    vec2 dl = p - cen;
    float d = length(vec2((dl.x * ca + dl.y * sa) / (R * e), (-dl.x * sa + dl.y * ca) / R));
    if (d >= 1.0) continue;
    vec3 src;
    if (a.w > 0.5) {
      // fill: Shepard interpolation from a ring just outside the spot
      vec3 acc = vec3(0.0);
      float ws = 0.0;
      for (int k = 0; k < ${FILL_SAMPLES}; k++) {
        float ang = float(k) / ${FILL_SAMPLES}.0 * 6.28318530718;
        vec2 lu = vec2(cos(ang) * R * e, sin(ang) * R) * 1.15;
        vec2 rp = cen + vec2(lu.x * ca - lu.y * sa, lu.x * sa + lu.y * ca);
        vec2 dv = p - rp;
        float wt = 1.0 / (dot(dv, dv) + 1e-3 * R * R);
        acc += texture(uImg, rp / uSize).rgb * wt;
        ws += wt;
      }
      src = acc / ws;
    } else {
      src = texture(uImg, vUv + (b.xy - a.xy)).rgb * g.rgb;
    }
    c = mix(c, src, 1.0 - smoothstep(a.w > 0.5 ? 0.75 : 0.6, 1.0, d));
    break;
  }
  // radials (localMods in grade.ts): exposure, temperature, saturation
  vec3 gm = vec3(1.0);
  vec3 wash = vec3(0.0);
  float satMul = 1.0;
  for (int i = 0; i < ${MAX_LOCAL}; i++) {
    if (i >= uLocalCount) break;
    float k = radial(i, p);
    if (k <= 0.0) continue;
    vec4 b = uLocals[i * 4 + 1], e = uLocals[i * 4 + 2], cw = uLocals[i * 4 + 3];
    float ex = exp2(b.y * k), t = (b.z / 100.0) * k, tn = (e.z / 100.0) * k;
    vec3 w = vec3(exp2(0.9 * t), exp2(-0.5 * tn), exp2(-0.9 * t));
    gm *= ex * w / lum(w);
    satMul *= 1.0 + (b.w / 100.0) * k;
    wash += cw.rgb * k;
  }
  // dodge & burn
  if (uDBOn == 1) {
    vec2 db = texture(uDB, vUv).rg;
    gm *= exp2(${DB_EV.toFixed(2)} * (db.r - db.g));
  }
  vec3 o = clamp(grade(c, gm, satMul) + wash, 0.0, 1.0);
  if (uShow.x > 0.0 && uShow.x < 7.0) o = mix(vec3(lum(o) * 0.22), o, clamp(showW, 0.0, 1.0));
  outColor = vec4(o, 1.0);
}`

const FRAG_BLUR = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec2 uStep;
uniform float uSigma;
void main() {
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  float reach = ceil(uSigma * 3.0);
  for (int i = -16; i <= 16; i++) {
    float f = float(i);
    if (abs(f) > reach) continue;
    float w = exp(-f * f / (2.0 * uSigma * uSigma));
    acc += texture(uSrc, vUv + uStep * f).rgb * w;
    wsum += w;
  }
  outColor = vec4(acc / wsum, 1.0);
}`

const FRAG_COPY = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
void main() { outColor = texture(uSrc, vUv); }`

const FRAG_FINAL = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uD;
uniform sampler2D uBs;
uniform sampler2D uBl;
uniform int uDetail;
uniform float uSharpen;
uniform float uClarity;
uniform float uGlow;
uniform vec3 uVig;
uniform vec4 uShow; // 7 vignette, 8 sharpen, 9 clarity, 10 glow (see FRAG_GRADE)
${COMMON}
void main() {
  vec3 c = texture(uD, vUv).rgb;
  vec2 img = vec2(vUv.x, 1.0 - vUv.y); // image coordinates, y down
  float showW = 0.0;
  if (uDetail == 1) {
    vec3 bs = texture(uBs, vUv).rgb, bl = texture(uBl, vUv).rgb;
    float y0 = lum(c), mid0 = 1.0 - (2.0 * y0 - 1.0) * (2.0 * y0 - 1.0);
    if (uShow.x == 8.0) showW = clamp(length(c - bs) * 14.0, 0.0, 1.0);
    else if (uShow.x == 9.0) showW = clamp(length(c - bl) * 5.0 * mid0, 0.0, 1.0);
    else if (uShow.x == 10.0) showW = smoothstep(0.45, 0.95, lum(bl));
    float cl = uClarity, blur = 0.0;
    for (int i = 0; i < ${MAX_LOCAL}; i++) {
      if (i >= uLocalCount) break;
      float k = radial(i, img * uSize);
      vec4 e = uLocals[i * 4 + 2];
      cl += (e.x / 100.0) * k;
      blur += (e.y / 100.0) * k;
    }
    float y = lum(c), mid = 1.0 - (2.0 * y - 1.0) * (2.0 * y - 1.0);
    c += uSharpen * 1.5 * (c - bs) + cl * 0.8 * mid * (c - bl);
    c = mix(c, bl, min(1.0, blur));
    if (uGlow > 0.0) {
      float k = uGlow * smoothstep(0.45, 0.95, lum(bl)) * 0.9;
      c = 1.0 - (1.0 - c) * (1.0 - clamp(bl, 0.0, 1.0) * k);
    }
  }
  if (uVig.x != 0.0 || uShow.x == 7.0) {
    vec2 d = (img - 0.5) * 2.0;
    float rr = sqrt(dot(d, d) / 2.0);
    float e = smoothstep(uVig.y, min(1.4, uVig.y + max(0.05, uVig.z)), rr);
    if (uShow.x == 7.0) showW = e;
    if (uVig.x != 0.0) c = uVig.x < 0.0 ? c * (1.0 + uVig.x * e) : c + (1.0 - c) * uVig.x * e;
  }
  c = clamp(c, 0.0, 1.0);
  if (uShow.x >= 7.0) c = mix(vec3(lum(c) * 0.22), c, showW);
  outColor = vec4(c, 1.0);
}`

/** Half-float bits for a 0..1+ value (no NaN/inf handling needed for image data). */
const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)
function toHalf(v: number): number {
  f32[0] = v
  const x = u32[0], sign = (x >>> 16) & 0x8000
  const e = ((x >>> 23) & 0xff) - 127 + 15
  const m = x & 0x7fffff
  if (e <= 0) return sign | (e < -10 ? 0 : (m | 0x800000) >> (1 - e + 13))
  if (e >= 31) return sign | 0x7c00
  return sign | (e << 10) | (m >> 13)
}

export interface Working { width: number; height: number; raw: boolean; half: Uint16Array }

/** Parses the server's working image ('SDW1' + w, h, source + u16 linear RGB) into half floats for the GPU. */
export function parseWorking(buf: ArrayBuffer): Working {
  const dv = new DataView(buf)
  if (String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)) !== 'SDW1') throw new Error('Bad working image')
  const width = dv.getUint32(4, true), height = dv.getUint32(8, true), raw = dv.getUint32(12, true) === 1
  const src = new Uint16Array(buf, 16, width * height * 3)
  const lut = new Uint16Array(65536)
  for (let i = 0; i < 65536; i++) lut[i] = toHalf(i / 65535)
  const half = new Uint16Array(src.length)
  for (let i = 0; i < src.length; i++) half[i] = lut[src[i]]
  return { width, height, raw, half }
}

/** A smaller copy (nearest sample), for the looks gallery's thumbnails. */
export function shrinkWorking(w: Working, edge: number): Working {
  const k = Math.max(1, Math.max(w.width, w.height) / edge)
  const width = Math.max(1, Math.round(w.width / k)), height = Math.max(1, Math.round(w.height / k))
  const half = new Uint16Array(width * height * 3)
  for (let y = 0; y < height; y++) {
    const sy = Math.min(w.height - 1, Math.floor((y + 0.5) * k))
    for (let x = 0; x < width; x++) {
      const sx = Math.min(w.width - 1, Math.floor((x + 0.5) * k)), si = (sy * w.width + sx) * 3, di = (y * width + x) * 3
      half[di] = w.half[si]
      half[di + 1] = w.half[si + 1]
      half[di + 2] = w.half[si + 2]
    }
  }
  return { width, height, raw: w.raw, half }
}

interface Target { tex: WebGLTexture; fb: WebGLFramebuffer; w: number; h: number }

export class GradeGL {
  private gl: WebGL2RenderingContext
  private progs: Record<'grade' | 'blur' | 'copy' | 'final', WebGLProgram>
  private u = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>()
  private img: WebGLTexture
  private tone: WebGLTexture
  private db: WebGLTexture
  private dbOn = false
  private targets: Record<'d' | 'bsTmp' | 'bs' | 'q' | 'blTmp' | 'bl', Target> | null = null
  private size = { w: 0, h: 0 }
  /** "Show what this affects" mode for the preview (see uShow): [mode, hue]. */
  show: [number, number] = [0, 0]

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false })
    if (!gl) throw new Error('WebGL2 is not available')
    this.gl = gl
    const sh = (type: number, src: string): WebGLShader => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader error')
      return s
    }
    const prog = (vert: string, frag: string): WebGLProgram => {
      const p = gl.createProgram()!
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vert))
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, frag))
      gl.bindAttribLocation(p, 0, 'aPos')
      gl.linkProgram(p)
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link error')
      return p
    }
    this.progs = { grade: prog(VERT_FLIP, FRAG_GRADE), blur: prog(VERT, FRAG_BLUR), copy: prog(VERT, FRAG_COPY), final: prog(VERT, FRAG_FINAL) }
    const vb = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, vb)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    this.img = gl.createTexture()!
    this.tone = gl.createTexture()!
    this.db = gl.createTexture()!
    // A 1x1 black mask until strokes exist, so the sampler is always complete.
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.db)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]))
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  }

  /** Dodge (R) and burn (G) masks, any size (they're soft), or null for none. */
  setMask(mask: { data: Uint8Array; w: number; h: number } | null): void {
    const gl = this.gl
    this.dbOn = !!mask
    if (!mask) return
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.db)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, mask.w, mask.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, mask.data)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  private loc(p: WebGLProgram, name: string): WebGLUniformLocation | null {
    let m = this.u.get(p)
    if (!m) this.u.set(p, (m = new Map()))
    if (!m.has(name)) m.set(name, this.gl.getUniformLocation(p, name))
    return m.get(name)!
  }

  private target(w: number, h: number): Target {
    const gl = this.gl
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const fb = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    return { tex, fb, w, h }
  }

  private freeTargets(): void {
    if (!this.targets) return
    for (const t of Object.values(this.targets)) {
      this.gl.deleteTexture(t.tex)
      this.gl.deleteFramebuffer(t.fb)
    }
    this.targets = null
  }

  setImage(w: Working): void {
    const gl = this.gl
    this.size = { w: w.width, h: w.height }
    this.canvas.width = w.width
    this.canvas.height = w.height
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.img)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB16F, w.width, w.height, 0, gl.RGB, gl.HALF_FLOAT, w.half)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    this.freeTargets()
    const qw = Math.max(1, Math.round(w.width / 4)), qh = Math.max(1, Math.round(w.height / 4))
    this.targets = {
      d: this.target(w.width, w.height),
      bsTmp: this.target(w.width, w.height),
      bs: this.target(w.width, w.height),
      q: this.target(qw, qh),
      blTmp: this.target(qw, qh),
      bl: this.target(qw, qh)
    }
  }

  private pass(prog: WebGLProgram, to: Target | null, inputs: WebGLTexture[], names: string[]): void {
    const gl = this.gl
    gl.useProgram(prog)
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.fb : null)
    gl.viewport(0, 0, to ? to.w : this.size.w, to ? to.h : this.size.h)
    inputs.forEach((t, i) => {
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.uniform1i(this.loc(prog, names[i]), i)
    })
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  private blur(src: Target, tmp: Target, out: Target, sigma: number): void {
    const gl = this.gl, p = this.progs.blur
    gl.useProgram(p)
    gl.uniform1f(this.loc(p, 'uSigma'), Math.min(5.3, Math.max(0.5, sigma)))
    gl.uniform2f(this.loc(p, 'uStep'), 1 / src.w, 0)
    this.pass(p, tmp, [src.tex], ['uSrc'])
    gl.uniform2f(this.loc(p, 'uStep'), 0, 1 / tmp.h)
    this.pass(p, out, [tmp.tex], ['uSrc'])
  }

  private shared(prog: WebGLProgram, p: Prepared): void {
    const gl = this.gl
    gl.uniform2f(this.loc(prog, 'uSize'), this.size.w, this.size.h)
    gl.uniform4fv(this.loc(prog, 'uLocals'), p.locals)
    gl.uniform1i(this.loc(prog, 'uLocalCount'), p.localCount)
  }

  draw(p: Prepared): void {
    if (!this.size.w || !this.targets) return
    const gl = this.gl, t = this.targets, long = Math.max(this.size.w, this.size.h)
    // 1. grade
    const g = this.progs.grade
    gl.useProgram(g)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.tone)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, TONE_LUT_SIZE, 1, 0, gl.RED, gl.FLOAT, p.toneLut)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.uniform1i(this.loc(g, 'uTone'), 1)
    gl.uniform3f(this.loc(g, 'uGains'), p.gains[0], p.gains[1], p.gains[2])
    gl.uniform4fv(this.loc(g, 'uBands'), p.bands)
    gl.uniform1i(this.loc(g, 'uBandCount'), p.bandCount)
    gl.uniform1f(this.loc(g, 'uVib'), p.vib)
    gl.uniform1f(this.loc(g, 'uSat'), p.sat)
    gl.uniform3fv(this.loc(g, 'uWheels'), p.wheels)
    gl.uniform1f(this.loc(g, 'uBal'), p.balance)
    gl.uniform4f(this.loc(g, 'uShow'), this.show[0], this.show[1], 0, 0)
    gl.uniform3f(this.loc(g, 'uFocus'), p.focus[0], p.focus[1], p.focus[2])
    gl.uniform4fv(this.loc(g, 'uSpots'), p.spots)
    gl.uniform1i(this.loc(g, 'uSpotCount'), p.spotCount)
    gl.uniform1i(this.loc(g, 'uDBOn'), this.dbOn ? 1 : 0)
    this.shared(g, p)
    // texture unit 1 is the tone LUT; the mask goes on 2 (bound in setMask, rebound here in case another pass moved it)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.db)
    gl.uniform1i(this.loc(g, 'uDB'), 2)
    this.pass(g, t.d, [this.img], ['uImg'])
    // 2. blurred copies for detail
    if (p.detail) {
      this.blur(t.d, t.bsTmp, t.bs, Math.max(0.8, SIGMA_SMALL * long))
      this.pass(this.progs.copy, t.q, [t.d.tex], ['uSrc'])
      this.blur(t.q, t.blTmp, t.bl, (SIGMA_LARGE * long) / 4)
    }
    // 3. final
    const f = this.progs.final
    gl.useProgram(f)
    gl.uniform1i(this.loc(f, 'uDetail'), p.detail ? 1 : 0)
    gl.uniform1f(this.loc(f, 'uSharpen'), p.sharpen)
    gl.uniform1f(this.loc(f, 'uClarity'), p.clarity)
    gl.uniform1f(this.loc(f, 'uGlow'), p.glow)
    gl.uniform4f(this.loc(f, 'uShow'), this.show[0], this.show[1], 0, 0)
    gl.uniform3f(this.loc(f, 'uVig'), p.vignette[0], p.vignette[1], p.vignette[2])
    this.shared(f, p)
    this.pass(f, null, [t.d.tex, t.bs.tex, t.bl.tex], ['uD', 'uBs', 'uBl'])
  }

  /** Display-space luminance histogram of what's on screen (64 bins, 0-100 like Shot.histogram) + % clipped. */
  histogram(): { bins: number[]; clipped: number } {
    const gl = this.gl, { w, h } = this.size
    if (!w) return { bins: [], clipped: 0 }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    const px = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)
    const bins = new Array(64).fill(0)
    let clip = 0, n = 0
    for (let i = 0; i < px.length; i += 16) {
      const r = px[i], g = px[i + 1], b = px[i + 2]
      bins[Math.min(63, (0.2126 * r + 0.7152 * g + 0.0722 * b) >> 2)]++
      if (r >= 254 || g >= 254 || b >= 254) clip++
      n++
    }
    const mx = Math.max(...bins.slice(1, 63), 1)
    return { bins: bins.map((v) => Math.min(100, (v / mx) * 100)), clipped: (clip / n) * 100 }
  }

  /** Frees GPU resources. A canvas still in the page keeps its context: it hands back the same one on the next
   *  getContext() call, so losing it would break a remount (React StrictMode mounts effects twice in dev). A canvas
   *  that's gone (unmounted, or an offscreen one) gives its context back: browsers only allow ~16 live contexts and
   *  drop the oldest past that, which blanks the preview. */
  dispose(): void {
    this.freeTargets()
    this.gl.deleteTexture(this.img)
    this.gl.deleteTexture(this.tone)
    this.gl.deleteTexture(this.db)
    for (const p of Object.values(this.progs)) this.gl.deleteProgram(p)
    if (!this.canvas.isConnected) this.gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}

/** Linear RGB at image pixels of a working image, for planSpot (heal source search). */
export function workingSampler(w: Working): Sampler {
  const lut = new Float32Array(65536)
  for (let i = 0; i < 65536; i++) {
    const e = (i >> 10) & 0x1f, m = i & 0x3ff
    lut[i] = e === 0 ? m * 2 ** -24 : e === 31 ? 1 : (1 + m / 1024) * 2 ** (e - 15)
  }
  return (x, y, out) => {
    const i = (Math.min(w.height - 1, Math.max(0, Math.floor(y))) * w.width + Math.min(w.width - 1, Math.max(0, Math.floor(x)))) * 3
    out[0] = lut[w.half[i]]
    out[1] = lut[w.half[i + 1]]
    out[2] = lut[w.half[i + 2]]
  }
}

/** Rasterises the dodge/burn strokes (the same SVGs export renders) into one RGBA mask: R dodge, G burn. */
export async function strokeMask(strokes: Stroke[] | undefined, w: number, h: number): Promise<{ data: Uint8Array; w: number; h: number } | null> {
  if (!strokes?.length) return null
  const k = Math.min(1, 1024 / Math.max(w, h))
  const mw = Math.max(1, Math.round(w * k)), mh = Math.max(1, Math.round(h * k))
  const svgs = strokeSvgs(strokes, mw, mh)
  const draw = async (svg: string): Promise<Uint8ClampedArray> => {
    const img = new Image()
    img.src = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    try {
      await img.decode()
      const c = new OffscreenCanvas(mw, mh)
      const ctx = c.getContext('2d')!
      ctx.drawImage(img, 0, 0, mw, mh)
      return ctx.getImageData(0, 0, mw, mh).data
    } finally {
      URL.revokeObjectURL(img.src)
    }
  }
  const [dodge, burn] = await Promise.all([draw(svgs.dodge), draw(svgs.burn)])
  const data = new Uint8Array(mw * mh * 4)
  for (let i = 0; i < mw * mh; i++) {
    data[i * 4] = dodge[i * 4]
    data[i * 4 + 1] = burn[i * 4]
    data[i * 4 + 3] = 255
  }
  return { data, w: mw, h: mh }
}
