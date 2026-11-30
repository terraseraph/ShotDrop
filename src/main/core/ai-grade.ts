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
    // Models sometimes answer in words (or decline): one retry with a firmer reminder, then a message saying why.
    let r = await callModel(m, this.key(m.provider)!, system, text, jpeg, maxTokens)
    for (let attempt = 0; ; attempt++) {
      if (r.stop === 'refusal')
        throw new Error(`${m.model} declined to edit this photo (its content filter). Try again, or pick another model in the AI settings (⚙).`)
      const match = /\{[\s\S]*\}/.exec(r.text)
      if (match) {
        try {
          return { json: JSON.parse(match[0]), model: m.model }
        } catch {
          /* cut off or malformed: retry below */
        }
      }
      console.warn(`[ai] ${m.model}: no usable JSON (stop: ${r.stop ?? '?'}): ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`)
      if (attempt >= 1) {
        if (r.stop === 'max_tokens' || r.stop === 'length') throw new Error(`${m.model} ran out of room before finishing the recipe. Try again, or ask for fewer changes at once.`)
        const said = r.text.trim().replace(/\s+/g, ' ').slice(0, 140)
        throw new Error(said ? `${m.model} answered without a recipe: “${said}${r.text.length > 140 ? '…' : ''}”` : `${m.model} didn't return a recipe. Try again.`)
      }
      r = await callModel(m, this.key(m.provider)!, system, `${text}

Reply with the JSON object only: no words before or after it.`, jpeg, Math.round(maxTokens * 1.5))
    }
  }

  private context(o: { stats: GradeStats; exif: Record<string, unknown>; current: Recipe; look?: string; source: 'raw' | 'jpeg' | 'video' }): string {
    return [
      o.look !== undefined ? `Target look: ${o.look || DEFAULT_LOOK}` : '',
      `Source: ${o.source === 'raw' ? 'RAW decode with a neutral default tone curve' : o.source === 'video' ? 'a VIDEO clip (8-bit, already tone-mapped). When the image shows numbered frames, they are key frames of the same clip: one grade must suit all of them. Local tools (local, spots, strokes) do not apply to video: leave them out.' : "camera JPEG (maker's tone curve already applied)"}`,
      `EXIF: ${JSON.stringify(o.exif)}`,
      `Stats of the image as shown (display-space luminance percentiles, linear grey-world mean RGB, share of clipped pixels): ${JSON.stringify(o.stats)}`,
      `Current recipe: ${JSON.stringify(o.current)}`
    ].filter(Boolean).join('\n')
  }

  async grade(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; look: string; source: 'raw' | 'jpeg' | 'video' }): Promise<{ recipe: Recipe; model: string }> {
    const text = this.context(o) + '\n(The image above has none of the current recipe applied: it is the as-shot rendering.)'
    const r = await this.ask(o.modelId, SYSTEM, text, o.jpeg)
    return { recipe: sanitize(r.json), model: r.model }
  }

  /**
   * Conversation turn: the photographer says what to change; the model returns the COMPLETE updated recipe (global
   * grade and local tools), changing only what the request needs. Sees the current render with grid and tools outlined.
   */
  async refine(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; note: string; look: string; history: string[]; source: 'raw' | 'jpeg' | 'video'; pins?: { x: number; y: number; note: string }[] }): Promise<{ recipe: Recipe; model: string }> {
    const text = [
      this.context(o),
      `Mood to keep: ${o.look}`,
      o.history.length ? `Earlier requests in this conversation (already applied): ${o.history.map((h) => `"${h}"`).join('; ')}` : '',
      `The photographer now asks: ${o.note}`,
      pinLines(o.pins),
      'The image above has the current recipe applied, with a coordinate grid and the local tools outlined and numbered (L = radial, S = spot, D/B = dodge/burn).'
    ].filter(Boolean).join('\n')
    const r = await this.ask(o.modelId, REFINE_SYSTEM, text, o.jpeg, 3500)
    return { recipe: sanitize(r.json), model: r.model }
  }

  /**
   * Pins: for each place the photographer pointed at, which local tool to use there and how strongly. Positions come
   * from the pins themselves (the app places the tools), so the model only judges what each comment means.
   */
  async pins(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; source: 'raw' | 'jpeg' | 'video'; pins: { x: number; y: number; note: string }[]; request: string }): Promise<{ tools: PinTool[]; reason: string; model: string }> {
    const text = [
      this.context(o),
      o.request ? `Their request: ${o.request}` : '',
      pinLines(o.pins),
      'The image above has the current edit applied, a coordinate grid, and the pins drawn as magenta P1, P2...'
    ].filter(Boolean).join('\n')
    const r = await this.ask(o.modelId, PINS_SYSTEM, text, o.jpeg, 1500)
    const list: unknown[] = Array.isArray(r.json?.pins) ? r.json.pins : []
    const tools = list.flatMap((t): PinTool[] => {
      const x = t as Record<string, unknown>
      const pin = Math.round(Number(x.pin))
      const tool = String(x.tool ?? '')
      if (!(pin >= 1 && pin <= o.pins.length) || !['spot', 'radial', 'dodge', 'burn'].includes(tool)) return []
      return [{ ...(x as object), pin, tool: tool as PinTool['tool'] }]
    })
    return { tools, reason: String(r.json?.reason ?? '').slice(0, 300), model: r.model }
  }

  /** A handful of distinct, named looks that would suit this photo (shown as a gallery). */
  async looks(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; source: 'raw' | 'jpeg' | 'video'; theme?: string }): Promise<{ looks: { name: string; description: string; recipe: Recipe }[]; model: string }> {
    const text = [
      this.context(o),
      '(The image above already has the current recipe applied.)',
      o.theme
        ? `STYLE REQUEST: "${o.theme}". Ignore the usual variety rule: design 4 distinct takes on this style (different palettes, intensities and moods within it). Go as bold as the style needs: big hue shifts, strong split toning, heavy white balance shifts, glow, crushed or lifted blacks. Keep skin readable.`
        : ''
    ].filter(Boolean).join('\n')
    const r = await this.ask(o.modelId, LOOKS_SYSTEM, text, o.jpeg, 3000)
    const list = Array.isArray(r.json?.looks) ? r.json.looks : []
    const looks = list
      .slice(0, 6)
      .map((l: any) => ({ name: String(l?.name ?? 'Look').slice(0, 40), description: String(l?.description ?? '').slice(0, 160), recipe: sanitize(l?.recipe) }))
      .filter((l: { recipe: Recipe }) => Object.keys(l.recipe).length)
    if (!looks.length) throw new Error(`${r.model} didn't suggest any looks — try again`)
    return { looks, model: r.model }
  }

  /** Short edit requests that would suit this photo, for the AI bar's suggestion chips. */
  async suggest(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; source: 'raw' | 'jpeg' | 'video' }): Promise<{ chips: { label: string; ask: string }[]; model: string }> {
    const text = this.context(o) + '\n(The image above already has the current recipe applied.)'
    const r = await this.ask(o.modelId, SUGGEST_SYSTEM, text, o.jpeg, 1200)
    const list = Array.isArray(r.json?.chips) ? r.json.chips : []
    const chips = list
      .slice(0, 8)
      .map((c: any) => ({ label: String(c?.label ?? '').trim().slice(0, 28), ask: String(c?.ask ?? '').trim().slice(0, 300) }))
      .filter((c: { label: string; ask: string }) => c.label && c.ask)
    if (!chips.length) throw new Error(`${r.model} didn't suggest anything — try again`)
    return { chips, model: r.model }
  }

  /** Local retouching with coordinates: vignette, radial adjustments (incl. blur), spot heals, detail. */
  async retouch(o: { modelId?: string; jpeg: Buffer; stats: GradeStats; exif: Record<string, unknown>; current: Recipe; note: string; look: string; source: 'raw' | 'jpeg' | 'video'; review: boolean }): Promise<{ recipe: Recipe; model: string; done: boolean }> {
    const text = [
      this.context(o),
      `Mood to keep: ${o.look}`,
      o.note ? `The photographer asks: ${o.note}` : 'No specific request: make the retouching you think the photo needs, or none.',
      o.review
        ? 'REVIEW PASS. The image above already has the current recipe applied, with your tools outlined and numbered (L = radial, S = spot with its dashed source, D/B = dodge/burn stroke). Check each against the request and the mood: a mark still visible (add or keep a spot on it; spots snap to marks); a heal that copied the wrong texture or left a visible patch; a spot sitting on blank wall with no mark under it (remove it); radials too strong, too weak or misplaced; anything missed. Return the complete corrected set of tools (it replaces the current one), and "done": true if nothing needs changing.'
        : ''
    ].filter(Boolean).join('\n')
    const r = await this.ask(o.modelId, RETOUCH_SYSTEM, text, o.jpeg, 3000)
    return { recipe: sanitize(r.json), model: r.model, done: r.json?.done === true }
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
- curve: optional tone curve, [[x, y], ...] 0..1 points in display space, applied after the sliders. A lifted first point ([0, 0.06]) gives a soft matte fade; a gentle S ([[0,0],[0.25,0.22],[0.75,0.78],[1,1]]) adds punch. Omit it when the sliders are enough.
- glow: 0..100, soft bloom from the bright areas. 10-25 flatters skin and gives a dreamy finish; more only for a stylised look.
- focus: {"range": "shadows"|"midtones"|"highlights", "darken": 0..100, "desat": 0..100}: keeps that tonal range and darkens / desaturates the rest. Use it only when a dramatic, low-key or lit-only mood suits the photo (range "highlights", darken 30-60), never as a default.
Rules:
- Fix technical problems first (colour cast, exposure, clipped highlights), then the look. Skin tones matter most.
- Be decisive but natural; never make skin orange or grey.
- "reason": one short plain sentence, for a beginner, on what you changed and why.
Reply with JSON only, no prose around it:
{"exposure": 0.3, "temp": 20, "tint": -5, "contrast": -10, "highlights": -20, "shadows": 20, "whites": 0, "blacks": 5, "vibrance": 10, "saturation": 0, "hsl": {"orange": {"s": -5, "l": 8}}, "grade": {"highlights": {"hue": 40, "sat": 12}}, "glow": 10, "reason": "..."}`

/** One request; returns the reply text and why it stopped ('end_turn', 'max_tokens', 'refusal', 'length'...). */
async function callModel(m: AiModel, key: string, system: string, text: string, jpeg: Buffer, maxTokens = 1500): Promise<{ text: string; stop?: string }> {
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
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string }; content?: { type: string; text?: string }[]; stop_reason?: string }
    if (!res.ok) throw new Error(`Anthropic: ${data.error?.message || res.statusText}`)
    return { text: (data.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join(''), stop: data.stop_reason }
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
  return { text: choice?.message?.content ?? '', stop: choice?.finish_reason }
}

const LOOKS_SYSTEM = `You are a photo stylist. Suggest 4 distinct looks that would suit this photo, each as a named style a beginner can pick from a gallery.
Make them varied and not drab: at least two vivid and colourful (rich saturation, bold colour grading, distinct white balance shifts such as sunset, rosé, neon, teal and orange), one warm and soft, and one moody, cool or black and white. Flattering skin always.
Each look is the creative part of a recipe: never include exposure. "temp" and "tint" (-50..50) are a colour shift ADDED to the photo's corrected white balance (e.g. temp 20 = warmer, tint 15 = rosier, temp -20 = cooler); use them to give each look its own colour. You may use:
contrast, highlights, shadows, whites, blacks, vibrance, saturation (-100..100); clarity (-100..100, local contrast; negative is soft); sharpen (0..100);
glow (0..100, bloom: bright areas bleed soft light; 20-50 for neon, dreamy or cinematic looks);
hsl per band (${HSL_BANDS.join(', ')}) {"h","s","l"} -100..100 (h 100 shifts that band's hue by about 50 degrees, e.g. green h 80 turns foliage teal, yellow h -60 pushes it orange); grade {"shadows"|"midtones"|"highlights": {"hue": 0-360, "sat": 0-100}, "balance": -100..100};
vignette {"amount": -100..100 (negative darkens edges), "midpoint": 0..100, "feather": 0..100};
curve: [[x,y], ...] 0..1 points (e.g. [[0,0.1],[1,0.95]] fades blacks for a film look).
focus: {"range": "highlights", "darken": 0..100, "desat": 0..100} keeps the lit parts in colour and sinks the rest toward dark grey (dramatic low-key).
Saturation -100 plus grade shadows/highlights in two hues gives a duotone.
Make them genuinely different and flattering for skin. Reply with JSON only:
{"looks": [{"name": "Two words", "description": "under 10 words", "recipe": {...}}, ...]}`

const SUGGEST_SYSTEM = `You are a photo editor looking at one photo with a photographer who doesn't know how to edit. Suggest 6 specific edits that would make THIS photo better, each as a button they can press.
Be concrete about what you see: name the subject, area or feature (e.g. "Sharpen the tattoo on her back", "Darken the bright window", "Warm the skin on his arms", "Blur the busy couch behind them"). Mix kinds: light, colour, skin, focus on the subject, background, small fixes, and one bolder creative idea. Skip anything the photo already does well.
Reply with JSON only: {"chips": [{"label": "2-3 words", "ask": "one clear instruction for the editor, under 25 words"}, ...]}`

const RETOUCH_SYSTEM = `You are a retoucher placing local edits on a photo. The image has a faint grid with labels: x runs 0 (left) to 1 (right), y runs 0 (top) to 1 (bottom). Use it to give positions.
Tools (all optional; return only what helps, an empty object is fine):
- "vignette": {"amount": -100..100 (negative darkens the edges), "midpoint": 0..100, "feather": 0..100}
- "local": up to 6 radial adjustments [{"x","y": centre 0..1, "r": radius as a fraction of the photo's long edge 0.02..1, "feather": 0..100, "invert": true to affect everything OUTSIDE the circle (e.g. darken or blur the background around a subject), "exposure": -3..3 EV, "temp": -100..100, "tint": -100..100 (magenta +), "saturation": -100..100, "clarity": -100..100 (negative softens skin), "blur": 0..100, "hue": 0-360 and "colour": 0..100 (a colour wash toward that hue keeping brightness: e.g. warm amber glow 35, rosy 345, teal background 190), "label": "what it does", "e": 1..6 and "a": degrees to stretch it into an oval along that angle (fits a body, a window, a couch)}]
- "spots": up to 12 spot fixes for small blemishes, marks or distractions [{"x","y","r": radius 0.004..0.05 of the long edge, "mode": "fill" or "heal"}]. Use "fill" on flat or smooth areas (walls, missing paint, sky, plain fabric, smooth skin): it paints the area in from its own surroundings. Use "heal" on textured areas (fabric weave, wood, textured skin): it copies a matching nearby patch, picked automatically. Positions only need to be close: each spot snaps onto the nearest mark within about 0.03 and resizes to fit, and switches to "heal" automatically if its surroundings are busy, so do place spots on marks even when they sit near hair. Never place a spot ON hair, eyes, lips or a hard edge itself. Elongated marks (scratches, cracks, creases, a line of paint): add "e": 1.5..6 to stretch the spot into an oval along "a" (degrees, 0 = horizontal, 90 = vertical), with "r" its half-width.
- "strokes": dodge and burn, up to 10 soft brush strokes [{"pts": [[x,y], ...] (2-12 points along the stroke), "r": brush radius 0.005..0.1 of the long edge, "amount": -60..60 (positive dodges = lightens, negative burns = darkens), "soft": 0..100}]. Classic uses: lift the light side of a face or body contour, deepen shadows along curves to sculpt, darken distracting bright patches. Keep amounts gentle (10-35).
- "sharpen": 0..100, "clarity": -100..100 (whole photo)
Keep it subtle and natural. Never place spots on eyes, lips or hair edges. Reply with JSON only:
{"vignette": {...}, "local": [...], "spots": [...], "strokes": [...], "sharpen": 0, "done": false, "reason": "one short plain sentence for a beginner"}`

const REFINE_SYSTEM = `You are editing a photo together with a photographer who doesn't know how to edit. They tell you what to change in plain words; you return the COMPLETE updated recipe. Start from the current recipe, change only what the request needs, and keep every other value exactly as it is (copy it through), including all local tools you aren't asked to change.
Recipe fields (omit a field to remove it):
- exposure (EV -4..4), temp (-100 cool..100 warm), tint (-100 green..100 magenta), contrast, highlights, shadows, whites, blacks, vibrance, saturation (-100..100)
- hsl: per band (${HSL_BANDS.join(', ')}) {"h","s","l"} -100..100 (h 100 = about 50 degrees of hue shift)
- grade: {"shadows"|"midtones"|"highlights": {"hue": 0-360, "sat": 0-100}, "balance": -100..100}
- sharpen (0..100), clarity (-100..100, negative softens skin), glow (0..100, bloom on bright areas; neon/dreamy looks), curve [[x,y],...] 0..1 points, focus {"range": "shadows"|"midtones"|"highlights", "darken": 0..100, "desat": 0..100} (keep that tonal range, darken and desaturate the rest: a low-key, lit-only look), vignette {"amount": -100..100, "midpoint": 0..100, "feather": 0..100}
- local: radial adjustments [{"x","y" centre 0..1, "r" radius 0.02..1 of the long edge, "feather" 0..100, "invert": true for outside, "exposure" -3..3, "temp", "tint", "saturation", "clarity" (-100..100), "blur" 0..100, "hue" 0-360 + "colour" 0..100 (colour wash), "label", "e" 1..6 + "a" degrees for an oval}]
- spots: [{"x","y","r" 0.004..0.05, "mode": "fill" for flat areas | "heal" for textured, "e" 1..6 and "a" degrees for an oval}] (positions snap onto the nearest mark)
- strokes: dodge (+) / burn (-) brush strokes [{"pts": [[x,y],...], "r" 0.005..0.1, "amount" -60..60, "soft" 0..100}]
Positions use the grid: x 0 left .. 1 right, y 0 top .. 1 bottom. Keep it natural and flattering; small requests deserve small changes. When they ask for a stylised look (neon, cyberpunk, vaporwave, infrared, duotone, film stock...), go bold: big hue shifts, strong split toning, glow, heavy white balance shifts, while keeping exposure and retouching.
Reply with JSON only: the full recipe object plus "reason": one short sentence saying what you changed.`

/** Pins the photographer placed (also drawn on the image as magenta P1, P2...). */
function pinLines(pins?: { x: number; y: number; note: string }[]): string {
  if (!pins?.length) return ''
  return [
    'They pointed at places on the photo (magenta numbered pins P1, P2... on the image):',
    ...pins.map((p, i) => `- P${i + 1} at x ${p.x.toFixed(3)}, y ${p.y.toFixed(3)}: ${p.note.trim() ? `"${p.note.trim()}"` : '(no comment: use the request)'}`),
    "Make each pin's change at that place (a radial, spot or dodge/burn centred on it, sized to what's under the pin); keep the rest as it is unless the request says otherwise."
  ].join('\n')
}

/** One pin's tool, as the model chose it (the app places it at the pin). */
export interface PinTool {
  pin: number
  tool: 'spot' | 'radial' | 'dodge' | 'burn'
  r?: number
  mode?: string
  invert?: boolean
  exposure?: number
  temp?: number
  tint?: number
  saturation?: number
  clarity?: number
  blur?: number
  hue?: number
  colour?: number
  amount?: number
  label?: string
}

const PINS_SYSTEM = `The photographer pointed at places on a photo (magenta numbered pins P1, P2...) and said what to change at each. For EVERY pin, choose ONE local tool that makes that change at that place. The app puts the tool exactly on the pin, so never give coordinates.
Tools:
- "spot": remove a mark, blemish, spot, dust, a small distraction. "r" is its radius as a fraction of the photo's long edge (0.005-0.05, sized to the mark under the pin; most marks 0.008-0.02). "mode": "fill" on flat areas (walls, smooth skin, sky), "heal" on textured ones.
- "radial": change an area: lighter/darker ("exposure" -2..2 EV, gentle is 0.3-0.8), warmer/cooler ("temp" -100..100), "tint", more/less colour ("saturation" -100..100), softer or crisper ("clarity" -100..100), blur ("blur" 0..100), a colour wash ("hue" 0-360 with "colour" 0..100). "r" 0.03-0.6 sized to the thing under the pin (a face about 0.08-0.15, a body part 0.1-0.25, a background area 0.3+). "invert": true to change everything AROUND the pin instead (e.g. "blur/darken around her").
- "dodge" / "burn": lighten / darken by brushing along a contour (sculpting skin, muscles, curves). "r" 0.01-0.08, "amount" 10-60.
Keep changes natural unless asked otherwise. Give each a short "label" (what it does). Reply with JSON only:
{"pins": [{"pin": 1, "tool": "spot", "r": 0.012, "mode": "fill", "label": "remove the mark"}, {"pin": 2, "tool": "radial", "r": 0.2, "exposure": -0.5, "label": "darker corner"}], "reason": "one short sentence"}`
