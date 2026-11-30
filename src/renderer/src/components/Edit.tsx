import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import type { Shot } from '@shared/types'
import { BASE_JPEG, BASE_RAW, HSL_BANDS, HSL_CENTERS, prepare, sanitize, withLook, type HslBand, type Recipe, type RecipeMeta, type Wheel } from '@shared/grade'
import { api, desktop, isRemote, type AiState, type Preset } from '../api'
import { GradeGL, parseWorking, strokeMask, workingSampler, type Working } from '../grade/gl'
import { Icon } from './Icon'
import { Slider } from './edit/Slider'
import { LooksPanel, type AiLook, type WB } from './edit/LooksPanel'
import { TONES, type Tone } from '@shared/looks'
import { RetouchOverlay, RetouchPanel, type Adding, type Brush, type Sel } from './edit/Retouch'
import { Bulk } from './edit/Bulk'
import './Edit.css'

interface Props {
  shot: Shot | null
  toast: (text: string, tone?: 'error' | 'info') => void
  onEdited: (id: number, edited: boolean) => void
  /** Phone layout: photo on top, controls below, a Done button back to the loupe. */
  mobile?: boolean
  onClose?: () => void
  /** The photos of this shot's session, for batch apply / export. */
  sessionShots?: Shot[]
}

const LOOK_KEY = 'shotdrop.edit.look'
const MODEL_KEY = 'shotdrop.edit.model'
const CONSENT_KEY = 'shotdrop.edit.aiConsent'
const OPEN_KEY = 'shotdrop.edit.sections'
const NO_EDIT: Recipe = {}
const DEFAULT_LOOK = 'Boudoir: warm, flattering skin tones, soft contrast, gentle highlights.'

const store = {
  get: (k: string, d: string): string => {
    try {
      return localStorage.getItem(k) ?? d
    } catch {
      return d
    }
  },
  set: (k: string, v: string): void => {
    try {
      localStorage.setItem(k, v)
    } catch {
      /* not remembered */
    }
  }
}

type Section = 'light' | 'colour' | 'detail' | 'effects' | 'local' | 'mixer' | 'grade'
type Tab = 'looks' | 'edit'
const TAB_KEY = 'shotdrop.edit.tab'

/** Edit mode: live GPU grade of a linear working image, with auto / AI grades and full-size export. */
export function Edit({ shot, toast, onEdited, mobile = false, onClose, sessionShots = [] }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const glRef = useRef<GradeGL | null>(null)
  const [work, setWork] = useState<Working | null>(null)
  const [loading, setLoading] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [recipe, setRecipe] = useState<Recipe>({})
  const [meta, setMeta] = useState<RecipeMeta | null>(null)
  const [before, setBefore] = useState(false)
  // Compare slider: original (left) vs edited (right), like the Compare screen's before/after.
  const [splitOn, setSplitOn] = useState(false)
  const [split, setSplit] = useState(50)
  const [dragging, setDragging] = useState(false)
  const [beforeUrl, setBeforeUrl] = useState<string | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const splitAt = (e: React.PointerEvent): number => {
    const r = stage.current!.getBoundingClientRect()
    return Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100))
  }
  const splitDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
    setSplit(splitAt(e))
  }
  const splitMove = (e: React.PointerEvent): void => {
    if (dragging) setSplit(splitAt(e))
  }
  const [busy, setBusy] = useState<'ai' | 'auto' | 'export' | 'saveas' | 'looks' | 'retouch' | null>(null)
  const [tab, setTabState] = useState<Tab>(() => (store.get(TAB_KEY, 'edit') === 'looks' ? 'looks' : 'edit'))
  const [applied, setApplied] = useState<string | null>(null)
  // White balance bookkeeping for looks: the photo's corrected WB, the applied look's shift, and the colour (tone) shift.
  const [wb, setWb] = useState<WB>({ temp: 0, tint: 0 })
  const [lookShift, setLookShift] = useState<WB>({ temp: 0, tint: 0 })
  const [tone, setTone] = useState<Tone>(TONES[0])
  const resetLook = (r: Recipe): void => {
    setWb({ temp: r.temp ?? 0, tint: r.tint ?? 0 })
    setLookShift({ temp: 0, tint: 0 })
    setTone(TONES[0])
    setApplied(null)
  }
  const [presets, setPresets] = useState<Preset[]>([])
  const [aiLooks, setAiLooks] = useState<AiLook[]>([])
  const [sel, setSel] = useState<Sel>(null)
  const [adding, setAdding] = useState<Adding>(null)
  const [brush, setBrush] = useState<Brush>({ size: 3, strength: 30, soft: 60 })
  const [maskVer, setMaskVer] = useState(0)
  const setTab = (t: Tab): void => {
    setTabState(t)
    store.set(TAB_KEY, t)
    setAdding(null)
  }
  const [hist, setHist] = useState<{ bins: number[]; clipped: number } | null>(null)
  const [ai, setAi] = useState<AiState | null>(null)
  const [model, setModel] = useState(() => store.get(MODEL_KEY, ''))
  const [look, setLook] = useState(() => store.get(LOOK_KEY, DEFAULT_LOOK))
  const [consent, setConsent] = useState<null | { provider: string; resolve: (ok: boolean) => void }>(null)
  const [format, setFormat] = useState<'jpeg' | 'tiff'>('jpeg')
  const [open, setOpen] = useState<Record<Section, boolean>>(() => {
    try {
      return { light: true, colour: true, detail: false, effects: false, local: true, mixer: false, grade: false, ...JSON.parse(store.get(OPEN_KEY, '{}')) }
    } catch {
      return { light: true, colour: true, detail: false, effects: false, local: true, mixer: false, grade: false }
    }
  })
  const shotId = shot?.id ?? null
  const idRef = useRef(shotId)
  idRef.current = shotId
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined)

  // GL context lives as long as the view.
  useEffect(() => {
    if (!canvas.current) return
    try {
      glRef.current = new GradeGL(canvas.current)
    } catch (e) {
      setErr((e as Error).message)
    }
    return () => {
      glRef.current?.dispose()
      glRef.current = null
    }
  }, [])

  useEffect(() => {
    api.aiState().then(setAi).catch(() => undefined)
    api.presets().then(setPresets).catch(() => undefined)
  }, [])

  // Load the working image and the saved recipe for each shot.
  useEffect(() => {
    clearTimeout(saveTimer.current)
    setWork(null)
    setErr(null)
    setHist(null)
    setRecipe({})
    setMeta(null)
    setApplied(null)
    setAiLooks([])
    setSel(null)
    setAdding(null)
    setBeforeUrl(null)
    if (shotId === null) return
    const ctl = new AbortController()
    const raw = !!shot?.files.some((f) => f.kind === 'raw')
    setLoading(raw ? 'Developing RAW…' : 'Loading…')
    Promise.all([api.working(shotId, ctl.signal).then(parseWorking), api.grade(shotId)])
      .then(([w, g]) => {
        if (ctl.signal.aborted) return
        setRecipe(g.recipe)
        setMeta(g.meta)
        resetLook(g.recipe)
        const gl = glRef.current
        if (gl) {
          gl.setImage(w)
          // The "Original" side of the compare slider: the photo as shot (no edits), snapshotted once per photo.
          gl.draw(prepare(NO_EDIT, w.raw ? BASE_RAW : BASE_JPEG))
          setBeforeUrl(gl.canvas.toDataURL('image/jpeg', 0.92))
        }
        setWork(w)
      })
      .catch((e) => !ctl.signal.aborted && setErr((e as Error).message))
      .finally(() => !ctl.signal.aborted && setLoading(null))
    return () => ctl.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shotId])

  const base = work?.raw ? BASE_RAW : BASE_JPEG
  const shown = before ? NO_EDIT : recipe
  const prepared = useMemo(() => prepare(shown, base), [shown, base])

  // Draw on every change; the histogram follows a frame later so slider drags stay smooth.
  useEffect(() => {
    if (!work || !glRef.current) return
    glRef.current.draw(prepared)
    const t = setTimeout(() => glRef.current && setHist(glRef.current.histogram()), 120)
    return () => clearTimeout(t)
  }, [prepared, work, maskVer])

  // Dodge & burn: rasterise the strokes into the mask texture whenever they change.
  const strokesKey = JSON.stringify(recipe.strokes ?? [])
  useEffect(() => {
    if (!work || !glRef.current) return
    let live = true
    void strokeMask(recipe.strokes, work.width, work.height).then((m) => {
      if (!live || !glRef.current) return
      glRef.current.setMask(m)
      setMaskVer((v) => v + 1)
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strokesKey, work])

  // Reads the working image for heal source search.
  const sampler = useMemo(() => (work ? { sample: workingSampler(work), w: work.width, h: work.height } : null), [work])

  const persist = useCallback(
    (rc: Recipe) => {
      if (shotId === null) return
      clearTimeout(saveTimer.current)
      const id = shotId
      saveTimer.current = setTimeout(() => {
        api
          .saveGrade(id, rc)
          .then((g) => {
            if (idRef.current === id) setMeta(g.meta)
            onEdited(id, !!g.meta)
          })
          .catch((e) => toast(`Couldn't save the edit: ${(e as Error).message}`, 'error'))
      }, 350)
    },
    [shotId, onEdited, toast]
  )

  const update = useCallback(
    (fn: (r: Recipe) => Recipe) => {
      setRecipe((r) => {
        const n = sanitize({ ...fn(r), reason: undefined })
        persist(n)
        return n
      })
    },
    [persist]
  )
  const setNum = (k: keyof Recipe, v: number): void => {
    // Moving Temp or Tint by hand redefines the corrected white balance under any look or colour shift.
    if (k === 'temp') setWb((w) => ({ ...w, temp: v - lookShift.temp - tone.temp }))
    if (k === 'tint') setWb((w) => ({ ...w, tint: v - lookShift.tint - tone.tint }))
    update((r) => ({ ...r, [k]: v }))
  }
  const setHsl = (b: HslBand, ch: 'h' | 's' | 'l', v: number): void => update((r) => ({ ...r, hsl: { ...r.hsl, [b]: { ...r.hsl?.[b], [ch]: v } } }))
  const setWheel = (w: 'shadows' | 'midtones' | 'highlights', p: Partial<Wheel>): void =>
    update((r) => ({ ...r, grade: { ...r.grade, [w]: { hue: 30, sat: 0, ...r.grade?.[w], ...p } } }))

  // Hold \ to see the photo as shot.
  useEffect(() => {
    const down = (e: KeyboardEvent): void => {
      if (e.key === '\\' && !(e.target as HTMLElement).closest('input, textarea, select')) setBefore(true)
    }
    const up = (e: KeyboardEvent): void => {
      if (e.key === '\\') setBefore(false)
    }
    const yKey = (e: KeyboardEvent): void => {
      if ((e.target as HTMLElement).closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'y' || e.key === 'Y') {
        setSplitOn((v) => !v)
        e.preventDefault()
      }
    }
    window.addEventListener('keydown', yKey)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('keydown', yKey)
    }
  }, [])

  const askConsent = (provider: string): Promise<boolean> => {
    const ok = store.get(CONSENT_KEY, '').split(',').includes(provider)
    if (ok) return Promise.resolve(true)
    return new Promise((resolve) => setConsent({ provider, resolve }))
  }

  /** Runs an AI request after the provider consent check; `apply` takes the result if still on the same shot. */
  const withAi = async <T,>(kind: 'ai' | 'looks' | 'retouch', call: (model: string) => Promise<T>, apply: (r: T) => void): Promise<void> => {
    if (shotId === null || !ai) return
    const m = ai.models.find((x) => x.id === model) ?? ai.models[0]
    if (!m) return
    if (!(await askConsent(m.provider))) return
    const id = shotId
    setBusy(kind)
    try {
      const r = await call(m.id)
      if (idRef.current === id) apply(r)
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const runLooks = (): Promise<void> => withAi('looks', (m) => api.aiLooks(shotId!, { model: m }), (r) => setAiLooks(r.looks))


  /** AI edit: grade and retouch in one go (with review passes). Its white balance becomes the corrected one. */
  const runAiEdit = (note: string, passes: number): Promise<void> =>
    withAi('ai', (m) => api.aiEdit(shotId!, { model: m, note, look, passes }), (g) => {
      clearTimeout(saveTimer.current)
      resetLook(g.recipe)
      setRecipe(g.recipe)
      setMeta(g.meta)
      setSel(null)
      onEdited(shotId!, true)
    })

  /** Clicking a look applies it; clicking the applied look again takes it off (back to Natural, keeping the colour). */
  const applyLook = (id: string, look: Recipe): void => {
    const off = applied === id
    const next = off ? {} : look
    setApplied(off ? null : id)
    setLookShift({ temp: next.temp ?? 0, tint: next.tint ?? 0 })
    update((r) => withLook(r, { ...next, temp: (next.temp ?? 0) + tone.temp, tint: (next.tint ?? 0) + tone.tint }, wb))
  }

  /** Same for colour: clicking the chosen colour again goes back to the corrected white balance. */
  const applyTone = (t: Tone): void => {
    const next = tone.id === t.id ? TONES[0] : t
    setTone(next)
    update((r) => ({ ...r, temp: wb.temp + lookShift.temp + next.temp, tint: wb.tint + lookShift.tint + next.tint }))
  }


  const runAuto = async (): Promise<void> => {
    if (shotId === null) return
    const id = shotId
    setBusy('auto')
    try {
      const g = await api.autoGrade(id)
      if (idRef.current !== id) return
      clearTimeout(saveTimer.current)
      resetLook(g.recipe)
      setRecipe(g.recipe)
      setMeta(g.meta)
      onEdited(id, true)
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const reset = (): void => {
    setRecipe({})
    persist({})
    resetLook({})
    setSel(null)
  }

  /** Export: full size into <session>/Edited, tracked with the shot and synced to its destinations. */
  const runExport = async (): Promise<void> => {
    if (shotId === null) return
    setBusy('export')
    clearTimeout(saveTimer.current)
    try {
      await api.saveGrade(shotId, recipe)
      const r = await api.exportGrade(shotId, { format, quality: 90 })
      toast(`Saved ${r.path.split(/[\\/]/).pop()} to Edited${shot?.sync && Object.keys(shot.sync).length ? ' · syncing' : ''}`)
    } catch (e) {
      toast(`Export failed: ${(e as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  /** Save as: pick where this one copy goes. Desktop app: native Save dialog. Browsers and phones: a download
   *  (phones get the share sheet when they support sharing files, so it can go straight to Photos). */
  const runSaveAs = async (): Promise<void> => {
    if (shotId === null || !shot) return
    const name = `${shot.name}_edit.${format === 'tiff' ? 'tif' : 'jpg'}`
    clearTimeout(saveTimer.current)
    try {
      await api.saveGrade(shotId, recipe)
      if (desktop?.saveAs) {
        const file = await desktop.saveAs(name)
        if (!file) return
        setBusy('saveas')
        const r = await api.saveGradeAs(shotId, { format, quality: 90, file })
        toast(`Saved ${r.path.split(/[\\/]/).pop()}`)
        void desktop.reveal(r.path)
        return
      }
      setBusy('saveas')
      const url = api.gradeDownloadUrl(shotId, format)
      const nav = navigator as Navigator & { canShare?: (d: { files: File[] }) => boolean }
      if (mobile && nav.canShare) {
        const blob = await fetch(url).then((r) => {
          if (!r.ok) throw new Error(r.statusText)
          return r.blob()
        })
        const file = new File([blob], name, { type: blob.type })
        if (nav.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: name }).catch(() => undefined)
          return
        }
        const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name })
        a.click()
        setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
        return
      }
      // The server renders full size first, so the download starts after a few seconds.
      Object.assign(document.createElement('a'), { href: url, download: name }).click()
      toast(`Preparing ${name}…`)
    } catch (e) {
      toast(`Save as failed: ${(e as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const toggle = (s: Section): void =>
    setOpen((o) => {
      const n = { ...o, [s]: !o[s] }
      store.set(OPEN_KEY, JSON.stringify(n))
      return n
    })

  const edited = Object.keys(recipe).some((k) => k !== 'reason')
  const by = meta?.by === 'ai' ? `AI · ${meta.model?.split('/').pop()}` : meta?.by === 'auto' ? 'Auto' : meta ? 'Edited' : null

  if (!shot) return <div className={`edit-row ${mobile ? 'mobile' : ''}`}><div className="edit-stage" /></div>
  const savedEdit = shot.edits?.[0]

  return (
    <div className={`edit-row ${mobile ? 'mobile' : ''}`}>
      <div className="edit-stage">
        <div
          ref={stage}
          className={`edit-canvas ${work ? 'ready' : ''} ${splitOn ? 'split' : ''} ${dragging ? 'drag' : ''}`}
          style={{ ['--p' as string]: `${split}%` }}
          onPointerDown={splitOn ? splitDown : tab === 'edit' ? undefined : () => setBefore(true)}
          onPointerMove={splitOn ? splitMove : undefined}
          onPointerUp={(e) => {
            setBefore(false)
            if (dragging) {
              setDragging(false)
              e.currentTarget.releasePointerCapture?.(e.pointerId)
            }
          }}
          onPointerLeave={() => setBefore(false)}
        >
          <img className="edit-thumb" src={api.thumbUrl(shot)} alt="" aria-hidden />
          <canvas ref={canvas} className="edit-gl" aria-label={`${shot.name}, edited preview`} />
          {splitOn && beforeUrl && (
            <>
              {/* The photo as shot, over the left of the divider; the live edit shows through on the right. */}
              <img className="edit-split-before" src={beforeUrl} alt={`${shot.name} as shot`} draggable={false} />
              <div className="ba-handle" aria-hidden><div className="ba-knob">‹›</div></div>
              <span className="badge chipx edit-split-lab l">Original</span>
              <span className="badge chipx edit-split-lab r">Edited</span>
            </>
          )}
          <AnimatePresence>
            {(loading || err) && (
              <motion.div className={`edit-status ${err ? 'bad' : ''}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                {err ? <><Icon name="alert" size={14} /> {err}</> : <><span className="spin" /> {loading}</>}
              </motion.div>
            )}
          </AnimatePresence>
          {before && work && <span className="badge chipx edit-before">Before</span>}
          {hist && !before && !splitOn && <EditHistogram {...hist} />}
          {tab === 'edit' && work && !before && !splitOn && (
            <RetouchOverlay w={work.width} h={work.height} recipe={recipe} update={update} sel={sel} setSel={setSel} adding={adding} setAdding={setAdding} brush={brush} sampler={sampler} />
          )}
          {work && (
            <button
              className={`badge chipx edit-split-btn ${splitOn ? 'lit' : ''}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => setSplitOn((s) => !s)}
              aria-pressed={splitOn}
              title="Compare original and edited with a slider (Y)"
            >
              {!mobile && <span className="key">Y</span>} {splitOn ? 'Close compare' : 'Compare'}
            </button>
          )}
          <div className="edit-hint">
            {splitOn ? 'Drag to compare' : tab === 'edit' ? <>Hold <span className="key">\</span> to compare</> : mobile ? 'Press and hold to compare' : <>Hold <span className="key">\</span> or press the photo to compare</>}
          </div>
        </div>
      </div>

      <aside className="edit-panel">
        <header className="ep-head">
          <div>
            <div className="ep-name">{shot.name}</div>
            <div className="ep-sub">
              <span className="badge chipx">{work ? (work.raw ? 'RAW' : 'JPEG') : '…'}</span>
              {by && <span className={`ep-by ${meta?.by}`}>{by}</span>}
              {savedEdit && <span className="ep-saved" title={`${savedEdit.name} is in this session's Edited folder`}><Icon name="check" size={12} /> Saved</span>}
            </div>
          </div>
          <div className="ep-head-actions">
            <button className="tb" onClick={reset} disabled={!edited} title="Reset all sliders">
              <Icon name="refresh" size={14} /> Reset
            </button>
            {mobile && onClose && <button className="tb primary" onClick={onClose}>Done</button>}
          </div>
        </header>

        <div className="seg ep-tabs" role="tablist" aria-label="Edit tools">
          {(['looks', 'edit'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t === 'looks' ? 'Looks' : 'Edit'}
            </button>
          ))}
        </div>

        {tab === 'edit' && <AiCard
          ai={ai}
          model={model}
          onModel={(m) => {
            setModel(m)
            store.set(MODEL_KEY, m)
          }}
          look={look}
          onLook={(l) => {
            setLook(l)
            store.set(LOOK_KEY, l)
          }}
          busy={busy}
          ready={!!work}
          onAi={(note, passes) => void runAiEdit(note, passes)}
          onAuto={() => void runAuto()}
          onKeys={setAi}
          reason={recipe.reason && (meta?.by === 'ai' || meta?.by === 'auto') ? recipe.reason : null}
          toast={toast}
        />}

        {tab === 'looks' && (
          <div className="ep-scroll">
            <LooksPanel
              work={work}
              base={base}
              recipe={recipe}
              applied={applied}
              presets={presets}
              aiLooks={aiLooks}
              aiBusy={busy === 'looks'}
              aiReady={!!work && !!ai?.models.length}
              wb={wb}
              lookShift={lookShift}
              tone={tone.id}
              onTone={applyTone}
              onApply={applyLook}
              onSuggest={() => void runLooks()}
              onSave={(name) =>
                void api
                  .addPreset(name, recipe)
                  .then((p) => {
                    setPresets((l) => [...l, p])
                    setApplied(`preset-${p.id}`)
                    toast(`Saved "${p.name}"`)
                  })
                  .catch((e) => toast((e as Error).message, 'error'))
              }
              onDelete={(pid) => void api.deletePreset(pid).then(() => setPresets((l) => l.filter((x) => x.id !== pid)))}
            />
          </div>
        )}

        {tab === 'edit' && <div className="ep-scroll">
          <Group title="Light" open={open.light} onToggle={() => toggle('light')}>
            <Slider label="Exposure" value={recipe.exposure ?? 0} min={-4} max={4} step={0.05} fmt={(v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}`} onChange={(v) => setNum('exposure', v)} />
            <Slider label="Contrast" value={recipe.contrast ?? 0} onChange={(v) => setNum('contrast', v)} />
            <Slider label="Highlights" value={recipe.highlights ?? 0} onChange={(v) => setNum('highlights', v)} />
            <Slider label="Shadows" value={recipe.shadows ?? 0} onChange={(v) => setNum('shadows', v)} />
            <Slider label="Whites" value={recipe.whites ?? 0} onChange={(v) => setNum('whites', v)} />
            <Slider label="Blacks" value={recipe.blacks ?? 0} onChange={(v) => setNum('blacks', v)} />
          </Group>
          <Group title="Colour" open={open.colour} onToggle={() => toggle('colour')}>
            <Slider label="Temp" value={recipe.temp ?? 0} track="linear-gradient(90deg,#4a7fd4,#d8d8d8,#e3b23c)" onChange={(v) => setNum('temp', v)} />
            <Slider label="Tint" value={recipe.tint ?? 0} track="linear-gradient(90deg,#4caf6a,#d8d8d8,#c255c9)" onChange={(v) => setNum('tint', v)} />
            <Slider label="Vibrance" value={recipe.vibrance ?? 0} onChange={(v) => setNum('vibrance', v)} />
            <Slider label="Saturation" value={recipe.saturation ?? 0} onChange={(v) => setNum('saturation', v)} />
          </Group>
          <Group title="Detail" open={open.detail} onToggle={() => toggle('detail')}>
            <Slider label="Sharpen" value={recipe.sharpen ?? 0} min={0} max={100} onChange={(v) => setNum('sharpen', v)} />
            <Slider label="Clarity" value={recipe.clarity ?? 0} onChange={(v) => setNum('clarity', v)} />
          </Group>
          <Group title="Effects" open={open.effects} onToggle={() => toggle('effects')}>
            <Slider label="Vignette" value={recipe.vignette?.amount ?? 0} onChange={(v) => update((r) => ({ ...r, vignette: { midpoint: 50, feather: 50, ...r.vignette, amount: v } }))} />
            <Slider label="Midpoint" value={recipe.vignette?.midpoint ?? 50} min={0} max={100} reset={50} onChange={(v) => update((r) => ({ ...r, vignette: { amount: r.vignette?.amount ?? 0, feather: r.vignette?.feather ?? 50, midpoint: v } }))} />
            <Slider label="Feather" value={recipe.vignette?.feather ?? 50} min={0} max={100} reset={50} onChange={(v) => update((r) => ({ ...r, vignette: { amount: r.vignette?.amount ?? 0, midpoint: r.vignette?.midpoint ?? 50, feather: v } }))} />
          </Group>
          <Group title="Local: radials, spots, dodge & burn" open={open.local} onToggle={() => toggle('local')}>
            <RetouchPanel
              brush={brush}
              setBrush={setBrush}
              sampler={sampler}
              recipe={recipe}
              update={update}
              sel={sel}
              setSel={setSel}
              adding={adding}
              setAdding={setAdding}
            />
          </Group>
          <Group title="Colour mixer" open={open.mixer} onToggle={() => toggle('mixer')}>
            <Mixer recipe={recipe} onChange={setHsl} />
          </Group>
          <Group title="Colour grade" open={open.grade} onToggle={() => toggle('grade')}>
            {(['shadows', 'midtones', 'highlights'] as const).map((w) => (
              <WheelRow key={w} label={w[0].toUpperCase() + w.slice(1)} wheel={recipe.grade?.[w]} onChange={(p) => setWheel(w, p)} />
            ))}
            <Slider label="Balance" value={recipe.grade?.balance ?? 0} onChange={(v) => update((r) => ({ ...r, grade: { ...r.grade, balance: v } }))} />
          </Group>
        </div>}

        <footer className="ep-foot">
          <div className="seg" role="radiogroup" aria-label="Export format">
            <button role="radio" aria-checked={format === 'jpeg'} className={format === 'jpeg' ? 'on' : ''} onClick={() => setFormat('jpeg')}>JPEG</button>
            <button role="radio" aria-checked={format === 'tiff'} className={format === 'tiff' ? 'on' : ''} onClick={() => setFormat('tiff')} title="16-bit TIFF, for further editing">TIFF 16</button>
          </div>
          <button className="tb ep-saveas" disabled={!work || !!busy} onClick={() => void runSaveAs()} title={desktop ? 'Choose where to save this photo' : 'Download this photo'}>
            {busy === 'saveas' ? <span className="spin" /> : 'Save as…'}
          </button>
          <button className="tb primary ep-export" disabled={!work || !!busy} onClick={() => void runExport()} title="Full size into this session's Edited folder, synced with the photo">
            {busy === 'export' ? <><span className="spin dark" /> Exporting…</> : 'Export'}
          </button>
          <div className="ep-foot-note">Export saves to <b>{shot.session}/Edited</b> and syncs with the photo.</div>
          <Bulk
            shot={shot}
            sessionShots={sessionShots}
            format={format}
            toast={toast}
            flush={async () => {
              clearTimeout(saveTimer.current)
              await api.saveGrade(shot.id, recipe)
            }}
            onApplied={() => undefined}
          />
        </footer>
      </aside>

      <AnimatePresence>
        {consent && (
          <motion.div className="sheet-backdrop scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => { consent.resolve(false); setConsent(null) }}>
            <motion.div className="ep-consent" role="dialog" aria-label="Send preview to AI" onClick={(e) => e.stopPropagation()} initial={{ opacity: 0, y: 12, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 8 }}>
              <h3>Send this photo to {consent.provider === 'anthropic' ? 'Anthropic' : 'Nous'}?</h3>
              <p>AI grade sends a 1024px preview of this photo, its histogram and camera settings to the model. The original stays on this computer.</p>
              <div className="ep-consent-actions">
                <button className="tb" onClick={() => { consent.resolve(false); setConsent(null) }}>Cancel</button>
                <button className="tb" onClick={() => { consent.resolve(true); setConsent(null) }}>Send once</button>
                <button
                  className="tb primary"
                  onClick={() => {
                    const list = store.get(CONSENT_KEY, '').split(',').filter(Boolean)
                    store.set(CONSENT_KEY, [...new Set([...list, consent.provider])].join(','))
                    consent.resolve(true)
                    setConsent(null)
                  }}
                >
                  Always allow
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function AiCard(p: {
  ai: AiState | null
  model: string
  onModel: (m: string) => void
  look: string
  onLook: (l: string) => void
  busy: 'ai' | 'auto' | 'export' | 'saveas' | 'looks' | 'retouch' | null
  ready: boolean
  onAi: (note: string, passes: number) => void
  onAuto: () => void
  onKeys: (s: AiState) => void
  reason: string | null
  toast: (t: string, tone?: 'error' | 'info') => void
}) {
  const [setup, setSetup] = useState(false)
  const [provider, setProvider] = useState<'anthropic' | 'nous'>('anthropic')
  const [key, setKey] = useState('')
  const [lookOpen, setLookOpen] = useState(false)
  const [note, setNote] = useState('')
  const [passes, setPasses] = useState(() => Math.min(3, Math.max(1, Number(store.get('shotdrop.edit.passes', '2')) || 2)))
  const models = p.ai?.models ?? []
  const none = p.ai !== null && models.length === 0
  const save = async (): Promise<void> => {
    try {
      p.onKeys(await api.setAiKey(provider, key))
      setKey('')
      setSetup(false)
      p.toast('Key saved on this computer', 'info')
    } catch (e) {
      p.toast((e as Error).message, 'error')
    }
  }
  return (
    <section className="ep-ai">
      {!none && (
        <textarea
          className="ep-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          maxLength={600}
          placeholder="What do you want? e.g. “warmer skin, darker background, fill the marks on the wall” (optional)"
          aria-label="What should AI do"
        />
      )}
      <div className="ep-ai-row three">
        <button className="tb primary ep-ai-go" disabled={!p.ready || !!p.busy || none} onClick={() => p.onAi(note, passes)} title={none ? 'Add an API key first' : 'AI grades the photo and retouches it (spots, radials, dodge & burn)'}>
          {p.busy === 'ai' ? <><span className="spin dark" /> Editing…</> : <><Sparkle /> AI edit</>}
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
                store.set('shotdrop.edit.passes', String(n))
              }}
            >
              {n}×
            </button>
          ))}
        </div>
        <button className="tb ep-auto" disabled={!p.ready || !!p.busy} onClick={p.onAuto} title="Quick algorithmic fix: colour cast and exposure">
          {p.busy === 'auto' ? <span className="spin" /> : 'Auto'}
        </button>
      </div>
      {!none && models.length > 0 && (
        <div className="ep-ai-opts">
          <select value={models.some((m) => m.id === p.model) ? p.model : models[0].id} onChange={(e) => p.onModel(e.target.value)} aria-label="AI model">
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
          <button className={`tb ${lookOpen ? 'on' : ''}`} onClick={() => setLookOpen((o) => !o)} aria-expanded={lookOpen}>Look</button>
          <button className="tb" onClick={() => setSetup((s) => !s)} title="API keys"><Icon name="settings" size={14} /></button>
        </div>
      )}
      <AnimatePresence initial={false}>
        {lookOpen && (
          <motion.div className="ep-look" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            <textarea value={p.look} onChange={(e) => p.onLook(e.target.value)} rows={3} maxLength={600} aria-label="Target look for AI grade" />
          </motion.div>
        )}
      </AnimatePresence>
      {(none || setup) && isRemote && <p className="ep-keys-note">Add an AI key on the ShotDrop computer to use AI grade here.</p>}
      {(none || setup) && !isRemote && (
        <div className="ep-keys">
          {none && <p>Add an Anthropic or Nous key to grade with AI. It's stored on this computer only.</p>}
          <div className="ep-keys-row">
            <select value={provider} onChange={(e) => setProvider(e.target.value as 'anthropic' | 'nous')} aria-label="Provider">
              <option value="anthropic">Anthropic{p.ai?.providers.anthropic.configured ? ' ✓' : ''}</option>
              <option value="nous">Nous{p.ai?.providers.nous.configured ? ' ✓' : ''}</option>
            </select>
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="API key" autoComplete="off" aria-label="API key" />
            <button className="tb" disabled={!key.trim()} onClick={() => void save()}>Save</button>
          </div>
        </div>
      )}
      <AnimatePresence>
        {p.reason && (
          <motion.p className="ep-reason" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            {p.reason}
          </motion.p>
        )}
      </AnimatePresence>
    </section>
  )
}

function Sparkle() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path d="M8 1.5l1.6 4.1 4.1 1.6-4.1 1.6L8 12.9 6.4 8.8 2.3 7.2l4.1-1.6L8 1.5zM13 11l.6 1.4 1.4.6-1.4.6L13 15l-.6-1.4-1.4-.6 1.4-.6L13 11z" fill="currentColor" />
    </svg>
  )
}

function Group({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <section className={`ep-group ${open ? 'open' : ''}`}>
      <button className="ep-group-h" onClick={onToggle} aria-expanded={open}>
        <span>{title}</span>
        <Icon name="chevron" size={14} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="ep-group-b" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.18 }}>
            <div className="ep-group-in">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  )
}

const BAND_LABEL: Record<HslBand, string> = { red: 'Red', orange: 'Orange', yellow: 'Yellow', green: 'Green', aqua: 'Aqua', blue: 'Blue', purple: 'Purple', magenta: 'Magenta' }
const hue = (h: number, s = 70, l = 50): string => `hsl(${((h % 360) + 360) % 360} ${s}% ${l}%)`

function Mixer({ recipe, onChange }: { recipe: Recipe; onChange: (b: HslBand, ch: 'h' | 's' | 'l', v: number) => void }) {
  const [ch, setCh] = useState<'h' | 's' | 'l'>('s')
  return (
    <>
      <div className="seg ep-mixer-tabs" role="tablist">
        {(['h', 's', 'l'] as const).map((c) => (
          <button key={c} role="tab" aria-selected={ch === c} className={ch === c ? 'on' : ''} onClick={() => setCh(c)}>
            {c === 'h' ? 'Hue' : c === 's' ? 'Saturation' : 'Luminance'}
          </button>
        ))}
      </div>
      {HSL_BANDS.map((b) => {
        const c = HSL_CENTERS[b]
        const track =
          ch === 'h' ? `linear-gradient(90deg, ${hue(c - 30)}, ${hue(c)}, ${hue(c + 30)})` : ch === 's' ? `linear-gradient(90deg, ${hue(c, 0)}, ${hue(c, 90)})` : `linear-gradient(90deg, ${hue(c, 60, 15)}, ${hue(c, 60, 50)}, ${hue(c, 60, 85)})`
        return <Slider key={b} label={BAND_LABEL[b]} value={recipe.hsl?.[b]?.[ch] ?? 0} track={track} onChange={(v) => onChange(b, ch, v)} />
      })}
    </>
  )
}

function WheelRow({ label, wheel, onChange }: { label: string; wheel: Wheel | undefined; onChange: (p: Partial<Wheel>) => void }) {
  const h = wheel?.hue ?? 30, s = wheel?.sat ?? 0
  return (
    <div className="ep-wheel">
      <div className="ep-wheel-h">
        <span className="ep-swatch" style={{ background: s ? hue(h, Math.max(20, s), 55) : 'var(--panel-3)' }} />
        <span>{label}</span>
      </div>
      <Slider label="Hue" value={h} min={0} max={360} track="linear-gradient(90deg,hsl(0 70% 50%),hsl(60 70% 50%),hsl(120 70% 50%),hsl(180 70% 50%),hsl(240 70% 50%),hsl(300 70% 50%),hsl(360 70% 50%))" fmt={(v) => `${Math.round(v)}°`} onChange={(v) => onChange({ hue: v })} />
      <Slider label="Amount" value={s} min={0} max={100} onChange={(v) => onChange({ sat: v })} />
    </div>
  )
}

function EditHistogram({ bins, clipped }: { bins: number[]; clipped: number }) {
  const n = bins.length - 1 || 1
  const d = `M0 48 ${bins.map((v, i) => `L${((i / n) * 148).toFixed(1)} ${(48 - (v / 100) * 46).toFixed(1)}`).join(' ')} L148 48Z`
  return (
    <div className="hist edit-hist">
      <svg viewBox="0 0 148 48" width="148" height="48" role="img" aria-label="Histogram of the edit">
        <path d={d} fill="rgba(255,255,255,.55)" />
        {clipped > 0.05 && <rect x="143" y="0" width="5" height="48" fill="rgba(229,72,77,.8)" />}
      </svg>
      <span className="hist-clip" style={{ color: clipped > 1 ? '#f2a5a8' : 'var(--faint)' }}>CLIP {clipped < 10 ? clipped.toFixed(1) : Math.round(clipped)}%</span>
    </div>
  )
}
