import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { MAX_LOCAL, MAX_SPOTS, MAX_STROKES, planSpot, snapSpot, type Radial, type Recipe, type Sampler, type Spot, type Stroke } from '@shared/grade'
import { Icon } from '../Icon'
import { Slider } from './Slider'

export type Sel = { kind: 'local' | 'spot' | 'stroke'; i: number } | null
export type Adding = 'radial' | 'spot' | 'dodge' | 'burn' | null
/** size % of long edge, strength 0..100, soft 0..100; marks: draw the dodge & burn strokes over the photo. */
export interface Brush { size: number; strength: number; soft: number; marks?: boolean }

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

// ---------------------------------------------------------------- panel

interface PanelProps {
  recipe: Recipe
  update: (fn: (r: Recipe) => Recipe) => void
  sel: Sel
  setSel: (s: Sel) => void
  adding: Adding
  setAdding: (a: Adding) => void
  brush: Brush
  setBrush: (b: Brush) => void
  /** Reads the working image, for heal source search. */
  sampler: { sample: Sampler; w: number; h: number } | null
  /** Optional: the AI retouch section (Edit's AI edit covers it now). */
  aiReady?: boolean
  aiBusy?: boolean
  reason?: string | null
  onAi?: (note: string, passes: number) => void
}

const PASSES_KEY = 'shotdrop.edit.passes'

/** Retouch tab: AI retouch, radials, spot fixes, dodge & burn, and the selected tool's settings. */
export function RetouchPanel(p: PanelProps) {
  const [note, setNote] = useState('')
  const [passes, setPasses] = useState(() => {
    try {
      return Math.min(3, Math.max(1, Number(localStorage.getItem(PASSES_KEY)) || 2))
    } catch {
      return 2
    }
  })
  const locals = p.recipe.local ?? []
  const spots = p.recipe.spots ?? []
  const strokes = p.recipe.strokes ?? []
  const setLocal = (i: number, patch: Partial<Radial>): void =>
    p.update((r) => ({ ...r, local: (r.local ?? []).map((l, j) => (j === i ? { ...l, ...patch } : l)) }))
  const setSpot = (i: number, patch: Partial<Spot>): void =>
    p.update((r) => ({ ...r, spots: (r.spots ?? []).map((s, j) => (j === i ? { ...s, ...patch } : s)) }))
  const remove = (kind: 'local' | 'spots' | 'strokes', i: number): void => {
    p.update((r) => ({ ...r, [kind]: ((r[kind] as unknown[]) ?? []).filter((_, j) => j !== i) }))
    p.setSel(null)
  }
  const sl = p.sel?.kind === 'local' ? locals[p.sel.i] : undefined
  const sp = p.sel?.kind === 'spot' ? spots[p.sel.i] : undefined
  const st = p.sel?.kind === 'stroke' ? strokes[p.sel.i] : undefined
  const brushing = p.adding === 'dodge' || p.adding === 'burn'

  const item = (kind: Sel extends null ? never : NonNullable<Sel>['kind'], i: number, label: string, dot: string, listKey: 'local' | 'spots' | 'strokes') => (
    <button key={`${kind}${i}`} className={`rt-item ${p.sel?.kind === kind && p.sel.i === i ? 'on' : ''}`} onClick={() => p.setSel({ kind, i })}>
      <span className={`rt-dot ${dot}`} />
      <span className="rt-label">{label}</span>
      <span
        className={`rt-eye ${((p.recipe[listKey] as { off?: boolean }[] | undefined)?.[i]?.off) ? 'off' : ''}`}
        role="button"
        aria-label="Show or hide"
        title="Show / hide"
        onClick={(e) => {
          e.stopPropagation()
          p.update((r) => ({ ...r, [listKey]: ((r[listKey] as { off?: boolean }[]) ?? []).map((x, j) => (j === i ? { ...x, off: !x.off } : x)) }))
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </span>
      <span className="rt-x" role="button" aria-label="Remove" onClick={(e) => { e.stopPropagation(); remove(listKey, i) }}><Icon name="close" size={11} /></span>
    </button>
  )

  return (
    <div className="rt">
      {p.onAi && <section className="ep-ai rt-ai">
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={600} placeholder="What should AI fix? e.g. “soften the background, fill the missing paint on the wall” (optional)" aria-label="Retouch request" />
        <div className="rt-ai-row">
          <button className="tb primary ep-ai-go" disabled={!p.aiReady || p.aiBusy} onClick={() => p.onAi?.(note, passes)} title={p.aiReady ? 'AI places vignette, radials, spot fixes and dodge & burn' : 'Add an AI key under Adjust first'}>
            {p.aiBusy ? <><span className="spin dark" /> Retouching…</> : <><Icon name="edit" size={14} /> AI retouch</>}
          </button>
          <div className="seg rt-passes" role="radiogroup" aria-label="AI passes" title="Passes: after the first, AI reviews its own result and corrects it">
            {[1, 2, 3].map((n) => (
              <button
                key={n}
                role="radio"
                aria-checked={passes === n}
                className={passes === n ? 'on' : ''}
                onClick={() => {
                  setPasses(n)
                  try {
                    localStorage.setItem(PASSES_KEY, String(n))
                  } catch {
                    /* not remembered */
                  }
                }}
              >
                {n}×
              </button>
            ))}
          </div>
        </div>
        <AnimatePresence>{p.reason && <motion.p className="ep-reason" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>{p.reason}</motion.p>}</AnimatePresence>
      </section>}

      <div className="rt-tools four">
        <button className={`tb ${p.adding === 'radial' ? 'on' : ''}`} disabled={locals.length >= MAX_LOCAL} onClick={() => p.setAdding(p.adding === 'radial' ? null : 'radial')}>
          <Icon name="plus" size={13} /> Radial
        </button>
        <button className={`tb ${p.adding === 'spot' ? 'on' : ''}`} disabled={spots.length >= MAX_SPOTS} onClick={() => p.setAdding(p.adding === 'spot' ? null : 'spot')}>
          <Icon name="plus" size={13} /> Spot fix
        </button>
        <button className={`tb ${p.adding === 'dodge' ? 'on' : ''}`} disabled={strokes.length >= MAX_STROKES} onClick={() => p.setAdding(p.adding === 'dodge' ? null : 'dodge')} title="Brush to lighten">
          <span className="rt-sw dodge" /> Dodge
        </button>
        <button className={`tb ${p.adding === 'burn' ? 'on' : ''}`} disabled={strokes.length >= MAX_STROKES} onClick={() => p.setAdding(p.adding === 'burn' ? null : 'burn')} title="Brush to darken">
          <span className="rt-sw burn" /> Burn
        </button>
      </div>
      {p.adding === 'radial' && <p className="rt-hint">Click the photo to place a radial adjustment.</p>}
      {p.adding === 'spot' && <p className="rt-hint">Click a mark or blemish. ShotDrop finds a matching patch nearby.</p>}
      {brushing && (
        <div className="rt-props">
          <p className="rt-hint">Paint on the photo to {p.adding === 'dodge' ? 'lighten' : 'darken'}. Each stroke can be removed below.</p>
          <Slider label="Brush size" value={p.brush.size} min={0.5} max={15} step={0.5} reset={3} fmt={(v) => `${v}%`} onChange={(v) => p.setBrush({ ...p.brush, size: v })} />
          <Slider label="Strength" value={p.brush.strength} min={5} max={100} reset={30} onChange={(v) => p.setBrush({ ...p.brush, strength: v })} />
          <Slider label="Softness" value={p.brush.soft} min={0} max={100} reset={60} onChange={(v) => p.setBrush({ ...p.brush, soft: v })} />
        </div>
      )}
      {(brushing || strokes.length > 0) && (
        <label className="rt-check rt-marks" title="Hide the stroke lines to judge the effect; a selected stroke still shows">
          <input type="checkbox" checked={p.brush.marks !== false} onChange={(e) => p.setBrush({ ...p.brush, marks: e.target.checked })} />
          Show dodge &amp; burn marks <span className="key">M</span>
        </label>
      )}

      <div className="rt-list">
        {locals.map((l, i) => item('local', i, l.label || `Radial ${i + 1}`, 'radial', 'local'))}
        {spots.map((s, i) => item('spot', i, `${s.mode === 'fill' ? 'Fill' : 'Heal'} ${i + 1}`, 'spot', 'spots'))}
        {strokes.map((s, i) => item('stroke', i, `${s.amount > 0 ? 'Dodge' : 'Burn'} ${i + 1}`, s.amount > 0 ? 'dodge' : 'burn', 'strokes'))}
        {!locals.length && !spots.length && !strokes.length && <p className="lk-empty">No local edits yet. Add a radial, spot fix or dodge & burn, or ask AI.</p>}
        {strokes.length > 1 && (
          <button className="tb rt-clear" onClick={() => { p.update((r) => ({ ...r, strokes: [] })); p.setSel(null) }}>
            Clear all dodge & burn
          </button>
        )}
      </div>

      {sl && p.sel && (
        <div className="rt-props">
          <Slider label="Exposure" value={sl.exposure ?? 0} min={-3} max={3} step={0.05} fmt={(v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}`} onChange={(v) => setLocal(p.sel!.i, { exposure: v })} />
          <Slider label="Temp" value={sl.temp ?? 0} track="linear-gradient(90deg,#4a7fd4,#d8d8d8,#e3b23c)" onChange={(v) => setLocal(p.sel!.i, { temp: v })} />
          <Slider label="Tint" value={sl.tint ?? 0} track="linear-gradient(90deg,#4caf6a,#d8d8d8,#c255c9)" onChange={(v) => setLocal(p.sel!.i, { tint: v })} />
          <Slider label="Saturation" value={sl.saturation ?? 0} onChange={(v) => setLocal(p.sel!.i, { saturation: v })} />
          <div className="rt-colour">
            <span className="ep-swatch" style={{ background: sl.colour ? `hsl(${sl.hue ?? 30} 70% 55%)` : 'var(--panel-3)' }} />
            <span>Colour wash</span>
          </div>
          <Slider label="Hue" value={sl.hue ?? 30} min={0} max={360} reset={30} track="linear-gradient(90deg,hsl(0 70% 50%),hsl(60 70% 50%),hsl(120 70% 50%),hsl(180 70% 50%),hsl(240 70% 50%),hsl(300 70% 50%),hsl(360 70% 50%))" fmt={(v) => `${Math.round(v)}°`} onChange={(v) => setLocal(p.sel!.i, { hue: v, colour: sl.colour || 25 })} />
          <Slider label="Amount" value={sl.colour ?? 0} min={0} max={100} onChange={(v) => setLocal(p.sel!.i, { colour: v, hue: sl.hue ?? 30 })} />
          <Slider label="Clarity" value={sl.clarity ?? 0} onChange={(v) => setLocal(p.sel!.i, { clarity: v })} />
          <Slider label="Blur" value={sl.blur ?? 0} min={0} max={100} onChange={(v) => setLocal(p.sel!.i, { blur: v })} />
          <Slider label="Size" value={Math.round(sl.r * 100)} min={1} max={100} reset={20} fmt={(v) => `${v}%`} onChange={(v) => setLocal(p.sel!.i, { r: v / 100 })} />
          <Slider label="Feather" value={sl.feather ?? 50} min={0} max={100} reset={50} onChange={(v) => setLocal(p.sel!.i, { feather: v })} />
          <Slider
            label="Stretch"
            value={sl.e ?? 1}
            min={1}
            max={8}
            step={0.05}
            reset={1}
            fmt={(v) => (v <= 1.02 ? 'Round' : `${v.toFixed(1)}×`)}
            onChange={(v) => setLocal(p.sel!.i, v <= 1.02 ? { e: undefined, a: undefined } : { e: v })}
          />
          {(sl.e ?? 1) > 1.02 && (
            <Slider label="Angle" value={sl.a ?? 0} min={-90} max={90} reset={0} fmt={(v) => `${Math.round(v)}°`} onChange={(v) => setLocal(p.sel!.i, { a: v })} />
          )}
          <label className="rt-check">
            <input type="checkbox" checked={!!sl.invert} onChange={(e) => setLocal(p.sel!.i, { invert: e.target.checked })} /> Apply outside the circle
          </label>
        </div>
      )}
      {sp && p.sel && (
        <div className="rt-props">
          <div className="seg rt-mode" role="radiogroup" aria-label="Spot fix mode">
            <button role="radio" aria-checked={sp.mode !== 'fill'} className={sp.mode !== 'fill' ? 'on' : ''} onClick={() => setSpot(p.sel!.i, { mode: undefined })} title="Copy a matching nearby patch (textured areas)">Heal</button>
            <button role="radio" aria-checked={sp.mode === 'fill'} className={sp.mode === 'fill' ? 'on' : ''} onClick={() => setSpot(p.sel!.i, { mode: 'fill' })} title="Paint in from the surroundings (walls, sky, plain fabric)">Smooth fill</button>
          </div>
          <Slider
            label="Size"
            value={Math.round(sp.r * 1000)}
            min={3}
            max={80}
            reset={15}
            fmt={(v) => `${(v / 10).toFixed(1)}%`}
            onChange={(v) => setSpot(p.sel!.i, { r: v / 1000 })}
          />
          <Slider
            label="Stretch"
            value={sp.e ?? 1}
            min={1}
            max={8}
            step={0.05}
            reset={1}
            fmt={(v) => (v <= 1.02 ? 'Round' : `${v.toFixed(1)}×`)}
            onChange={(v) => setSpot(p.sel!.i, v <= 1.02 ? { e: undefined, a: undefined } : { e: v })}
          />
          {(sp.e ?? 1) > 1.02 && (
            <Slider label="Angle" value={sp.a ?? 0} min={-90} max={90} reset={0} fmt={(v) => `${Math.round(v)}°`} onChange={(v) => setSpot(p.sel!.i, { a: v })} />
          )}
          {sp.mode !== 'fill' && (
            <>
              <button className="tb rt-find" disabled={!p.sampler} onClick={() => p.sampler && setSpot(p.sel!.i, planSpot(sp, p.sampler.w, p.sampler.h, p.sampler.sample))}>
                <Icon name="refresh" size={13} /> Find a better source
              </button>
              <p className="rt-hint">Or drag the dashed outline to choose where the patch comes from. Drag the blue dot on the spot to stretch it into an oval.</p>
            </>
          )}
        </div>
      )}
      {st && p.sel && (
        <div className="rt-props">
          <Slider
            label="Strength"
            value={Math.abs(st.amount)}
            min={5}
            max={100}
            reset={30}
            onChange={(v) => p.update((r) => ({ ...r, strokes: (r.strokes ?? []).map((s, j) => (j === p.sel!.i ? { ...s, amount: Math.sign(s.amount) * v } : s)) }))}
          />
          <Slider
            label="Softness"
            value={st.soft ?? 60}
            min={0}
            max={100}
            reset={60}
            onChange={(v) => p.update((r) => ({ ...r, strokes: (r.strokes ?? []).map((s, j) => (j === p.sel!.i ? { ...s, soft: v } : s)) }))}
          />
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
  brush: Brush
  sampler: { sample: Sampler; w: number; h: number } | null
  /** Show outlines only while the pointer is over the photo. */
  auto?: boolean
  /** Preview zoom (the overlay is scaled with the photo): handles are drawn this much smaller to stay the same on screen. */
  zoom?: number
}

type Drag = { what: 'center' | 'edge' | 'inner' | 'spot' | 'source' | 'stretch' | 'size'; kind: 'local' | 'spot'; i: number }

/** Handles for the radials, spot fixes and dodge & burn strokes, drawn over the photo where object-fit: contain puts it. */
export function RetouchOverlay(o: OverlayProps) {
  const box = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState({ cw: 0, ch: 0 })
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null)
  const [live, setLive] = useState<[number, number][] | null>(null)
  const drag = useRef<Drag | null>(null)
  const painting = useRef<[number, number][] | null>(null)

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
  // The overlay is CSS-scaled with the photo when zoomed: client pixels -> its own layout pixels.
  const local = (e: React.PointerEvent): { x: number; y: number } => {
    const r = box.current!.getBoundingClientRect(), k = r.width / (size.cw || r.width)
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k }
  }
  const toImg = (e: React.PointerEvent): { x: number; y: number } => {
    const p = local(e)
    return { x: (p.x - ox) / dw, y: (p.y - oy) / dh }
  }
  const hs = 1 / Math.max(1, o.zoom ?? 1)
  const brushing = o.adding === 'dodge' || o.adding === 'burn'
  const plan = (s: Spot, keepSource = false): Spot => (o.sampler && s.mode !== 'fill' ? { ...s, ...planSpot(s, o.sampler.w, o.sampler.h, o.sampler.sample, keepSource) } : s)

  const down = (e: React.PointerEvent): void => {
    const { x, y } = toImg(e)
    if (brushing) {
      if (x < 0 || x > 1 || y < 0 || y > 1) return
      painting.current = [[clamp01(x), clamp01(y)]]
      setLive(painting.current)
      box.current?.setPointerCapture(e.pointerId)
      return
    }
    if (!o.adding) {
      o.setSel(null)
      return
    }
    if (x < 0 || x > 1 || y < 0 || y > 1) return
    if (o.adding === 'radial') {
      o.update((r) => ({ ...r, local: [...(r.local ?? []), { x, y, r: 0.2, feather: 60, exposure: 0.3 }] }))
      o.setSel({ kind: 'local', i: o.recipe.local?.length ?? 0 })
    } else if (o.adding === 'spot') {
      // Snap onto the mark under the click (and size to it); heal where the surroundings are busy, else fill.
      const sn = o.sampler ? snapSpot({ x, y, r: 0.012 }, o.sampler.w, o.sampler.h, o.sampler.sample, 0.015) : { x, y, r: 0.015, busy: true, found: false }
      const s = plan({ x: sn.x, y: sn.y, r: sn.r, sx: sn.x, sy: sn.y, mode: sn.busy ? undefined : 'fill' })
      o.update((r) => ({ ...r, spots: [...(r.spots ?? []), s] }))
      o.setSel({ kind: 'spot', i: o.recipe.spots?.length ?? 0 })
    }
    o.setAdding(null)
  }

  const start = (d: Drag) => (e: React.PointerEvent): void => {
    // While placing a tool, clicks on existing ones fall through to the photo: a spot can go inside a radial.
    if (brushing || o.adding) return
    e.stopPropagation()
    drag.current = d
    o.setSel({ kind: d.kind, i: d.i })
    box.current?.setPointerCapture(e.pointerId)
  }
  const move = (e: React.PointerEvent): void => {
    const { x, y } = toImg(e)
    if (brushing) setCursor(local(e))
    if (painting.current) {
      const last = painting.current[painting.current.length - 1]
      // Keep points about a quarter brush apart: smooth strokes, small recipes.
      if (Math.hypot((x - last[0]) * dw, (y - last[1]) * dh) > Math.max(2, (o.brush.size / 100) * long * 0.25)) {
        painting.current = [...painting.current, [clamp01(x), clamp01(y)]]
        setLive(painting.current)
      }
      return
    }
    const d = drag.current
    if (!d) return
    const cx = clamp01(x), cy = clamp01(y)
    o.update((r) => {
      if (d.kind === 'local') {
        return {
          ...r,
          local: (r.local ?? []).map((l, j) => {
            if (j !== d.i) return l
            const dist = Math.hypot((x - l.x) * dw, (y - l.y) * dh)
            // Side handle: the width (r). Stretch handle: the oval's length and angle.
            if (d.what === 'edge') return { ...l, r: Math.min(1, Math.max(0.01, dist / long)) }
            if (d.what === 'stretch') {
              const e = Math.min(8, Math.max(1, dist / (l.r * long)))
              return e < 1.05 ? { ...l, e: undefined, a: undefined } : { ...l, e: Math.round(e * 100) / 100, a: Math.round((Math.atan2((y - l.y) * dh, (x - l.x) * dw) * 180) / Math.PI) }
            }
            // The inner ring is where the effect is full strength: its size (along the long axis) sets the feather.
            if (d.what === 'inner') return { ...l, feather: Math.round(Math.min(100, Math.max(0, 100 * (1 - dist / (l.r * (l.e ?? 1) * long))))) }
            return { ...l, x: cx, y: cy }
          })
        }
      }
      return {
        ...r,
        spots: (r.spots ?? []).map((s, j) => {
          if (j !== d.i) return s
          if (d.what === 'source') return { ...s, sx: cx, sy: cy }
          // The stretch handle sets the oval's length and angle; the side handle its width.
          const px = (x - s.x) * dw, py = (y - s.y) * dh, dist = Math.hypot(px, py)
          if (d.what === 'stretch') {
            const e = Math.min(8, Math.max(1, dist / (s.r * long)))
            return e < 1.05 ? { ...s, e: undefined, a: undefined } : { ...s, e: Math.round(e * 100) / 100, a: Math.round((Math.atan2(py, px) * 180) / Math.PI) }
          }
          if (d.what === 'size') return { ...s, r: Math.min(0.08, Math.max(0.003, dist / long)) }
          return { ...s, x: cx, y: cy, sx: clamp01(s.sx + (cx - s.x)), sy: clamp01(s.sy + (cy - s.y)) }
        })
      }
    })
  }
  const up = (e: React.PointerEvent): void => {
    if (painting.current) {
      const pts = painting.current.slice(0, 400)
      painting.current = null
      setLive(null)
      const stroke: Stroke = { pts, r: o.brush.size / 100 / 2, amount: (o.adding === 'burn' ? -1 : 1) * o.brush.strength, soft: o.brush.soft }
      o.update((r) => ({ ...r, strokes: [...(r.strokes ?? []), stroke] }))
    }
    const d = drag.current
    drag.current = null
    box.current?.releasePointerCapture?.(e.pointerId)
    // A moved spot looks for a new source; a moved source keeps its place and just re-matches colour.
    if (d?.kind === 'spot') o.update((r) => ({ ...r, spots: (r.spots ?? []).map((s, j) => (j === d.i ? plan(s, d.what === 'source') : s)) }))
  }

  return (
    <svg
      ref={box}
      className={`rt-overlay ${o.adding ? 'adding' : ''} ${brushing ? 'brushing' : ''} ${o.auto && !o.adding ? 'auto' : ''}`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onPointerLeave={() => setCursor(null)}
    >
      {size.cw > 0 &&
        (o.recipe.strokes ?? []).map((s, i) => {
          const on = o.sel?.kind === 'stroke' && o.sel.i === i
          if (o.brush.marks === false && !on) return null
          return (
            <polyline
              key={`k${i}`}
              className={`rt-stroke ${s.amount > 0 ? 'dodge' : 'burn'} ${on ? 'on' : ''}`}
              points={(s.pts.length === 1 ? [s.pts[0], s.pts[0]] : s.pts).map(([x, y]) => `${X(x)},${Y(y)}`).join(' ')}
              strokeWidth={on ? Math.max(2, s.r * 2 * long) : 1.5}
              onPointerDown={(e) => {
                if (brushing || o.adding) return
                e.stopPropagation()
                o.setSel({ kind: 'stroke', i })
              }}
            />
          )
        })}
      {live && (
        <polyline
          className={`rt-stroke live ${o.adding === 'burn' ? 'burn' : 'dodge'} ${o.brush.marks === false ? 'thin' : ''}`}
          points={(live.length === 1 ? [live[0], live[0]] : live).map(([x, y]) => `${X(x)},${Y(y)}`).join(' ')}
          strokeWidth={o.brush.marks === false ? 1.5 : (o.brush.size / 100) * long}
        />
      )}
      {size.cw > 0 &&
        (o.recipe.local ?? []).map((l, i) => {
          const on = o.sel?.kind === 'local' && o.sel.i === i
          const R = l.r * long, E = l.e ?? 1, ang = l.a ?? 0, rad = (ang * Math.PI) / 180, ca = Math.cos(rad), sa = Math.sin(rad)
          const cx = X(l.x), cy = Y(l.y), inner = 1 - (l.feather ?? 50) / 100
          const oval = (k: number, cls: string, d?: Drag) => (
            <ellipse cx={cx} cy={cy} rx={R * E * k} ry={R * k} transform={`rotate(${ang} ${cx} ${cy})`} className={cls} onPointerDown={d ? start(d) : undefined} />
          )
          return (
            <g key={`l${i}`} className={`rt-radial ${on ? 'on' : ''} ${l.invert ? 'inv' : ''}`}>
              {oval(1, 'ring')}
              {oval(1, 'hit', { what: 'center', kind: 'local', i })}
              {(l.feather ?? 50) > 0 && oval(inner, 'feather')}
              {on && (
                <circle cx={cx - R * E * inner * ca} cy={cy - R * E * inner * sa} r={(5) * hs} className="inner" onPointerDown={start({ what: 'inner', kind: 'local', i })}>
                  <title>Drag to set where the effect fades out (feather)</title>
                </circle>
              )}
              <circle cx={cx} cy={cy} r={(on ? 7 : 5) * hs} className="pin" onPointerDown={start({ what: 'center', kind: 'local', i })} />
              {on && (
                <>
                  <circle cx={cx + R * E * ca} cy={cy + R * E * sa} r={(6) * hs} className="stretch" onPointerDown={start({ what: 'stretch', kind: 'local', i })}>
                    <title>Drag to stretch into an oval and turn it</title>
                  </circle>
                  <circle cx={cx - R * sa} cy={cy + R * ca} r={(6) * hs} className="edge" onPointerDown={start({ what: 'edge', kind: 'local', i })}>
                    <title>Drag to change the size</title>
                  </circle>
                </>
              )}
            </g>
          )
        })}
      {size.cw > 0 &&
        (o.recipe.spots ?? []).map((s, i) => {
          const on = o.sel?.kind === 'spot' && o.sel.i === i
          const R = Math.max(4, s.r * long), E = s.e ?? 1, ang = s.a ?? 0, rad = (ang * Math.PI) / 180
          const ca = Math.cos(rad), sa = Math.sin(rad)
          const oval = (x: number, y: number, cls: string, d: Drag) => (
            <ellipse cx={x} cy={y} rx={R * E} ry={R} transform={`rotate(${ang} ${x} ${y})`} className={cls} onPointerDown={start(d)} />
          )
          return (
            <g key={`s${i}`} className={`rt-spot ${on ? 'on' : ''} ${s.mode === 'fill' ? 'fill' : ''}`}>
              {on && s.mode !== 'fill' && <line x1={X(s.x)} y1={Y(s.y)} x2={X(s.sx)} y2={Y(s.sy)} className="link" />}
              {on && s.mode !== 'fill' && oval(X(s.sx), Y(s.sy), 'source', { what: 'source', kind: 'spot', i })}
              {oval(X(s.x), Y(s.y), 'ring', { what: 'spot', kind: 'spot', i })}
              {on && (
                <>
                  <circle cx={X(s.x) + R * E * ca} cy={Y(s.y) + R * E * sa} r={(5.5) * hs} className="stretch" onPointerDown={start({ what: 'stretch', kind: 'spot', i })}>
                    <title>Drag to stretch into an oval and turn it</title>
                  </circle>
                  <circle cx={X(s.x) - R * sa} cy={Y(s.y) + R * ca} r={(4.5) * hs} className="size" onPointerDown={start({ what: 'size', kind: 'spot', i })}>
                    <title>Drag to change the width</title>
                  </circle>
                </>
              )}
            </g>
          )
        })}
      {brushing && cursor && <circle className={`rt-brush ${o.adding}`} cx={cursor.x} cy={cursor.y} r={((o.brush.size / 100) * long) / 2} />}
    </svg>
  )
}
