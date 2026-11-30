import { useEffect, useRef, useState } from 'react'

/** A place pointed at for the AI: photo coordinates 0..1 and what should change there. */
export interface Pin { x: number; y: number; note: string }

interface Props {
  pins: Pin[]
  /** The pin whose comment is being typed (its box shows beside it). */
  editing: number | null
  w: number
  h: number
  /** Preview zoom: labels are drawn smaller by this so they stay the same size on screen. */
  zoom: number
  onNote: (i: number, note: string) => void
  onDone: () => void
  onRemove: (i: number) => void
}

/**
 * Numbered pins over the photo (inside the zoomed layer, so they stay on their spot), and a small comment box beside
 * the one just placed: "What should change here?".
 */
export function PinOverlay(p: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ cw: 0, ch: 0 })
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ cw: el.clientWidth, ch: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const a = p.w / p.h
  const dw = size.cw / Math.max(1, size.ch) > a ? size.ch * a : size.cw, dh = dw / a
  const ox = (size.cw - dw) / 2, oy = (size.ch - dh) / 2
  const k = 1 / Math.max(1, p.zoom)

  return (
    <div className="pins" ref={box}>
      {size.cw > 0 &&
        p.pins.map((pin, i) => (
          <div key={i} className={`pin ${p.editing === i ? 'on' : ''}`} style={{ left: ox + pin.x * dw, top: oy + pin.y * dh, transform: `scale(${k}) translate(-12px, -12px)` }}>
            <span className="pin-dot">{i + 1}</span>
            {p.editing === i ? (
              <form
                className="pin-note"
                onPointerDown={(e) => e.stopPropagation()}
                onSubmit={(e) => {
                  e.preventDefault()
                  p.onDone()
                }}
              >
                <input
                  autoFocus
                  value={pin.note}
                  onChange={(e) => p.onNote(i, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation()
                      p.onDone()
                    }
                  }}
                  placeholder="What should change here?"
                  maxLength={200}
                  aria-label={`Comment for pin ${i + 1}`}
                />
                <button type="submit" className="tb primary">OK</button>
                <button type="button" className="tb" onClick={() => p.onRemove(i)} aria-label={`Remove pin ${i + 1}`}>✕</button>
              </form>
            ) : (
              pin.note && <span className="pin-label">{pin.note}</span>
            )}
          </div>
        ))}
    </div>
  )
}
