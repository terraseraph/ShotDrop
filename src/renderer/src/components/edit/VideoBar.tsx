import { useEffect, useRef, useState } from 'react'
import type { VideoState } from '../../api'
import { Icon } from '../Icon'

const fmt = (t: number): string => {
  const m = Math.floor(t / 60), s = t - m * 60
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`
}

interface Props {
  video: VideoState
  /** The frame being edited (seconds). Moving the slider previews; the frame loads when it settles. */
  onSeek: (t: number) => void
  onKeys: (keys: number[]) => void
  onAutoKeys: () => void
  busy: boolean
}

/**
 * Under a video's preview: scrub to the frame to edit against, and the key frames the AI looks at (pick them, or
 * let the app pick by scene changes). One grade applies to the whole clip.
 */
export function VideoBar(p: Props) {
  const [t, setT] = useState(p.video.t)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => setT(p.video.t), [p.video.t])
  useEffect(() => () => clearTimeout(timer.current), [])
  const seek = (v: number): void => {
    setT(v)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => p.onSeek(v), 220)
  }
  const d = Math.max(0.01, p.video.duration)
  const step = 1 / Math.max(1, p.video.fps)
  const has = (k: number): boolean => p.video.keys.some((x) => Math.abs(x - k) < 0.05)
  return (
    <div className="vb">
      <div className="vb-row">
        <button className="vb-btn" onClick={() => seek(Math.max(0, t - step))} aria-label="Previous frame" title="Previous frame">
          <Icon name="prev" size={12} />
        </button>
        <div className="vb-track">
          <input type="range" min={0} max={d} step={step} value={Math.min(t, d)} onChange={(e) => seek(Number(e.target.value))} aria-label="Frame to edit" />
          {p.video.keys.map((k, i) => (
            <button key={k} className="vb-key" style={{ left: `${(k / d) * 100}%` }} onClick={() => seek(k)} title={`Key frame ${i + 1} · ${fmt(k)}`} aria-label={`Key frame ${i + 1}`}>
              {i + 1}
            </button>
          ))}
        </div>
        <button className="vb-btn" onClick={() => seek(Math.min(d, t + step))} aria-label="Next frame" title="Next frame">
          <Icon name="next" size={12} />
        </button>
        <span className="vb-time">{fmt(t)} / {fmt(d)}</span>
      </div>
      <div className="vb-row vb-keys">
        <span className="vb-label">AI key frames</span>
        {p.video.keys.map((k, i) => (
          <span key={k} className="vb-chip">
            <button onClick={() => seek(k)} title="Show this frame">{i + 1} · {fmt(k)}</button>
            <button onClick={() => p.onKeys(p.video.keys.filter((x) => x !== k))} aria-label={`Remove key frame ${i + 1}`}>
              <Icon name="close" size={9} />
            </button>
          </span>
        ))}
        <button className="tb vb-add" disabled={has(t) || p.video.keys.length >= 6} onClick={() => p.onKeys([...p.video.keys, t])} title="The AI looks at every key frame when it edits">
          <Icon name="plus" size={11} /> This frame
        </button>
        <button className="tb vb-add" disabled={p.busy} onClick={p.onAutoKeys} title="Pick key frames at scene changes, spread across the clip">
          {p.busy ? <span className="spin" /> : null} Auto-pick
        </button>
        {!p.video.keys.length && <span className="vb-note">None yet: the AI picks some when you ask it.</span>}
      </div>
    </div>
  )
}
