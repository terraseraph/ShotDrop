// Export worker: grades one full-resolution image off the main thread (see renderInWorker in grade.ts).
import { parentPort } from 'node:worker_threads'
import { srgbToLinear } from '@shared/grade'
import { pipeline } from './render-pipeline'
import type { RenderJob } from './grade'

parentPort?.on('message', async (job: Omit<RenderJob, 'src'> & { src: { kind: 'raw16be' | 'srgb8'; data: Uint8Array; offset: number } }) => {
  try {
    const { data, offset } = job.src
    let read: (i: number, c: number) => number
    if (job.src.kind === 'raw16be') {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
      read = (i, c) => view.getUint16(offset + i * 6 + c * 2, false) / 65535
    } else {
      const lut = new Float32Array(256).map((_, i) => srgbToLinear(i / 255))
      read = (i, c) => lut[data[i * 3 + c]]
    }
    const out = await pipeline(read, job.w, job.h, job.rc, job.base, job.sixteen)
    const copy = new Uint8Array(out.length)
    copy.set(out)
    parentPort!.postMessage({ ok: true, out: copy }, [copy.buffer])
  } catch (e) {
    parentPort!.postMessage({ ok: false, error: (e as Error).message })
  }
})
