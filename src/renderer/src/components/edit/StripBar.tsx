import type { Shot, ShotPatch } from '@shared/types'

export type StripFilter = 'all' | 'picks' | 'edited' | 'unedited'

const FILTERS: { id: StripFilter; label: string; match: (s: Shot, edited: Set<number>) => boolean }[] = [
  { id: 'all', label: 'All', match: () => true },
  { id: 'picks', label: 'Picks', match: (s) => s.flag === 1 },
  { id: 'edited', label: 'Edited', match: (s, e) => e.has(s.id) },
  { id: 'unedited', label: 'Not edited', match: (s, e) => !e.has(s.id) }
]

interface Props {
  /** The session's photos before this filter (what the counts are out of). */
  shots: Shot[]
  edited: Set<number>
  filter: string
  onFilter: (f: StripFilter) => void
  /** Photos ticked in the filmstrip (shared with Grid). */
  chosen: number[]
  onChosen: (ids: number[]) => void
  /** The filmstrip as shown, for "Select all". */
  shown: Shot[]
  onPatch: (ids: number[], p: ShotPatch) => void
}

/**
 * Above the Edit filmstrip: filter the strip like a pipeline (All → Picks → Edited), and act on the photos ticked
 * in it (Ctrl/Shift+click or the corner box): pick, reject, clear. Batch in Export can then apply the look to them.
 */
export function StripBar(p: Props) {
  const n = p.chosen.length
  return (
    <div className="sb">
      <div className="seg sb-filters" role="radiogroup" aria-label="Show in filmstrip">
        {FILTERS.map((f) => (
          <button key={f.id} role="radio" aria-checked={p.filter === f.id} className={p.filter === f.id ? 'on' : ''} onClick={() => p.onFilter(f.id)}>
            {f.label} <span className="sb-n">{p.shots.filter((s) => f.match(s, p.edited)).length}</span>
          </button>
        ))}
      </div>
      {n > 0 ? (
        <div className="sb-sel">
          <strong>{n} selected</strong>
          {n < p.shown.length && <button className="tb" onClick={() => p.onChosen([...new Set([...p.chosen, ...p.shown.map((s) => s.id)])])}>Select all {p.shown.length}</button>}
          <button className="tb" onClick={() => p.onPatch(p.chosen, { flag: 1 })} title="Mark them as picks">Pick</button>
          <button className="tb sb-rej" onClick={() => p.onPatch(p.chosen, { flag: -1 })}>Reject</button>
          <button className="tb" onClick={() => p.onPatch(p.chosen, { flag: 0 })} title="Clear pick / reject">Unflag</button>
          <button className="tb" onClick={() => p.onChosen([])}>Clear</button>
        </div>
      ) : (
        <span className="sb-hint">
          <span className="key">Ctrl</span>/<span className="key">Shift</span>+click or tick to select several · <span className="key">P</span> pick · <span className="key">X</span> reject · Batch in Export applies the look to the selection
        </span>
      )}
    </div>
  )
}
