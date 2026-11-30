import { app, BrowserWindow, shell, Menu, dialog, ipcMain, clipboard, ClipboardItem, nativeImage } from 'electron'
import { existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { Core } from './core'
import { startApi } from './api/server'
import { BlinkDetector } from './blink/detector'
import { findEditors } from './editors'
import { primaryFile, resolveImage } from './core/sources'

let core: Core | null = null
let api: { stop: () => Promise<void> } | null = null
let win: BrowserWindow | null = null
let blink: BlinkDetector | null = null

function createWindow(apiBase: string): void {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0c0c0e',
    title: 'ShotDrop',
    // Packaged builds take the taskbar icon from the exe (build/icon.ico); dev runs electron.exe, so point it there.
    icon: app.isPackaged ? undefined : join(app.getAppPath(), 'build/icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: [`--shotdrop-api=${apiBase}`],
      sandbox: false
    }
  })
  // The hidden face-scan window is a window too: without this, window-all-closed never fires and the app lingers.
  win.on('closed', () => blink?.close())
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

// Native helpers the browser can't do (folder picker, reveal in Explorer). Remote browsers simply don't get these.
ipcMain.handle('pick-folder', async () => {
  const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
  return r.canceled ? null : r.filePaths[0]
})
// Edit mode "Save as…": the native Save dialog; the renderer then asks the API to write the edit there.
ipcMain.handle('save-as', async (_e, defaultName: string) => {
  const tiff = /\.tiff?$/i.test(defaultName), cube = /\.cube$/i.test(defaultName)
  const r = await dialog.showSaveDialog({
    defaultPath: join(app.getPath('pictures'), defaultName),
    filters: cube ? [{ name: 'LUT (.cube)', extensions: ['cube'] }] : tiff ? [{ name: 'TIFF image (16-bit)', extensions: ['tif', 'tiff'] }] : [{ name: 'JPEG image', extensions: ['jpg', 'jpeg'] }]
  })
  return r.canceled || !r.filePath ? null : r.filePath
})
ipcMain.handle('reveal', (_e, path: string) => shell.showItemInFolder(path))
ipcMain.handle('open-path', (_e, path: string) => shell.openPath(path))

// Shot-level desktop actions. The renderer only knows shot ids; paths stay in the main process.
ipcMain.handle('editors', () => findEditors().map(({ id, name }) => ({ id, name })))

ipcMain.handle('shot-action', async (_e, id: number, action: 'reveal' | 'open' | 'openWith' | 'copyImage', arg?: string) => {
  const file = core && primaryFile(core, id)
  if (!core || !file) throw new Error('Shot not found')
  if (action === 'reveal') shell.showItemInFolder(file.path)
  else if (action === 'open') return (await shell.openPath(file.path)) || null
  else if (action === 'openWith') {
    const editor = findEditors().find((x) => x.id === arg)
    // No known editor: Windows' own "Open with" chooser.
    const [cmd, args] = editor ? [editor.exe, [file.path]] : ['rundll32.exe', ['shell32.dll,OpenAs_RunDLL', file.path]]
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref()
  } else {
    const key = arg === 'jpeg' || arg === 'embedded' || arg === 'raw' ? arg : null
    const full = key ? await resolveImage(core, id, key, false) : null
    const img = nativeImage.createFromPath(full?.path ?? core.previews.previewPath(id))
    if (img.isEmpty()) throw new Error('No image to copy yet')
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(img.toPNG())], { type: 'image/png' }) })])
  }
  return null
})

// Drag a thumbnail into Explorer, mail, Lightroom… The camera JPEG if there is one, else the 2560px preview under the shot's name.
ipcMain.on('drag-shot', (e, id: number) => {
  if (!core) return
  const shot = core.lib.get(id)
  const jpeg = core.lib.files(id).find((f) => f.kind === 'jpeg')
  let file = jpeg?.path
  if (!file && shot) {
    const dir = join(core.previews.previewDir, '..', 'drag')
    mkdirSync(dir, { recursive: true })
    file = join(dir, `${shot.name}.jpg`)
    copyFileSync(core.previews.previewPath(id), file)
  }
  if (file) e.sender.startDrag({ file, icon: nativeImage.createFromPath(core.previews.thumbPath(id)).resize({ width: 96 }) })
})

// Portable mode: a `data` folder beside the exe holds settings, DB and cache instead of %APPDATA%.
// Photos still default to Pictures\ShotDrop (the user can pick any folder); a portable app shouldn't bury them next to the exe.
// The portable .exe unpacks to %TEMP%, so look beside the launched file, not the unpacked one.
const exeDir = process.env.PORTABLE_EXECUTABLE_DIR ?? dirname(process.execPath)
const portableDir = app.isPackaged && existsSync(join(exeDir, 'data')) ? join(exeDir, 'data') : null
// Dev runs (npm run dev) use the same data as the installed app: settings, library, destinations and sync, so what you
// test is what you use. They share its single-instance lock too, so the two never open the same library at once.
// SHOTDROP_DEV_HOME gives a dev copy its own throwaway data instead (and API/FTP ports, set in its settings.json),
// e.g. for setup / empty-library testing or a second copy beside the first. SHOTDROP_SYNC_PAUSED=1 holds all sync.
const devHome = process.env.ELECTRON_RENDERER_URL && process.env.SHOTDROP_DEV_HOME ? process.env.SHOTDROP_DEV_HOME : null
// Must precede the single-instance lock.
if (devHome) app.setPath('userData', join(devHome, 'electron'))
else if (portableDir) app.setPath('userData', join(portableDir, 'app'))

if (!app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

// Log stray async failures instead of dying silently (or with Electron's error dialog).
process.on('uncaughtException', (e) => console.error('[main] uncaughtException', e))
process.on('unhandledRejection', (e) => console.error('[main] unhandledRejection', e))

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  const dataDir = devHome ? join(devHome, 'app') : app.getPath('userData')
  blink = new BlinkDetector(join(dataDir, 'blink'))
  core = new Core({
    dataDir,
    picturesDir: devHome ?? app.getPath('pictures'),
    version: app.getVersion(),
    trash: (p) => shell.trashItem(p),
    detectFaces: (p) => blink!.detect(p)
  })
  await core.start()
  api = await startApi(core, {
    rendererDir: join(__dirname, '../renderer'),
    pickFolder: async () => {
      if (win) {
        if (win.isMinimized()) win.restore()
        win.focus()
      }
      const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
      return r.canceled ? null : r.filePaths[0]
    }
  })
  createWindow(`http://127.0.0.1:${core.settings.api.port}`)
  if (core.settings.tunnel.autoStart) void core.startTunnel().catch((e) => console.error('[tunnel]', e))
})

let quitting = false
app.on('before-quit', (e) => {
  if (quitting || !core) return
  e.preventDefault()
  quitting = true
  void (async () => {
    await api?.stop().catch(() => undefined)
    await core?.stop().catch(() => undefined)
    app.quit()
  })()
})

app.on('window-all-closed', () => app.quit())
