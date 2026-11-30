// AI grader: sends a small as-shot preview, its histogram stats and EXIF to a vision model and gets back a bounded
// recipe (slider values + a short reason), never pixels. Providers as in Nikon Remote's advisor: the Anthropic API
// and Nous Portal (OpenAI-style). Keys come from the environment (ANTHROPIC_API_KEY, NOUS_API_KEY) or from
// <data>/ai.json, set on this computer only and never served back.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HSL_BANDS, sanitize, type GradeStats, type Recipe } from '@shared/grade'

export type Provider = 'anthropic' | 'nous'
export interface AiModel { id: string; provider: Provider; model: string; label: string }
export interface AiState { providers: Record<Provider, { configured: boolean; fromEnv: boolean }>; models: AiModel[] }

const ANTHROPIC_MODELS = ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5']
// Vision models on Nous Portal (same ids as OpenRouter). NOUS_MODELS overrides, comma-separated.
const NOUS_MODELS = ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5', 'google/gemini-3.8-flash', 'openai/gpt-6-luna', 'qwen/qwen3.8-flash']
const nousUrl = (): string => process.env.NOUS_BASE_URL || 'https://inference-api.nousresearch.com/v1'

export class AiGrader {
  private file: string
  private keys: Partial<Record<Provider, string>> = {}

  constructor(dataDir: string) {
    this.file = join(dataDir, 'ai.json')
    try {
      if (existsSync(this.file)) this.keys = JSON.parse(readFileSync(this.file, 'utf8')) as typeof this.keys
    } catch {
      this.keys = {}
    }
  }

  private key(p: Provider): string | undefined {
    return (p === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.NOUS_API_KEY) || this.keys[p] || undefined
  }

  /** Save (or clear, with '') a provider key. Local only; the key is never returned by any route. */
  setKey(p: Provider, key: string): void {
    if (key.trim()) this.keys[p] = key.trim()
    else delete this.keys[p]
    writeFileSync(this.file, JSON.stringify(this.keys), { mode: 0o600 })
  }

  state(): AiState {
    const models: AiModel[] = []
    if (this.key('anthropic')) for (const m of ANTHROPIC_MODELS) models.push({ id: `anthropic:${m}`, provider: 'anthropic', model: m, label: `${m} · Anthropic` })
    if (this.key('nous')) {
      const ids = process.env.NOUS_MODELS?.split(',').map((s) => s.trim()).filter(Boolean) ?? NOUS_MODELS
      for (const m of ids) models.push({ id: `nous:${m}`, provider: 'nous', model: m, label: `${m.split('/').pop()} · Nous` })
    }
    const p = (x: Provider): { configured: boolean; fromEnv: boolean } => ({
      configured: !!this.key(x),
      fromEnv: !!(x === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.NOUS_API_KEY)
    })
    return { providers: { anthropic: p('anthropic'), nous: p('nous') }, models }
  }

  /** Sends one image + text to the chosen (or first) model and returns its JSON reply. */
  private async ask(modelId: string | undefined, system: string, text: string, jpeg: Buffer, maxTokens = 1500): Promise<{ json: any; model: string }> {
    const models = this.state().models
    if (!models.length) throw new Error('Add an Anthropic or Nous API key to use AI editing')
    const m = models.find((x) => x.id === modelId) ?? models[0]
    const reply = await callModel(m, this.key(m.provider)!, system, text, jpeg, maxTokens)
    const match = /\{[\s\S]*\}/.exec(reply)
    if (!match) throw new Error(`${m.model} didn't return a recipe — try again`)
    try {
      return { json: JSON.parse(match[0]), model: m.model }
    } catch {
      throw new Error(`Couldn't read ${m.model}'s reply — try again`)
    }
  }

  private context(o: { stats: GradeStats; exif: Record<string, unknown>; current: Recipe; look?: string; source: 'raw' | 'jpeg' }): string {
    return [
      o.look !== undefined ? `Target look: ${o.look || DEFAULT_LOOK}` : '',
      `Source: ${o.source === 'raw' ? 'RAW decode with a neutral default tone curve' : "camera JPEG (maker's tone curve already applied)"}`,
      `EXIF: ${JSON.stringify(o.exif)}`,
      `Stats of the image as shown (display-space luminance percentiles, linear grey-world mean RGB, share of clipped pixels): ${JSON.stringify(o.stats)}`,
      `Current recipe: ${JSON.stringify(o.current)}`
    ].filter(Boolean).join('\n')
  }

  async grade(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; look: string; source: 'raw' | 'jpeg' }): Promise<{ recipe: Recipe; model: string }> {
    const text = this.context(o) + '\n(The image above has none of the current recipe applied: it is the as-shot rendering.)'
    const r = await this.ask(o.modelId, SYSTEM, text, o.jpeg)
    return { recipe: sanitize(r.json), model: r.model }
  }

  /** A handful of distinct, named looks that would suit this photo (shown as a gallery). */
  async looks(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; source: 'raw' | 'jpeg' }): Promise<{ looks: { name: string; description: string; recipe: Recipe }[]; model: string }> {
    const text = this.context(o) + '\n(The image above already has the current recipe applied.)'
    const r = await this.ask(o.modelId, LOOKS_SYSTEM, text, o.jpeg, 3000)
    const list = Array.isArray(r.json?.looks) ? r.json.looks : []
    const looks = list
      .slice(0, 6)
      .map((l: any) => ({ name: String(l?.name ?? 'Look').slice(0, 40), description: String(l?.description ?? '').slice(0, 160), recipe: sanitize(l?.recipe) }))
      .filter((l: { recipe: Recipe }) => Object.keys(l.recipe).length)
    if (!looks.length) throw new Error(`${r.model} didn't suggest any looks — try again`)
    return { looks, model: r.model }
  }

  /** Local retouching with coordinates: vignette, radial adjustments (incl. blur), spot heals, detail. */
  async retouch(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; note: string; source: 'raw' | 'jpeg' }): Promise<{ recipe: Recipe; model: string }> {
    const text = [this.context(o), o.note ? `The photographer asks: ${o.note}` : 'No specific request: make the retouching you think the photo needs, or none.'].join('\n')
    const r = await this.ask(o.modelId, RETOUCH_SYSTEM, text, o.jpeg, 2500)
    return { recipe: sanitize(r.json), model: r.model }
  }
}

export const DEFAULT_LOOK = 'Boudoir: warm, flattering skin tones, soft contrast, gentle highlights, clean neutral-warm whites. Remove strong colour casts from coloured lights.'

const SYSTEM = `You are a professional photo retoucher grading one photo for a photographer who doesn't know how to edit.
You see the photo as shot. Reply with a recipe of slider values that makes it look its best for the target look. You never edit pixels; the app applies your values.
Sliders (all optional, omit any you leave at 0):
- exposure: EV, -4..4 (applied on top of the as-shot brightness)
- temp: -100 (cooler/bluer) .. 100 (warmer/yellower). 100 is a very strong shift (about 3.5x red vs blue); a mild cast needs 10-30.
- tint: -100 (greener) .. 100 (more magenta)
- contrast, highlights, shadows, whites, blacks: -100..100
- vibrance (boosts muted colours, protects skin), saturation: -100..100
- hsl: per band (${HSL_BANDS.join(', ')}), each {"h": hue shift -100..100, "s": saturation -100..100, "l": luminance -100..100}
- grade: colour grading wheels {"shadows": {"hue": 0-360, "sat": 0-100}, "midtones": {...}, "highlights": {...}, "balance": -100..100}. Hue 30-45 is amber/warm, 180-220 teal. sat 10-25 is already clearly visible.
Rules:
- Fix technical problems first (colour cast, exposure, clipped highlights), then the look. Skin tones matter most.
- Be decisive but natural; never make skin orange or grey.
- "reason": one or two plain sentences, for a beginner, on what you changed and why.
Reply with JSON only, no prose around it:
{"exposure": 0.3, "temp": 20, "tint": -5, "contrast": -10, "highlights": -20, "shadows": 20, "whites": 0, "blacks": 5, "vibrance": 10, "saturation": 0, "hsl": {"orange": {"s": -5, "l": 8}}, "grade": {"highlights": {"hue": 40, "sat": 12}}, "reason": "..."}`

async function callModel(m: AiModel, key: string, system: string, text: string, jpeg: Buffer, maxTokens = 1500): Promise<string> {
  const b64 = jpeg.toString('base64')
  const signal = AbortSignal.timeout(90_000)
  if (m.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: m.model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } }, { type: 'text', text }] }]
      })
    })
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string }; content?: { type: string; text?: string }[] }
    if (!res.ok) throw new Error(`Anthropic: ${data.error?.message || res.statusText}`)
    return (data.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('')
  }
  const res = await fetch(`${nousUrl()}/chat/completions`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-title': 'ShotDrop' },
    body: JSON.stringify({
      model: m.model,
      max_tokens: Math.max(4000, maxTokens),
      reasoning: { effort: 'low' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } }, { type: 'text', text }] }
      ]
    })
  })
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string }; message?: string; choices?: { message?: { content?: string }; finish_reason?: string }[] }
  if (!res.ok || data.error) throw new Error(`Nous: ${data.error?.message || data.message || res.statusText}`)
  const choice = data.choices?.[0]
  if (!choice?.message?.content && choice?.finish_reason === 'length') throw new Error(`${m.model} ran out of tokens before answering — try again or pick another model`)
  return choice?.message?.content ?? ''
}

const LOOKS_SYSTEM = `You are a photo stylist. Suggest 4 distinct looks that would suit this photo (for example warm and soft, moody, film, black and white), each as a named style a beginner can pick from a gallery.
Each look is only the creative part of a recipe: never include exposure, temp or tint (the photo's own corrections stay). You may use:
contrast, highlights, shadows, whites, blacks, vibrance, saturation (-100..100); clarity (-100..100, local contrast; negative is soft and glowy); sharpen (0..100);
hsl per band (${HSL_BANDS.join(', ')}) {"h","s","l"} -100..100; grade {"shadows"|"midtones"|"highlights": {"hue": 0-360, "sat": 0-100}, "balance": -100..100};
vignette {"amount": -100..100 (negative darkens edges), "midpoint": 0..100, "feather": 0..100}.
Make them genuinely different and flattering for skin. Reply with JSON only:
{"looks": [{"name": "Two words", "description": "under 10 words", "recipe": {...}}, ...]}`

const RETOUCH_SYSTEM = `You are a retoucher placing local edits on a photo. The image has a faint grid with labels: x runs 0 (left) to 1 (right), y runs 0 (top) to 1 (bottom). Use it to give positions.
Tools (all optional; return only what helps, an empty object is fine):
- "vignette": {"amount": -100..100 (negative darkens the edges), "midpoint": 0..100, "feather": 0..100}
- "local": up to 6 radial adjustments [{"x","y": centre 0..1, "r": radius as a fraction of the photo's long edge 0.02..1, "feather": 0..100, "invert": true to affect everything OUTSIDE the circle (e.g. darken or blur the background around a subject), "exposure": -3..3 EV, "temp": -100..100, "saturation": -100..100, "clarity": -100..100 (negative softens skin), "blur": 0..100, "label": "what it does"}]
- "spots": up to 12 spot heals for small blemishes or distractions [{"x","y","r": radius 0.004..0.05 of the long edge}] (a nearby source patch is picked automatically)
- "sharpen": 0..100, "clarity": -100..100 (whole photo)
Keep it subtle and natural. Never place spots on eyes, lips or hair edges. Reply with JSON only:
{"vignette": {...}, "local": [...], "spots": [...], "sharpen": 0, "reason": "one or two plain sentences for a beginner"}`
