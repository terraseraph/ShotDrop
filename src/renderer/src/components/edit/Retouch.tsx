import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { MAX_LOCAL, MAX_SPOTS, autoSource, type Radial, type Recipe, type Spot } from '@shared/grade'
import { Icon } from '../Icon'
import { Slider } from './Slider'

export type Sel = { kind: 'local' | 'spot'; i: number } | null
export type Adding = 'radial' | 'spot' | null

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

// ---------------------------------------------------------------- panel

interface PanelProps {
  recipe: Recipe
  update: (fn: (r: Recipe) => Recipe) => void
  sel: Sel
  setSel: (s: Sel) => void
  adding: Adding
  setAdding: (a: Adding) => void
  aiReady: boolean
  aiBusy: boolean
  reason: string | null
  onAi: (note: string) => void
}

/** Retouch tab: AI retouch, manual radials and spot heals, and the selected tool's settings. */
export function RetouchPanel(p: PanelProps) {
  const [note, setNote] = useState('')
  const locals = p.recipe.local ?? []
  const spots = p.recipe.spots ?? []
  const setLocal = (i: number, patch: Partial<Radial>): void =>
    p.update((r) => ({ ...r, local: (r.local ?? []).map((l, j) => (j === i ? { ...l, ...patch } : l)) }))
  const removeLocal = (i: number): void => {
    p.update((r) => ({ ...r, local: (r.local ?? []).filter((_, j) => j !== i) }))
    p.setSel(null)
  }
  const removeSpot = (i: number): void => {
    p.update((r) => ({ ...r, spots: (r.spots ?? []).filter((_, j) => j !== i) }))
    p.setSel(null)
  }
  const sl = p.sel?.kind === 'local' ? locals[p.sel.i] : undefined
  const sp = p.sel?.kind === 'spot' ? spots[p.sel.i] : undefined

  return (
    <div className="rt">
      <section className="ep-ai rt-ai">
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={600} placeholder="What should AI fix? e.g. “soften the background, remove the mark on her shoulder” (optional)" aria-label="Retouch request" />
        <button className="tb primary ep-ai-go" disabled={!p.aiReady || p.aiBusy} onClick={() => p.onAi(note)} title={p.aiReady ? 'AI places vignette, radial adjustments and spot heals' : 'Add an AI key under Adjust first'}>
          {p.aiBusy ? <><span className="spin dark" /> Retouching…</> : <><Icon name="edit" size={14} /> AI retouch</>}
        </button>
        <AnimatePresence>{p.reason && <motion.p className="ep-reason" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>{p.reason}</motion.p>}</AnimatePresence>
      </section>

      <div className="rt-tools">
        <button className={`tb ${p.adding === 'radial' ? 'on' : ''}`} disabled={locals.length >= MAX_LOCAL} onClick={() => p.setAdding(p.adding === 'radial' ? null : 'radial')}>
          <Icon name="plus" size={13} /> Radial
        </button>
        <button className={`tb ${p.adding === 'spot' ? 'on' : ''}`} disabled={spots.length >= MAX_SPOTS} onClick={() => p.setAdding(p.adding === 'spot' ? null : 'spot')}>
          <Icon name="plus" size={13} /> Spot heal
        </button>
      </div>
      {p.adding && <p className="rt-hint">Click the photo to place a {p.adding === 'radial' ? 'radial adjustment' : 'spot heal'}.</p>}

      <div className="rt-list">
        {locals.map((l, i) => (
          <button key={`l${i}`} className={`rt-item ${p.sel?.kind === 'local' && p.sel.i === i ? 'on' : ''}`} onClick={() => p.setSel({ kind: 'local', i })}>
            <span className="rt-dot radial" />
            <span className="rt-label">{l.label || `Radial ${i + 1}`}</span>
            <span className="rt-x" role="button" aria-label="Remove" onClick={(e) => { e.stopPropagation(); removeLocal(i) }}><Icon name="close" size={11} /></span>
          </button>
        ))}
        {spots.map((_, i) => (
          <button key={`s${i}`} className={`rt-item ${p.sel?.kind === 'spot' && p.sel.i === i ? 'on' : ''}`} onClick={() => p.setSel({ kind: 'spot', i })}>
            <span className="rt-dot spot" />
            <span className="rt-label">Spot {i + 1}</span>
            <span className="rt-x" role="button" aria-label="Remove" onClick={(e) => { e.stopPropagation(); removeSpot(i) }}><Icon name="close" size={11} /></span>
          </button>
        ))}
        {!locals.length && !spots.length && <p className="lk-empty">No local edits yet. Use AI retouch, or add a radial or spot heal.</p>}
      </div>

      {sl && p.sel && (
        <div className="rt-props">
          <Slider label="Exposure" value={sl.exposure ?? 0} min={-3} max={3} step={0.05} fmt={(v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}`} onChange={(v) => setLocal(p.sel!.i, { exposure: v })} />
          <Slider label="Temp" value={sl.temp ?? 0} track="linear-gradient(90deg,#4a7fd4,#d8d8d8,#e3b23c)" onChange={(v) => setLocal(p.sel!.i, { temp: v })} />
          <Slider label="Saturation" value={sl.saturation ?? 0} onChange={(v) => setLocal(p.sel!.i, { saturation: v })} />
          <Slider label="Clarity" value={sl.clarity ?? 0} onChange={(v) => setLocal(p.sel!.i, { clarity: v })} />
          <Slider label="Blur" value={sl.blur ?? 0} min={0} max={100} onChange={(v) => setLocal(p.sel!.i, { blur: v })} />
          <Slider label="Size" value={Math.round(sl.r * 100)} min={1} max={100} reset={20} fmt={(v) => `${v}%`} onChange={(v) => setLocal(p.sel!.i, { r: v / 100 })} />
          <Slider label="Feather" value={sl.feather ?? 50} min={0} max={100} reset={50} onChange={(v) => setLocal(p.sel!.i, { feather: v })} />
          <label className="rt-check">
            <input type="checkbox" checked={!!sl.invert} onChange={(e) => setLocal(p.sel!.i, { invert: e.target.checked })} /> Apply outside the circle
          </label>
        </div>
      )}
      {sp && p.sel && (
        <div className="rt-props">
          <Slider
            label="Size"
            value={Math.round(sp.r * 1000)}
            min={3}
            max={80}
            reset={15}
            fmt={(v) => `${(v / 10).toFixed(1)}%`}
            onChange={(v) => p.update((r) => ({ ...r, spots: (r.spots ?? []).map((s, j) => (j === p.sel!.i ? { ...s, r: v / 1000 } : s)) }))}
          />
          <p className="rt-hint">Drag the dashed circle to choose where the patch comes from.</p>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- overlay on the photo

interface OverlayProps {
  /** Working image size, for the aspect ratio. */
  w: number
  h: number
  recipe: Recipe
  update: (fn: (r: Recipe) => Recipe) => void
  sel: Sel
  setSel: (s: Sel) => void
  adding: Adding
  setAdding: (a: Adding) => void
}

type Drag = { what: 'center' | 'edge' | 'spot' | 'source'; kind: 'local' | 'spot'; i: number }

/** Handles for the radials and spot heals, drawn over the photo where object-fit: contain puts it. */
export function RetouchOverlay(o: OverlayProps) {
  const box = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState({ cw: 0, ch: 0 })
  const drag = useRef<Drag | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ cw: el.clientWidth, ch: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const a = o.w / o.h
  const dw = size.cw / size.ch > a ? size.ch * a : size.cw
  const dh = dw / a
  const ox = (size.cw - dw) / 2, oy = (size.ch - dh) / 2
  const long = Math.max(dw, dh)
  const X = (x: number): number => ox + x * dw
  const Y = (y: number): number => oy + y * dh
  const toImg = (e: React.PointerEvent): { x: number; y: number } => {
    const r = box.current!.getBoundingClientRect()
    return { x: (e.clientX - r.left - ox) / dw, y: (e.clientY - r.top - oy) / dh }
  }

  const down = (e: React.PointerEvent): void => {
    if (!o.adding) {
      o.setSel(null)
      return
    }
    const { x, y } = toImg(e)
    if (x < 0 || x > 1 || y < 0 || y > 1) return
    if (o.adding === 'radial') {
      o.update((r) => ({ ...r, local: [...(r.local ?? []), { x, y, r: 0.2, feather: 60, exposure: 0.3 }] }))
      o.setSel({ kind: 'local', i: o.recipe.local?.length ?? 0 })
    } else {
      const s: Spot = { x, y, r: 0.015, ...autoSource({ x, y, r: 0.015 }) }
      o.update((r) => ({ ...r, spots: [...(r.spots ?? []), s] }))
      o.setSel({ kind: 'spot', i: o.recipe.spots?.length ?? 0 })
    }
    o.setAdding(null)
  }

  const start = (d: Drag) => (e: React.PointerEvent): void => {
    e.stopPropagation()
    drag.current = d
    o.setSel({ kind: d.kind, i: d.i })
    box.current?.setPointerCapture(e.pointerId)
  }
  const move = (e: React.PointerEvent): void => {
    const d = drag.current
    if (!d) return
    const { x, y } = toImg(e)
    const cx = clamp01(x), cy = clamp01(y)
    o.update((r) => {
      if (d.kind === 'local') {
        return {
          ...r,
          local: (r.local ?? []).map((l, j) => {
            if (j !== d.i) return l
            if (d.what === 'edge') return { ...l, r: Math.min(1, Math.max(0.01, Math.hypot((x - l.x) * dw, (y - l.y) * dh) / long)) }
            return { ...l, x: cx, y: cy }
          })
        }
      }
      return {
        ...r,
        spots: (r.spots ?? []).map((s, j) => {
          if (j !== d.i) return s
          if (d.what === 'source') return { ...s, sx: cx, sy: cy }
          return { ...s, x: cx, y: cy, sx: clamp01(s.sx + (cx - s.x)), sy: clamp01(s.sy + (cy - s.y)) }
        })
      }
    })
  }
  const up = (e: React.PointerEvent): void => {
    drag.current = null
    box.current?.releasePointerCapture?.(e.pointerId)
  }

  return (
    <svg ref={box} className={`rt-overlay ${o.adding ? 'adding' : ''}`} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      {size.cw > 0 &&
        (o.recipe.local ?? []).map((l, i) => {
          const on = o.sel?.kind === 'local' && o.sel.i === i
          const R = l.r * long
          return (
            <g key={`l${i}`} className={`rt-radial ${on ? 'on' : ''} ${l.invert ? 'inv' : ''}`}>
              <circle cx={X(l.x)} cy={Y(l.y)} r={R} className="ring" onPointerDown={start({ what: 'center', kind: 'local', i })} />
              {(l.feather ?? 50) > 0 && <circle cx={X(l.x)} cy={Y(l.y)} r={R * (1 - (l.feather ?? 50) / 100)} className="feather" />}
              <circle cx={X(l.x)} cy={Y(l.y)} r={on ? 7 : 5} className="pin" onPointerDown={start({ what: 'center', kind: 'local', i })} />
              {on && <circle cx={X(l.x) + R} cy={Y(l.y)} r={6} className="edge" onPointerDown={start({ what: 'edge', kind: 'local', i })} />}
            </g>
          )
        })}
      {size.cw > 0 &&
        (o.recipe.spots ?? []).map((s, i) => {
          const on = o.sel?.kind === 'spot' && o.sel.i === i
          const R = Math.max(4, s.r * long)
          return (
            <g key={`s${i}`} className={`rt-spot ${on ? 'on' : ''}`}>
              {on && <line x1={X(s.x)} y1={Y(s.y)} x2={X(s.sx)} y2={Y(s.sy)} className="link" />}
              {on && <circle cx={X(s.sx)} cy={Y(s.sy)} r={R} className="source" onPointerDown={start({ what: 'source', kind: 'spot', i })} />}
              <circle cx={X(s.x)} cy={Y(s.y)} r={R} className="ring" onPointerDown={start({ what: 'spot', kind: 'spot', i })} />
            </g>
          )
        })}
    </svg>
  )
}
