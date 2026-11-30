import { useState, type ReactNode } from 'react'
import { HSL_BANDS, HSL_CENTERS, type HslBand, type Recipe, type Wheel } from '@shared/grade'
import { Icon } from '../Icon'
import { Slider } from './Slider'
import type { DialParam } from './Dial'
import type { Sel } from './Retouch'

const BAND: Record<HslBand, string> = { red: 'Red', orange: 'Orange', yellow: 'Yellow', green: 'Green', aqua: 'Aqua', blue: 'Blue', purple: 'Purple', magenta: 'Magenta' }
const HUE_TRACK = 'linear-gradient(90deg,hsl(0 70% 50%),hsl(60 70% 50%),hsl(120 70% 50%),hsl(180 70% 50%),hsl(240 70% 50%),hsl(300 70% 50%),hsl(360 70% 50%))'
const WHEELS = ['shadows', 'midtones', 'highlights'] as const

interface Props {
  recipe: Recipe
  update: (fn: (r: Recipe) => Recipe) => void
  /** The dial params of the Light, Colour and Detail tools (value, range, setter). */
  params: { light: DialParam[]; colour: DialParam[]; detail: DialParam[] }
  look: { name: string; onRemove: () => void; strength?: number; onStrength?: (v: number) => void } | null
  tone: { name: string; onRemove: () => void } | null
  setHsl: (b: HslBand, ch: 'h' | 's' | 'l', v: number) => void
  setWheel: (w: (typeof WHEELS)[number], p: Partial<Wheel>) => void
  sel: Sel
  /** Select a local tool and open the Local sheet on it. */
  onLocal: (s: NonNullable<Sel>) => void
  /** Save a preset (Looks > My looks): the whole edit, or only the look. */
  onSavePreset: (name: string, kind: PresetKind) => void
  /** Label of the edit whose area the preview is showing, if any; toggle it. */
  show: string | null
  onShow: (s: { mode: number; hue: number; label: string } | null) => void
}

/** Which pixels a Light slider mostly works on (shader show modes). */
const TONE_SHOW: Record<string, number> = { shadows: 2, highlights: 4, whites: 5, blacks: 6, sharpen: 8, clarity: 9, glow: 10 }

/** Every edit on the photo in one list: each one adjustable in place, removable with ×; local tools can be hidden. */
export function EditsPanel(p: Props) {
  const r = p.recipe
  const [naming, setNaming] = useState<string | null>(null)
  const [saveKind, setSaveKind] = useState<PresetKind>(DEFAULT_KIND)
  const changed = (x: DialParam): boolean => x.value !== (x.reset ?? 0)
  const drop = (fn: (n: Recipe) => void) => (): void =>
    p.update((cur) => {
      const n = { ...cur }
      fn(n)
      return n
    })

  // Vignette's midpoint/feather only matter while there's a vignette: they're listed under it.
  const vig = r.vignette?.amount ? r.vignette : null
  const groups: { title: string; rows: ReactNode[] }[] = []

  const look: ReactNode[] = []
  if (p.look)
    look.push(
      <Row key="look" title={`Look · ${p.look.name}`} onRemove={p.look.onRemove}>
        {p.look.onStrength && <Slider label="Strength" value={p.look.strength ?? 100} min={0} max={100} reset={100} fmt={(v) => `${Math.round(v)}%`} onChange={p.look.onStrength} />}
      </Row>
    )
  if (p.tone) look.push(<Row key="tone" title={`Colour · ${p.tone.name}`} onRemove={p.tone.onRemove} />)
  if (look.length) groups.push({ title: 'Look', rows: look })

  const eye = (mode: number, hue: number, label: string) => ({
    on: p.show === label,
    toggle: () => p.onShow(p.show === label ? null : { mode, hue, label })
  })
  const dial = (x: DialParam): ReactNode => (
    <Row key={x.key} onRemove={() => x.onChange(x.reset ?? 0)} removeLabel={x.label} eye={TONE_SHOW[x.key] ? eye(TONE_SHOW[x.key], 0, x.label.toLowerCase()) : undefined}>
      <Slider label={x.label} value={x.value} min={x.min} max={x.max} step={x.step} reset={x.reset} fmt={x.fmt} track={x.track} onChange={x.onChange} />
    </Row>
  )
  const light = p.params.light.filter(changed).map(dial)
  if (light.length) groups.push({ title: 'Light', rows: light })

  const colour = p.params.colour.filter(changed).map(dial)
  for (const b of HSL_BANDS) {
    const v = r.hsl?.[b]
    if (!v || (!v.h && !v.s && !v.l)) continue
    colour.push(
      <Row key={`hsl-${b}`} title={`Mixer · ${BAND[b]}`} eye={eye(1, HSL_CENTERS[b], `${BAND[b].toLowerCase()} (mixer)`)} onRemove={drop((n) => {
        const h = { ...n.hsl }
        delete h[b]
        n.hsl = h
      })}>
        {!!v.h && <Slider label="Hue" value={v.h} onChange={(x) => p.setHsl(b, 'h', x)} />}
        {!!v.s && <Slider label="Saturation" value={v.s} onChange={(x) => p.setHsl(b, 's', x)} />}
        {!!v.l && <Slider label="Luminance" value={v.l} onChange={(x) => p.setHsl(b, 'l', x)} />}
      </Row>
    )
  }
  for (const w of WHEELS) {
    const g = r.grade?.[w]
    if (!g?.sat) continue
    colour.push(
      <Row key={`grade-${w}`} title={`Grade · ${w[0].toUpperCase()}${w.slice(1)}`} swatch={`hsl(${g.hue} 70% 55%)`} eye={eye(w === 'shadows' ? 2 : w === 'midtones' ? 3 : 4, 0, `${w} (grade)`)} onRemove={drop((n) => {
        const gr = { ...n.grade }
        delete gr[w]
        n.grade = gr
      })}>
        <Slider label="Hue" value={g.hue} min={0} max={360} track={HUE_TRACK} fmt={(v) => `${Math.round(v)}°`} onChange={(v) => p.setWheel(w, { hue: v })} />
        <Slider label="Amount" value={g.sat} min={0} max={100} onChange={(v) => p.setWheel(w, { sat: v })} />
      </Row>
    )
  }
  if (r.grade?.balance)
    colour.push(
      <Row key="balance" removeLabel="Balance" onRemove={() => p.update((c) => ({ ...c, grade: { ...c.grade, balance: 0 } }))}>
        <Slider label="Grade balance" value={r.grade.balance} onChange={(v) => p.update((c) => ({ ...c, grade: { ...c.grade, balance: v } }))} />
      </Row>
    )
  if (r.curve) colour.push(<Row key="curve" title="Tone curve" onRemove={drop((n) => delete n.curve)} />)
  if (colour.length) groups.push({ title: 'Colour', rows: colour })

  const detail: ReactNode[] = []
  for (const x of p.params.detail) {
    if (x.key === 'midpoint' || x.key === 'feather') continue
    if (x.key === 'vignette') {
      if (!vig) continue
      const [mid, fea] = ['midpoint', 'feather'].map((k) => p.params.detail.find((d) => d.key === k)!)
      detail.push(
        <Row key="vignette" title="Vignette" eye={eye(7, 0, 'vignette')} onRemove={drop((n) => delete n.vignette)}>
          <Slider label="Amount" value={x.value} min={x.min} max={x.max} onChange={x.onChange} />
          <Slider label="Midpoint" value={mid.value} min={0} max={100} reset={50} onChange={mid.onChange} />
          <Slider label="Feather" value={fea.value} min={0} max={100} reset={50} onChange={fea.onChange} />
        </Row>
      )
    } else if (changed(x)) detail.push(dial(x))
  }
  if (r.focus) {
    const f = r.focus, set = (patchF: Partial<typeof f>): void => p.update((c) => (c.focus ? { ...c, focus: { ...c.focus, ...patchF } } : c))
    detail.push(
      <Row key="focus" title={`Tonal focus · ${f.range[0].toUpperCase()}${f.range.slice(1)}`} eye={eye({ shadows: 2, midtones: 3, highlights: 4 }[f.range], 0, `${f.range} (focus)`)} onRemove={drop((n) => delete n.focus)}>
        <Slider label="Darken the rest" value={f.darken} min={0} max={100} reset={60} onChange={(v) => set({ darken: v })} />
        <Slider label="Desaturate the rest" value={f.desat} min={0} max={100} reset={80} onChange={(v) => set({ desat: v })} />
      </Row>
    )
  }
  if (detail.length) groups.push({ title: 'Detail & effects', rows: detail })

  // Local tools: shown, hidden, or removed here; clicking one opens it in the Local sheet.
  const local: ReactNode[] = []
  const item = (kind: NonNullable<Sel>['kind'], key: 'local' | 'spots' | 'strokes', i: number, label: string, dot: string, off?: boolean): ReactNode => (
    <button key={`${kind}${i}`} className={`rt-item ${p.sel?.kind === kind && p.sel.i === i ? 'on' : ''} ${off ? 'is-off' : ''}`} onClick={() => p.onLocal({ kind, i })} title="Open in Local">
      <span className={`rt-dot ${dot}`} />
      <span className="rt-label">{label}</span>
      <span
        className={`rt-eye ${off ? 'off' : ''}`}
        role="button"
        aria-label={off ? 'Show' : 'Hide'}
        title={off ? 'Turn on' : 'Turn off'}
        onClick={(e) => {
          e.stopPropagation()
          p.update((c) => ({ ...c, [key]: ((c[key] as { off?: boolean }[]) ?? []).map((x, j) => (j === i ? { ...x, off: !x.off } : x)) }))
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </span>
      <span
        className="rt-x"
        role="button"
        aria-label={`Remove ${label}`}
        onClick={(e) => {
          e.stopPropagation()
          p.update((c) => ({ ...c, [key]: ((c[key] as unknown[]) ?? []).filter((_, j) => j !== i) }))
        }}
      >
        <Icon name="close" size={11} />
      </span>
    </button>
  )
  ;(r.local ?? []).forEach((l, i) => local.push(item('local', 'local', i, l.label || `Radial ${i + 1}`, 'radial', l.off)))
  ;(r.spots ?? []).forEach((s, i) => local.push(item('spot', 'spots', i, `${s.mode === 'fill' ? 'Fill' : 'Heal'} ${i + 1}`, 'spot', s.off)))
  ;(r.strokes ?? []).forEach((s, i) => local.push(item('stroke', 'strokes', i, `${s.amount > 0 ? 'Dodge' : 'Burn'} ${i + 1}`, s.amount > 0 ? 'dodge' : 'burn', s.off)))
  if (local.length) groups.push({ title: 'Local', rows: local })

  if (!groups.length) return <p className="lk-empty ae-empty">No edits yet. Everything you change shows up here, to adjust or remove.</p>
  return (
    <div className="ae">
      <div className="ae-preset">
        {naming === null ? (
          <button className="tb" onClick={() => setNaming('')} title="Save this edit as a preset (Looks > My looks): the whole edit, or only the look">
            <Icon name="plus" size={13} /> Save as preset
          </button>
        ) : (
          <form
            className="lk-save"
            onSubmit={(e) => {
              e.preventDefault()
              if (naming.trim()) p.onSavePreset(naming.trim(), saveKind)
              setNaming(null)
            }}
          >
            <SaveKind kind={saveKind} onKind={setSaveKind} />
            <input autoFocus value={naming} onChange={(e) => setNaming(e.target.value)} placeholder="Name this preset" maxLength={40} aria-label="Preset name" />
            <button className="tb primary" type="submit" disabled={!naming.trim()}>Save</button>
            <button className="tb" type="button" onClick={() => setNaming(null)}>Cancel</button>
          </form>
        )}
      </div>
      {groups.map((g) => (
        <section key={g.title} className="ae-sec">
          <div className="lk-h"><span>{g.title}</span><span className="lk-note">{g.rows.length}</span></div>
          <div className={g.title === 'Local' ? 'rt-list' : 'ae-rows'}>{g.rows}</div>
        </section>
      ))}
    </div>
  )
}

/** What a preset keeps: everything (the default; local edits only when ticked) or only the look. */
export interface PresetKind { full: boolean; local: boolean }
export const DEFAULT_KIND: PresetKind = { full: true, local: false }

export function SaveKind({ kind, onKind }: { kind: PresetKind; onKind: (k: PresetKind) => void }) {
  return (
    <div className="save-kind">
      <div className="seg" role="radiogroup" aria-label="What the preset keeps">
        <button type="button" role="radio" aria-checked={kind.full} className={kind.full ? 'on' : ''} onClick={() => onKind({ ...kind, full: true })}>Everything</button>
        <button type="button" role="radio" aria-checked={!kind.full} className={!kind.full ? 'on' : ''} onClick={() => onKind({ ...kind, full: false })}>Look only</button>
      </div>
      {kind.full && (
        <label className="save-kind-local">
          <input type="checkbox" checked={kind.local} onChange={(e) => onKind({ ...kind, local: e.target.checked })} />
          Include local edits (radials, spot fixes, dodge &amp; burn)
        </label>
      )}
      <span className="save-kind-note">
        {kind.full
          ? `Light, white balance, colour and effects, exactly as now${kind.local ? ', plus this photo’s local edits in the same places' : '. Each photo keeps its own local edits'}.`
          : 'Colour, tone and effects; each photo keeps its own exposure, white balance and local edits.'}
      </span>
    </div>
  )
}

/** One edit: optional title row, its controls, and × to remove it. */
function Row(p: { title?: string; swatch?: string; removeLabel?: string; onRemove: () => void; children?: ReactNode; eye?: { on: boolean; toggle: () => void } }) {
  return (
    <div className={`ae-row ${p.title ? '' : 'bare'} ${p.eye ? 'has-eye' : ''} ${p.eye?.on ? 'showing' : ''}`}>
      {p.eye && (
        <button className={`rt-eye ae-eye ${p.eye.on ? 'on' : ''}`} onClick={p.eye.toggle} aria-pressed={p.eye.on} aria-label="Show what this affects" title={p.eye.on ? 'Stop showing' : 'Show what this affects on the photo'}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
      )}
      {p.title && (
        <div className="ae-head">
          {p.swatch && <span className="ep-swatch ae-sw" style={{ background: p.swatch }} />}
          <span className="ae-t">{p.title}</span>
        </div>
      )}
      <button className="rt-x ae-x" onClick={p.onRemove} aria-label={`Remove ${p.title ?? p.removeLabel ?? 'edit'}`} title="Remove">
        <Icon name="close" size={11} />
      </button>
      {p.children && <div className="ae-body">{p.children}</div>}
    </div>
  )
}
