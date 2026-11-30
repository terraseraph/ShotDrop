import { useEffect, useRef } from 'react'

export interface Zoom { s: number; x: number; y: number }

interface Props {
  /** The edited preview canvas, copied into the minimap. */
  source: HTMLCanvasElement | null
  /** Changes whenever the preview is redrawn (the minimap copies it again). */
  version: unknown
  /** Working image size (aspect ratio). */
  w: number
  h: number
  /** The stage's layout size (unzoomed): the photo is fitted (object-fit: contain) inside it. */
  stageW: number
  stageH: number
  zoom: Zoom
  /** Move the view (a new pan; the caller clamps it). */
  onPan: (x: number, y: number) => void
}

const WIDTH = 168

/**
 * While zoomed: a small copy of the photo with a box for the part on screen. Click or drag on it to move the view.
 * Maths: a stage point p (from the stage centre) shows the unzoomed point q = (p - pan) / s; the fitted photo sits at
 * offset (ox, oy) with size (dw, dh) inside the stage.
 */
export function MiniMap(p: Props) {
  const cv = useRef<HTMLCanvasElement>(null)
  const drag = useRef(false)
  const a = p.w / p.h
  const mw = WIDTH, mh = Math.round(WIDTH / a)
  const dw = p.stageW / p.stageH > a ? p.stageH * a : p.stageW, dh = dw / a
  const ox = (p.stageW - dw) / 2, oy = (p.stageH - dh) / 2

  useEffect(() => {
    const c = cv.current, src = p.source
    if (!c || !src) return
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.drawImage(src, 0, 0, c.width, c.height)
  }, [p.source, p.version, mw, mh])

  // The visible part, in photo coordinates 0..1.
  const toPhoto = (qx: number, qy: number): [number, number] => [(qx + p.stageW / 2 - ox) / dw, (qy + p.stageH / 2 - oy) / dh]
  const [u0, v0] = toPhoto((-p.stageW / 2 - p.zoom.x) / p.zoom.s, (-p.stageH / 2 - p.zoom.y) / p.zoom.s)
  const [u1, v1] = toPhoto((p.stageW / 2 - p.zoom.x) / p.zoom.s, (p.stageH / 2 - p.zoom.y) / p.zoom.s)
  const cl = (v: number): number => Math.min(1, Math.max(0, v))
  const box = { left: cl(u0) * mw, top: cl(v0) * mh, width: (cl(u1) - cl(u0)) * mw, height: (cl(v1) - cl(v0)) * mh }

  // Centre the view on the photo point under the pointer.
  const centreOn = (e: React.PointerEvent): void => {
    const r = e.currentTarget.getBoundingClientRect()
    const u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height
    const qx = u * dw + ox - p.stageW / 2, qy = v * dh + oy - p.stageH / 2
    p.onPan(-p.zoom.s * qx, -p.zoom.s * qy)
  }

  return (
    <div
      className="ed-minimap"
      style={{ width: mw, height: mh }}
      onPointerDown={(e) => {
        e.stopPropagation()
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
        } catch {
          /* not a capturable pointer: dragging still works while over the map */
        }
        drag.current = true
        centreOn(e)
      }}
      onPointerMove={(e) => drag.current && centreOn(e)}
      onPointerUp={(e) => {
        drag.current = false
        e.currentTarget.releasePointerCapture?.(e.pointerId)
      }}
      onPointerCancel={() => (drag.current = false)}
      title="Click or drag to move around"
      aria-label="Zoom navigator"
    >
      <canvas ref={cv} width={mw} height={mh} />
      <div className="ed-minimap-box" style={box} />
    </div>
  )
}
