import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import type { Shot } from '@shared/types'
import { api, type GradeJob } from '../../api'
import { Icon } from '../Icon'

type Scope = 'chosen' | 'set' | 'session' | 'picks'

/** Frames shot close together (no gap over 5 minutes) around `shot`: usually the same light and setup. */
function sameSet(shot: Shot, all: Shot[]): Shot[] {
  const list = [...all].sort((a, b) => a.capturedAt - b.capturedAt || a.id - b.id)
  const i = list.findIndex((s) => s.id === shot.id)
  if (i < 0) return [shot]
  const GAP = 5 * 60_000
  let lo = i, hi = i
  while (lo > 0 && list[lo].capturedAt - list[lo - 1].capturedAt <= GAP) lo--
  while (hi < list.length - 1 && list[hi + 1].capturedAt - list[hi].capturedAt <= GAP) hi++
  return list.slice(lo, hi + 1)
}

const isPhoto = (s: Shot): boolean => s.files.some((f) => f.kind === 'raw' || f.kind === 'jpeg')

/**
 * Batch: apply this photo's edit to others (matched exposure and white balance, or the look alone), and export many.
 * Jobs run on the server one photo at a time; this polls their progress.
 */
export function Bulk({ shot, sessionShots, chosen = [], format, toast, flush, onApplied }: { shot: Shot; sessionShots: Shot[]; chosen?: Shot[]; format: 'jpeg' | 'tiff'; toast: (t: string, tone?: 'error' | 'info') => void; flush: () => Promise<void>; onApplied: () => void }) {
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState<Scope>('set')
  const [mode, setMode] = useState<'match' | 'look'>('match')
  const [edited, setEdited] = useState<Set<number>>(new Set())
  const [job, setJob] = useState<GradeJob | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)

  const groups = useMemo(() => {
    const photos = sessionShots.filter(isPhoto)
    return { chosen: chosen.filter(isPhoto), set: sameSet(shot, photos), session: photos, picks: photos.filter((s) => s.flag === 1) } as Record<Scope, Shot[]>
  }, [shot, sessionShots, chosen])
  // Ticking photos in the filmstrip makes them the batch's target; clearing the ticks goes back to This set.
  const hasChosen = groups.chosen.length > 0
  useEffect(() => {
    setScope((s) => (hasChosen ? 'chosen' : s === 'chosen' ? 'set' : s))
  }, [hasChosen])
  const targets = groups[scope]
  const others = targets.filter((s) => s.id !== shot.id)
  const exportable = targets.filter((s) => edited.has(s.id))

  useEffect(() => {
    if (open) api.edited().then((ids) => setEdited(new Set(ids))).catch(() => undefined)
  }, [open, job?.status])
  useEffect(() => () => clearTimeout(timer.current), [])

  const follow = (j: GradeJob): void => {
    setJob(j)
    if (j.status !== 'running') {
      const what = j.kind === 'apply' ? `Applied to ${j.done - j.failed} photo${j.done - j.failed === 1 ? '' : 's'}` : `Exported ${j.done - j.failed} photo${j.done - j.failed === 1 ? '' : 's'} to Edited`
      toast(j.failed ? `${what}; ${j.failed} failed: ${j.errors[0] ?? ''}` : what, j.failed ? 'error' : 'info')
      if (j.kind === 'apply') onApplied()
      return
    }
    timer.current = setTimeout(() => void api.gradeJob(j.id).then(follow).catch(() => setJob(null)), 700)
  }

  const run = async (kind: 'apply' | 'export'): Promise<void> => {
    try {
      // Save this photo's current edit first so the job starts from what's on screen.
      await flush()
      follow(kind === 'apply' ? await api.applyGrade(shot.id, others.map((s) => s.id), mode) : await api.exportBatch(exportable.map((s) => s.id), format))
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }

  const running = job?.status === 'running'
  const label = (s: Scope): string => (s === 'chosen' ? 'Selected' : s === 'set' ? 'This set' : s === 'session' ? 'Whole session' : 'Picks')

  return (
    <div className="bk">
      <button className={`tb bk-toggle ${open ? 'on' : ''}`} onClick={() => setOpen((o) => !o)} aria-expanded={open} title="Apply this edit to more photos, or export many">
        <Icon name="layers" size={14} /> Batch
        {running && <span className="bk-mini">{job!.done}/{job!.total}</span>}
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="bk-panel" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            <div className="bk-in">
              <div className="seg bk-scope" role="radiogroup" aria-label="Which photos">
                {((hasChosen ? ['chosen', 'set', 'session', 'picks'] : ['set', 'session', 'picks']) as Scope[]).map((s) => (
                  <button key={s} role="radio" aria-checked={scope === s} className={scope === s ? 'on' : ''} onClick={() => setScope(s)} title={s === 'set' ? 'Frames shot close together (no gap over 5 minutes)' : undefined}>
                    {label(s)} <span className="bk-n">{groups[s].length}</span>
                  </button>
                ))}
              </div>

              <div className="bk-row">
                <div className="seg bk-mode" role="radiogroup" aria-label="How to apply">
                  <button role="radio" aria-checked={mode === 'match'} className={mode === 'match' ? 'on' : ''} onClick={() => setMode('match')} title="The look, plus exposure and white balance matched to each photo">Match</button>
                  <button role="radio" aria-checked={mode === 'look'} className={mode === 'look' ? 'on' : ''} onClick={() => setMode('look')} title="Only the look; each photo keeps its own exposure and white balance">Look only</button>
                </div>
                <button className="tb primary" disabled={running || !others.length} onClick={() => void run('apply')}>
                  Apply to {others.length}
                </button>
              </div>
              <p className="bk-note">{mode === 'match' ? 'Copies this look and evens out brightness and colour across the photos.' : 'Copies only the look; corrections stay per photo.'} Retouching stays with this photo.</p>

              <div className="bk-row">
                <span className="bk-note">{exportable.length} edited in {label(scope).toLowerCase()}</span>
                <button className="tb" disabled={running || !exportable.length} onClick={() => void run('export')}>
                  Export {exportable.length} ({format === 'jpeg' ? 'JPEG' : 'TIFF'})
                </button>
              </div>

              {job && (
                <div className="bk-job">
                  <div className="bk-bar"><span style={{ width: `${(job.done / Math.max(1, job.total)) * 100}%` }} /></div>
                  <span>
                    {job.kind === 'apply' ? 'Applying' : 'Exporting'} {job.done}/{job.total}
                    {job.failed ? ` · ${job.failed} failed` : ''}
                    {job.status === 'done' ? ' · done' : job.status === 'cancelled' ? ' · stopped' : ''}
                  </span>
                  {running && <button className="tb" onClick={() => void api.cancelGradeJob(job.id)}>Stop</button>}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
