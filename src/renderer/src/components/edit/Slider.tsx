import { Eye, type EyeState } from './Eye'

/** A centre-zero slider row: label, value, coloured or filled track. Double-click resets to `reset` (0). */
export function Slider({ label, value, min = -100, max = 100, step = 1, fmt, track, reset = 0, onChange, eye }: { label: string; value: number; min?: number; max?: number; step?: number; fmt?: (v: number) => string; track?: string; reset?: number; onChange: (v: number) => void; eye?: EyeState }) {
  const pct = ((value - min) / (max - min)) * 100
  const zero = ((Math.min(max, Math.max(min, 0)) - min) / (max - min)) * 100
  const fill = track ? undefined : `linear-gradient(90deg, transparent ${Math.min(pct, zero)}%, var(--accent) ${Math.min(pct, zero)}%, var(--accent) ${Math.max(pct, zero)}%, transparent ${Math.max(pct, zero)}%)`
  return (
    <label className={`ep-slider ${value !== reset ? 'changed' : ''}`} onDoubleClick={() => onChange(reset)} title="Double-click to reset">
      <span className="ep-sl-label">{label}{eye && <Eye eye={eye} className="sl-eye" />}</span>
      <span className="ep-sl-val">{fmt ? fmt(value) : value > 0 ? `+${Math.round(value)}` : Math.round(value)}</span>
      <span className="ep-sl-track" style={{ background: track ?? 'var(--panel-3)' }}>
        {fill && <span className="ep-sl-fill" style={{ background: fill }} />}
        <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label} />
      </span>
    </label>
  )
}

