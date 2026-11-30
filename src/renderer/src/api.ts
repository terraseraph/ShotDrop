import type { SessionRow } from '@shared/remote'
import type { CloudAccount, CloudFolder, CloudLinkOptions, CloudProvider, CloudQuota, CloudState, DeletePreview, Destination, LibraryCounts, ExportOptions, ServerEvent, Session, Settings, Shot, ShotMetadata, ShotPatch, ShotSource, ShotSources, Status, TunnelState } from '@shared/types'
import type { ExternalRemote, RemoteAccount, ServiceId } from '@shared/services'
import type { LibraryMeta } from '@shared/remote'
import type { Recipe, RecipeMeta } from '@shared/grade'

export interface GradeState { recipe: Recipe; meta: RecipeMeta | null; source: 'raw' | 'jpeg' | 'video' }
export interface Version { id: number; name: string; active: boolean; edited: boolean }
export interface VideoState { duration: number; width: number; height: number; fps: number; t: number; keys: number[] }
export interface Preset { id: number; name: string; recipe: Recipe; full?: boolean }
export interface GradeJob { id: number; kind: 'apply' | 'export'; total: number; done: number; failed: number; errors: string[]; status: 'running' | 'done' | 'cancelled'; paths: string[] }
export interface AiModel { id: string; provider: 'anthropic' | 'nous'; model: string; label: string }
export interface AiState { providers: Record<'anthropic' | 'nous', { configured: boolean; fromEnv: boolean }>; models: AiModel[] }

import type { BrowseResult, RemoteOp, RemoteSessions, SessionMeta, TransferJob } from '@shared/remote'

interface DesktopBridge {
  apiBase: string
  desktop: true
  pickFolder: () => Promise<string | null>
  /** Native Save dialog (older desktop builds lack it). */
  saveAs?: (defaultName: string) => Promise<string | null>
  reveal: (path: string) => Promise<void>
  openPath: (path: string) => Promise<string>
  editors: () => Promise<{ id: string; name: string }[]>
  shotAction: (id: number, action: 'reveal' | 'open' | 'openWith' | 'copyImage', arg?: string) => Promise<string | null>
  dragShot: (id: number) => void
}

declare global {
  interface Window {
    shotdrop?: DesktopBridge
  }
}

// Dev only: `?desktop` in a browser tab stands in for the Electron window, so desktop-only UI (Settings, setup)
// can be checked in a browser. Native helpers are no-ops. Never present in a production build.
if (import.meta.env.DEV && !window.shotdrop && new URLSearchParams(location.search).has('desktop')) {
  window.shotdrop = {
    apiBase: import.meta.env.VITE_SHOTDROP_API ?? 'http://127.0.0.1:8787',
    desktop: true,
    pickFolder: async () => null,
    reveal: async () => undefined,
    openPath: async () => '',
    editors: async () => [],
    shotAction: async () => null,
    dragShot: () => undefined
  } as unknown as typeof window.shotdrop
}

export const desktop = window.shotdrop ?? null

const devApi = import.meta.env.VITE_SHOTDROP_API ?? 'http://127.0.0.1:8787'
/** Dev: this tab is the Vite server itself on this PC (not the API, which proxies the dev UI to phones). */
const viaVite =
  import.meta.env.DEV && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) && location.port !== new URL(devApi).port

/** A browser on another device (LAN or tunnel). It can view and cull, but configuration is desktop-only. */
export const isRemote = !desktop && !viaVite

/** In the Electron window the API base comes from preload; in a remote browser it's the page's own origin. */
const base = desktop?.apiBase ?? (viaVite ? devApi : location.origin)
export const apiBase = base

const KEY_STORAGE = 'shotdrop.key'
let key: string | null = (() => {
  try {
    return localStorage.getItem(KEY_STORAGE)
  } catch {
    return null
  }
})()

export function setKey(k: string): void {
  key = k
  try {
    localStorage.setItem(KEY_STORAGE, k)
  } catch {
    /* private mode */
  }
}

export class AuthError extends Error {}

/** A delete that left files on disk (locked by another program, permissions). The shot stays in the library. */
export class DeleteError extends Error {
  constructor(message: string, readonly failed: { name: string; path: string; error: string }[]) {
    super(message)
  }
}

const ver = (s: Shot): string => `${s.importedAt}.${s.files.length}`
const withKey = (url: string): string => (key && !desktop ? `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}` : url)

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(key && !desktop ? { 'x-shotdrop-key': key } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  if (res.status === 401) throw new AuthError('PIN required')
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `${res.status} ${res.statusText}`)
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T)
}

export const api = {
  status: () => req<Status>('GET', '/api/status'),
  sessions: () => req<(Session & SessionRow)[]>('GET', '/api/sessions'),
  createSession: (b: { name?: string; client?: string; notes?: string; date?: string; makeCurrent?: boolean; endAfterMin?: number }) => req<Session & SessionRow>('POST', '/api/sessions', b),
  currentSession: () => req<{ folder: string | null; endsAt: number | null }>('GET', '/api/ingest/current-session'),
  setCurrentSession: (folder: string | null, endAfterMin?: number) => req<{ folder: string | null; endsAt: number | null }>('PUT', '/api/ingest/current-session', { folder, endAfterMin }),
  /** Calls back when the current session (or any session's details) changed, on this or another device. Returns an unsubscribe. */
  onSessionChanged(fn: () => void): () => void {
    return subscribe('session:changed', () => fn())
  },
  patchSession: (folder: string, b: { name?: string; client?: string; notes?: string }) => req<Session & SessionRow>('PATCH', `/api/sessions/${encodeURIComponent(folder)}`, b),
  moveToSession: (folder: string, shotIds: number[]) => req<{ moved: number }>('POST', `/api/sessions/${encodeURIComponent(folder)}/move`, { shotIds }),
  remoteOps: () => req<RemoteOp[]>('GET', '/api/remote-ops'),
  retryRemoteOps: () => req<{ retried: number }>('POST', '/api/remote-ops/retry'),
  shots: () => req<{ items: Shot[]; total: number; seq: number }>('GET', '/api/shots?order=asc&limit=10000'),
  changes: (after: number) =>
    req<{ seq: number; events: ServerEvent[]; reset: boolean; status: Status }>('GET', `/api/changes?after=${after}`),
  patchShot: (id: number, patch: ShotPatch) => req<Shot>('PATCH', `/api/shots/${id}`, patch),
  deletePreview: (ids: number[]) => req<DeletePreview>('GET', `/api/shots/delete-preview?ids=${ids.join(',')}`),
  deleteShot: async (id: number): Promise<void> => {
    const res = await fetch(`${base}/api/shots/${id}`, { method: 'DELETE', headers: key && !desktop ? { 'x-shotdrop-key': key } : {} })
    if (res.status === 401) throw new AuthError('PIN required')
    if (res.ok || res.status === 404) return
    const body = (await res.json().catch(() => null)) as { error?: string; failed?: DeleteError['failed'] } | null
    throw new DeleteError(body?.error ?? `${res.status} ${res.statusText}`, body?.failed ?? [])
  },
  settings: () => req<Settings>('GET', '/api/settings'),
  patchSettings: (patch: Partial<Settings>) => req<Settings>('PATCH', '/api/settings', patch),
  addDestination: (d: Omit<Destination, 'id'>) => req<Destination>('POST', '/api/destinations', d),
  patchDestination: (id: string, d: Partial<Destination>) => req<Destination>('PATCH', `/api/destinations/${id}`, d),
  deleteDestination: (id: string) => req<void>('DELETE', `/api/destinations/${id}`),
  resync: (id: string) => req<{ queued: number }>('POST', `/api/destinations/${id}/resync`),
  libraryCounts: () => req<LibraryCounts>('GET', '/api/library/counts'),
  rescanLibrary: () => req<{ queued: number }>('POST', '/api/library/rescan'),
  cloudAccounts: () => req<{ accounts: CloudAccount[]; remotes: RemoteAccount[]; linking: CloudState['linking'] }>('GET', '/api/cloud/accounts'),
  cloudLink: (provider: CloudProvider, o: CloudLinkOptions = {}) => req<CloudAccount>('POST', '/api/cloud/link', { provider, ...o }),
  cloudCancel: () => req<void>('DELETE', '/api/cloud/link'),
  cloudFolders: (name: string, path: string) => req<CloudFolder[]>('GET', `/api/cloud/accounts/${encodeURIComponent(name)}/folders?path=${encodeURIComponent(path)}`),
  cloudMkdir: (name: string, path: string) => req<void>('POST', `/api/cloud/accounts/${encodeURIComponent(name)}/folders`, { path }),
  cloudInfo: (name: string) => req<{ email: string | null; quota: CloudQuota | null }>('GET', `/api/cloud/accounts/${encodeURIComponent(name)}/info`),
  cloudDisconnect: (name: string) => req<void>('DELETE', `/api/cloud/accounts/${encodeURIComponent(name)}`),
  /** Create and test a guided remote. Resolves with the account, a host key to confirm (SFTP), or a plain-language failure. */
  async cloudConnect(service: ServiceId, values: Record<string, string>, hostKey?: string): Promise<
    | { ok: true; account: RemoteAccount }
    | { ok: false; needsTrust: { fingerprint: string; keyType: string; hostKey: string } }
    | { ok: false; error: { title: string; fix: string; raw: string } }
  > {
    const res = await fetch(`${base}/api/cloud/remotes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ service, values, ...(hostKey ? { hostKey } : {}) }) })
    const j = await res.json().catch(() => ({}))
    if (res.status === 201) return { ok: true, account: j as RemoteAccount }
    if (res.status === 409 && j.needsTrust) return { ok: false, needsTrust: j.needsTrust }
    return { ok: false, error: { title: j.title ?? "Couldn't connect", fix: j.fix ?? j.error ?? `${res.status} ${res.statusText}`, raw: j.error ?? '' } }
  },
  cloudExternal: () => req<{ remotes: ExternalRemote[] }>('GET', '/api/cloud/external'),
  cloudExternalFolders: (name: string, path: string) => req<CloudFolder[]>('GET', `/api/cloud/external/${encodeURIComponent(name)}/folders?path=${encodeURIComponent(path)}`),
  /** Does this not-yet-saved destination already hold another library's library.json? (local only) */
  probeDestination: (d: { type: 'folder' | 'rclone'; target: string }) => req<{ library: LibraryMeta | null; reachable: boolean; other: boolean }>('POST', '/api/destinations/probe', d),
  retrySync: () => req<{ retried: number }>('POST', '/api/sync/retry'),
  tunnelInstall: () => req<TunnelState>('POST', '/api/tunnel/install'),
  tunnelStart: () => req<TunnelState>('POST', '/api/tunnel/start'),
  tunnelStop: () => req<TunnelState>('POST', '/api/tunnel/stop'),
  /** Starts (once) a browser-playable copy of a video; poll until `ready`. */
  proxy: (id: number) => req<{ ready: boolean; error?: string }>('POST', `/api/shots/${id}/proxy`),
  filePath: (fileId: number) => req<{ path: string }>('GET', `/api/files/${fileId}/path`),
  sources: (id: number) => req<ShotSources>('GET', `/api/shots/${id}/sources`),
  develop: (id: number) => req<ShotSource>('POST', `/api/shots/${id}/develop`),

  // Edit mode (local only): recipes, the linear working image, auto / AI grade, export.
  grade: (id: number) => req<GradeState>('GET', `/api/shots/${id}/grade`),
  saveGrade: (id: number, recipe: Recipe) => req<GradeState>('PUT', `/api/shots/${id}/grade`, { recipe }),
  autoGrade: (id: number) => req<GradeState>('POST', `/api/shots/${id}/grade/auto`),
  aiGrade: (id: number, b: { model?: string; look?: string }) => req<GradeState>('POST', `/api/shots/${id}/grade/ai`, b),
  /** Export into <session>/Edited: tracked with the shot and synced to its destinations. */
  exportGrade: (id: number, b: { format: 'jpeg' | 'tiff'; quality?: number }) => req<{ path: string }>('POST', `/api/shots/${id}/grade/export`, b),
  /** Desktop app: write the edit to a path from the native Save dialog. */
  saveGradeAs: (id: number, b: { format: 'jpeg' | 'tiff'; quality?: number; file: string }) => req<{ path: string }>('POST', `/api/shots/${id}/grade/save-as`, b),
  /** Browsers and phones: the full-size edit as a download. */
  gradeDownloadUrl: (id: number, format: 'jpeg' | 'tiff') => withKey(`${base}/api/shots/${id}/grade/download?format=${format}`),
  edited: () => req<number[]>('GET', '/api/grade/edited'),
  aiSuggest: (id: number, b: { model?: string }) => req<{ chips: { label: string; ask: string }[]; model: string }>('POST', `/api/shots/${id}/grade/ai-suggest`, b),
  aiLooks: (id: number, b: { model?: string; theme?: string }) => req<{ looks: { name: string; description: string; recipe: Recipe }[]; model: string }>('POST', `/api/shots/${id}/grade/ai-looks`, b),
  aiRefine: (id: number, b: { model?: string; note: string; look?: string; history?: string[]; pins?: { x: number; y: number; note: string }[] }) => req<GradeState>('POST', `/api/shots/${id}/grade/ai-refine`, b),
  aiEdit: (id: number, b: { model?: string; note?: string; look?: string; passes?: number; pins?: { x: number; y: number; note: string }[] }) => req<GradeState & { passes: number }>('POST', `/api/shots/${id}/grade/ai-edit`, b),
  applyGrade: (from: number, ids: number[], mode: 'match' | 'look') => req<GradeJob>('POST', '/api/grade/apply', { from, ids, mode }),
  exportBatch: (ids: number[], format: 'jpeg' | 'tiff') => req<GradeJob>('POST', '/api/grade/export-batch', { ids, format }),
  gradeJob: (jid: number) => req<GradeJob>('GET', `/api/grade/jobs/${jid}`),
  video: (id: number) => req<VideoState>('GET', `/api/shots/${id}/video`),
  versions: (id: number) => req<Version[]>('GET', `/api/shots/${id}/versions`),
  versionCounts: () => req<Record<number, number>>('GET', '/api/grade/version-counts'),
  addVersion: (id: number, name: string, from: 'current' | 'blank') => req<{ versions: Version[]; state: GradeState }>('POST', `/api/shots/${id}/versions`, { name, from }),
  switchVersion: (id: number, vid: number) => req<{ versions: Version[]; state: GradeState }>('POST', `/api/shots/${id}/versions/${vid}/switch`),
  renameVersion: (id: number, vid: number, name: string) => req<Version[]>('PUT', `/api/shots/${id}/versions/${vid}`, { name }),
  deleteVersion: (id: number, vid: number) => req<{ versions: Version[]; state: GradeState }>('DELETE', `/api/shots/${id}/versions/${vid}`),
  exportVersions: (id: number, b: { format: 'jpeg' | 'tiff'; quality?: number }) => req<GradeJob>('POST', `/api/shots/${id}/versions/export`, b),
  setVideo: (id: number, b: { t?: number; keys?: number[] }) => req<VideoState>('PUT', `/api/shots/${id}/video`, b),
  autoKeys: (id: number) => req<VideoState>('POST', `/api/shots/${id}/video/keys/auto`),
  exportVideo: (id: number) => req<GradeJob>('POST', `/api/shots/${id}/video/export`),
  saveCube: (b: { recipe: Recipe; name: string; file: string }) => req<{ path: string }>('POST', '/api/grade/cube/save', b),
  async cubeText(recipe: Recipe, name: string): Promise<string> {
    const res = await fetch(withKey(`${base}/api/grade/cube`), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipe, name }) })
    if (!res.ok) throw new Error(res.statusText)
    return res.text()
  },
  cancelGradeJob: (jid: number) => req<{ ok: boolean }>('POST', `/api/grade/jobs/${jid}/cancel`),
  aiRetouch: (id: number, b: { model?: string; note?: string; look?: string; passes?: number }) => req<GradeState & { passes: number }>('POST', `/api/shots/${id}/grade/ai-retouch`, b),
  presets: () => req<Preset[]>('GET', '/api/grade/presets'),
  addPreset: (name: string, recipe: Recipe, full = false, local = false) => req<Preset>('POST', '/api/grade/presets', { name, recipe, full, local }),
  deletePreset: (pid: number) => req<{ ok: boolean }>('DELETE', `/api/grade/presets/${pid}`),
  chips: () => req<{ id: number; label: string; ask: string }[]>('GET', '/api/grade/chips'),
  addChip: (label: string, ask: string) => req<{ id: number; label: string; ask: string }>('POST', '/api/grade/chips', { label, ask }),
  deleteChip: (cid: number) => req<{ ok: boolean }>('DELETE', `/api/grade/chips/${cid}`),
  aiState: () => req<AiState>('GET', '/api/grade/ai'),
  setAiKey: (provider: 'anthropic' | 'nous', key: string) => req<AiState>('PUT', '/api/grade/ai', { provider, key }),
  async working(id: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    const res = await fetch(withKey(`${base}/api/shots/${id}/grade/working`), { signal })
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
    return res.arrayBuffer()
  },
  metadata: (id: number) => req<ShotMetadata>('GET', `/api/shots/${id}/metadata`),
  exportJpeg: (id: number, o: ExportOptions) => req<{ path: string }>('POST', `/api/shots/${id}/export`, o),
  shareLink: (id: number) => req<{ url: string | null; reason?: string; via?: string }>('GET', `/api/shots/${id}/link`),

  // Browse a destination (read-only). The listing may come from cache first; `browse:updated` says a fresh one is ready.
  browse: (destId: string, path: string, diff = false) => req<BrowseResult>('GET', `/api/destinations/${destId}/browse?path=${encodeURIComponent(path)}${diff ? '&diff=1' : ''}`),
  remoteSessions: () => req<RemoteSessions>('GET', '/api/remote/sessions'),
  remoteThumbUrl: (destId: string, e: { path: string; size: number; mtime: number }) => withKey(`${base}/api/destinations/${destId}/thumb?path=${encodeURIComponent(e.path)}&size=${e.size}&mtime=${e.mtime}`),
  remoteFileUrl: (destId: string, path: string, download = false) => withKey(`${base}/api/destinations/${destId}/file?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`),
  // Import / copy / send / adopt (b2). Import and copy return a job; progress arrives as `transfer:progress`.
  transfers: () => req<TransferJob[]>('GET', '/api/transfers'),
  cancelTransfer: (id: number) => req<void>('DELETE', `/api/transfers/${id}`),
  importFrom: (destId: string, b: { paths: string[]; recursive?: boolean; session?: string }) => req<TransferJob>('POST', `/api/destinations/${destId}/import`, b),
  copyFrom: (destId: string, b: { paths: string[]; toDestId: string; toPath: string }) => req<TransferJob>('POST', `/api/destinations/${destId}/copy`, b),
  sendSession: (destId: string, b: { session: string; onlyMissing?: boolean; resendDiffers?: boolean }) => req<{ queued: number }>('POST', `/api/destinations/${destId}/send`, b),
  /** Deletes files or folders on the destination (its trash where it has one). PC only; this PC's library is not touched. */
  deleteFrom: (destId: string, b: { paths: string[] }) => req<{ deleted: number }>('POST', `/api/destinations/${destId}/delete`, b),
  adoptFolder: (destId: string, b: { path: string; name: string; client?: string }) => req<SessionMeta>('POST', `/api/destinations/${destId}/adopt`, b),
  onTransfer(fn: (j: TransferJob) => void): () => void {
    return subscribe('transfer:progress', (data) => {
      const { type: _t, ...job } = JSON.parse(data) as Extract<ServerEvent, { type: 'transfer:progress' }>
      fn(job)
    })
  },
  /** Calls back when a live listing of `destId` changed. Returns an unsubscribe. */
  onBrowseUpdated(fn: (destId: string, path: string) => void): () => void {
    return subscribe('browse:updated', (data) => {
      const e = JSON.parse(data) as Extract<ServerEvent, { type: 'browse:updated' }>
      fn(e.destId, e.path)
    })
  },

  // Images are served `immutable` and ids restart at 1 per library, so the URL carries a version.
  // File count changes when a better source (JPEG after RAW) re-renders the preview.
  liveUrl: () => withKey(`${base}/api/live`),
  thumbUrl: (s: Shot) => withKey(`${base}/api/shots/${s.id}/thumb?v=${ver(s)}`),
  previewUrl: (s: Shot) => withKey(`${base}/api/shots/${s.id}/preview?v=${ver(s)}`),
  proxyUrl: (s: Shot) => withKey(`${base}/api/shots/${s.id}/proxy?v=${ver(s)}`),
  downloadUrl: (s: Shot, fileId: number) => withKey(`${base}/api/shots/${s.id}/original?v=${ver(s)}&file=${fileId}&dl=1`),
  fullUrl: (s: Shot, src: ShotSource['key'], tag = ''): string => withKey(`${base}/api/shots/${s.id}/full?src=${src}&v=${ver(s)}${tag}`),
  originalUrl: (s: Shot, fileId?: number) =>
    withKey(`${base}/api/shots/${s.id}/original?v=${ver(s)}${fileId ? `&file=${fileId}` : ''}`),

  events(onEvent: (e: ServerEvent) => void, onError: () => void): () => void {
    const types: ServerEvent['type'][] = ['shot:added', 'shot:updated', 'shot:removed', 'status', 'ingest:error']
    const offs = types.map((t) => subscribe(t, (data) => onEvent(JSON.parse(data))))
    errorSubs.add(onError)
    return () => {
      offs.forEach((off) => off())
      errorSubs.delete(onError)
      closeIfIdle()
    }
  }
}

// ---- one shared /api/events stream ----
// Browsers allow 6 connections per server over HTTP/1.1, and an event stream holds one for as long as it's open. A stream
// per feature (library, transfers, sessions, browse...) used them all up once destinations were set, and every other
// request (previews, Edit's working image) then waited forever. All subscribers now share one stream.
type Handler = (data: string) => void
const handlers = new Map<string, Set<Handler>>()
const errorSubs = new Set<() => void>()
/** The server sends `status` when a stream opens; replay it to subscribers that join an already-open stream. */
const lastData = new Map<string, string>()
const REPLAY = new Set(['status'])
let stream: EventSource | null = null

function listen(es: EventSource, type: string): void {
  es.addEventListener(type, (m) => {
    const data = (m as MessageEvent).data as string
    if (REPLAY.has(type)) lastData.set(type, data)
    for (const fn of handlers.get(type) ?? []) fn(data)
  })
}

function subscribe(type: string, fn: Handler): () => void {
  // A closed stream (server refused it, e.g. a new PIN) is replaced rather than reused.
  if (stream && stream.readyState === EventSource.CLOSED) stream = null
  if (!stream) {
    stream = new EventSource(withKey(`${base}/api/events`))
    stream.onerror = () => errorSubs.forEach((f) => f())
    lastData.clear()
    for (const t of handlers.keys()) listen(stream, t)
  }
  let set = handlers.get(type)
  if (!set) {
    handlers.set(type, (set = new Set()))
    listen(stream, type)
  }
  set.add(fn)
  const replay = lastData.get(type)
  if (replay !== undefined) queueMicrotask(() => set.has(fn) && fn(replay))
  return () => {
    set.delete(fn)
    closeIfIdle()
  }
}

function closeIfIdle(): void {
  if (!stream || errorSubs.size || [...handlers.values()].some((s) => s.size)) return
  stream.close()
  stream = null
}

/** Spread on a thumbnail <img>: in the desktop app, dragging it hands the photo to the OS (Explorer, mail, Lightroom...). */
export const dragProps = (id: number): { draggable: boolean; onDragStart?: (e: import("react").DragEvent) => void } =>
  desktop ? { draggable: true, onDragStart: (e) => { e.preventDefault(); desktop.dragShot(id) } } : { draggable: false }
