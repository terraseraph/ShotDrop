import { useEffect, useRef } from 'react'
import type { Shot } from '@shared/types'
import type { Cull } from '@shared/cull'
import { motion } from 'motion/react'
import { api, dragProps } from '../api'
import { landIn } from '../motion'
import { Badges, SyncDots } from './Badges'

interface Props {
  shots: Shot[]
  selectedId: number | null
  freshIds: Set<number>
  follow: boolean
  cull?: Map<number, Cull>
  onSelect: (id: number) => void
  /** Multi-select (Edit): ticked photos, Ctrl+click toggles, Shift+click selects a range, or the corner box. */
  chosen?: number[]
  onChosen?: (ids: number[]) => void
  /** Shot id -> number of versions (Edit), shown as a badge when more than one. */
  versions?: Record<number, number>
}

export function Filmstrip({ shots, selectedId, freshIds, follow, cull, onSelect, chosen, onChosen, versions }: Props) {
  const picked = new Set(chosen ?? [])
  const toggle = (id: number): void => onChosen?.(picked.has(id) ? (chosen ?? []).filter((x) => x !== id) : [...(chosen ?? []), id])
  const strip = useRef<HTMLDivElement>(null)

  const first = useRef(true)
  useEffect(() => {
    strip.current?.querySelector('.thumb.selected')?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: first.current ? 'auto' : 'smooth' })
    first.current = false
  }, [selectedId])

  // Vertical wheel scrolls the strip sideways.
  useEffect(() => {
    const el = strip.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY
        e.preventDefault()
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const index = shots.findIndex((s) => s.id === selectedId)
  const atEnd = index === shots.length - 1

  return (
    <div className={`filmstrip ${onChosen ? 'can-choose' : ''} ${picked.size ? 'choosing' : ''}`}>
      <div className="film-scroll" ref={strip}>
        {shots.map((s) => {
          const c = cull?.get(s.id)
          const fresh = freshIds.has(s.id)
          return (
            <motion.button
              key={s.id}
              initial={fresh ? landIn.initial : false}
              animate={landIn.animate}
              transition={landIn.transition}
              className={`thumb ${s.id === selectedId ? 'selected' : ''} ${picked.has(s.id) ? 'chosen' : ''} ${s.flag === -1 || c?.soft || c?.blink ? 'dim' : ''}`}
              onClick={(e) => {
                if (onChosen && (e.ctrlKey || e.metaKey)) return toggle(s.id)
                if (onChosen && e.shiftKey) {
                  // Range from the open photo to this one, in strip order (added to what's ticked).
                  const a = shots.findIndex((x) => x.id === selectedId), b = shots.findIndex((x) => x.id === s.id)
                  const [lo, hi] = a < 0 ? [b, b] : [Math.min(a, b), Math.max(a, b)]
                  return onChosen([...new Set([...(chosen ?? []), ...shots.slice(lo, hi + 1).map((x) => x.id)])])
                }
                onSelect(s.id)
              }}
              title={s.name}
              aria-label={s.name}
              aria-current={s.id === selectedId}
            >
              {s.hasPreview ? <img src={api.thumbUrl(s)} alt="" loading="lazy" {...dragProps(s.id)} /> : <span className="thumb-empty">{s.name}</span>}
              <SyncDots sync={s.sync} />
              {onChosen && (
                <span
                  className={`thumb-check ${picked.has(s.id) ? 'on' : ''}`}
                  role="checkbox"
                  aria-checked={picked.has(s.id)}
                  aria-label={`Select ${s.name}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(s.id)
                  }}
                >
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                </span>
              )}
              <span className="b">
                <Badges shot={s} />
                {c?.soft && <span className="badge">soft</span>}
                {c?.blink && <span className="badge">eyes closed</span>}
                {c && c.size > 1 && c.best && <span className="badge best">best</span>}
                {s.edits?.length > 0 && <span className="badge edited">edited</span>}
                {(versions?.[s.id] ?? 0) > 1 && <span className="badge versions" title={`${versions![s.id]} versions`}>{versions![s.id]} versions</span>}
                {fresh && <span className="badge new">new</span>}
              </span>
            </motion.button>
          )
        })}
      </div>
      <div className="film-read">
        <span>{index >= 0 ? index + 1 : shots.length} / {shots.length}</span>
        <span style={{ color: follow && atEnd ? 'var(--live)' : 'var(--faint)' }}>{follow ? 'following latest' : 'browsing'}</span>
      </div>
    </div>
  )
}
