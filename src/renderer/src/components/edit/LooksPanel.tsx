import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { prepare, withLook, type Base, type Recipe } from '@shared/grade'
import { LOOKS } from '@shared/looks'
import type { Preset } from '../../api'
import { GradeGL, shrinkWorking, type Working } from '../../grade/gl'
import { Icon } from '../Icon'

export interface AiLook { name: string; description: string; recipe: Recipe }

interface Props {
  work: Working | null
  base: Base
  recipe: Recipe
  applied: string | null
  presets: Preset[]
  aiLooks: AiLook[]
  aiBusy: boolean
  aiReady: boolean
  onApply: (id: string, look: Recipe) => void
  onSuggest: () => void
  onSave: (name: string) => void
  onDelete: (id: number) => void
}

interface Card { id: string; name: string; sub?: string; recipe: Recipe; presetId?: number }

const THUMB = 240

/** The looks gallery: every card is the current photo rendered with that look (and the photo's own corrections). */
export function LooksPanel(p: Props) {
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [naming, setNaming] = useState<string | null>(null)
  const glRef = useRef<{ gl: GradeGL; canvas: HTMLCanvasElement } | null>(null)
  const small = useMemo(() => (p.work ? shrinkWorking(p.work, THUMB) : null), [p.work])

  const ai: Card[] = p.aiLooks.map((l, i) => ({ id: `ai-${i}`, name: l.name, sub: l.description, recipe: l.recipe }))
  const built: Card[] = LOOKS.map((l) => ({ id: l.id, name: l.name, sub: l.description, recipe: l.recipe }))
  const mine: Card[] = p.presets.map((x) => ({ id: `preset-${x.id}`, name: x.name, recipe: x.recipe, presetId: x.id }))
  const all = [...ai, ...built, ...mine]

  // Thumbnails depend on the photo's corrections and retouching (a look keeps those), not on its current look.
  const keep = JSON.stringify([p.recipe.exposure, p.recipe.temp, p.recipe.tint, p.recipe.local, p.recipe.spots])
  const cardsKey = all.map((c) => c.id + JSON.stringify(c.recipe)).join('|')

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
      // A few per frame so the panel stays responsive.
      const queue = [...all]
      const step = (): void => {
        if (!live) return
        for (let n = 0; n < 4 && queue.length; n++) {
          const c = queue.shift()!
          gl.draw(prepare(withLook(p.recipe, c.recipe), p.base))
          out[c.id] = canvas.toDataURL('image/jpeg', 0.82)
        }
        setThumbs({ ...out })
        if (queue.length) requestAnimationFrame(step)
      }
      step()
    }, 250)
    return () => {
      live = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [small, keep, cardsKey, p.base])

  const grid = (cards: Card[]) => (
    <div className="lk-grid">
      {cards.map((c) => (
        <button key={c.id} className={`lk-card ${p.applied === c.id ? 'on' : ''}`} onClick={() => p.onApply(c.id, c.recipe)} title={c.sub}>
          <span className="lk-img">{thumbs[c.id] ? <img src={thumbs[c.id]} alt="" /> : <span className="lk-ph" />}</span>
          <span className="lk-name">{c.name}</span>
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
      ))}
    </div>
  )

  return (
    <div className="lk">
      <section className="lk-sec">
        <div className="lk-h">
          <span>Suggested for this photo</span>
          <button className="tb lk-suggest" disabled={!p.aiReady || p.aiBusy} onClick={p.onSuggest} title="AI suggests looks that suit this photo">
            {p.aiBusy ? <span className="spin" /> : <Icon name="refresh" size={13} />} {ai.length ? 'More' : 'Suggest'}
          </button>
        </div>
        {ai.length ? grid(ai) : <p className="lk-empty">{p.aiReady ? 'Let AI suggest a few looks that would suit this photo.' : 'Add an AI key under Adjust to get suggestions.'}</p>}
      </section>

      <section className="lk-sec">
        <div className="lk-h"><span>Styles</span></div>
        {grid(built)}
      </section>

      <section className="lk-sec">
        <div className="lk-h">
          <span>My looks</span>
          {naming === null && (
            <button className="tb" onClick={() => setNaming('')} title="Save the current look (not exposure, white balance or retouching) as a preset">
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
                if (naming.trim()) p.onSave(naming.trim())
                setNaming(null)
              }}
            >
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
