// WebGL2 port of src/shared/grade.ts's applyPixel(): the same Prepared values go in as uniforms and a tone LUT
// texture, so the live preview matches the CPU export. Keep the two in step line for line.
import { TONE_LUT_SIZE, type Prepared } from '@shared/grade'

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5); gl_Position = vec4(aPos, 0.0, 1.0); }`

const FRAG = `#version 300 es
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

float toSrgb(float v) { return v <= 0.0031308 ? v * 12.92 : 1.055 * pow(v, 1.0 / 2.4) - 0.055; }
float sh(float v) { return v < 0.8 ? v : 0.8 + 0.2 * (1.0 - exp(-(v - 0.8) / 0.2)); }
float T(float x) { return texelFetch(uTone, ivec2(int(floor(clamp(x, 0.0, 1.0) * ${TONE_LUT_SIZE - 1}.0 + 0.5)), 0), 0).r; }
float hueDist(float a, float b) { float d = mod(abs(a - b), 360.0); return d > 180.0 ? 360.0 - d : d; }
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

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

vec3 grade(vec3 c) {
  c *= uGains;
  c = vec3(T(toSrgb(sh(max(c.r, 0.0)))), T(toSrgb(sh(max(c.g, 0.0)))), T(toSrgb(sh(max(c.b, 0.0)))));
  if (uBandCount > 0 || uVib != 0.0 || uSat != 1.0) {
    vec3 hsl = rgbToHsl(c);
    float h = hsl.x, s = hsl.y, l = hsl.z, dh = 0.0, ds = 0.0, dl = 0.0;
    for (int i = 0; i < 8; i++) {
      if (i >= uBandCount) break;
      float w = max(0.0, 1.0 - hueDist(h, uBands[i].x) / 45.0);
      float ww = w * w * (3.0 - 2.0 * w);
      dh += uBands[i].y * ww; ds += uBands[i].z * ww; dl += uBands[i].w * ww;
    }
    h += dh * 0.3;
    s *= 1.0 + ds / 100.0;
    l = clamp(l + (dl / 100.0) * 0.25 * min(1.0, s * 2.0) * (1.0 - abs(2.0 * l - 1.0)), 0.0, 1.0);
    float skin = max(0.0, 1.0 - hueDist(h, 25.0) / 35.0);
    s *= 1.0 + uVib * (1.0 - clamp(s, 0.0, 1.0)) * (1.0 - 0.6 * skin);
    s = clamp(s * uSat, 0.0, 1.0);
    c = hslToRgb(h, s, l);
  }
  float y = lum(c) - uBal;
  float ms = 1.0 - smoothstep(0.0, 0.5, y), mh = smoothstep(0.5, 1.0, y), mm = 1.0 - ms - mh;
  return clamp(c + uWheels[0] * ms + uWheels[1] * mm + uWheels[2] * mh, 0.0, 1.0);
}

void main() {
  outColor = vec4(grade(texture(uImg, vUv).rgb), 1.0);
}`

/** Half-float bits for a 0..1+ value (no NaN/inf handling needed for image data). */
const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)
function toHalf(v: number): number {
  f32[0] = v
  const x = u32[0], sign = (x >>> 16) & 0x8000
  let e = ((x >>> 23) & 0xff) - 127 + 15
  const m = x & 0x7fffff
  if (e <= 0) return sign | (e < -10 ? 0 : ((m | 0x800000) >> (1 - e + 13)))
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

export class GradeGL {
  private gl: WebGL2RenderingContext
  private prog: WebGLProgram
  private img: WebGLTexture
  private tone: WebGLTexture
  private u: Record<string, WebGLUniformLocation | null> = {}
  private size = { w: 0, h: 0 }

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
    const p = gl.createProgram()!
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT))
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link error')
    this.prog = p
    gl.useProgram(p)
    for (const n of ['uImg', 'uTone', 'uGains', 'uBands', 'uBandCount', 'uVib', 'uSat', 'uWheels', 'uBal']) this.u[n] = gl.getUniformLocation(p, n)
    const vb = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, vb)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    const loc = gl.getAttribLocation(p, 'aPos')
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    this.img = gl.createTexture()!
    this.tone = gl.createTexture()!
    gl.uniform1i(this.u.uImg, 0)
    gl.uniform1i(this.u.uTone, 1)
  }

  setImage(w: Working): void {
    const gl = this.gl
    this.size = { w: w.width, h: w.height }
    this.canvas.width = w.width
    this.canvas.height = w.height
    gl.viewport(0, 0, w.width, w.height)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.img)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB16F, w.width, w.height, 0, gl.RGB, gl.HALF_FLOAT, w.half)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  draw(p: Prepared): void {
    if (!this.size.w) return
    const gl = this.gl
    gl.useProgram(this.prog)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.tone)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, TONE_LUT_SIZE, 1, 0, gl.RED, gl.FLOAT, p.toneLut)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.uniform3f(this.u.uGains, p.gains[0], p.gains[1], p.gains[2])
    gl.uniform4fv(this.u.uBands, p.bands)
    gl.uniform1i(this.u.uBandCount, p.bandCount)
    gl.uniform1f(this.u.uVib, p.vib)
    gl.uniform1f(this.u.uSat, p.sat)
    gl.uniform3fv(this.u.uWheels, p.wheels)
    gl.uniform1f(this.u.uBal, p.balance)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  /** Display-space luminance histogram of what's on screen (64 bins, 0-100 like Shot.histogram) + % clipped. */
  histogram(): { bins: number[]; clipped: number } {
    const gl = this.gl, { w, h } = this.size
    if (!w) return { bins: [], clipped: 0 }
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

  /** Frees the textures. The context itself is left alone: a canvas hands back the same context on the next
   *  getContext() call, so losing it here would break a remount (React StrictMode mounts effects twice in dev). */
  dispose(): void {
    this.gl.deleteTexture(this.img)
    this.gl.deleteTexture(this.tone)
    this.gl.deleteProgram(this.prog)
  }
}
