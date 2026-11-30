import { useEffect, useRef, useState } from 'react'
import { Eye, type EyeState } from './Eye'

export interface DialParam {
  key: string
  label: string
  value: number
  min: number
  max: number
  step?: number
  /** Double-click / Reset value (0 for most). */
  reset?: number
  fmt?: (v: number) => string
  /** Background of the ruler (temp/tint/hue get colour tracks). */
  track?: string
  onChange: (v: number) => void
  /** Show what this affects (sliders that work on part of the photo). */
  eye?: EyeState
}

const fmtDefault = (v: number): string => (v > 0 ? `+${Math.round(v)}` : `${Math.round(v)}`)

/**
 * A row of value chips (each shows its value, amber when changed) and one ruler dial for the chosen chip:
 * drag sideways (with momentum), scroll the wheel, use the arrow keys, double-click to reset.
 */
export function ChipDial({ params, sel, onSel }: { params: DialParam[]; sel: string; onSel: (k: string) => void }) {
  const p = params.find((x) => x.key === sel) ?? params[0]
  return (
    <div className="dl">
      <div className="dl-chips" role="tablist">
        {params.map((x) => {
          const changed = x.value !== (x.reset ?? 0)
          return (
            <button key={x.key} role="tab" aria-selected={x.key === p.key} className={`dl-chip ${x.key === p.key ? 'on' : ''} ${changed ? 'changed' : ''}`} onClick={() => onSel(x.key)} onDoubleClick={() => x.onChange(x.reset ?? 0)}>
              <span className="dl-chip-l">{x.label}</span>
              <span className="dl-chip-v">{(x.fmt ?? fmtDefault)(x.value)}</span>
            </button>
          )
        })}
      </div>
      {p && <Ruler key={p.key} p={p} />}
    </div>
  )
}

/** The ruler itself: ticks slide under a fixed centre needle. */
export function Ruler({ p }: { p: DialParam }) {
  const box = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(300)
  const drag = useRef<{ x: number; v: number; t: number; vel: number } | null>(null)
  const anim = useRef(0)
  const val = useRef(p.value)
  val.current = p.value
  const step = p.step ?? 1
  const range = p.max - p.min
  // The whole range spans about four ruler widths: a short drag is a small, controllable change.
  const pxPerUnit = (w * 4) / range
  const clampV = (v: number): number => Math.min(p.max, Math.max(p.min, Math.round(v / step) * step))
  const set = (v: number): void => {
    const c = clampV(v)
    if (c !== val.current) p.onChange(c)
  }

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => () => cancelAnimationFrame(anim.current), [])

  const down = (e: React.PointerEvent): void => {
    cancelAnimationFrame(anim.current)
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, v: val.current, t: performance.now(), vel: 0 }
  }
  const move = (e: React.PointerEvent): void => {
    const d = drag.current
    if (!d) return
    const now = performance.now()
    const dx = e.clientX - d.x
    // Dragging left moves the ruler left: values increase, like turning a dial.
    const nv = d.v - dx / pxPerUnit
    // Pointer moves arrive about once a frame, so the last move is the per-frame velocity for the momentum.
    d.vel = -(e.movementX || 0) / pxPerUnit
    d.t = now
    set(nv)
  }
  const up = (): void => {
    const d = drag.current
    drag.current = null
    if (!d || Math.abs(d.vel) < 0.02 * step) return
    // Momentum: keep turning, slowing down.
    // Gentle momentum: capped, and it fades quickly.
    let v = val.current, vel = Math.max(-range / 60, Math.min(range / 60, d.vel))
    const tick = (): void => {
      vel *= 0.82
      v += vel
      set(v)
      if (Math.abs(vel) > 0.01 * step && v > p.min && v < p.max) anim.current = requestAnimationFrame(tick)
    }
    anim.current = requestAnimationFrame(tick)
  }
  const wheel = (e: React.WheelEvent): void => {
    set(val.current + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * (range / 600))
  }
  const key = (e: React.KeyboardEvent): void => {
    const k = e.shiftKey ? 10 : 1
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') set(val.current + step * k)
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') set(val.current - step * k)
    else if (e.key === 'Home' || e.key === '0') set(p.reset ?? 0)
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  // Ticks every `tickStep` units across the range, offset so the current value sits under the needle.
  const tickStep = range / 40
  const offset = w / 2 - (p.value - p.min) * pxPerUnit
  const ticks: number[] = []
  for (let i = 0; i <= 40; i++) ticks.push(p.min + i * tickStep)
  const zeroX = ((p.reset ?? 0) - p.min) * pxPerUnit + offset

  return (
    <div className="dl-ruler-wrap">
      <div className="dl-readout">
        <span>{p.label}{p.eye && <Eye eye={p.eye} className="sl-eye" />}</span>
        <b className={p.value !== (p.reset ?? 0) ? 'changed' : ''}>{(p.fmt ?? fmtDefault)(p.value)}</b>
      </div>
      <div
        ref={box}
        className="dl-ruler"
        role="slider"
        tabIndex={0}
        aria-label={p.label}
        aria-valuemin={p.min}
        aria-valuemax={p.max}
        aria-valuenow={p.value}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onWheel={wheel}
        onKeyDown={key}
        onDoubleClick={() => p.onChange(p.reset ?? 0)}
        title="Drag, scroll or use the arrow keys. Double-click to reset."
      >
        {p.track && <div className="dl-track" style={{ background: p.track, left: offset, width: range * pxPerUnit }} />}
        <svg className="dl-ticks" width={w} height="34" aria-hidden>
          {ticks.map((t, i) => {
            const x = (t - p.min) * pxPerUnit + offset
            if (x < -2 || x > w + 2) return null
            const major = i % 5 === 0
            return <line key={i} x1={x} x2={x} y1={major ? 6 : 12} y2={28} className={major ? 'major' : ''} />
          })}
          {zeroX > 0 && zeroX < w && <circle cx={zeroX} cy={31} r={2} className="zero" />}
        </svg>
        <div className="dl-needle" />
      </div>
    </div>
  )
}
