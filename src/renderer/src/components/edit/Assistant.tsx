import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { api, isRemote, type AiState } from '../../api'
import { Icon } from '../Icon'

/** One turn of the conversation: what was asked, what the AI did, and the recipe before it (for Undo). */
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
  /** Send a request. `full` = a fresh grade + retouch ("Make it look great"); otherwise change the current edit. */
  onAsk: (text: string, full: boolean, passes: number) => void
  onAuto: () => void
  onUndo: (id: number) => void
  open: boolean
  setOpen: (o: boolean) => void
  mobile: boolean
  toast: (t: string, tone?: 'error' | 'info') => void
}

const CHIPS = ['Warmer skin', 'Darker background', 'Fix the marks', 'Softer skin', 'More colour', 'More mood', 'Brighter']
const PASSES_KEY = 'shotdrop.edit.passes'

/**
 * The AI assistant: a separate, unobtrusive panel over the photo that stays open while any tool sheet is open. Tell it
 * what to change; every reply says what it did and can be undone. Collapses to a small pill.
 */
export function Assistant(p: Props) {
  const [text, setText] = useState('')
  const [moodOpen, setMoodOpen] = useState(false)
  const [setup, setSetup] = useState(false)
  const [provider, setProvider] = useState<'anthropic' | 'nous'>('anthropic')
  const [key, setKey] = useState('')
  const [passes, setPasses] = useState(() => {
    try {
      return Math.min(3, Math.max(1, Number(localStorage.getItem(PASSES_KEY)) || 2))
    } catch {
      return 2
    }
  })
  const list = useRef<HTMLDivElement>(null)
  const models = p.ai?.models ?? []
  const none = p.ai !== null && models.length === 0

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight, behavior: 'smooth' })
  }, [p.turns.length, p.busy])

  const send = (t: string, full = false): void => {
    const v = t.trim()
    if (!v && !full) return
    p.onAsk(v || 'Make it look great', full, passes)
    setText('')
  }
  const saveKey = async (): Promise<void> => {
    try {
      p.onKeys(await api.setAiKey(provider, key))
      setKey('')
      setSetup(false)
      p.toast('Key saved on this computer')
    } catch (e) {
      p.toast((e as Error).message, 'error')
    }
  }

  return (
    <div className={`as ${p.open ? 'open' : ''} ${p.mobile ? 'mobile' : ''}`} onPointerDown={(e) => e.stopPropagation()}>
      <AnimatePresence initial={false} mode="popLayout">
        {!p.open ? (
          <motion.button
            key="pill"
            className={`as-pill ${p.busy ? 'busy' : ''}`}
            onClick={() => p.setOpen(true)}
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            title="Ask AI to change something (A)"
          >
            {p.busy ? <span className="spin" /> : <Sparkle />} {p.busy ? 'Working…' : 'Ask AI'}
          </motion.button>
        ) : (
          <motion.section
            key="card"
            className="as-card"
            aria-label="AI assistant"
            initial={{ opacity: 0, y: 10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 420, damping: 34 }}
          >
            <header className="as-head">
              <span className="as-title"><Sparkle /> AI</span>
              {models.length > 0 && (
                <select value={models.some((m) => m.id === p.model) ? p.model : models[0].id} onChange={(e) => p.onModel(e.target.value)} aria-label="AI model">
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </select>
              )}
              <button className={`as-icon ${moodOpen ? 'on' : ''}`} onClick={() => setMoodOpen((o) => !o)} title="Mood to keep">Mood</button>
              {!isRemote && <button className="as-icon" onClick={() => setSetup((s) => !s)} title="API keys"><Icon name="settings" size={13} /></button>}
              <button className="as-icon" onClick={() => p.setOpen(false)} aria-label="Hide AI"><Icon name="minus" size={13} /></button>
            </header>

            <AnimatePresence initial={false}>
              {moodOpen && (
                <motion.div className="as-mood" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
                  <textarea value={p.look} onChange={(e) => p.onLook(e.target.value)} rows={2} maxLength={600} aria-label="Mood to keep" />
                </motion.div>
              )}
            </AnimatePresence>

            {(none || setup) && isRemote && <p className="as-note">Add an AI key on the ShotDrop computer to use AI here.</p>}
            {(none || setup) && !isRemote && (
              <div className="as-keys">
                {none && <p className="as-note">Add an Anthropic or Nous key to use AI. It stays on this computer.</p>}
                <div className="as-keys-row">
                  <select value={provider} onChange={(e) => setProvider(e.target.value as 'anthropic' | 'nous')} aria-label="Provider">
                    <option value="anthropic">Anthropic{p.ai?.providers.anthropic.configured ? ' ✓' : ''}</option>
                    <option value="nous">Nous{p.ai?.providers.nous.configured ? ' ✓' : ''}</option>
                  </select>
                  <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="API key" autoComplete="off" aria-label="API key" />
                  <button className="tb" disabled={!key.trim()} onClick={() => void saveKey()}>Save</button>
                </div>
              </div>
            )}

            <div className="as-list" ref={list}>
              {!p.turns.length && !p.busy && <p className="as-hint">Tell me what to change, or let me do the whole edit. I can see the photo and every tool you've placed.</p>}
              {p.turns.map((t) => (
                <div key={t.id} className={`as-turn ${t.undone ? 'undone' : ''}`}>
                  <div className="as-ask">{t.ask}</div>
                  {t.reply && (
                    <div className="as-reply">
                      <span>{t.reply}</span>
                      {!t.undone ? <button className="as-undo" onClick={() => p.onUndo(t.id)}>Undo</button> : <em>undone</em>}
                    </div>
                  )}
                  {t.error && <div className="as-reply bad">{t.error}</div>}
                </div>
              ))}
              {p.busy && <div className="as-working"><span className="spin" /> Working on it…</div>}
            </div>

            <div className="as-chips">
              <button className="as-chip primary" disabled={!p.ready || p.busy || none} onClick={() => send('', true)} title="A full grade and retouch, with review passes">
                <Sparkle /> Make it look great
              </button>
              <button className="as-chip" disabled={!p.ready || p.busy} onClick={p.onAuto} title="Quick fix without AI: colour cast and exposure">Auto</button>
              {CHIPS.map((c) => (
                <button key={c} className="as-chip" disabled={!p.ready || p.busy || none} onClick={() => send(c)}>{c}</button>
              ))}
            </div>

            <form
              className="as-input"
              onSubmit={(e) => {
                e.preventDefault()
                send(text)
              }}
            >
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. make the wall darker, warm her skin a little" maxLength={600} disabled={none} aria-label="Ask AI" />
              <div className="seg as-passes" role="radiogroup" aria-label="Review passes for a full edit" title="Review passes for “Make it look great”">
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
              <button className="tb primary" type="submit" disabled={!p.ready || p.busy || none || !text.trim()} aria-label="Send">
                <Icon name="next" size={14} />
              </button>
            </form>
          </motion.section>
        )}
      </AnimatePresence>
    </div>
  )
}

export function Sparkle() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path d="M8 1.5l1.6 4.1 4.1 1.6-4.1 1.6L8 12.9 6.4 8.8 2.3 7.2l4.1-1.6L8 1.5zM13 11l.6 1.4 1.4.6-1.4.6L13 15l-.6-1.4-1.4-.6 1.4-.6L13 11z" fill="currentColor" />
    </svg>
  )
}
