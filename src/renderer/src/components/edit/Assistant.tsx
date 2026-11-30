import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { api, isRemote, type AiState } from '../../api'
import { Icon } from '../Icon'

/** One turn of the conversation: what was asked, what the AI did (Undo restores the recipe before it). */
export interface Turn { id: number; ask: string; reply?: string; error?: string; undone?: boolean }

interface Props {
  ai: AiState | null
  onKeys: (s: AiState) => void
  model: string
  onModel: (m: string) => void
  look: string
  onLook: (l: string) => void
  turns: Turn[]
  busy: boolean
  ready: boolean
  /** Send a request. `full` = a fresh grade + retouch (Auto edit); otherwise change the current edit. */
  onAsk: (text: string, full: boolean, passes: number) => void
  onAuto: () => void
  /** AI-suggested requests for this photo, and asking for them. */
  suggested: Chip[]
  suggesting: boolean
  onSuggest: () => void
  onUndo: (id: number) => void
  /** Pins on the photo for the AI (pointing = the next click on the photo drops one). Hidden when not offered. */
  pins?: { x: number; y: number; note: string }[]
  pointing?: boolean
  onPoint?: () => void
  onPinEdit?: (i: number) => void
  onPinRemove?: (i: number) => void
  mobile: boolean
  toast: (t: string, tone?: 'error' | 'info') => void
}

export interface AssistantHandle { focus: () => void }

/** A suggestion: a short label, and the fuller instruction the AI gets. */
export interface Chip { label: string; ask: string; id?: number }

const GROUPS: { title: string; chips: Chip[] }[] = [
  {
    title: 'Skin & body',
    chips: [
      { label: 'Warmer skin', ask: 'warmer, healthier skin tones' },
      { label: 'Softer skin', ask: 'softer, smoother skin without losing texture' },
      { label: 'Glowing skin', ask: 'glowing skin: a soft luminous sheen on the highlights, gentle glow' },
      { label: 'Even skin tone', ask: 'even out blotchy or red patches on the skin' },
      { label: 'Gym', ask: 'gym look: punchy contrast, more clarity and local sharpening on muscle definition, dodge and burn the contours, slightly desaturated' },
      { label: 'Tattoos', ask: 'make the tattoos stand out: crisper lines, deeper blacks and richer ink colour on the tattooed areas only' },
      { label: 'Sculpt', ask: 'sculpt the body with dodge and burn: lift the highlights, deepen shadows along the curves' },
      { label: 'Tan', ask: 'a warm sun-kissed tan on the skin' }
    ]
  },
  {
    title: 'Light & focus',
    chips: [
      { label: 'Brighter', ask: 'brighter overall, keep the highlights' },
      { label: 'Darker background', ask: 'darker background so the subject stands out' },
      { label: 'Blur background', ask: 'blur the background behind the subject (shallow depth of field look)' },
      { label: 'Vignette', ask: 'a soft vignette drawing the eye to the subject' },
      { label: 'Spotlight', ask: 'a spotlight on the subject: brighten them, let the surroundings fall off' },
      { label: 'Sharpen', ask: 'sharpen the important details: eyes, features, textures' },
      { label: 'More mood', ask: 'more mood: deeper shadows and richer contrast' },
      { label: 'Soft & airy', ask: 'soft and airy: lifted shadows, lower contrast, light and clean' }
    ]
  },
  {
    title: 'Colour & style',
    chips: [
      { label: 'More colour', ask: 'more colour' },
      { label: 'Pop colours', ask: 'accentuate the colours: make the strongest colours pop without touching skin' },
      { label: 'Muted tones', ask: 'muted, desaturated tones with a film feel' },
      { label: 'Golden hour', ask: 'golden hour light: warm glow, soft highlights' },
      { label: 'Cyberpunk', ask: 'cyberpunk look' },
      { label: 'Neon glow', ask: 'neon glow look' },
      { label: 'Vintage film', ask: 'vintage film look' },
      { label: 'Black & white', ask: 'a rich black and white conversion' }
    ]
  },
  {
    title: 'Fix',
    chips: [
      { label: 'Fix the marks', ask: 'fix the marks and blemishes' },
      { label: 'Remove distractions', ask: 'remove small distractions in the background' },
      { label: 'Fix colour cast', ask: 'remove the colour cast from the lighting, natural whites' },
      { label: 'Recover highlights', ask: 'recover blown or bright highlights' }
    ]
  }
]
const PASSES_KEY = 'shotdrop.edit.passes'

/**
 * The AI as a slim command bar under the photo: never covers it, there whatever tool sheet is open. The latest reply
 * shows as one line with Undo; suggestions and the conversation pop up above the bar only while you're typing there or
 * open History.
 */
export const Assistant = forwardRef<AssistantHandle, Props>(function Assistant(p, ref) {
  const [text, setText] = useState('')
  /** Suggestion chips picked so far: they stack and go out together with whatever is typed. */
  const [picked, setPicked] = useState<Chip[]>([])
  /** The user's own suggestions (saved on the ShotDrop computer), and the new-suggestion form. */
  const [mine, setMine] = useState<Chip[]>([])
  const [draft, setDraft] = useState<{ label: string; ask: string } | null>(null)
  const [pop, setPop] = useState<'none' | 'suggest' | 'history' | 'settings'>('none')
  const [hideLast, setHideLast] = useState<number | null>(null)
  const [provider, setProvider] = useState<'anthropic' | 'nous'>('anthropic')
  const [key, setKey] = useState('')
  const [passes, setPasses] = useState(() => {
    try {
      return Math.min(3, Math.max(1, Number(localStorage.getItem(PASSES_KEY)) || 2))
    } catch {
      return 2
    }
  })
  const input = useRef<HTMLInputElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const models = p.ai?.models ?? []
  const none = p.ai !== null && models.length === 0
  const last = [...p.turns].reverse().find((t) => t.reply || t.error)
  const shown = p.turns.filter((t) => t.reply || t.error).length

  useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }), [])
  useEffect(() => {
    api.chips().then(setMine).catch(() => undefined)
  }, [])
  const saveDraft = async (): Promise<void> => {
    if (!draft) return
    try {
      const c = await api.addChip(draft.label, draft.ask)
      setMine((l) => [...l, c])
      setDraft(null)
    } catch (e) {
      p.toast((e as Error).message, 'error')
    }
  }
  const dropMine = (c: Chip): void => {
    if (c.id === undefined) return
    void api.deleteChip(c.id).then(() => {
      setMine((l) => l.filter((x) => x.id !== c.id))
      setPicked((l) => l.filter((x) => x.label !== c.label))
    })
  }

  // Close the popover on a click elsewhere.
  useEffect(() => {
    if (pop === 'none') return
    const off = (e: PointerEvent): void => {
      if (!bar.current?.contains(e.target as Node)) setPop('none')
    }
    window.addEventListener('pointerdown', off)
    return () => window.removeEventListener('pointerdown', off)
  }, [pop])
  useEffect(() => {
    if (pop === 'history') list.current?.scrollTo({ top: list.current.scrollHeight })
  }, [pop, p.turns.length])
  useEffect(() => {
    if (none) setPop('settings')
  }, [none])

  const send = (t: string, full = false): void => {
    const v = [...picked.map((c) => c.ask), t.trim()].filter(Boolean).join('; ')
    const pinned = (p.pins?.length ?? 0) > 0
    if (!v && !full && !pinned) return
    p.onAsk(v || (full ? 'Auto edit' : 'Make the changes noted at the pins'), full, passes)
    setText('')
    setPicked([])
    setPop('none')
    setHideLast(null)
    input.current?.blur()
  }
  const chip = (c: Chip, removable = false) => {
    const on = picked.some((x) => x.label === c.label)
    return (
      <button
        key={c.id ?? c.label}
        className={`ab-chip ${on ? 'on' : ''} ${removable ? 'mine' : ''}`}
        aria-pressed={on}
        title={c.ask}
        disabled={!p.ready || p.busy || none}
        onClick={() => setPicked((l) => (on ? l.filter((x) => x.label !== c.label) : [...l, c]))}
      >
        {on && <Icon name="check" size={11} />}
        {c.label}
        {removable && (
          <span
            className="ab-chip-x"
            role="button"
            aria-label={`Delete ${c.label}`}
            title="Delete this suggestion"
            onClick={(e) => {
              e.stopPropagation()
              dropMine(c)
            }}
          >
            <Icon name="close" size={9} />
          </span>
        )}
      </button>
    )
  }
  const saveKey = async (): Promise<void> => {
    try {
      p.onKeys(await api.setAiKey(provider, key))
      setKey('')
      setPop('none')
      p.toast('Key saved on this computer')
    } catch (e) {
      p.toast((e as Error).message, 'error')
    }
  }

  return (
    <div className={`ab ${p.mobile ? 'mobile' : ''}`} ref={bar}>
      <AnimatePresence initial={false}>
        {pop !== 'none' && (
          <motion.div
            className="ab-pop"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            transition={{ duration: 0.14 }}
            // Keep the ask box focused while clicking chips here, but let dropdowns and text fields take the press
            // (cancelling it stopped the Model dropdown from opening).
            onPointerDown={(e) => {
              if (!(e.target as HTMLElement).closest('select, input, textarea')) e.preventDefault()
            }}
          >
            {pop === 'suggest' && (
              <>
                <div className="ab-chips">
                  <button className="ab-chip primary" disabled={!p.ready || p.busy || none} onClick={() => send(text, true)} title="A full grade and retouch, with review passes, following anything picked or typed">
                    <Sparkle /> Auto edit
                  </button>
                  <button className="ab-chip" disabled={!p.ready || p.busy} onClick={() => { setPop('none'); p.onAuto() }} title="Colour cast and exposure, without AI">Quick fix</button>
                </div>
                <div className="ab-groups">
                  <div className="ab-group">
                    <span className="ab-group-t">For this photo</span>
                    <div className="ab-chips">
                      {p.suggested.map((c) => chip(c))}
                      <button className="ab-chip ghost" disabled={!p.ready || p.busy || none || p.suggesting} onClick={p.onSuggest} title="AI looks at this photo and suggests edits for it">
                        {p.suggesting ? <span className="spin" /> : <Sparkle />} {p.suggested.length ? 'More ideas' : 'Suggest for this photo'}
                      </button>
                    </div>
                  </div>
                  <div className="ab-group">
                    <span className="ab-group-t">My suggestions</span>
                    <div className="ab-chips">
                      {mine.map((c) => chip(c, true))}
                      {!draft && (
                        <button className="ab-chip ghost" onClick={() => setDraft({ label: '', ask: text.trim() })} title="Save your own suggestion, e.g. a look or fix you ask for often">
                          <Icon name="plus" size={11} /> New
                        </button>
                      )}
                    </div>
                    {draft && (
                      <form
                        className="ab-new"
                        onSubmit={(e) => {
                          e.preventDefault()
                          void saveDraft()
                        }}
                      >
                        <input autoFocus value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} placeholder="Name, e.g. My gym look" maxLength={28} aria-label="Suggestion name" />
                        <input value={draft.ask} onChange={(e) => setDraft({ ...draft, ask: e.target.value })} placeholder="What the AI should do (optional)" maxLength={300} aria-label="Suggestion instruction" />
                        <button className="tb primary" type="submit" disabled={!draft.label.trim() && !draft.ask.trim()}>Save</button>
                        <button className="tb" type="button" onClick={() => setDraft(null)}>Cancel</button>
                      </form>
                    )}
                  </div>
                  {GROUPS.map((g) => (
                    <div key={g.title} className="ab-group">
                      <span className="ab-group-t">{g.title}</span>
                      <div className="ab-chips">{g.chips.map((c) => chip(c))}</div>
                    </div>
                  ))}
                </div>
                <p className="ab-hint ab-stack-hint">
                  {picked.length
                    ? <>{picked.length} picked. Add more or type your own, then press <span className="key">Enter</span> to send them together. Auto edit follows them too.</>
                    : 'Pick as many as you like; they go together in one request.'}
                </p>
                {shown > 0 && <button className="ab-link" onClick={() => setPop('history')}>Show the conversation ({shown})</button>}
              </>
            )}
            {pop === 'history' && (
              <div className="ab-list" ref={list}>
                {!shown && <p className="ab-hint">Nothing yet. Tell me what to change, or let me do the whole edit.</p>}
                {p.turns.map((t) => (
                  <div key={t.id} className={`ab-turn ${t.undone ? 'undone' : ''}`}>
                    <div className="ab-ask">{t.ask}</div>
                    {t.reply && (
                      <div className="ab-reply">
                        <span>{t.reply}</span>
                        {!t.undone ? <button className="ab-undo" onClick={() => p.onUndo(t.id)}>Undo</button> : <em>undone</em>}
                      </div>
                    )}
                    {t.error && <div className="ab-reply bad">{t.error}</div>}
                  </div>
                ))}
              </div>
            )}
            {pop === 'settings' && (
              <div className="ab-settings">
                {models.length > 0 && (
                  <label>
                    <span>Model</span>
                    <select value={models.some((m) => m.id === p.model) ? p.model : models[0].id} onChange={(e) => p.onModel(e.target.value)}>
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  <span>Mood to keep</span>
                  <textarea value={p.look} onChange={(e) => p.onLook(e.target.value)} rows={2} maxLength={600} />
                </label>
                <label>
                  <span>Review passes for Auto edit</span>
                  <div className="seg ab-passes" role="radiogroup">
                    {[1, 2, 3].map((n) => (
                      <button
                        key={n}
                        type="button"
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
                </label>
                {isRemote ? (
                  none && <p className="ab-hint">Add an AI key on the ShotDrop computer to use AI here.</p>
                ) : (
                  <div className="ab-keys">
                    <span>{none ? 'Add an Anthropic or Nous key to use AI. It stays on this computer.' : 'API keys'}</span>
                    <div className="ab-keys-row">
                      <select value={provider} onChange={(e) => setProvider(e.target.value as 'anthropic' | 'nous')} aria-label="Provider">
                        <option value="anthropic">Anthropic{p.ai?.providers.anthropic.configured ? ' ✓' : ''}</option>
                        <option value="nous">Nous{p.ai?.providers.nous.configured ? ' ✓' : ''}</option>
                      </select>
                      <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="API key" autoComplete="off" aria-label="API key" />
                      <button className="tb" disabled={!key.trim()} onClick={() => void saveKey()}>Save</button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* The latest reply, one line, until dismissed or replaced. */}
      <AnimatePresence initial={false}>
        {(p.busy || (last && hideLast !== last.id)) && pop !== 'history' && (
          <motion.div className={`ab-last ${last?.error && !p.busy ? 'bad' : ''}`} initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            {p.busy ? (
              <span className="ab-last-t"><span className="spin" /> Working on it…</span>
            ) : last ? (
              <>
                <span className="ab-last-t" title={last.reply ?? last.error}>{last.undone ? <em className="ab-undone">Undone</em> : null}{last.reply ?? last.error}</span>
                {last.reply && !last.undone && <button className="ab-undo" onClick={() => p.onUndo(last.id)}>Undo</button>}
                <button className="ab-x" onClick={() => setHideLast(last.id)} aria-label="Dismiss"><Icon name="close" size={11} /></button>
              </>
            ) : null}
          </motion.div>
        )}
      </AnimatePresence>

      <form
        className="ab-row"
        onSubmit={(e) => {
          e.preventDefault()
          send(text)
        }}
      >
        <span className="ab-spark"><Sparkle /></span>
        <div className="ab-field">
          {p.pins?.map((pin, i) => (
            <span key={`pin${i}`} className="ab-tag ab-pin" title={pin.note || 'No comment yet: click to add one'}>
              <button type="button" className="ab-pin-t" onClick={() => p.onPinEdit?.(i)}>📍{i + 1}{pin.note ? ` ${pin.note.length > 18 ? pin.note.slice(0, 18) + '…' : pin.note}` : ''}</button>
              <button type="button" onClick={() => p.onPinRemove?.(i)} aria-label={`Remove pin ${i + 1}`}><Icon name="close" size={9} /></button>
            </span>
          ))}
          {picked.map((c) => (
            <span key={c.label} className="ab-tag" title={c.ask}>
              {c.label}
              <button type="button" onClick={() => setPicked((l) => l.filter((x) => x.label !== c.label))} aria-label={`Remove ${c.label}`}><Icon name="close" size={9} /></button>
            </span>
          ))}
        <input
          ref={input}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => setPop((x) => (x === 'none' ? 'suggest' : x))}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setPop('none')
              input.current?.blur()
              e.stopPropagation()
            }
            if (e.key === 'Backspace' && !text && picked.length) setPicked((l) => l.slice(0, -1))
          }}
          placeholder={none ? 'Add an AI key to ask AI' : picked.length ? 'Add more…' : p.mobile ? 'Ask AI to change something' : 'Ask AI: “darker background, warmer skin”…  (A)'}
          maxLength={600}
          disabled={none}
          aria-label="Ask AI"
        />
        </div>
        {p.onPoint && (
          <button type="button" className={`ab-btn ab-point ${p.pointing ? 'on' : ''}`} disabled={!p.ready || p.busy || none} onClick={p.onPoint} title={p.pointing ? 'Click the photo to drop a pin (Esc when done)' : 'Point at places on the photo and say what to change there'} aria-pressed={!!p.pointing}>
            📍{!p.mobile && <span>{p.pointing ? 'Pointing…' : 'Point'}</span>}
          </button>
        )}
        {!p.mobile && (
          <button type="button" className="ab-btn great" disabled={!p.ready || p.busy || none} onClick={() => send(text, true)} title="A full grade and retouch, following anything picked or typed">
            Auto edit
          </button>
        )}
        <button type="button" className={`ab-btn ${pop === 'history' ? 'on' : ''}`} onClick={() => setPop((x) => (x === 'history' ? 'none' : 'history'))} title="Conversation" aria-label="Conversation">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M4 5h16v11H8l-4 4Z" /></svg>
          {shown > 0 && <span className="ab-n">{shown}</span>}
        </button>
        <button type="button" className={`ab-btn ${pop === 'settings' ? 'on' : ''}`} onClick={() => setPop((x) => (x === 'settings' ? 'none' : 'settings'))} title="AI settings" aria-label="AI settings">
          <Icon name="settings" size={14} />
        </button>
        <button className="ab-send" type="submit" disabled={!p.ready || p.busy || none || (!text.trim() && !picked.length && !p.pins?.length)} aria-label="Send">
          <Icon name="next" size={14} />
        </button>
      </form>
    </div>
  )
})

export function Sparkle() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path d="M8 1.5l1.6 4.1 4.1 1.6-4.1 1.6L8 12.9 6.4 8.8 2.3 7.2l4.1-1.6L8 1.5zM13 11l.6 1.4 1.4.6-1.4.6L13 15l-.6-1.4-1.4-.6 1.4-.6L13 11z" fill="currentColor" />
    </svg>
  )
}
