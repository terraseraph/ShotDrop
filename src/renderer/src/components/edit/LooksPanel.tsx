import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { prepare, sanitize, withLook, type Base, type Recipe } from '@shared/grade'
import { LOOKS, LOOK_GROUPS, TONES, withPop, type Look, type Tone } from '@shared/looks'
import type { Preset } from '../../api'
import { GradeGL, shrinkWorking, type Working } from '../../grade/gl'
import { Icon } from '../Icon'
import { Slider } from './Slider'
import { DEFAULT_KIND, SaveKind, type PresetKind } from './EditsPanel'

export interface AiLook { name: string; description: string; recipe: Recipe }
export interface WB { temp: number; tint: number }

interface Props {
  work: Working | null
  base: Base
  recipe: Recipe
  /** The photo's corrected white balance, before any look or colour shift. */
  wb: WB
  /** The applied look's own white balance shift. */
  lookShift: WB
  applied: string | null
  tone: string
  presets: Preset[]
  aiLooks: AiLook[]
  aiBusy: boolean
  aiReady: boolean
  onApply: (id: string, look: Recipe, full?: boolean) => void
  onTone: (t: Tone) => void
  /** AI looks for this photo, optionally in a style ("cyberpunk", "80s film"). */
  onSuggest: (theme?: string) => void
  onSave: (name: string, kind: PresetKind) => void
  onDelete: (id: number) => void
  /** Hovering a card previews it on the main photo (null when the pointer leaves). */
  onPreview?: (p: { name: string; recipe: Recipe } | null) => void
  /** Strength of the applied look, 0..100 (shown while a look is applied). */
  strength?: number
  onStrength?: (v: number) => void
  /** The applied built-in look again, with a new Colour pop (keeps strength and colour shift). */
  onRelook?: (look: Recipe) => void
}

interface Card { id: string; name: string; sub?: string; recipe: Recipe; presetId?: number; swatch?: string; full?: boolean }

const THUMB = 240
const POP_KEY = 'shotdrop.edit.colourPopAmount'

/** The looks gallery: every card is the current photo rendered with that look (and the photo's own corrections). */
export function LooksPanel(p: Props) {
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [naming, setNaming] = useState<string | null>(null)
  const [saveKind, setSaveKind] = useState<PresetKind>(DEFAULT_KIND)
  const [theme, setTheme] = useState('')
  // Colour pop: built-in looks keep their character but accent colours (red heels, tattoos, hair) stay vivid.
  // Colour pop 0..100 (50 = the tuned accent boost, 100 = double): live on the applied look and on the thumbnails.
  const [pop, setPopState] = useState(() => {
    try {
      const v = Number(localStorage.getItem(POP_KEY))
      return localStorage.getItem(POP_KEY) === null || !Number.isFinite(v) ? 50 : Math.min(100, Math.max(0, v))
    } catch {
      return 50
    }
  })
  const popK = pop / 50
  const setPop = (v: number): void => {
    setPopState(v)
    try {
      localStorage.setItem(POP_KEY, String(v))
    } catch {
      /* not remembered */
    }
    const l = LOOKS.find((x) => x.id === p.applied)
    if (l && p.onRelook) p.onRelook(withPop(l.recipe, l.group, v / 50))
  }
  const glRef = useRef<{ gl: GradeGL; canvas: HTMLCanvasElement } | null>(null)
  const small = useMemo(() => (p.work ? shrinkWorking(p.work, THUMB) : null), [p.work])
  const tone = TONES.find((t) => t.id === p.tone) ?? TONES[0]

  // A look card shows the look with the current colour shift; a colour card shows the current look with that shift.
  const lookRecipe = (look: Recipe): Recipe => withLook(p.recipe, { ...look, temp: (look.temp ?? 0) + tone.temp, tint: (look.tint ?? 0) + tone.tint }, p.wb)
  const toneRecipe = (t: Tone): Recipe => sanitize({ ...p.recipe, temp: p.wb.temp + p.lookShift.temp + t.temp, tint: p.wb.tint + p.lookShift.tint + t.tint })

  const byGroup = (g: Look['group']): Card[] => LOOKS.filter((l) => l.group === g).map((l) => ({ id: l.id, name: l.name, sub: l.description, recipe: withPop(l.recipe, l.group, popK) }))
  const ai: Card[] = p.aiLooks.map((l, i) => ({ id: `ai-${i}`, name: l.name, sub: l.description, recipe: l.recipe }))
  const sections = LOOK_GROUPS.map((g) => ({ ...g, cards: byGroup(g.id) }))
  const mine: Card[] = p.presets.map((x) => ({ id: `preset-${x.id}`, name: x.name, recipe: x.recipe, presetId: x.id, full: x.full, sub: x.full ? (x.recipe.local || x.recipe.spots || x.recipe.strokes ? 'The whole edit, with local edits' : 'The whole edit') : undefined }))
  const tones: Card[] = TONES.map((t) => ({ id: `tone-${t.id}`, name: t.name, recipe: toneRecipe(t), swatch: t.swatch }))
  const looks = [...ai, ...sections.flatMap((g) => g.cards), ...mine]
  const jump = (id: string): void => document.getElementById(`lk-sec-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  const renders: { id: string; recipe: Recipe }[] = [...tones.map((c) => ({ id: c.id, recipe: c.recipe })), ...looks.map((c) => ({ id: c.id, recipe: c.full ? sanitize({ ...c.recipe, local: c.recipe.local ?? p.recipe.local, spots: c.recipe.spots ?? p.recipe.spots, strokes: c.recipe.strokes ?? p.recipe.strokes }) : lookRecipe(c.recipe) }))]
  const key = JSON.stringify(renders.map((r) => [r.id, r.recipe]))
  const renderOf = new Map(renders.map((r) => [r.id, r.recipe]))
  // Leaving the panel (or switching tool) ends any preview.
  useEffect(() => () => p.onPreview?.(null), []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    glRef.current?.gl.dispose()
    glRef.current = null
  }, [])

  useEffect(() => {
    if (!small) return
    let live = true
    const t = setTimeout(() => {
      if (!glRef.current) {
        const canvas = document.createElement('canvas')
        try {
          glRef.current = { gl: new GradeGL(canvas), canvas }
        } catch {
          return
        }
      }
      const { gl, canvas } = glRef.current
      gl.setImage(small)
      const out: Record<string, string> = {}
      const queue = [...renders]
      // A few per frame so the panel stays responsive.
      const step = (): void => {
        if (!live) return
        for (let n = 0; n < 4 && queue.length; n++) {
          const c = queue.shift()!
          gl.draw(prepare(c.recipe, p.base))
          out[c.id] = canvas.toDataURL('image/jpeg', 0.82)
        }
        setThumbs((cur) => ({ ...cur, ...out }))
        if (queue.length) requestAnimationFrame(step)
      }
      step()
    }, 250)
    return () => {
      live = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [small, key, p.base])

  const grid = (cards: Card[], cls = '') => (
    <div className={`lk-grid ${cls}`}>
      {cards.map((c) => {
        const on = c.id.startsWith('tone-') ? c.id === `tone-${tone.id}` : p.applied === c.id
        return (
          <button
            key={c.id}
            className={`lk-card ${on ? 'on' : ''}`}
            onPointerEnter={(e) => e.pointerType === 'mouse' && p.onPreview?.({ name: c.name, recipe: renderOf.get(c.id) ?? c.recipe })}
            onPointerLeave={() => p.onPreview?.(null)}
            onClick={() => (p.onPreview?.(null), c.id.startsWith('tone-') ? p.onTone(TONES.find((t) => `tone-${t.id}` === c.id)!) : p.onApply(c.id, c.recipe, c.full))}
            title={c.sub}
          >
            <span className="lk-img">
              {thumbs[c.id] ? <img src={thumbs[c.id]} alt="" /> : <span className="lk-ph" />}
              {c.swatch && <span className="lk-swatch" style={{ background: c.swatch }} />}
            </span>
            <span className="lk-name">{c.name}</span>
            {c.full && <span className="lk-full" title="The whole edit: light, white balance, colour, effects, radials">ALL</span>}
            {c.presetId !== undefined && (
              <span
                className="lk-del"
                role="button"
                aria-label={`Delete ${c.name}`}
                onClick={(e) => {
                  e.stopPropagation()
                  p.onDelete(c.presetId!)
                }}
              >
                <Icon name="close" size={11} />
              </span>
            )}
          </button>
        )
      })}
    </div>
  )

  return (
    <div className="lk rows">
      <AnimatePresence initial={false}>
        {p.applied && p.applied !== 'natural' && p.onStrength && (
          <motion.section className="lk-sec lk-strength" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            <Slider label={`Strength · ${looks.find((c) => c.id === p.applied)?.name ?? 'Look'}`} value={p.strength ?? 100} min={0} max={100} reset={100} fmt={(v) => `${Math.round(v)}%`} onChange={p.onStrength} />
          </motion.section>
        )}
      </AnimatePresence>
      <section className="lk-sec lk-pop">
        <Slider label="Colour pop" value={pop} min={0} max={100} reset={50} fmt={(v) => (v === 0 ? 'Off' : v === 50 ? 'Normal' : `${Math.round(v)}`)} onChange={setPop} />
        <p className="lk-pop-note">Richer reds, blues, greens and magentas in the built-in looks (tattoos, hair, red heels). Skin stays natural. 0 shows each look as designed.</p>
      </section>
      <nav className="lk-jump" aria-label="Look groups">
        {sections.map((g) => (
          <button key={g.id} onClick={() => jump(g.id)}>{g.title}</button>
        ))}
        {mine.length > 0 && <button onClick={() => jump('mine')}>My looks</button>}
      </nav>
      <section className="lk-sec">
        <div className="lk-h">
          <span>Suggested for this photo</span>
          <button className="tb lk-suggest" disabled={!p.aiReady || p.aiBusy} onClick={() => p.onSuggest(theme.trim() || undefined)} title="AI suggests looks that suit this photo">
            {p.aiBusy ? <span className="spin" /> : <Icon name="refresh" size={13} />} {ai.length ? 'More' : 'Suggest'}
          </button>
        </div>
        {p.aiReady && (
          <form
            className="lk-theme"
            onSubmit={(e) => {
              e.preventDefault()
              if (theme.trim() && !p.aiBusy) p.onSuggest(theme.trim())
            }}
          >
            <input value={theme} onChange={(e) => setTheme(e.target.value)} placeholder="Any style? neon, cyberpunk, 80s film…" maxLength={80} aria-label="Look style" />
            <button className="tb" type="submit" disabled={!theme.trim() || p.aiBusy}>Design</button>
          </form>
        )}
        {ai.length ? grid(ai) : <p className="lk-empty">{p.aiReady ? 'Let AI suggest looks that suit this photo, or type a style and it will design looks in that style.' : 'Add an AI key in the AI bar settings to get suggestions.'}</p>}
      </section>

      <section className="lk-sec">
        <div className="lk-h"><span>Colour</span><span className="lk-note">white balance, on top of your correction</span></div>
        {grid(tones, 'tones')}
      </section>

      {sections.map((g) => (
        <section key={g.id} className="lk-sec" id={`lk-sec-${g.id}`}>
          <div className="lk-h"><span>{g.title}</span>{g.note && <span className="lk-note">{g.note}</span>}</div>
          {grid(g.cards)}
        </section>
      ))}

      <section className="lk-sec" id="lk-sec-mine">
        <div className="lk-h">
          <span>My looks</span>
          {naming === null && (
            <button className="tb" onClick={() => setNaming('')} title="Save this edit as a preset: the whole edit, or only the look">
              <Icon name="plus" size={13} /> Save current
            </button>
          )}
        </div>
        <AnimatePresence initial={false}>
          {naming !== null && (
            <motion.form
              className="lk-save"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              onSubmit={(e) => {
                e.preventDefault()
                if (naming.trim()) p.onSave(naming.trim(), saveKind)
                setNaming(null)
              }}
            >
              <SaveKind kind={saveKind} onKind={setSaveKind} />
              <input autoFocus value={naming} onChange={(e) => setNaming(e.target.value)} placeholder="Name this look" maxLength={40} aria-label="Preset name" />
              <button className="tb primary" type="submit" disabled={!naming.trim()}>Save</button>
              <button className="tb" type="button" onClick={() => setNaming(null)}>Cancel</button>
            </motion.form>
          )}
        </AnimatePresence>
        {mine.length ? grid(mine) : <p className="lk-empty">Looks you save appear here and work on any photo.</p>}
      </section>
    </div>
  )
}
