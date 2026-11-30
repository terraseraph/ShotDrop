import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import type { Version } from '../../api'
import { Icon } from '../Icon'

interface Props {
  versions: Version[]
  busy: boolean
  onSwitch: (id: number) => void
  onAdd: (name: string, from: 'current' | 'blank') => void
  onRename: (id: number, name: string) => void
  onDelete: (id: number) => void
}

/**
 * A photo's versions next to its name: each a complete edit ("Pop art", "Boudoir"), exported to its own file.
 * Click to switch, double-click to rename, × to delete, + for a new one (a copy of this one, or blank).
 */
export function Versions(p: Props) {
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null)
  const [adding, setAdding] = useState<{ name: string; from: 'current' | 'blank' } | null>(null)
  /** The version whose × was clicked: asks inline (browser confirm dialogs are blocked in some windows). */
  const [deleting, setDeleting] = useState<number | null>(null)
  const wrap = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!adding) return
    const off = (e: PointerEvent): void => {
      if (!wrap.current?.contains(e.target as Node)) setAdding(null)
    }
    window.addEventListener('pointerdown', off)
    return () => window.removeEventListener('pointerdown', off)
  }, [adding])
  const many = p.versions.length > 1

  return (
    <div className="vs" ref={wrap}>
      {p.versions.map((v) =>
        renaming?.id === v.id ? (
          <form
            key={v.id}
            className="vs-rename"
            onSubmit={(e) => {
              e.preventDefault()
              if (renaming.name.trim()) p.onRename(v.id, renaming.name.trim())
              setRenaming(null)
            }}
          >
            <input
              autoFocus
              value={renaming.name}
              onChange={(e) => setRenaming({ ...renaming, name: e.target.value })}
              onBlur={() => {
                if (renaming.name.trim() && renaming.name.trim() !== v.name) p.onRename(v.id, renaming.name.trim())
                setRenaming(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  setRenaming(null)
                }
              }}
              maxLength={40}
              aria-label="Version name"
            />
          </form>
        ) : deleting === v.id ? (
          <span key={v.id} className="vs-chip vs-confirm">
            <span className="vs-q">Delete {v.name}?</span>
            <button className="vs-yes" disabled={p.busy} onClick={() => (setDeleting(null), p.onDelete(v.id))} aria-label={`Yes, delete ${v.name}`} title="Delete (its exported file, if any, stays in Edited)">
              <Icon name="check" size={11} />
            </button>
            <button className="vs-x" onClick={() => setDeleting(null)} aria-label="Keep it" title="Keep it">
              <Icon name="close" size={9} />
            </button>
          </span>
        ) : (
          <span key={v.id} className={`vs-chip ${v.active ? 'on' : ''} ${many ? '' : 'solo'}`}>
            <button
              disabled={p.busy}
              onClick={() => !v.active && p.onSwitch(v.id)}
              onDoubleClick={() => setRenaming({ id: v.id, name: v.name })}
              title={v.active ? 'This version (double-click to rename)' : `Switch to ${v.name} (double-click to rename)`}
            >
              {v.name}
            </button>
            {many && (
              <button className="vs-x" disabled={p.busy} onClick={() => setDeleting(v.id)} aria-label={`Delete ${v.name}`} title="Delete this version">
                <Icon name="close" size={9} />
              </button>
            )}
          </span>
        )
      )}
      <button className="vs-add" disabled={p.busy} onClick={() => setAdding((a) => (a ? null : { name: '', from: 'current' }))} title="New version of this photo (e.g. a pop art take alongside a boudoir one)" aria-label="New version">
        <Icon name="plus" size={11} />
        {!many && <span>Version</span>}
      </button>
      <AnimatePresence>
        {adding && (
          <motion.form
            className="vs-pop"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.12 }}
            onSubmit={(e) => {
              e.preventDefault()
              p.onAdd(adding.name.trim() || 'Version', adding.from)
              setAdding(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setAdding(null)
              }
            }}
          >
            <div className="seg" role="radiogroup" aria-label="Start from">
              <button type="button" role="radio" aria-checked={adding.from === 'current'} className={adding.from === 'current' ? 'on' : ''} onClick={() => setAdding({ ...adding, from: 'current' })}>Copy of this edit</button>
              <button type="button" role="radio" aria-checked={adding.from === 'blank'} className={adding.from === 'blank' ? 'on' : ''} onClick={() => setAdding({ ...adding, from: 'blank' })}>Start blank</button>
            </div>
            <div className="vs-pop-row">
              <input autoFocus value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} placeholder="Name, e.g. Pop art" maxLength={40} aria-label="Version name" />
              <button className="tb primary" type="submit">Add</button>
            </div>
            <p className="vs-note">Each version is its own edit and exports to its own file.</p>
          </motion.form>
        )}
      </AnimatePresence>
    </div>
  )
}
