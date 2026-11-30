import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import type { Shot } from '@shared/types'
import { BASE_JPEG, BASE_RAW, HSL_BANDS, HSL_CENTERS, lookOf, neutralFrom, prepare, sanitize, scaleLook, withLook, type Focus, type FocusRange, type HslBand, type Recipe, type RecipeMeta, type Wheel } from '@shared/grade'
import { api, desktop, type AiState, type GradeJob, type GradeState, type Preset, type Version, type VideoState } from '../api'
import { GradeGL, parseWorking, strokeMask, workingSampler, type Working } from '../grade/gl'
import { Icon } from './Icon'
import { Slider } from './edit/Slider'
import { Eye, type EyeState } from './edit/Eye'
import { ChipDial, type DialParam } from './edit/Dial'
import { Assistant, type AssistantHandle, type Chip, type Turn } from './edit/Assistant'
import { LooksPanel, type AiLook, type WB } from './edit/LooksPanel'
import { LOOKS, TONES, type Tone } from '@shared/looks'
import { DEFAULT_KIND, EditsPanel, SaveKind, type PresetKind } from './edit/EditsPanel'
import { RetouchOverlay, RetouchPanel, type Adding, type Brush, type Sel } from './edit/Retouch'
import { Bulk } from './edit/Bulk'
import { MiniMap } from './edit/MiniMap'
import { VideoBar } from './edit/VideoBar'
import { Versions } from './edit/Versions'
import { PinOverlay, type Pin } from './edit/PinOverlay'
import './Edit.css'
import './edit/Editor.css'

interface Props {
  shot: Shot | null
  toast: (text: string, tone?: 'error' | 'info') => void
  onEdited: (id: number, edited: boolean) => void
  /** Phone layout: photo on top, a sheet over its lower part, the tool dock at the bottom. */
  mobile?: boolean
  onClose?: () => void
  /** The photos of this shot's session, for batch apply / export. */
  sessionShots?: Shot[]
  /** A photo's number of versions changed (the filmstrip badge). */
  onVersions?: (id: number, count: number) => void
  /** Photos ticked in the filmstrip: Batch can apply the look to exactly these. */
  chosenShots?: Shot[]
  /** Pick / reject / clear this photo (the culling flag). */
  onFlag?: (flag: -1 | 0 | 1) => void
}

const LOOK_KEY = 'shotdrop.edit.look'
const MODEL_KEY = 'shotdrop.edit.model'
const CONSENT_KEY = 'shotdrop.edit.aiConsent'
const TOOL_KEY = 'shotdrop.edit.tool'
const VIEW_KEY = 'shotdrop.edit.view'
const CLIP_KEY = 'shotdrop.edit.clipboard'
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

type Tool = 'looks' | 'light' | 'colour' | 'detail' | 'local' | 'edits' | 'export'
const TOOLS: { id: Tool; label: string; icon: string }[] = [
  { id: 'looks', label: 'Looks', icon: 'M4 6h11v11H4zM9 3h11v11' },
  { id: 'light', label: 'Light', icon: 'M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z' },
  { id: 'colour', label: 'Colour', icon: 'M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z' },
  { id: 'detail', label: 'Detail', icon: 'M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4' },
  { id: 'local', label: 'Local', icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z' },
  { id: 'edits', label: 'Edits', icon: 'M4 6h2M10 6h10M4 12h2M10 12h10M4 18h2M10 18h10' },
  { id: 'export', label: 'Export', icon: 'M12 15V4M8 8l4-4 4 4M5 13v6h14v-6' }
]
const PIN_KEY = 'shotdrop.edit.pinOutlines'
const TITLES: Record<Tool, string> = { looks: 'Looks', light: 'Light', colour: 'Colour', detail: 'Detail & effects', local: 'Local adjustments', edits: 'All edits', export: 'Export' }

const pm = (v: number): string => `${v > 0 ? '+' : ''}${v.toFixed(2)}`
const TEMP_TRACK = 'linear-gradient(90deg,#4a7fd4,#d8d8d8,#e3b23c)'
const TINT_TRACK = 'linear-gradient(90deg,#4caf6a,#d8d8d8,#c255c9)'

/**
 * Edit mode. The photo fills the stage; a dock (left rail on desktop, bottom bar on phones) opens one tool sheet at a
 * time; the AI assistant is a separate panel over the photo that stays open alongside any sheet. Live GPU preview of a
 * linear working image; every change autosaves and can be undone.
 */
export function Edit({ shot, toast, onEdited, mobile = false, onClose, sessionShots = [], chosenShots = [], onFlag, onVersions }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const glRef = useRef<GradeGL | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const [work, setWork] = useState<Working | null>(null)
  const [loading, setLoading] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [recipe, setRecipe] = useState<Recipe>({})
  const recipeRef = useRef<Recipe>({})
  recipeRef.current = recipe
  const [meta, setMeta] = useState<RecipeMeta | null>(null)
  const [before, setBefore] = useState(false)
  const [splitOn, setSplitOn] = useState(false)
  /** Preview zoom: scale (1 = fit) and pan offset in stage pixels; Space held = pan with the mouse. */
  const [zoom, setZoom] = useState({ s: 1, x: 0, y: 0 })
  const [spaceDown, setSpaceDown] = useState(false)
  const pan = useRef<{ x: number; y: number; zx: number; zy: number } | null>(null)
  const [split, setSplit] = useState(50)
  const [dragging, setDragging] = useState(false)
  const [beforeUrl, setBeforeUrl] = useState<string | null>(null)
  const [hist, setHist] = useState<{ bins: number[]; clipped: number } | null>(null)
  const [showHist, setShowHist] = useState(true)
  /** A look card under the pointer, shown on the photo until the pointer leaves (not applied). */
  const [hoverLook, setHoverLook] = useState<{ name: string; recipe: Recipe } | null>(null)
  /** Top bar "Save preset": the name being typed (null = closed) and whether it keeps the whole edit. */
  const [presetName, setPresetName] = useState<string | null>(null)
  const [presetKind, setPresetKind] = useState<PresetKind>(DEFAULT_KIND)
  /** Preview shows only what one edit touches (eye in the Edits panel): a mode for the shader, and its label. */
  const [show, setShow] = useState<{ mode: number; hue: number; label: string } | null>(null)
  const [pinOutlines, setPinOutlines] = useState(() => store.get(PIN_KEY, '0') === '1')
  const [busy, setBusy] = useState<'ai' | 'auto' | 'export' | 'saveas' | 'looks' | 'suggest' | null>(null)
  const [tool, setToolState] = useState<Tool | null>(() => {
    const t = store.get(TOOL_KEY, 'light')
    return (TOOLS.some((x) => x.id === t) ? t : null) as Tool | null
  })
  const [view, setViewState] = useState<'dial' | 'sliders'>(() => (store.get(VIEW_KEY, 'dial') === 'sliders' ? 'sliders' : 'dial'))
  const [dialSel, setDialSel] = useState<Record<string, string>>({ light: 'exposure', colour: 'temp', detail: 'sharpen' })
  const aiBar = useRef<AssistantHandle>(null)
  const [turns, setTurns] = useState<(Turn & { before: Recipe })[]>([])
  const [applied, setApplied] = useState<string | null>(null)
  const [lookRec, setLookRec] = useState<Recipe>({})
  const [strength, setStrength] = useState(100)
  // White balance bookkeeping for looks: the photo's corrected WB, the applied look's shift, and the colour (tone) shift.
  const [wb, setWb] = useState<WB>({ temp: 0, tint: 0 })
  const [lookShift, setLookShift] = useState<WB>({ temp: 0, tint: 0 })
  const [tone, setTone] = useState<Tone>(TONES[0])
  /** White balance picker: the next click on the photo sets Temp / Tint so that spot is neutral. */
  const [picking, setPicking] = useState(false)
  /** Pins for the AI: places pointed at on the photo, each with a comment; `pointing` = the next click drops one. */
  const [pins, setPins] = useState<Pin[]>([])
  const [pointing, setPointing] = useState(false)
  const [pinEdit, setPinEdit] = useState<number | null>(null)
  const [presets, setPresets] = useState<Preset[]>([])
  const [aiLooks, setAiLooks] = useState<AiLook[]>([])
  /** AI-suggested requests for this photo (chips in the AI bar). */
  const [aiChips, setAiChips] = useState<Chip[]>([])
  const [sel, setSel] = useState<Sel>(null)
  const [adding, setAdding] = useState<Adding>(null)
  const [brush, setBrush] = useState<Brush>({ size: 3, strength: 30, soft: 60 })
  const [maskVer, setMaskVer] = useState(0)
  const [ai, setAi] = useState<AiState | null>(null)
  const [model, setModel] = useState(() => store.get(MODEL_KEY, ''))
  const [look, setLook] = useState(() => store.get(LOOK_KEY, DEFAULT_LOOK))
  const [consent, setConsent] = useState<null | { provider: string; resolve: (ok: boolean) => void }>(null)
  const [format, setFormat] = useState<'jpeg' | 'tiff'>('jpeg')
  /** The photo's versions (one implicit "Edit" until a second is added). */
  const [versions, setVersions] = useState<Version[]>([])
  const [versionBusy, setVersionBusy] = useState(false)
  /** Videos: the clip's state (frame shown, key frames) and a running export's progress. */
  const [video, setVideo] = useState<VideoState | null>(null)
  const [videoJob, setVideoJob] = useState<GradeJob | null>(null)
  const [keysBusy, setKeysBusy] = useState(false)
  /** The top bar's Export menu (format, Save as, copy / paste settings, batch). */
  const [exportMenu, setExportMenu] = useState(false)
  const exportWrap = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!exportMenu) return
    const off = (e: PointerEvent): void => {
      if (!exportWrap.current?.contains(e.target as Node)) setExportMenu(false)
    }
    const esc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation()
        setExportMenu(false)
      }
    }
    window.addEventListener('pointerdown', off)
    window.addEventListener('keydown', esc, true)
    return () => {
      window.removeEventListener('pointerdown', off)
      window.removeEventListener('keydown', esc, true)
    }
  }, [exportMenu])
  const shotId = shot?.id ?? null
  const idRef = useRef(shotId)
  idRef.current = shotId
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  // Undo / redo: recipes as saved. `saved` is what the server has; edits since then are "pending".
  const saved = useRef<Recipe>({})
  const undoStack = useRef<Recipe[]>([])
  const redoStack = useRef<Recipe[]>([])
  const [, bumpHistory] = useState(0)

  const setTool = (t: Tool | null): void => {
    setToolState(t)
    setShow(null)
    store.set(TOOL_KEY, t ?? '')
    if (t !== 'local') setAdding(null)
  }
  const setView = (v: 'dial' | 'sliders'): void => {
    setViewState(v)
    store.set(VIEW_KEY, v)
  }
  /** A full preset (the whole edit) is applied: no strength slider; taking it off restores the edit from before it. */
  const [appliedFull, setAppliedFull] = useState(false)
  const beforePreset = useRef<Recipe | null>(null)
  /** The applied full preset brought its own local edits (so taking it off restores the photo's). */
  const presetLocal = useRef(false)
  const resetLook = (r: Recipe): void => {
    setAppliedFull(false)
    beforePreset.current = null
    setWb({ temp: r.temp ?? 0, tint: r.tint ?? 0 })
    setLookShift({ temp: 0, tint: 0 })
    setTone(TONES[0])
    setApplied(null)
    setLookRec({})
    setStrength(100)
  }

  // GL context lives as long as the canvas. The canvas unmounts while no shot is selected (e.g. switching days), so a
  // new one needs its own context; the old one would keep drawing to a detached canvas.
  // If the browser drops the context anyway (too many live contexts, GPU reset), it's rebuilt when restored and the
  // photo re-uploaded (glGen), instead of the preview staying black.
  const hasShot = !!shot
  const [glGen, setGlGen] = useState(0)
  /** The working image currently uploaded to glRef's context. */
  const glImage = useRef<Working | null>(null)
  useEffect(() => {
    const c = canvas.current
    if (!c) return
    try {
      glRef.current = new GradeGL(c)
    } catch (e) {
      setErr((e as Error).message)
    }
    const lost = (e: Event): void => e.preventDefault() // allow a restore
    const restored = (): void => setGlGen((g) => g + 1)
    c.addEventListener('webglcontextlost', lost)
    c.addEventListener('webglcontextrestored', restored)
    return () => {
      c.removeEventListener('webglcontextlost', lost)
      c.removeEventListener('webglcontextrestored', restored)
      glRef.current?.dispose()
      glRef.current = null
      glImage.current = null
    }
  }, [hasShot, glGen])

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
    setAiLooks([])
    setAiChips([])
    setShow(null)
    setPins([])
    setPointing(false)
    setPinEdit(null)
    setVideo(null)
    setZoom({ s: 1, x: 0, y: 0 })
    setHoverLook(null)
    setPresetName(null)
    setPicking(false)
    setSel(null)
    setAdding(null)
    setBeforeUrl(null)
    setTurns([])
    resetLook({})
    saved.current = {}
    undoStack.current = []
    redoStack.current = []
    if (shotId === null) return
    const ctl = new AbortController()
    const raw = !!shot?.files.some((f) => f.kind === 'raw')
    const vid = !!shot?.files.some((f) => f.kind === 'video') && !shot?.files.some((f) => f.kind === 'raw' || f.kind === 'jpeg')
    setLoading(raw ? 'Developing RAW…' : vid ? 'Reading the video…' : 'Loading…')
    if (vid) api.video(shotId).then((v) => !ctl.signal.aborted && setVideo(v)).catch(() => undefined)
    api.versions(shotId).then((v) => !ctl.signal.aborted && setVersions(v)).catch(() => setVersions([]))
    Promise.all([api.working(shotId, ctl.signal).then(parseWorking), api.grade(shotId)])
      .then(([w, g]) => {
        if (ctl.signal.aborted) return
        setRecipe(g.recipe)
        saved.current = g.recipe
        setMeta(g.meta)
        resetLook(g.recipe)
        const gl = glRef.current
        if (gl) {
          gl.setImage(w)
          glImage.current = w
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
  const shown = before ? NO_EDIT : hoverLook?.recipe ?? recipe
  const prepared = useMemo(() => prepare(shown, base), [shown, base])

  // A new context (after a remount or a restore) needs the photo uploaded again.
  useEffect(() => {
    if (work && glRef.current && glImage.current !== work) {
      glRef.current.setImage(work)
      glImage.current = work
    }
  }, [work, glGen, hasShot])

  // Draw on every change; the histogram follows a frame later so slider drags stay smooth.
  useEffect(() => {
    if (!work || !glRef.current) return
    glRef.current.show = show ? [show.mode, show.hue] : [0, 0]
    glRef.current.draw(prepared)
    if (show) return
    const t = setTimeout(() => glRef.current && setHist(glRef.current.histogram()), 120)
    return () => clearTimeout(t)
  }, [prepared, work, maskVer, glGen, show])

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
  }, [strokesKey, work, glGen])

  // Reads the working image for heal source search.
  const sampler = useMemo(() => (work ? { sample: workingSampler(work), w: work.width, h: work.height } : null), [work])

  // ---- saving and history
  const same = (a: Recipe, b: Recipe): boolean => JSON.stringify(a) === JSON.stringify(b)
  const record = (prev: Recipe): void => {
    undoStack.current.push(prev)
    if (undoStack.current.length > 100) undoStack.current.shift()
    redoStack.current = []
    bumpHistory((n) => n + 1)
  }
  const persist = useCallback(
    (rc: Recipe) => {
      if (shotId === null) return
      clearTimeout(saveTimer.current)
      const id = shotId
      saveTimer.current = setTimeout(() => {
        if (!same(rc, saved.current)) record(saved.current)
        saved.current = rc
        api
          .saveGrade(id, rc)
          .then((g) => {
            if (idRef.current === id) setMeta(g.meta)
            onEdited(id, !!g.meta)
          })
          .catch((e) => toast(`Couldn't save the edit: ${(e as Error).message}`, 'error'))
      }, 350)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
  /** A recipe the server already saved (AI, Auto): one undo step. */
  const takeSaved = (rc: Recipe, m: RecipeMeta | null): void => {
    clearTimeout(saveTimer.current)
    if (!same(rc, saved.current)) record(saved.current)
    saved.current = rc
    setRecipe(rc)
    setMeta(m)
    setSel(null)
    if (shotId !== null) onEdited(shotId, true)
  }
  /** Jump to a recipe (undo / redo / undo an AI turn) and save it now. */
  const jumpTo = (rc: Recipe): void => {
    if (shotId === null) return
    clearTimeout(saveTimer.current)
    saved.current = rc
    setRecipe(rc)
    setSel(null)
    setApplied(null)
    const id = shotId
    api.saveGrade(id, rc).then((g) => idRef.current === id && setMeta(g.meta)).catch((e) => toast((e as Error).message, 'error'))
  }
  const undo = (): void => {
    const cur = recipeRef.current
    // An edit still waiting to save is the first thing to undo.
    const target = !same(cur, saved.current) ? saved.current : undoStack.current.pop()
    if (!target) return
    redoStack.current.push(cur)
    bumpHistory((n) => n + 1)
    jumpTo(target)
  }
  const redo = (): void => {
    const target = redoStack.current.pop()
    if (!target) return
    undoStack.current.push(recipeRef.current)
    bumpHistory((n) => n + 1)
    jumpTo(target)
  }
  const canUndo = undoStack.current.length > 0 || !same(recipe, saved.current)
  const canRedo = redoStack.current.length > 0

  // ---- slider helpers
  const setNum = (k: keyof Recipe, v: number): void => {
    // Moving Temp or Tint by hand redefines the corrected white balance under any look or colour shift.
    if (k === 'temp') setWb((w) => ({ ...w, temp: v - lookShift.temp - tone.temp }))
    if (k === 'tint') setWb((w) => ({ ...w, tint: v - lookShift.tint - tone.tint }))
    update((r) => ({ ...r, [k]: v }))
  }
  /** Drops a pin for the AI where the photo was clicked (zoom-aware: the canvas' box is the zoomed one). */
  const dropPin = (e: React.PointerEvent): void => {
    const c = canvas.current
    if (!c || !work || pins.length >= 9) return
    const box = c.getBoundingClientRect(), a = work.width / work.height
    const dw = box.width / box.height > a ? box.height * a : box.width, dh = dw / a
    const x = (e.clientX - box.left - (box.width - dw) / 2) / dw, y = (e.clientY - box.top - (box.height - dh) / 2) / dh
    if (x < 0 || y < 0 || x > 1 || y > 1) return
    setPins((l) => [...l, { x, y, note: '' }])
    setPinEdit(pins.length)
  }

  /**
   * White balance from a click: averages a small patch of the unedited working image there, finds the Temp / Tint that
   * make it neutral, and keeps any look or colour shift on top (so a warm look stays warm; with none, the spot is grey).
   */
  const pickWhite = (e: React.PointerEvent): void => {
    const c = canvas.current
    if (!c || !work || !sampler) return
    const box = c.getBoundingClientRect(), a = work.width / work.height
    const dw = box.width / box.height > a ? box.height * a : box.width, dh = dw / a
    const x = ((e.clientX - box.left - (box.width - dw) / 2) / dw) * work.width
    const y = ((e.clientY - box.top - (box.height - dh) / 2) / dh) * work.height
    if (x < 0 || y < 0 || x >= work.width || y >= work.height) return
    // A 9x9 grid over about half a percent of the long edge: steadies sensor noise and fine texture.
    const R = Math.max(2, Math.max(work.width, work.height) * 0.005), t = new Float32Array(3), acc: [number, number, number] = [0, 0, 0]
    let n = 0, clipped = false
    for (let j = -4; j <= 4; j++)
      for (let i = -4; i <= 4; i++) {
        sampler.sample(x + (i / 4) * R, y + (j / 4) * R, t)
        if (Math.max(t[0], t[1], t[2]) >= 0.97) clipped = true
        acc[0] += t[0]
        acc[1] += t[1]
        acc[2] += t[2]
        n++
      }
    const wbn = clipped ? null : neutralFrom([acc[0] / n, acc[1] / n, acc[2] / n])
    if (!wbn) {
      toast(clipped ? 'That spot is blown out, so its colour can’t be read. Pick a white or grey with some detail.' : 'That spot is too dark to read. Pick a brighter white or grey.', 'error')
      return
    }
    setPicking(false)
    setWb(wbn)
    const clampT = (v: number): number => Math.max(-100, Math.min(100, Math.round(v)))
    update((r) => ({ ...r, temp: clampT(wbn.temp + lookShift.temp + tone.temp), tint: clampT(wbn.tint + lookShift.tint + tone.tint) }))
    toast(`White balance set from that spot: Temp ${wbn.temp > 0 ? '+' : ''}${wbn.temp}, Tint ${wbn.tint > 0 ? '+' : ''}${wbn.tint}`)
  }
  const setHsl = (b: HslBand, ch: 'h' | 's' | 'l', v: number): void => update((r) => ({ ...r, hsl: { ...r.hsl, [b]: { ...r.hsl?.[b], [ch]: v } } }))
  const setWheel = (w: 'shadows' | 'midtones' | 'highlights', p: Partial<Wheel>): void =>
    update((r) => ({ ...r, grade: { ...r.grade, [w]: { hue: 30, sat: 0, ...r.grade?.[w], ...p } } }))
  const setFocus = (f: Partial<Focus> | null): void =>
    update((r) => {
      if (!f) {
        const n = { ...r }
        delete n.focus
        return n
      }
      return { ...r, focus: { range: 'highlights', darken: 60, desat: 80, ...r.focus, ...f } }
    })
  const FOCUS_MODE: Record<FocusRange, number> = { shadows: 2, midtones: 3, highlights: 4 }
  const setVignette = (p: Partial<{ amount: number; midpoint: number; feather: number }>): void =>
    update((r) => ({ ...r, vignette: { amount: r.vignette?.amount ?? 0, midpoint: r.vignette?.midpoint ?? 50, feather: r.vignette?.feather ?? 50, ...p } }))
  /** Eye toggles: show what an edit affects (shader show modes; labels are shared with the Edits panel). */
  const eyeFor = (mode: number, hueC: number, label: string): EyeState => ({
    on: show?.label === label,
    toggle: () => setShow((s) => (s?.label === label ? null : { mode, hue: hueC, label }))
  })
  const SHOW_MODE: Partial<Record<keyof Recipe, number>> = { shadows: 2, highlights: 4, whites: 5, blacks: 6, sharpen: 8, clarity: 9, glow: 10 }
  const num = (k: keyof Recipe, label: string, min = -100, max = 100, extra: Partial<DialParam> = {}): DialParam => ({
    key: k,
    label,
    value: (recipe[k] as number | undefined) ?? 0,
    min,
    max,
    onChange: (v) => setNum(k, v),
    // Detail tools only have something to show once they're on.
    eye: SHOW_MODE[k] && (SHOW_MODE[k]! < 8 || (recipe[k] as number | undefined)) ? eyeFor(SHOW_MODE[k]!, 0, label.toLowerCase()) : undefined,
    ...extra
  })
  const params: Record<'light' | 'colour' | 'detail', DialParam[]> = {
    light: [
      num('exposure', 'Exposure', -4, 4, { step: 0.05, fmt: pm }),
      num('contrast', 'Contrast'),
      num('highlights', 'Highlights'),
      num('shadows', 'Shadows'),
      num('whites', 'Whites'),
      num('blacks', 'Blacks')
    ],
    colour: [num('temp', 'Temp', -100, 100, { track: TEMP_TRACK }), num('tint', 'Tint', -100, 100, { track: TINT_TRACK }), num('vibrance', 'Vibrance'), num('saturation', 'Saturation')],
    detail: [
      num('sharpen', 'Sharpen', 0, 100),
      num('clarity', 'Clarity'),
      num('glow', 'Glow', 0, 100),
      { key: 'vignette', label: 'Vignette', value: recipe.vignette?.amount ?? 0, min: -100, max: 100, onChange: (v) => setVignette({ amount: v }), eye: eyeFor(7, 0, 'vignette') },
      { key: 'midpoint', label: 'Midpoint', value: recipe.vignette?.midpoint ?? 50, min: 0, max: 100, reset: 50, onChange: (v) => setVignette({ midpoint: v }) },
      { key: 'feather', label: 'Feather', value: recipe.vignette?.feather ?? 50, min: 0, max: 100, reset: 50, onChange: (v) => setVignette({ feather: v }) }
    ]
  }

  // "N changed" per tool, and what a section's Reset clears.
  const changed: Record<Tool, number> = {
    looks: (applied && applied !== 'natural' ? 1 : 0) + (tone.id !== TONES[0].id ? 1 : 0),
    light: params.light.filter((x) => x.value !== (x.reset ?? 0)).length,
    colour: params.colour.filter((x) => x.value !== 0).length + Object.keys(recipe.hsl ?? {}).length + Object.keys(recipe.grade ?? {}).length,
    detail: (recipe.sharpen ? 1 : 0) + (recipe.clarity ? 1 : 0) + (recipe.glow ? 1 : 0) + (recipe.vignette?.amount ? 1 : 0) + (recipe.focus ? 1 : 0),
    local: (recipe.local?.length ?? 0) + (recipe.spots?.length ?? 0) + (recipe.strokes?.length ?? 0),
    edits: 0,
    export: 0
  }
  changed.edits = changed.looks + changed.light + changed.colour + changed.detail + changed.local
  const resetTool = (t: Tool): void => {
    if (t === 'looks') {
      applyTone(TONES[0], true)
      if (applied) applyLook(applied, lookRec)
      return
    }
    update((r) => {
      const n = { ...r }
      if (t === 'light') for (const k of ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks'] as const) delete n[k]
      if (t === 'colour') for (const k of ['temp', 'tint', 'vibrance', 'saturation', 'hsl', 'grade'] as const) delete n[k]
      if (t === 'detail') for (const k of ['sharpen', 'clarity', 'glow', 'vignette', 'focus'] as const) delete n[k]
      if (t === 'local') for (const k of ['local', 'spots', 'strokes'] as const) delete n[k]
      return n
    })
    if (t === 'colour') resetLook({})
    if (t === 'local') setSel(null)
  }

  // ---- looks
  const lookWith = (l: Recipe, k: number, t: Tone): Recipe => {
    const s = scaleLook(l, k)
    return { ...s, temp: (s.temp ?? 0) + t.temp, tint: (s.tint ?? 0) + t.tint }
  }
  /** Clicking a look applies it; clicking the applied look again takes it off (back to Natural, keeping the colour). */
  const applyLook = (id: string, l: Recipe, full = false): void => {
    const off = applied === id
    if (full && !off) {
      // The whole edit: light, white balance, colour, effects, radials. This photo's spot fixes and dodge & burn stay.
      if (!appliedFull) beforePreset.current = recipeRef.current
      presetLocal.current = !!(l.local || l.spots || l.strokes)
      setApplied(id)
      setAppliedFull(true)
      setLookRec({})
      setStrength(100)
      setLookShift({ temp: 0, tint: 0 })
      setTone(TONES[0])
      setWb({ temp: l.temp ?? 0, tint: l.tint ?? 0 })
      update((r) => sanitize({ ...l, local: l.local ?? r.local, spots: l.spots ?? r.spots, strokes: l.strokes ?? r.strokes }))
      return
    }
    if (off && appliedFull) {
      const b = beforePreset.current
      beforePreset.current = null
      setApplied(null)
      setAppliedFull(false)
      if (b) {
        setWb({ temp: b.temp ?? 0, tint: b.tint ?? 0 })
        update((r) => sanitize(presetLocal.current ? b : { ...b, local: r.local, spots: r.spots, strokes: r.strokes }))
      }
      return
    }
    setAppliedFull(false)
    beforePreset.current = null
    const next = off ? {} : l
    setApplied(off ? null : id)
    setLookRec(next)
    setStrength(100)
    setLookShift({ temp: next.temp ?? 0, tint: next.tint ?? 0 })
    update((r) => withLook(r, lookWith(next, 1, tone), wb))
  }
  const applyStrength = (v: number): void => {
    setStrength(v)
    const s = scaleLook(lookRec, v / 100)
    setLookShift({ temp: s.temp ?? 0, tint: s.tint ?? 0 })
    update((r) => withLook(r, lookWith(lookRec, v / 100, tone), wb))
  }
  /** The applied look, changed (Colour pop): same strength and colour shift. */
  const relook = (l: Recipe): void => {
    setLookRec(l)
    const s = scaleLook(l, strength / 100)
    setLookShift({ temp: s.temp ?? 0, tint: s.tint ?? 0 })
    update((r) => withLook(r, lookWith(l, strength / 100, tone), wb))
  }
  /** Same for colour: clicking the chosen colour again goes back to the corrected white balance. */
  const applyTone = (t: Tone, force = false): void => {
    const next = !force && tone.id === t.id ? TONES[0] : t
    setTone(next)
    update((r) => ({ ...r, temp: wb.temp + lookShift.temp + next.temp, tint: wb.tint + lookShift.tint + next.tint }))
  }

  // ---- AI
  const askConsent = (provider: string): Promise<boolean> => {
    if (store.get(CONSENT_KEY, '').split(',').includes(provider)) return Promise.resolve(true)
    return new Promise((resolve) => setConsent({ provider, resolve }))
  }
  // ---- versions: switch / add / rename / delete. The edit on screen is saved first; the new one loads like a fresh photo's.
  const flushSave = async (): Promise<void> => {
    clearTimeout(saveTimer.current)
    if (shotId !== null) await api.saveGrade(shotId, recipeRef.current)
  }
  const showVersion = (g: GradeState): void => {
    setRecipe(g.recipe)
    saved.current = g.recipe
    setMeta(g.meta)
    resetLook(g.recipe)
    undoStack.current = []
    redoStack.current = []
    bumpHistory((n) => n + 1)
    setTurns([])
    setSel(null)
    setAdding(null)
    setShow(null)
    if (shotId !== null) onEdited(shotId, !!g.meta)
  }
  const versionAction = async (fn: () => Promise<{ versions: Version[]; state?: GradeState } | Version[]>, done?: string): Promise<void> => {
    if (shotId === null) return
    const id = shotId
    setVersionBusy(true)
    try {
      await flushSave()
      const r = await fn()
      if (idRef.current !== id) return
      const list = Array.isArray(r) ? r : r.versions
      setVersions(list)
      onVersions?.(id, list.length)
      if (!Array.isArray(r) && r.state) showVersion(r.state)
      if (done) toast(done)
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setVersionBusy(false)
    }
  }
  const exportAllVersions = async (): Promise<void> => {
    if (shotId === null) return
    try {
      await flushSave()
      let j = await api.exportVersions(shotId, { format, quality: 90 })
      setVideoJob(j)
      while (j.status === 'running') {
        await new Promise((r) => setTimeout(r, 800))
        j = await api.gradeJob(j.id)
        setVideoJob(j)
      }
      if (j.failed) toast(`${j.done - j.failed} of ${j.total} exported; ${j.errors[0] ?? ''}`, 'error')
      else toast(`Exported ${j.total} versions to Edited`)
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setVideoJob(null)
    }
  }

  // ---- video: change the frame being edited (the grade is the clip's), key frames for the AI
  const isVideo = !!shot?.files.some((f) => f.kind === 'video') && !shot?.files.some((f) => f.kind === 'raw' || f.kind === 'jpeg')
  const seekVideo = async (t: number): Promise<void> => {
    if (shotId === null) return
    const id = shotId
    try {
      setVideo(await api.setVideo(id, { t }))
      const w = parseWorking(await api.working(id))
      if (idRef.current !== id) return
      glRef.current?.setImage(w)
      glImage.current = w
      setWork(w)
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const setKeys = async (keys: number[]): Promise<void> => {
    if (shotId !== null) setVideo(await api.setVideo(shotId, { keys }).catch(() => video))
  }
  const autoKeys = async (): Promise<VideoState | null> => {
    if (shotId === null) return null
    setKeysBusy(true)
    try {
      const v = await api.autoKeys(shotId)
      setVideo(v)
      return v
    } catch (e) {
      toast((e as Error).message, 'error')
      return null
    } finally {
      setKeysBusy(false)
    }
  }
  /** Before the AI looks at a video: make sure it sees several key frames, not just one. */
  const ensureKeys = async (): Promise<void> => {
    if (isVideo && (video?.keys.length ?? 0) < 2) await autoKeys()
  }
  const runVideoExport = async (): Promise<void> => {
    if (shotId === null) return
    clearTimeout(saveTimer.current)
    try {
      await api.saveGrade(shotId, recipeRef.current)
      let j = await api.exportVideo(shotId)
      setVideoJob(j)
      while (j.status === 'running') {
        await new Promise((r) => setTimeout(r, 800))
        j = await api.gradeJob(j.id)
        setVideoJob(j)
      }
      if (j.failed) toast(`Video export failed: ${j.errors[0] ?? ''}`, 'error')
      else toast(`Saved ${j.paths[0]?.split(/[\\/]/).pop()} to Edited`)
    } catch (e) {
      toast(`Video export failed: ${(e as Error).message}`, 'error')
    } finally {
      setVideoJob(null)
    }
  }
  /** The edit's colour as a .cube LUT: desktop Save dialog, or a download in a browser. */
  const saveCube = async (): Promise<void> => {
    if (!shot) return
    const name = `${shot.name} look`
    try {
      if (desktop?.saveAs) {
        const file = await desktop.saveAs(`${name}.cube`)
        if (!file) return
        const r = await api.saveCube({ recipe: recipeRef.current, name, file })
        toast(`Saved ${r.path.split(/[\\/]/).pop()}`)
        void desktop.reveal(r.path)
        return
      }
      const text = await api.cubeText(recipeRef.current, name)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
      a.download = `${name}.cube`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const pickModel = async (): Promise<string | null> => {
    const m = ai?.models.find((x) => x.id === model) ?? ai?.models[0]
    if (!m || !(await askConsent(m.provider))) return null
    return m.id
  }
  const nextTurn = useRef(1)
  const ask = async (text: string, full: boolean, passes: number): Promise<void> => {
    if (shotId === null) return
    const m = await pickModel()
    if (!m) return
    await ensureKeys()
    const id = shotId, turnId = nextTurn.current++
    const beforeRc = recipeRef.current
    // Save what's on screen first so the AI starts from it.
    clearTimeout(saveTimer.current)
    await api.saveGrade(id, beforeRc).catch(() => undefined)
    const sentPins = pins.length ? pins.map((p) => ({ x: p.x, y: p.y, note: p.note })) : undefined
    const pinLabel = sentPins ? ` · 📍${sentPins.map((p, i) => `${i + 1}${p.note ? ` ${p.note}` : ''}`).join(', ')}` : ''
    setTurns((t) => [...t, { id: turnId, ask: (full ? (text && text !== 'Auto edit' ? `Auto edit: ${text}` : 'Auto edit') : text) + pinLabel, before: beforeRc }])
    setBusy('ai')
    try {
      const history = turns.filter((t) => !t.undone && t.reply).map((t) => t.ask)
      const g = full ? await api.aiEdit(id, { model: m, note: text === 'Auto edit' ? '' : text, look, passes, pins: sentPins }) : await api.aiRefine(id, { model: m, note: text, look, history, pins: sentPins })
      if (idRef.current !== id) return
      if (full) resetLook(g.recipe)
      takeSaved(g.recipe, g.meta)
      setTurns((t) => t.map((x) => (x.id === turnId ? { ...x, reply: g.recipe.reason || 'Done.' } : x)))
      if (sentPins) {
        setPins([])
        setPointing(false)
        setPinEdit(null)
      }
    } catch (e) {
      setTurns((t) => t.map((x) => (x.id === turnId ? { ...x, error: (e as Error).message } : x)))
    } finally {
      setBusy(null)
    }
  }
  const undoTurn = (turnId: number): void => {
    const t = turns.find((x) => x.id === turnId)
    if (!t) return
    record(recipeRef.current)
    jumpTo(t.before)
    // Undoing a turn also undoes the ones after it (they built on it).
    setTurns((all) => all.map((x) => (x.id >= turnId ? { ...x, undone: true } : x)))
  }
  const runAuto = async (): Promise<void> => {
    if (shotId === null) return
    const id = shotId, turnId = nextTurn.current++
    setTurns((t) => [...t, { id: turnId, ask: 'Quick fix', before: recipeRef.current }])
    setBusy('auto')
    try {
      const g = await api.autoGrade(id)
      if (idRef.current !== id) return
      resetLook(g.recipe)
      takeSaved(g.recipe, g.meta)
      setTurns((t) => t.map((x) => (x.id === turnId ? { ...x, reply: g.recipe.reason || 'Done.' } : x)))
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }
  const savePreset = (name: string, { full, local }: PresetKind): void =>
    void api
      .addPreset(name, recipe, full, local)
      .then((p) => {
        setPresets((l) => [...l, p])
        setApplied(`preset-${p.id}`)
        if (full) {
          setAppliedFull(true)
          beforePreset.current = null
          setLookRec({})
        } else {
          setAppliedFull(false)
          setLookRec(p.recipe)
        }
        toast(`Saved "${p.name}" to Looks › My looks${full ? ' (the whole edit)' : ''}`)
      })
      .catch((e) => toast((e as Error).message, 'error'))
  const runSuggest = async (): Promise<void> => {
    if (shotId === null) return
    const m = await pickModel()
    if (!m) return
    await ensureKeys()
    const id = shotId
    setBusy('suggest')
    try {
      const r = await api.aiSuggest(id, { model: m })
      if (idRef.current === id) setAiChips(r.chips)
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }
  const runLooks = async (theme?: string): Promise<void> => {
    if (shotId === null) return
    const m = await pickModel()
    if (!m) return
    await ensureKeys()
    const id = shotId
    setBusy('looks')
    try {
      const r = await api.aiLooks(id, { model: m, theme })
      if (idRef.current === id) setAiLooks(r.looks)
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  // ---- export, save as, copy / paste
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
  /** Save as: desktop app gets the native Save dialog; browsers download (phones get the share sheet if they can). */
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
      Object.assign(document.createElement('a'), { href: url, download: name }).click()
      toast(`Preparing ${name}…`)
    } catch (e) {
      toast(`Save as failed: ${(e as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }
  const copySettings = (): void => {
    const r = recipeRef.current
    store.set(CLIP_KEY, JSON.stringify({ ...lookOf(r), exposure: r.exposure, temp: r.temp, tint: r.tint }))
    toast('Copied this edit (not its retouching)')
  }
  const pasteSettings = (): void => {
    let clip: Recipe | null = null
    try {
      clip = JSON.parse(store.get(CLIP_KEY, 'null')) as Recipe | null
    } catch {
      clip = null
    }
    if (!clip) return toast('Nothing copied yet', 'error')
    update((r) => ({ ...clip, local: r.local, spots: r.spots, strokes: r.strokes }))
    resetLook(clip)
    toast('Pasted the copied edit')
  }

  // ---- keyboard: \ hold to compare, Y split, Alt+1..6 tools, Ctrl+Z / Ctrl+Shift+Z, Ctrl+Shift+C / V, A assistant, Esc
  const zoomRef = useRef({ toggle: (): void => undefined, step: (_f: number): void => undefined })
  zoomRef.current = { toggle: () => (zoom.s > 1 ? setZoom({ s: 1, x: 0, y: 0 }) : zoomTo(2)), step: (f: number) => zoomTo(zoom.s * f) }
  const keyRef = useRef({ undo, redo, copySettings, pasteSettings, setTool, tool, picking, pointing })
  keyRef.current = { undo, redo, copySettings, pasteSettings, setTool, tool, picking, pointing }
  useEffect(() => {
    const typing = (e: KeyboardEvent): boolean => !!(e.target as HTMLElement | null)?.closest?.('input, textarea, select')
    const down = (e: KeyboardEvent): void => {
      const k = keyRef.current
      if (e.key === '\\' && !typing(e)) return setBefore(true)
      if (typing(e)) return
      const mod = e.ctrlKey || e.metaKey
      const stop = (): void => {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'z') return (k.undo(), stop())
      if (mod && ((e.shiftKey && e.key.toLowerCase() === 'z') || e.key.toLowerCase() === 'y')) return (k.redo(), stop())
      if (mod && e.shiftKey && e.key.toLowerCase() === 'c') return (k.copySettings(), stop())
      if (mod && e.shiftKey && e.key.toLowerCase() === 'v') return (k.pasteSettings(), stop())
      if (e.altKey && /^Digit[1-7]$/.test(e.code)) {
        const t = TOOLS[Number(e.code.slice(5)) - 1].id
        k.setTool(k.tool === t ? null : t)
        return stop()
      }
      if (mod || e.altKey) return
      if (e.key === 'y' || e.key === 'Y') return (setSplitOn((v) => !v), setZoom({ s: 1, x: 0, y: 0 }), stop())
      if (e.key === 'z' || e.key === 'Z') return (zoomRef.current.toggle(), stop())
      if (e.key === '=' || e.key === '+') return (zoomRef.current.step(1.5), stop())
      if (e.key === '-' || e.key === '_') return (zoomRef.current.step(1 / 1.5), stop())
      if ((e.key === 'm' || e.key === 'M') && k.tool === 'local') return (setBrush((b) => ({ ...b, marks: b.marks === false })), stop())
      if (e.key === 'a' || e.key === 'A') return (aiBar.current?.focus(), stop())
      if (e.key === 'Escape' && k.picking) return (setPicking(false), stop())
      if (e.key === 'Escape' && k.pointing) return (setPointing(false), setPinEdit(null), stop())
      if (e.key === 'w' || e.key === 'W') return (setPicking((v) => !v), stop())
      if (e.key === 'Escape' && k.tool) return (k.setTool(null), stop())
    }
    const up = (e: KeyboardEvent): void => {
      if (e.key === '\\') setBefore(false)
    }
    // Capture phase, so Esc closes a sheet before the app's Esc leaves Edit.
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up)
    }
  }, [])

  // ---- zoom & pan
  const MAX_ZOOM = 8
  /** Keep the photo covering the stage: the pan can't drag an edge further in than the zoom allows. */
  const clampZoom = (z: { s: number; x: number; y: number }): { s: number; x: number; y: number } => {
    const r = stage.current?.getBoundingClientRect()
    const s = Math.min(MAX_ZOOM, Math.max(1, z.s))
    if (!r || s <= 1.001) return { s: 1, x: 0, y: 0 }
    const mx = ((s - 1) * r.width) / 2, my = ((s - 1) * r.height) / 2
    return { s, x: Math.max(-mx, Math.min(mx, z.x)), y: Math.max(-my, Math.min(my, z.y)) }
  }
  /** Zoom to `s`, keeping the point under (cx, cy) (client pixels; default the centre) where it is. */
  const zoomTo = (s: number, cx?: number, cy?: number): void =>
    setZoom((z) => {
      const r = stage.current?.getBoundingClientRect()
      if (!r) return z
      const px = (cx ?? r.left + r.width / 2) - (r.left + r.width / 2), py = (cy ?? r.top + r.height / 2) - (r.top + r.height / 2)
      const s2 = Math.min(MAX_ZOOM, Math.max(1, s)), k = s2 / z.s
      return clampZoom({ s: s2, x: px - (px - z.x) * k, y: py - (py - z.y) * k })
    })
  // Wheel / trackpad pinch zooms toward the pointer (a native listener: React's wheel events can't stop page zoom).
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const wheel = (e: WheelEvent): void => {
      if (splitOn || !work) return
      e.preventDefault()
      const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))
      setZoom((z) => {
        const r = el.getBoundingClientRect()
        const px = e.clientX - (r.left + r.width / 2), py = e.clientY - (r.top + r.height / 2)
        const s2 = Math.min(MAX_ZOOM, Math.max(1, z.s * f)), k = s2 / z.s
        return clampZoom({ s: s2, x: px - (px - z.x) * k, y: py - (py - z.y) * k })
      })
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splitOn, work, hasShot])
  // Space held: drag pans (in any tool).
  useEffect(() => {
    const typing = (e: KeyboardEvent): boolean => !!(e.target as HTMLElement | null)?.closest?.('input, textarea, select')
    const down = (e: KeyboardEvent): void => {
      if (e.code === 'Space' && !typing(e) && !e.repeat) {
        setSpaceDown(true)
        e.preventDefault()
      }
    }
    const up = (e: KeyboardEvent): void => {
      if (e.code === 'Space') setSpaceDown(false)
    }
    const blur = (): void => setSpaceDown(false)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [])
  const startPan = (e: React.PointerEvent): void => {
    e.currentTarget.setPointerCapture(e.pointerId)
    pan.current = { x: e.clientX, y: e.clientY, zx: zoom.x, zy: zoom.y }
  }

  // ---- compare split
  const splitAt = (e: React.PointerEvent): number => {
    const r = stage.current!.getBoundingClientRect()
    return Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100))
  }

  const by = meta?.by === 'ai' ? `AI · ${meta.model?.split('/').pop()}` : meta?.by === 'auto' ? 'Auto' : meta?.by === 'match' ? 'Matched' : meta ? 'Edited' : null
  const edited = Object.keys(recipe).some((k) => k !== 'reason')

  if (!shot)
    return (
      <div className={`ed ed-none ${mobile ? 'mobile' : ''}`}>
        <p className="ed-none-t">No photo to edit here. Choose one in the filmstrip, or switch its filter back to All.</p>
      </div>
    )
  const savedEdit = shot.edits?.[0]

  const dock = (
    <nav className="ed-dock" aria-label="Edit tools">
      {TOOLS.filter((t) => !(isVideo && t.id === 'local')).map((t, i) => (
        <button key={t.id} className={`ed-tool ${tool === t.id ? 'on' : ''}`} onClick={() => setTool(tool === t.id ? null : t.id)} aria-pressed={tool === t.id} title={`${t.label}${mobile ? '' : ` (Alt+${i + 1})`}`}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d={t.icon} />
          </svg>
          <span>{t.label}</span>
          {changed[t.id] > 0 && <i className="ed-dot" />}
        </button>
      ))}
    </nav>
  )

  const sheetBody = (t: Tool): React.ReactNode => {
    if (t === 'light' || t === 'colour' || t === 'detail') {
      const list = params[t]
      return (
        <>
          {t === 'colour' && (
            <div className="wb-pick-row">
              <button className={`tb wb-pick ${picking ? 'on' : ''}`} disabled={!work} onClick={() => setPicking((v) => !v)} aria-pressed={picking} title="Click something on the photo that should be white or grey (W)">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="m2 22 1-1h3l9-9M3 21v-3l9-9M14.5 5.5l4 4M17 3a2.1 2.1 0 0 1 3 3l-2 2-3-3 2-2Z" />
                </svg>
                {picking ? 'Click a white or grey spot…' : 'Pick white balance'}
                <span className="key">W</span>
              </button>
            </div>
          )}
          {view === 'dial' ? (
            <ChipDial params={list} sel={dialSel[t]} onSel={(k) => setDialSel((s) => ({ ...s, [t]: k }))} />
          ) : (
            <div className="ed-sliders">
              {list.map((x) => (
                <Slider key={x.key} label={x.label} value={x.value} min={x.min} max={x.max} step={x.step} reset={x.reset} fmt={x.fmt} track={x.track} onChange={x.onChange} eye={x.eye} />
              ))}
            </div>
          )}
          {t === 'detail' && (
            <section className="tf">
              <div className="tf-h">
                <span>Tonal focus</span>
                {recipe.focus && <Eye eye={eyeFor(FOCUS_MODE[recipe.focus.range], 0, `${recipe.focus.range} (focus)`)} className="sl-eye" />}
              </div>
              <div className="seg tf-range" role="radiogroup" aria-label="Tonal range to keep">
                {(['off', 'shadows', 'midtones', 'highlights'] as const).map((r) => {
                  const on = r === 'off' ? !recipe.focus : recipe.focus?.range === r
                  return (
                    <button key={r} role="radio" aria-checked={on} className={on ? 'on' : ''} onClick={() => setFocus(r === 'off' ? null : { range: r })}>
                      {r === 'off' ? 'Off' : r[0].toUpperCase() + r.slice(1)}
                    </button>
                  )
                })}
              </div>
              {recipe.focus && (
                <div className="ed-sliders tf-sliders">
                  <Slider label="Darken the rest" value={recipe.focus.darken} min={0} max={100} reset={60} onChange={(v) => setFocus({ darken: v })} />
                  <Slider label="Desaturate the rest" value={recipe.focus.desat} min={0} max={100} reset={80} onChange={(v) => setFocus({ desat: v })} />
                </div>
              )}
              <p className="tf-note">Keeps one tonal range in full colour and sinks the rest toward dark grey. Highlights gives a lit-only, low-key look.</p>
            </section>
          )}
          {t === 'colour' && (
            <>
              <Group title="Colour mixer" count={Object.keys(recipe.hsl ?? {}).length}>
                <Mixer recipe={recipe} onChange={setHsl} eye={(b) => eyeFor(1, HSL_CENTERS[b], `${BAND_LABEL[b].toLowerCase()} (mixer)`)} />
              </Group>
              <Group title="Colour grade" count={Object.keys(recipe.grade ?? {}).length}>
                {(['shadows', 'midtones', 'highlights'] as const).map((w) => (
                  <WheelRow key={w} label={w[0].toUpperCase() + w.slice(1)} wheel={recipe.grade?.[w]} onChange={(p) => setWheel(w, p)} eye={eyeFor(w === 'shadows' ? 2 : w === 'midtones' ? 3 : 4, 0, `${w} (grade)`)} />
                ))}
                <Slider label="Balance" value={recipe.grade?.balance ?? 0} onChange={(v) => update((r) => ({ ...r, grade: { ...r.grade, balance: v } }))} />
              </Group>
            </>
          )}
        </>
      )
    }
    if (t === 'looks')
      return (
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
          onTone={(x) => applyTone(x)}
          onPreview={setHoverLook}
          onApply={applyLook}
          strength={strength}
          onStrength={appliedFull ? undefined : applyStrength}
          onRelook={appliedFull ? undefined : relook}
          onSuggest={(t) => void runLooks(t)}
          onSave={savePreset}
          onDelete={(pid) => void api.deletePreset(pid).then(() => setPresets((l) => l.filter((x) => x.id !== pid)))}
        />
      )
    if (t === 'edits') {
      const lookName = applied && applied !== 'natural'
        ? (LOOKS.find((l) => l.id === applied)?.name ?? presets.find((x) => `preset-${x.id}` === applied)?.name ?? aiLooks[Number(applied.replace('ai-', ''))]?.name ?? 'Look')
        : null
      return (
        <EditsPanel
          recipe={recipe}
          update={update}
          params={params}
          look={lookName ? { name: lookName, onRemove: () => applyLook(applied!, lookRec, appliedFull), strength: appliedFull ? undefined : strength, onStrength: appliedFull ? undefined : applyStrength } : null}
          tone={tone.id !== TONES[0].id ? { name: tone.name, onRemove: () => applyTone(TONES[0], true) } : null}
          setHsl={setHsl}
          setWheel={setWheel}
          sel={sel}
          onLocal={(s) => {
            setSel(s)
            setTool('local')
          }}
          onSavePreset={savePreset}
          show={show?.label ?? null}
          onShow={(s) => setShow(s)}
        />
      )
    }
    if (t === 'local') return <RetouchPanel brush={brush} setBrush={setBrush} sampler={sampler} recipe={recipe} update={update} sel={sel} setSel={setSel} adding={adding} setAdding={setAdding} />
    if (isVideo)
      return (
        <div className="ed-export">
          <button className="tb primary ep-export ed-video-export" disabled={!work || !!videoJob} onClick={() => void runVideoExport()} title="Renders the whole clip with this edit into this session's Edited folder (MP4, H.264)">
            {videoJob ? <><span className="spin dark" /> Exporting video {videoJob.done}%</> : 'Export video (MP4)'}
          </button>
          {videoJob && (
            <div className="bk-job">
              <div className="bk-bar"><span style={{ width: `${videoJob.done}%` }} /></div>
              <button className="tb" onClick={() => void api.cancelGradeJob(videoJob.id)}>Stop</button>
            </div>
          )}
          <p className="ep-foot-note">
            Renders the whole clip into <b>{shot.session}/Edited</b> and syncs it. Video gets the colour, tone, look and Tonal focus, plus vignette and sharpening; glow, clarity and local edits are photo-only.
          </p>
          <button className="tb" onClick={() => void saveCube()} title="For Premiere, DaVinci Resolve, CapCut, Final Cut or a monitor">Save look as .cube LUT</button>
          <div className="ed-export-row two">
            <button className="tb" onClick={copySettings} title="Ctrl+Shift+C">Copy settings</button>
            <button className="tb" onClick={pasteSettings} title="Ctrl+Shift+V">Paste settings</button>
          </div>
        </div>
      )
    return (
      <div className="ed-export">
        <div className="ed-export-row">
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
        </div>
        <p className="ep-foot-note">
          Export develops the full-size photo into <b>{shot.session}/Edited</b> and syncs it with the original.{savedEdit ? ' A copy is already there; exporting replaces it.' : ''}
        </p>
        <div className="ed-export-row two">
          <button className="tb" onClick={copySettings} title="Ctrl+Shift+C">Copy settings</button>
          <button className="tb" onClick={pasteSettings} title="Ctrl+Shift+V">Paste settings</button>
        </div>
        <button className="tb" onClick={() => void saveCube()} title="This edit's colour as a LUT, for video apps (Premiere, Resolve, CapCut) or a monitor">Save look as .cube LUT</button>
        <Bulk
          shot={shot}
          sessionShots={sessionShots}
          chosen={chosenShots}
          format={format}
          toast={toast}
          flush={async () => {
            clearTimeout(saveTimer.current)
            await api.saveGrade(shot.id, recipeRef.current)
          }}
          onApplied={() => undefined}
        />
      </div>
    )
  }

  const sheet = (
    <AnimatePresence initial={false} mode="wait">
      {tool && (
        <motion.aside
          key={tool}
          className={`ed-sheet t-${tool}`}
          initial={mobile ? { y: 24, opacity: 0 } : { x: 16, opacity: 0 }}
          animate={mobile ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
          exit={mobile ? { y: 24, opacity: 0 } : { x: 16, opacity: 0 }}
          transition={{ duration: 0.14, ease: [0.2, 0.8, 0.2, 1] }}
        >
          <header className="ed-sheet-h">
            <span className="ed-sheet-t">{TITLES[tool]}</span>
            {changed[tool] > 0 && <span className="ed-count">{changed[tool]} changed</span>}
            <span className="ed-sheet-sp" />
            {(tool === 'light' || tool === 'colour' || tool === 'detail') && (
              <div className="seg ed-view" role="radiogroup" aria-label="Control style">
                <button role="radio" aria-checked={view === 'dial'} className={view === 'dial' ? 'on' : ''} onClick={() => setView('dial')} title="Dial">Dial</button>
                <button role="radio" aria-checked={view === 'sliders'} className={view === 'sliders' ? 'on' : ''} onClick={() => setView('sliders')} title="All sliders">Sliders</button>
              </div>
            )}
            {changed[tool] > 0 && tool !== 'export' && tool !== 'edits' && (
              <button className="ed-mini" onClick={() => resetTool(tool)} title={`Reset ${TITLES[tool].toLowerCase()}`}>
                Reset
              </button>
            )}
            <button className="ed-mini" onClick={() => setTool(null)} aria-label="Close" title="Close (Esc)">
              <Icon name="close" size={13} />
            </button>
          </header>
          <div className="ed-sheet-b">{sheetBody(tool)}</div>
        </motion.aside>
      )}
    </AnimatePresence>
  )

  return (
    <div className={`ed ${mobile ? 'mobile' : ''} ${tool ? 'has-sheet' : ''}`}>
      {!mobile && dock}
      <div className="ed-stage">
        <div className="ed-top">
          <div className="ed-title">
            <b>{shot.name}</b>
            {versions.length > 0 && (
              <Versions
                versions={versions}
                busy={versionBusy}
                onSwitch={(vid) => void versionAction(() => api.switchVersion(shot.id, vid))}
                onAdd={(name, from) => void versionAction(() => api.addVersion(shot.id, name, from), `New version "${name}"`)}
                onRename={(vid, name) => void versionAction(() => api.renameVersion(shot.id, vid, name))}
                onDelete={(vid) => void versionAction(() => api.deleteVersion(shot.id, vid))}
              />
            )}
            <span className="badge chipx">{work ? (work.raw ? 'RAW' : isVideo ? 'VIDEO' : 'JPEG') : '…'}</span>
            {by && <span className={`ep-by ${meta?.by}`}>{by}</span>}
            {savedEdit && <span className="ep-saved" title={`${savedEdit.name} is in this session's Edited folder`}><Icon name="check" size={12} /> Exported</span>}
            {onFlag && (
              <button className={`ed-pick ${shot.flag === 1 ? 'on' : ''} ${shot.flag === -1 ? 'rej' : ''}`} onClick={() => onFlag(shot.flag === 1 ? 0 : 1)} title={shot.flag === 1 ? 'Picked. Click to unpick (U)' : shot.flag === -1 ? 'Rejected. Click to pick instead (P)' : 'Pick this photo (P)'} aria-pressed={shot.flag === 1}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                {shot.flag === 1 ? 'Picked' : shot.flag === -1 ? 'Rejected' : 'Pick'}
              </button>
            )}
          </div>
          <div className="ed-top-actions">
            <button className="ed-mini" onClick={undo} disabled={!canUndo} title="Undo (Ctrl+Z)" aria-label="Undo">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" /></svg>
            </button>
            <button className="ed-mini" onClick={redo} disabled={!canRedo} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="m15 14 5-5-5-5M20 9H10a6 6 0 0 0 0 12h3" /></svg>
            </button>
            <div className="ed-export-wrap" ref={exportWrap}>
              <div className="ed-export-split">
                {isVideo ? (
                  <button className="ed-export-go" disabled={!work || !!videoJob} onClick={() => void runVideoExport()} title="Render the whole clip with this edit into Edited (MP4)">
                    {videoJob ? <><span className="spin dark" /> {videoJob.done}%</> : <>Export <em>MP4</em></>}
                  </button>
                ) : (
                  <button className="ed-export-go" disabled={!work || !!busy} onClick={() => void runExport()} title={`Export ${format === 'jpeg' ? 'JPEG' : '16-bit TIFF'} into this session's Edited folder (synced)`}>
                    {busy === 'export' ? <><span className="spin dark" /> Exporting…</> : videoJob ? <><span className="spin dark" /> {videoJob.done}/{videoJob.total}</> : <>Export <em>{format === 'jpeg' ? 'JPEG' : 'TIFF'}</em></>}
                  </button>
                )}
                <button className={`ed-export-more ${exportMenu ? 'on' : ''}`} onClick={() => setExportMenu((v) => !v)} aria-expanded={exportMenu} aria-label="Export options" title="Format, Save as, copy / paste settings, batch">
                  <Icon name="chevron" size={12} />
                </button>
              </div>
              <AnimatePresence>
                {exportMenu && (
                  <motion.div className="ed-export-menu" role="menu" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.12 }}>
                    {!isVideo && <div className="seg ed-export-fmt" role="radiogroup" aria-label="Export format">
                      <button role="radio" aria-checked={format === 'jpeg'} className={format === 'jpeg' ? 'on' : ''} onClick={() => setFormat('jpeg')}>JPEG</button>
                      <button role="radio" aria-checked={format === 'tiff'} className={format === 'tiff' ? 'on' : ''} onClick={() => setFormat('tiff')} title="16-bit TIFF, for further editing">TIFF 16</button>
                    </div>}
                    {!isVideo && (
                      <button role="menuitem" disabled={!work || !!busy} onClick={() => (setExportMenu(false), void runSaveAs())}>
                        {desktop ? 'Save as…' : 'Download'} <span className="ed-menu-note">{format === 'jpeg' ? 'JPEG' : 'TIFF'}, anywhere you choose</span>
                      </button>
                    )}
                    {versions.length > 1 && (
                      <button role="menuitem" disabled={!work || !!videoJob || !!busy} onClick={() => (setExportMenu(false), void exportAllVersions())}>
                        Export all versions <span className="ed-menu-note">{versions.length} files{isVideo ? ' (MP4)' : ''}</span>
                      </button>
                    )}
                    <button role="menuitem" onClick={() => (setExportMenu(false), void saveCube())}>
                      Save look as .cube <span className="ed-menu-note">LUT for video apps</span>
                    </button>
                    <div className="ed-menu-sep" />
                    <button role="menuitem" onClick={() => (setExportMenu(false), copySettings())}>Copy settings <span className="key">Ctrl+Shift+C</span></button>
                    <button role="menuitem" onClick={() => (setExportMenu(false), pasteSettings())}>Paste settings <span className="key">Ctrl+Shift+V</span></button>
                    <div className="ed-menu-sep" />
                    <button role="menuitem" onClick={() => (setExportMenu(false), setTool('export'))}>Batch apply / export… <span className="ed-menu-note">more photos</span></button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
            <div className="ed-save-wrap">
              <button className={`ed-mini ${presetName !== null ? 'on' : ''}`} onClick={() => setPresetName((n) => (n === null ? '' : null))} disabled={!edited} title="Save this edit as a preset (Looks › My looks)">
                <Icon name="plus" size={12} /> Save preset
              </button>
              <AnimatePresence>
                {presetName !== null && (
                  <motion.form
                    className="ed-save-pop"
                    initial={{ opacity: 0, y: -4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -4 }}
                    transition={{ duration: 0.12 }}
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (presetName.trim()) savePreset(presetName.trim(), presetKind)
                      setPresetName(null)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation()
                        setPresetName(null)
                      }
                    }}
                  >
                    <SaveKind kind={presetKind} onKind={setPresetKind} />
                    <div className="ed-save-row">
                      <input autoFocus value={presetName} onChange={(e) => setPresetName(e.target.value)} placeholder="Name this preset" maxLength={40} aria-label="Preset name" />
                      <button className="tb primary" type="submit" disabled={!presetName.trim()}>Save</button>
                    </div>
                  </motion.form>
                )}
              </AnimatePresence>
            </div>
            <button className="ed-mini" onClick={() => update(() => ({}))} disabled={!edited} title="Remove every edit from this photo">Reset all</button>
            {mobile && onClose && <button className="tb primary" onClick={onClose}>Done</button>}
          </div>
        </div>
        <div
          ref={stage}
          className={`edit-canvas ${work ? 'ready' : ''} ${pointing ? 'pointing' : ''} ${splitOn ? 'split' : ''} ${dragging ? 'drag' : ''} ${picking ? 'picking' : ''} ${zoom.s > 1 ? 'zoomed' : ''} ${spaceDown ? 'can-pan' : ''} ${pan.current ? 'panning' : ''}`}
          style={{ ['--p' as string]: `${split}%` }}
          onPointerDown={(e) => {
            if (pointing && e.button === 0 && !spaceDown) {
              dropPin(e)
              return
            }
            // Pan: Space+drag or middle button anywhere; a plain drag too when zoomed in (outside Local and picking).
            if (!splitOn && (e.button === 1 || (spaceDown && e.button === 0) || (zoom.s > 1 && e.button === 0 && tool !== 'local' && !picking))) {
              e.preventDefault()
              return startPan(e)
            }
            if (picking) {
              if (e.button === 0) pickWhite(e)
              return
            }
            if (splitOn) {
              if (e.button !== 0) return
              e.currentTarget.setPointerCapture(e.pointerId)
              setDragging(true)
              setSplit(splitAt(e))
            } else if (tool !== 'local') setBefore(true)
          }}
          onPointerMove={(e) => {
            const p = pan.current
            if (p) return setZoom((z) => clampZoom({ ...z, x: p.zx + e.clientX - p.x, y: p.zy + e.clientY - p.y }))
            if (splitOn && dragging) setSplit(splitAt(e))
          }}
          onPointerUp={(e) => {
            if (pan.current) {
              pan.current = null
              e.currentTarget.releasePointerCapture?.(e.pointerId)
              setZoom((z) => ({ ...z }))
              return
            }
            setBefore(false)
            if (dragging) {
              setDragging(false)
              e.currentTarget.releasePointerCapture?.(e.pointerId)
            }
          }}
          onPointerLeave={() => setBefore(false)}
        >
          <div className="edit-zoom" style={{ transform: zoom.s > 1 ? `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})` : undefined }}>
            <img className="edit-thumb" src={api.thumbUrl(shot)} alt="" aria-hidden />
            <canvas ref={canvas} className="edit-gl" aria-label={`${shot.name}, edited preview`} />
            {work && pins.length > 0 && !before && !splitOn && (
              <PinOverlay
                pins={pins}
                editing={pinEdit}
                w={work.width}
                h={work.height}
                zoom={zoom.s}
                onNote={(i, note) => setPins((l) => l.map((p, j) => (j === i ? { ...p, note } : p)))}
                onDone={() => setPinEdit(null)}
                onRemove={(i) => {
                  setPins((l) => l.filter((_, j) => j !== i))
                  setPinEdit(null)
                }}
              />
            )}
            {tool === 'local' && work && !before && !splitOn && (
              <RetouchOverlay w={work.width} h={work.height} recipe={recipe} update={update} sel={sel} setSel={setSel} adding={adding} setAdding={setAdding} brush={brush} sampler={sampler} auto={!pinOutlines} zoom={zoom.s} />
            )}
          </div>
          {splitOn && beforeUrl && (
            <>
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
          {hoverLook && !before && <span className="badge chipx lit edit-previewing">Previewing: {hoverLook.name}</span>}
          {picking && (
            <span className="badge chipx lit edit-picking">
              Click something that should be white or grey · <span className="key">Esc</span> to cancel
            </span>
          )}
          {show && !before && (
            <div className="edit-showing" onPointerDown={(e) => e.stopPropagation()}>
              <button className="badge chipx lit" onClick={() => setShow(null)} title="Stop showing">
                Showing what {show.label} affects <Icon name="close" size={10} />
              </button>
              {show.mode >= 2 && show.mode <= 4 && (
                <button
                  className="badge chipx keep-look"
                  title="Turn this view into a real effect (Detail & effects › Tonal focus) you can soften"
                  onClick={() => {
                    const range = (['shadows', 'midtones', 'highlights'] as const)[show.mode - 2]
                    update((r) => ({ ...r, focus: { range, darken: 100, desat: 100 } }))
                    setShow(null)
                    toast(`Added Tonal focus on the ${range}: soften it in Detail & effects`)
                  }}
                >
                  Keep this look
                </button>
              )}
            </div>
          )}
          {hist && showHist && !before && !splitOn && <EditHistogram {...hist} />}
          {zoom.s > 1 && work && stage.current && (
            <MiniMap
              source={canvas.current}
              version={hist}
              w={work.width}
              h={work.height}
              stageW={stage.current.clientWidth}
              stageH={stage.current.clientHeight}
              zoom={zoom}
              onPan={(x, y) => setZoom((z) => clampZoom({ ...z, x, y }))}
            />
          )}
          <div className="ed-canvas-actions" onPointerDown={(e) => e.stopPropagation()}>
            {work && !splitOn && (
              <span className="ed-zoom" role="group" aria-label="Zoom">
                <button onClick={() => zoomTo(zoom.s / 1.5)} disabled={zoom.s <= 1} aria-label="Zoom out" title="Zoom out (−)">−</button>
                <button className="ed-zoom-v" onClick={() => (zoom.s > 1 ? setZoom({ s: 1, x: 0, y: 0 }) : zoomTo(2))} title={zoom.s > 1 ? 'Fit (Z)' : 'Zoom to 200% (Z). Scroll to zoom, Space+drag to pan'}>
                  {zoom.s > 1 ? `${Math.round(zoom.s * 100)}%` : 'Fit'}
                </button>
                <button onClick={() => zoomTo(zoom.s * 1.5)} disabled={zoom.s >= MAX_ZOOM} aria-label="Zoom in" title="Zoom in (+)">+</button>
              </span>
            )}
            {tool === 'local' && work && !splitOn && (
              <button
                className={`badge chipx ${pinOutlines ? 'lit' : ''}`}
                onClick={() => {
                  setPinOutlines((v) => !v)
                  store.set(PIN_KEY, pinOutlines ? '0' : '1')
                }}
                aria-pressed={pinOutlines}
                title={pinOutlines ? 'Outlines always shown. Click to show them only while the pointer is over the photo.' : 'Outlines show while the pointer is over the photo. Click to keep them shown.'}
              >
                Outlines {pinOutlines ? 'on' : 'on hover'}
              </button>
            )}
            <button className={`badge chipx ${showHist ? 'lit' : ''}`} onClick={() => setShowHist((h) => !h)} aria-pressed={showHist} title="Histogram">Histogram</button>
            {work && (
              <button className={`badge chipx ${splitOn ? 'lit' : ''}`} onClick={() => setSplitOn((s) => !s)} aria-pressed={splitOn} title="Compare original and edited (Y)">
                {!mobile && <span className="key">Y</span>} {splitOn ? 'Close compare' : 'Compare'}
              </button>
            )}
          </div>
          {!splitOn && (
            <div className="edit-hint">{tool === 'local' ? <>Hold <span className="key">\</span> to compare</> : mobile ? 'Press and hold to compare' : <>Hold <span className="key">\</span> or press the photo to compare</>}</div>
          )}
        </div>
        {isVideo && video && <VideoBar video={video} onSeek={(t) => void seekVideo(t)} onKeys={(k) => void setKeys(k)} onAutoKeys={() => void autoKeys()} busy={keysBusy} />}
        <Assistant
          ref={aiBar}
          ai={ai}
          onKeys={setAi}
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
          turns={turns}
          busy={busy === 'ai' || busy === 'auto'}
          ready={!!work}
          onAsk={(t, full, passes) => void ask(t, full, passes)}
          onAuto={() => void runAuto()}
          pins={isVideo ? undefined : pins}
          pointing={pointing}
          onPoint={isVideo ? undefined : () => {
            setPointing((v) => !v)
            setPinEdit(null)
          }}
          onPinEdit={(i) => setPinEdit(i)}
          onPinRemove={(i) => {
            setPins((l) => l.filter((_, j) => j !== i))
            setPinEdit(null)
          }}
          suggested={aiChips}
          suggesting={busy === 'suggest'}
          onSuggest={() => void runSuggest()}
          onUndo={undoTurn}
          mobile={mobile}
          toast={toast}
        />
      </div>
      {sheet}
      {mobile && dock}

      <AnimatePresence>
        {consent && (
          <motion.div className="sheet-backdrop scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => { consent.resolve(false); setConsent(null) }}>
            <motion.div className="ep-consent" role="dialog" aria-label="Send preview to AI" onClick={(e) => e.stopPropagation()} initial={{ opacity: 0, y: 12, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 8 }}>
              <h3>Send this photo to {consent.provider === 'anthropic' ? 'Anthropic' : 'Nous'}?</h3>
              <p>AI sends a 1024px preview of this photo, its histogram and camera settings to the model. The original stays on this computer.</p>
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

/** A collapsible sub-section inside a sheet, with a changed count. */
function Group({ title, count = 0, children }: { title: string; count?: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <section className={`ep-group ${open ? 'open' : ''}`}>
      <button className="ep-group-h" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span>{title}{count > 0 && <em className="ed-count">{count}</em>}</span>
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

function Mixer({ recipe, onChange, eye }: { recipe: Recipe; onChange: (b: HslBand, ch: 'h' | 's' | 'l', v: number) => void; eye: (b: HslBand) => EyeState }) {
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
        return <Slider key={b} label={BAND_LABEL[b]} value={recipe.hsl?.[b]?.[ch] ?? 0} track={track} onChange={(v) => onChange(b, ch, v)} eye={eye(b)} />
      })}
    </>
  )
}

function WheelRow({ label, wheel, onChange, eye }: { label: string; wheel: Wheel | undefined; onChange: (p: Partial<Wheel>) => void; eye: EyeState }) {
  const h = wheel?.hue ?? 30, s = wheel?.sat ?? 0
  return (
    <div className="ep-wheel">
      <div className="ep-wheel-h">
        <span className="ep-swatch" style={{ background: s ? hue(h, Math.max(20, s), 55) : 'var(--panel-3)' }} />
        <span>{label}</span>
        <Eye eye={eye} className="wheel-eye" />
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
