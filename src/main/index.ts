import { app, shell, BrowserWindow, ipcMain, screen, dialog, protocol, powerSaveBlocker } from 'electron'
import { initAutoUpdate } from './autoUpdate'
import { fillDisplay, forgetDisplay, restoreAllDisplaysSync, restoreDisplay } from './displayMode'
import { relayBase, startServiceFeed, stopServiceFeed } from './serviceFeed'
import { rendererBase, startRendererServer, stopRendererServer } from './rendererServer'
import { basename, join } from 'path'
import { readFile, writeFile, readdir, unlink, mkdir, stat } from 'fs/promises'
import { readFileSync, createReadStream } from 'fs'
import { Readable } from 'stream'
import { pathToFileURL } from 'url'
import { is } from '@electron-toolkit/utils'
import { IPC } from '../shared/ipc'
import {
  DEFAULT_LIVE,
  type Background,
  type LiveState,
  type DisplayInfo,
  type ScreenInfo,
  type ScreenRole,
  type Service,
  type ServiceMeta,
  type ServiceExport,
  type Song,
  type SongMeta,
  type PsalmVerse,
  type PsalmEnglish,
  type PsalmsResult,
  type PsalmsError,
  type RemotePublishResult,
  type RemoteService,
  type RemoteServiceResult
} from '../shared/types'
import { importPptxFiles } from './pptx'
import { exportSessionToPptx, exportUrlFrom, preloadPathFrom } from './pptxExport'
// Only the import path unzips now — the JSON export writes a plain file, and the
// PowerPoint export builds its own container in pptxWrite.
import { unzipSync, strFromU8 } from 'fflate'
import { cachedFetchJson } from './httpCache'
import { cacheProgress, initBgLibrary, listLibrary, localMap, localize, prioritize } from './bgLibrary'
import { stillBackgrounds, withScreenBackground } from '../shared/motion'
import { esvKeyStatus, esvSetKey, esvPassage } from './esv'
import type { PptxExportRequest } from '../shared/types'
import {
  initBroadcast,
  publishBroadcast,
  getBroadcastConfig,
  setBroadcastConfig,
  getBroadcastStatus,
  initControlListener
} from './broadcast'
import type { BroadcastConfig } from '../shared/types'

// ---- app state -------------------------------------------------------------
type OutputWindow = BrowserWindow & { _displayId?: number; _windowed?: boolean; _kind?: 'audience' | 'stage' }
let controlWindow: BrowserWindow | null = null
/** one output window per display id */
const outputs = new Map<number, OutputWindow>()
let liveState: LiveState = structuredClone(DEFAULT_LIVE)

const MEDIA_SCHEME = 'lumen-media'

// ---- the motion screen -------------------------------------------------------
/**
 * Only one projection screen plays a motion background — the one the operator
 * picks in Screens; every other output shows the still. One video decoding is
 * what a church laptop can keep smooth, and a side screen or the stage monitor
 * gains nothing from moving. Remembered across launches by display id.
 */
/** null = not chosen (the first audience screen); MOTION_OFF = no screen plays motion */
let motionChoice: number | null = null
const MOTION_OFF = -1
/**
 * A screen's own background, by display id — a side screen that keeps the
 * church logo, say, whatever the main screen is showing. Audience screens only;
 * a screen without one shows the service's background.
 */
const screenBackgrounds = new Map<number, Background>()
const prefsFile = (): string => join(app.getPath('userData'), 'outputs.json')
async function loadMotionChoice(): Promise<void> {
  try {
    const j = JSON.parse(await readFile(prefsFile(), 'utf8')) as {
      motionDisplayId?: unknown
      screenBackgrounds?: Record<string, unknown>
    }
    motionChoice = typeof j.motionDisplayId === 'number' ? j.motionDisplayId : null
    screenBackgrounds.clear()
    for (const [id, bg] of Object.entries(j.screenBackgrounds ?? {})) {
      const b = bg as Partial<Background> | null
      if (b && typeof b.type === 'string' && typeof b.value === 'string') screenBackgrounds.set(Number(id), b as Background)
    }
  } catch {
    motionChoice = null
  }
}
/** Both choices go in the one file, so saving one must not drop the other. */
async function saveOutputPrefs(): Promise<void> {
  const prefs = { motionDisplayId: motionChoice, screenBackgrounds: Object.fromEntries(screenBackgrounds) }
  await writeFile(prefsFile(), JSON.stringify(prefs), 'utf8').catch(() => {})
}
/** The display playing motion: the one chosen, while it is an open audience
 *  screen; otherwise the first audience screen (the one that also has sound). */
function motionDisplayId(): number | null {
  if (motionChoice === MOTION_OFF) return null
  const chosen = motionChoice !== null ? outputs.get(motionChoice) : undefined
  if (chosen && !chosen.isDestroyed() && chosen._kind === 'audience') return motionChoice
  for (const [id, w] of outputs) if (!w.isDestroyed() && w._kind === 'audience') return id
  return null
}
/** What one output window is sent: library files swapped for this computer's
 *  copies, and motion kept only on the motion screen. */
function stateFor(displayId: number | undefined): LiveState {
  const own = displayId !== undefined ? screenBackgrounds.get(displayId) : undefined
  const win = displayId !== undefined ? outputs.get(displayId) : undefined
  const mine = own && win?._kind === 'audience' ? withScreenBackground(liveState, own) : liveState
  const local = localize(mine)
  return displayId !== undefined && displayId === motionDisplayId() ? local : stillBackgrounds(local)
}

// Register the media scheme as privileged BEFORE app ready so image/video
// elements can load local files without relaxing webSecurity.
protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true }
  }
])

/** Build a privileged url the renderer can load directly from an absolute path. */
function mediaUrl(absPath: string): string {
  return `${MEDIA_SCHEME}://local/${encodeURIComponent(absPath)}`
}

const MEDIA_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  flac: 'audio/flac'
}
function mediaMime(p: string): string {
  const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase()
  return MEDIA_MIME[ext] ?? 'application/octet-stream'
}

/**
 * Where a window loads its page from.
 *
 * The OUTPUT page is served over loopback http so it has a real web origin —
 * without one an embedded YouTube player refuses to start (error 153). The
 * CONTROL page stays on file:// deliberately: localStorage is keyed by origin,
 * the control side keeps the working session, the theme and the panel state
 * there, and the server's port is chosen fresh each launch. Moving it would
 * throw that away every time the app started.
 *
 * Only the live audience screen runs a real player anyway — previews and
 * thumbnails show the poster still — so the origin is needed exactly where it
 * is now given, and nowhere else.
 */
function rendererUrl(page: 'index' | 'output'): string {
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    return `${process.env['ELECTRON_RENDERER_URL']}/${page}.html`
  }
  const base = page === 'output' ? rendererBase() : ''
  // No base means the listen failed: fall back rather than not opening at all.
  if (base) return `${base}/${page}.html`
  return pathToFileURL(join(__dirname, `../renderer/${page}.html`)).toString()
}

// ---- windows ---------------------------------------------------------------
function createControlWindow(): void {
  controlWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    title: 'Cantica',
    backgroundColor: '#0b0e17',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  controlWindow.on('ready-to-show', () => controlWindow?.show())
  controlWindow.on('closed', () => {
    controlWindow = null
    closeAllOutputs()
  })
  controlWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  controlWindow.loadURL(rendererUrl('index'))
}

/** Find a display by id, else the primary. */
function displayById(id: number): Electron.Display {
  return screen.getAllDisplays().find((d) => d.id === id) ?? screen.getPrimaryDisplay()
}

/** The display the operator's control window currently sits on. */
function controlDisplayId(): number | null {
  if (!controlWindow) return null
  const b = controlWindow.getBounds()
  const d = screen.getDisplayNearestPoint({
    x: Math.round(b.x + b.width / 2),
    y: Math.round(b.y + b.height / 2)
  })
  return d.id
}

/** A 16:9 window tucked into the corner of a display's work area. */
function windowedBounds(display: Electron.Display): Electron.Rectangle {
  const wa = display.workArea
  const width = Math.max(480, Math.min(960, Math.round(wa.width * 0.5)))
  const height = Math.round((width * 9) / 16)
  return {
    x: wa.x + wa.width - width - 40,
    y: wa.y + wa.height - height - 40,
    width,
    height
  }
}

// Keys an output window forwards to the operator so navigation works even
// when an output window happens to hold focus.
const FORWARD_KEYS = new Set([
  'ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown',
  'PageDown', 'PageUp', ' ', 'b', 'B', 'c', 'C', 'l', 'L'
])

function outputUrl(kind: 'audience' | 'stage'): string {
  return `${rendererUrl('output')}?layout=${kind}`
}

function buildOutputWindow(
  display: Electron.Display,
  windowed: boolean,
  kind: 'audience' | 'stage'
): OutputWindow {
  const common: Electron.BrowserWindowConstructorOptions = {
    backgroundColor: '#000000',
    show: false,
    title: kind === 'stage' ? 'Cantica Stage' : 'Cantica Output',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      backgroundThrottling: false,
      // An output window is opened by the operator, not visited by a stranger:
      // Chromium's default would refuse to start an unmuted clip because nobody
      // clicked inside this particular window.
      autoplayPolicy: 'no-user-gesture-required'
    }
  }

  const win = new BrowserWindow(
    windowed
      ? {
          ...common,
          ...windowedBounds(display),
          frame: true,
          resizable: true,
          fullscreenable: true,
          minWidth: 320,
          minHeight: 180
        }
      : {
          ...common,
          x: display.bounds.x,
          y: display.bounds.y,
          width: display.bounds.width,
          height: display.bounds.height,
          frame: false,
          fullscreen: true
        }
  ) as OutputWindow

  if (windowed) win.setAspectRatio(16 / 9)
  win._displayId = display.id
  win._windowed = windowed
  win._kind = kind

  // Recovery + forwarding so the operator is never trapped behind an output.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'Escape') {
      if (win.isFullScreen()) win.setFullScreen(false)
      else closeScreen(display.id)
      event.preventDefault()
    } else if (input.key === 'f' || input.key === 'F') {
      win.setFullScreen(!win.isFullScreen())
      event.preventDefault()
    } else if (FORWARD_KEYS.has(input.key)) {
      controlWindow?.webContents.send(IPC.outputKey, input.key)
      event.preventDefault()
    }
  })

  win.on('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (outputs.get(display.id) === win) {
      outputs.delete(display.id)
      void restoreDisplay(display.id)
    }
    broadcastScreens()
  })

  win.loadURL(outputUrl(kind))
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return
    win.webContents.send(IPC.liveState, stateFor(display.id))
    syncAudioOwner()
  })

  return win
}

function closeScreen(displayId: number): void {
  const win = outputs.get(displayId)
  if (win) {
    outputs.delete(displayId)
    win.removeAllListeners('closed')
    win.destroy()
  }
  void restoreDisplay(displayId)
  broadcastScreens()
}

function closeAllOutputs(): void {
  for (const [displayId, win] of outputs) {
    win.removeAllListeners('closed')
    win.destroy()
    void restoreDisplay(displayId)
  }
  outputs.clear()
  syncSleepBlock()
}

/**
 * While Lumen is presenting — any output screen (projector or stage monitor) is
 * open — neither the display nor the computer may go to sleep. An idle timer
 * firing mid-sermon blanks the projector, and on a laptop it suspends the whole
 * service: the relay drops, the phones lose the screen. 'prevent-display-sleep'
 * holds the system awake too (macOS PreventUserIdleDisplaySleep, Windows
 * ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED). Released as soon as the last
 * output closes, so an idle Lumen left open still lets the machine rest.
 */
let sleepBlock: number | null = null
function syncSleepBlock(): void {
  const presenting = [...outputs.values()].some((w) => !w.isDestroyed())
  if (presenting && sleepBlock === null) {
    sleepBlock = powerSaveBlocker.start('prevent-display-sleep')
  } else if (!presenting && sleepBlock !== null) {
    if (powerSaveBlocker.isStarted(sleepBlock)) powerSaveBlocker.stop(sleepBlock)
    sleepBlock = null
  }
}

/**
 * Before an output opens on a projector, run the projector at its own shape
 * (see displayMode.ts): a 16:10 or 4:3 panel fed a 16:9 signal boxes Lumen in
 * with black above and below. Only for an external display that is not the
 * operator's own screen, and only once the screen has settled, so the window
 * that follows is built at the new size.
 */
async function fillProjector(displayId: number): Promise<void> {
  const display = screen.getAllDisplays().find((d) => d.id === displayId)
  if (!display || display.internal || displayId === controlDisplayId()) return
  const settled = new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      screen.removeListener('display-metrics-changed', onChange)
      // macOS sends the change in pieces; give the last of them a moment.
      setTimeout(resolve, 400)
    }
    const onChange = (_e: unknown, d: Electron.Display): void => {
      if (d.id === displayId) done()
    }
    const timer = setTimeout(done, 3000)
    screen.on('display-metrics-changed', onChange)
  })
  if (await fillDisplay(displayId)) await settled
}

/** Assign an output role to a display (opening / replacing / closing its window). */
function setScreen(displayId: number, role: ScreenRole): ScreenInfo[] {
  if (role === 'off') {
    closeScreen(displayId)
    return screensStatus()
  }
  const display = displayById(displayId)
  const windowed = displayId === controlDisplayId()
  const existing = outputs.get(displayId)
  if (existing && existing._kind === role && existing._windowed === windowed) {
    existing.show()
    existing.focus()
  } else {
    if (existing) {
      outputs.delete(displayId)
      existing.removeAllListeners('closed')
      existing.destroy()
    }
    outputs.set(displayId, buildOutputWindow(display, windowed, role))
  }
  broadcastScreens()
  return screensStatus()
}

/** Close outputs whose display is no longer connected. */
function pruneOutputs(): void {
  const ids = new Set(screen.getAllDisplays().map((d) => d.id))
  for (const displayId of [...outputs.keys()]) {
    if (!ids.has(displayId)) closeScreen(displayId)
  }
}

function screensStatus(): ScreenInfo[] {
  const out: ScreenInfo[] = []
  for (const [displayId, win] of outputs) {
    out.push({
      displayId,
      role: (win._kind ?? 'audience') as ScreenRole,
      windowed: !!win._windowed,
      motion: displayId === motionDisplayId(),
      background: screenBackgrounds.get(displayId)
    })
  }
  return out
}

function broadcastScreens(): void {
  // Every open and close of an output comes through here.
  syncSleepBlock()
  controlWindow?.webContents.send(IPC.screensChanged, screensStatus())
  syncAudioOwner()
  // Opening or closing a screen can move the motion to another one.
  broadcastLive()
}

/**
 * Exactly one window may play sound: the first audience output.
 *
 * Every surface renders the same <video>, so without this a second audience
 * screen — or the stage monitor, which is a confidence display for the platform
 * — would play the clip a fraction of a second behind the first and echo. The
 * control window is never a candidate: its preview must stay silent.
 */
function syncAudioOwner(): void {
  const owner = [...outputs.values()].find((w) => !w.isDestroyed() && w._kind === 'audience')
  for (const win of outputs.values()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.audioOwner, win === owner)
  }
}

function broadcastLive(): void {
  // The projector plays this computer's cached copy of a library background;
  // the relay (publishBroadcast) keeps the cloud URL, the only one phones reach.
  for (const [id, win] of outputs) {
    if (!win.isDestroyed()) win.webContents.send(IPC.liveState, stateFor(id))
  }
}

function listDisplays(): DisplayInfo[] {
  const primaryId = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    label: d.label || `Display ${i + 1} (${d.size.width}×${d.size.height})`,
    bounds: d.bounds,
    primary: d.id === primaryId,
    internal: (d as Electron.Display & { internal?: boolean }).internal ?? false
  }))
}

// ---- IPC -------------------------------------------------------------------
function registerIpc(): void {
  ipcMain.handle(IPC.displaysList, () => listDisplays())
  ipcMain.handle(IPC.screensStatus, () => screensStatus())
  ipcMain.handle(IPC.screenSet, async (_e, displayId: number, role: ScreenRole) => {
    if (role !== 'off') await fillProjector(displayId)
    return setScreen(displayId, role)
  })
  ipcMain.handle(IPC.screenMotion, async (_e, displayId: number) => {
    motionChoice = Number(displayId)
    await saveOutputPrefs()
    broadcastScreens()
    return screensStatus()
  })
  // null puts the screen back on the service's background.
  ipcMain.handle(IPC.screenBackground, async (_e, displayId: number, bg: Background | null) => {
    if (bg && typeof bg.type === 'string' && typeof bg.value === 'string') screenBackgrounds.set(Number(displayId), bg)
    else screenBackgrounds.delete(Number(displayId))
    await saveOutputPrefs()
    broadcastScreens()
    return screensStatus()
  })

  // The clip that just finished is on the output screen; the schedule it belongs
  // to lives in the control window, so the end of it has to travel back.
  ipcMain.on(IPC.mediaEnded, () => controlWindow?.webContents.send(IPC.mediaEnded))

  // The clip plays on the audience screen; the transport that drives it is in
  // the operator's window, so both directions cross the process boundary.
  ipcMain.on(IPC.mediaControl, (_e, cmd: unknown) => {
    for (const win of outputs.values()) if (!win.isDestroyed()) win.webContents.send(IPC.mediaControl, cmd)
  })
  ipcMain.on(IPC.mediaState, (_e, st: unknown) => controlWindow?.webContents.send(IPC.mediaState, st))

  // ---- shared background library ----
  ipcMain.handle(IPC.bgList, () => listLibrary().catch(() => null))
  ipcMain.handle(IPC.bgLocalMap, () => localMap())
  ipcMain.handle(IPC.bgCacheStatus, () => cacheProgress())

  ipcMain.handle(IPC.liveGet, () => liveState)
  ipcMain.handle(IPC.liveSet, (_e, patch: Partial<LiveState>) => {
    liveState = { ...liveState, ...patch }
    prioritize(liveState) // a library video just put up goes to the front of the cache queue
    broadcastLive()
    publishBroadcast(liveState)
    return liveState
  })

  ipcMain.handle(IPC.broadcastGet, () => getBroadcastConfig())
  ipcMain.handle(IPC.broadcastStatusGet, () => getBroadcastStatus())
  ipcMain.handle(IPC.broadcastSet, (_e, patch: Partial<BroadcastConfig>) => setBroadcastConfig(patch))

  ipcMain.handle(IPC.pickMedia, async () => {
    const res = await dialog.showOpenDialog(controlWindow!, {
      title: 'Add media',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Media',
          extensions: [
            'jpg', 'jpeg', 'png', 'gif', 'webp',
            'mp4', 'webm', 'mov', 'm4v',
            'mp3', 'm4a', 'wav', 'aac', 'ogg', 'flac'
          ]
        }
      ]
    })
    if (res.canceled) return []
    return res.filePaths.map((p) => ({
      path: p,
      name: p.split(/[\\/]/).pop() ?? p,
      url: mediaUrl(p),
      isVideo: /\.(mp4|webm|mov|m4v)$/i.test(p),
      isAudio: /\.(mp3|m4a|wav|aac|ogg|flac)$/i.test(p)
    }))
  })

  ipcMain.handle(IPC.pickPptx, async () => {
    const res = await dialog.showOpenDialog(controlWindow!, {
      title: 'Import PowerPoint',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PowerPoint', extensions: ['pptx'] }]
    })
    if (res.canceled) return []
    const cacheDir = join(app.getPath('userData'), 'pptx-cache')
    return importPptxFiles(res.filePaths, cacheDir, mediaUrl)
  })

  // Pick PDF(s) and hand their bytes to the renderer, which rasterizes each page
  // (a canvas lives there, not in this Node process). Rendered pages come back
  // through savePdfPage below. Reads sync so a large PDF can't leave the dialog
  // half-open while the picker awaits.
  ipcMain.handle(IPC.pickPdf, async () => {
    const res = await dialog.showOpenDialog(controlWindow!, {
      title: 'Import PDF',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (res.canceled) return []
    return res.filePaths.map((p) => ({ name: basename(p), data: new Uint8Array(readFileSync(p)) }))
  })

  // Persist one rasterized PDF page. The renderer sends the page's PNG bytes; we
  // write it into the pdf-cache beside the PowerPoint images and hand back a
  // lumen-media:// url, so a saved service references the page by path (small
  // JSON) exactly as an imported .pptx slide does. `key` is sanitized — it lands
  // in a file name — and the page index is clamped to a positive integer.
  ipcMain.handle(IPC.savePdfPage, async (_e, key: string, index: number, bytes: Uint8Array) => {
    const cacheDir = join(app.getPath('userData'), 'pdf-cache')
    await mkdir(cacheDir, { recursive: true })
    const safe = String(key).replace(/[^a-z0-9-_]+/gi, '_').slice(0, 80) || 'pdf'
    const n = Math.max(1, Math.floor(Number(index)) || 1)
    const outPath = join(cacheDir, `${safe}-${n}.png`)
    await writeFile(outPath, Buffer.from(bytes))
    return mediaUrl(outPath)
  })

  // Export the whole session to a .pptx (one image slide per slide, captured from
  // the live Stage). LUMEN_EXPORT_TEST=<path> skips the save dialog (test hook).
  ipcMain.handle(IPC.pptxExport, async (_e, req: PptxExportRequest) => {
    if (!req?.items?.length) return { ok: false, error: 'The session has no slides to export.' }
    const safeName = (req.name || 'Cantica Session').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Cantica Session'

    let filePath = process.env.LUMEN_EXPORT_TEST
    if (!filePath) {
      const res = await dialog.showSaveDialog(controlWindow!, {
        title: 'Export to PowerPoint',
        defaultPath: `${safeName}.pptx`,
        filters: [{ name: 'PowerPoint', extensions: ['pptx'] }]
      })
      if (res.canceled || !res.filePath) return { ok: false, canceled: true }
      filePath = res.filePath
    }

    try {
      const { count } = await exportSessionToPptx(req, filePath, {
        preloadPath: preloadPathFrom(__dirname),
        exportUrl: exportUrlFrom(rendererUrl('output')),
        onProgress: (done, total) =>
          controlWindow?.webContents.send(IPC.pptxExportProgress, { done, total })
      })
      return { ok: true, path: filePath, count }
    } catch (err) {
      console.error('PowerPoint export failed:', err)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // Read a bundled full Bible translation (resources/bible/<id>.json). Ids are
  // whitelisted so this can never read an arbitrary path; parsed results are
  // cached so re-selecting a translation doesn't re-read the (large) file.
  ipcMain.handle(IPC.bibleLoad, async (_e, id: string) => loadBundledTranslation(id))

  // ---- services (saved setlists) persistence ----
  // The shelf is swept when the app opens, before anything asks what is on it.
  ipcMain.handle(IPC.servicesList, async () => {
    await purgeOldServices()
    return listServices()
  })
  ipcMain.handle(IPC.serviceSave, async (_e, service: Service) => {
    if (!isSafeId(service?.id)) throw new Error('invalid service id')
    await ensureServicesDir()
    await writeFile(serviceFile(service.id), JSON.stringify(service), 'utf8')
    return listServices()
  })
  ipcMain.handle(IPC.serviceLoad, async (_e, id: string): Promise<Service | null> => {
    if (!isSafeId(id)) return null
    try {
      return JSON.parse(await readFile(serviceFile(id), 'utf8'))
    } catch {
      return null
    }
  })
  ipcMain.handle(IPC.serviceDelete, async (_e, id: string) => {
    if (isSafeId(id)) await unlink(serviceFile(id)).catch(() => {})
    return listServices()
  })

  // Export the portable JSON envelope on its own. PowerPoint is a separate
  // command (IPC.pptxExport) — the two used to be bundled into one .zip, which
  // meant asking for the deck's JSON also paid for a full slide render.
  // Importing still accepts either, so previously-exported .zip files keep working.
  ipcMain.handle(IPC.serviceExport, async (_e, env: ServiceExport) => {
    const svc = env?.service
    if (!svc?.items?.length) return { ok: false, error: 'Nothing to export — the service has no slides.' }
    const name = (svc.name || 'Cantica Service').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Cantica Service'
    const res = await dialog.showSaveDialog(controlWindow!, {
      title: 'Export service JSON',
      defaultPath: `${name}.cantica.json`,
      filters: [{ name: 'Cantica service', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return { ok: false, canceled: true }
    try {
      await writeFile(res.filePath, JSON.stringify(env, null, 2), 'utf8')
      const count = svc.items.reduce((n, it) => n + (it.slides?.length ?? 0), 0)
      return { ok: true, path: res.filePath, count }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // Import a service from a .json OR a .zip (reads the .json inside). Accepts our
  // envelope (`{service:…}`) or a bare service object (`{items:…}`) so an external
  // tool's export still loads.
  ipcMain.handle(IPC.serviceImport, async () => {
    const res = await dialog.showOpenDialog(controlWindow!, {
      title: 'Import service (JSON or ZIP)',
      properties: ['openFile'],
      filters: [{ name: 'Cantica service', extensions: ['json', 'zip'] }]
    })
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
    const filePath = res.filePaths[0]
    try {
      let text: string
      if (/\.zip$/i.test(filePath)) {
        const entries = unzipSync(new Uint8Array(await readFile(filePath)))
        const jsonName = Object.keys(entries).find((n) => /\.json$/i.test(n))
        if (!jsonName) return { ok: false, error: 'That zip has no service JSON inside it.' }
        text = strFromU8(entries[jsonName])
      } else {
        text = await readFile(filePath, 'utf8')
      }
      const raw = JSON.parse(text)
      const svc = raw?.service ?? raw
      if (!svc || !Array.isArray(svc.items)) {
        return { ok: false, error: 'That file isn’t a Cantica service (no slides found).' }
      }
      const service: Service = {
        id: '',
        name: String(svc.name || 'Imported Service'),
        items: svc.items,
        background: svc.background,
        theme: svc.theme
      }
      const obsStyle = raw?.obsStyle ?? svc?.obsStyle
      return { ok: true, service, obsStyle }
    } catch {
      return { ok: false, error: 'Could not read that file — it isn’t a valid JSON/ZIP.' }
    }
  })

  // ---- songs (library) persistence ----
  ipcMain.handle(IPC.songsList, () => listSongs())
  ipcMain.handle(IPC.songSave, async (_e, song: Song) => {
    if (!isSafeId(song?.id)) throw new Error('invalid song id')
    await mkdir(songsDir(), { recursive: true })
    await writeFile(songFile(song.id), JSON.stringify(song), 'utf8')
    return listSongs()
  })
  ipcMain.handle(IPC.songLoad, async (_e, id: string): Promise<Song | null> => {
    if (!isSafeId(id)) return null
    try {
      return JSON.parse(await readFile(songFile(id), 'utf8'))
    } catch {
      return null
    }
  })
  ipcMain.handle(IPC.songDelete, async (_e, id: string) => {
    if (isSafeId(id)) await unlink(songFile(id)).catch(() => {})
    return listSongs()
  })

  // Remote song catalog (Telugu backend). Fetched in main to avoid renderer
  // CSP/CORS, then served from the on-disk 24h cache so a browse doesn't re-hit
  // the backend. `force` (the manual Refresh) bypasses the cache.
  ipcMain.handle(IPC.songsRemote, async (_e, force?: boolean) => {
    const base = process.env.LUMEN_SONGS_API || 'https://grey-gratis-ice.onrender.com'
    return cachedFetchJson('songs', `${base}/songs`, {
      force: !!force,
      validate: (d): d is unknown[] => Array.isArray(d)
    })
  })

  // Services built in cantica-web's Service Builder and kept on the relay.
  // Fetched in main (no renderer CORS) and never cached: the whole point is to
  // notice that whoever built Sunday's service has changed it.
  ipcMain.handle(IPC.servicesRemote, async (): Promise<RemoteService[]> => {
    const base = relayBase()
    // A window around today: last week (the relay's own retention) through the
    // next three, so next Sunday is there to prepare and last Sunday to reopen.
    const day = 86_400_000
    const iso = (t: number): string => new Date(t).toISOString().slice(0, 10)
    const now = Date.now()
    try {
      const r = await fetch(`${base}/services?from=${iso(now - 7 * day)}&to=${iso(now + 21 * day)}`, {
        signal: AbortSignal.timeout(10_000)
      })
      if (!r.ok) return []
      const j = (await r.json()) as { services?: RemoteService[] }
      return Array.isArray(j.services) ? j.services : []
    } catch {
      // Offline is normal on a projection machine; an empty list reads as "none".
      return []
    }
  })

  // "Gone" and "couldn't ask" are different answers and want different words: a
  // service the church deleted is not a network problem, and calling it one
  // sends the operator to check the wifi for no reason.
  ipcMain.handle(IPC.serviceRemoteGet, async (_e, id: number): Promise<RemoteServiceResult> => {
    const base = relayBase()
    try {
      const r = await fetch(`${base}/services/${Number(id)}`, { signal: AbortSignal.timeout(15_000) })
      if (r.status === 404) return { status: 'gone' }
      if (!r.ok) return { status: 'unreachable' }
      return { status: 'ok', service: (await r.json()) as RemoteService & { serviceData: unknown } }
    } catch {
      return { status: 'unreachable' }
    }
  })

  /**
   * Put THIS session on the relay, so it appears in cantica-web alongside the
   * ones built there — the other direction of the same channel.
   *
   * The relay keys a service on (serviceDate, serviceDay) and answers 409 with
   * the row already sitting there. That is reported back rather than resolved
   * here: replacing a service someone built on the phone is a decision, and the
   * only place that can be made is in front of the person publishing. Passing
   * `id` is that decision taken — it edits that row outright.
   *
   * The deck is sent whole (up to the relay's 50mb body limit), which is why
   * this has a far longer timeout than the reads: a service carrying slide
   * images is megabytes, and on a church's uplink it is not quick.
   */
  ipcMain.handle(
    IPC.serviceRemotePut,
    async (
      _e,
      body: { serviceDay: string; serviceDate: string; serviceData: unknown; id?: number }
    ): Promise<RemotePublishResult> => {
      const base = relayBase()
      const day = String(body?.serviceDay ?? '').trim()
      const date = String(body?.serviceDate ?? '').slice(0, 10)
      if (!day) return { status: 'error', message: 'Pick which gathering this is.' }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { status: 'error', message: 'Pick a date.' }

      const editing = Number.isFinite(body?.id) && Number(body?.id) > 0
      const url = editing ? `${base}/services/${Number(body.id)}` : `${base}/services`
      try {
        const r = await fetch(url, {
          method: editing ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serviceDay: day, serviceDate: date, serviceData: body.serviceData }),
          signal: AbortSignal.timeout(60_000)
        })
        if (r.status === 409) {
          // Creating onto a taken slot hands back the row; moving an existing
          // service onto one does not, so only the first can offer to replace.
          const j = (await r.json().catch(() => null)) as { existing?: RemoteService; message?: string } | null
          if (j?.existing) return { status: 'taken', existing: j.existing }
          return { status: 'error', message: j?.message ?? 'That day and date already has a service.' }
        }
        if (r.status === 404) return { status: 'error', message: 'That service is no longer on the relay.' }
        if (!r.ok) return { status: 'error', message: (await r.text().catch(() => '')) || `Failed (HTTP ${r.status}).` }
        return { status: 'ok', service: (await r.json()) as RemoteService, created: !editing }
      } catch (e) {
        // A timeout and a dead uplink are the same thing to the operator: it
        // did not go, and it is worth trying again.
        return { status: 'unreachable', message: e instanceof Error ? e.message : undefined }
      }
    }
  )

  // Psalms (bilingual): Telugu OV (bundled) + English. The English is either the
  // bundled WEBBE (offline, public domain) or the ESV fetched on demand from the
  // Crossway API; an ESV request with no key / a failure falls back to WEBBE.
  ipcMain.handle(
    IPC.psalmsGet,
    async (_e, chapter: number, start?: number, end?: number, english?: PsalmEnglish) => {
      const ch = Math.max(1, Math.min(150, Math.floor(chapter) || 1))
      return psalmsResult(ch, start, end, english === 'esv' ? 'esv' : 'webbe')
    }
  )

  // ESV API key management (stored in userData, never returned to the renderer).
  ipcMain.handle(IPC.esvKeyStatus, () => esvKeyStatus())
  ipcMain.handle(IPC.esvKeySet, (_e, key: string) => esvSetKey(key))
}

// ---- songs storage helpers ----
function songsDir(): string {
  return join(app.getPath('userData'), 'songs')
}
function songFile(id: string): string {
  return join(songsDir(), `${id}.json`)
}
/** The song's first line in Telugu script, for the library list's subtitle. A
 *  trailing "(2)" is a sing-it-twice marker rather than part of the line. */
function firstTeluguLine(s: Song): string | undefined {
  for (const sec of s.sections ?? []) {
    const hit = sec.lines?.find((l) => /[ఀ-౿]/.test(l))
    if (hit) return hit.replace(/\s*\(\d+\)\s*$/, '').trim()
  }
  return undefined
}

async function listSongs(): Promise<SongMeta[]> {
  try {
    const files = (await readdir(songsDir())).filter((f) => f.endsWith('.json'))
    const metas = await Promise.all(
      files.map(async (f): Promise<SongMeta | null> => {
        try {
          const s: Song = JSON.parse(await readFile(join(songsDir(), f), 'utf8'))
          return {
            id: s.id,
            title: String(s.title ?? 'Untitled'),
            author: s.author,
            telugu: firstTeluguLine(s),
            savedAt: s.savedAt
          }
        } catch {
          return null
        }
      })
    )
    return metas
      .filter((m): m is SongMeta => m !== null)
      .sort((a, b) => (a.title ?? '').localeCompare(b.title ?? ''))
  } catch {
    return []
  }
}

// ---- services storage helpers ----
function servicesDir(): string {
  return join(app.getPath('userData'), 'services')
}
function serviceFile(id: string): string {
  return join(servicesDir(), `${id}.json`)
}
function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9]+$/i.test(id)
}
async function ensureServicesDir(): Promise<void> {
  await mkdir(servicesDir(), { recursive: true })
}
/**
 * The saved list is a working shelf, not an archive.
 *
 * A service is the gathering on a day and is auto-saved continuously, so
 * without this the list grows by one entry per day the app is opened and last
 * month's Sundays sit above this coming one. Anything untouched for more than a
 * day goes.
 *
 * The exception is a service built AHEAD: Sunday's order gets put together on a
 * Monday and then left alone, and deleting it on Wednesday for being stale
 * would throw away the week's work. A service whose own name is a day that has
 * not arrived yet is kept however long it has sat there.
 */
const SERVICE_KEEP_MS = 24 * 60 * 60 * 1000

/** The day a service is FOR, read out of its name ("Sunday August 9th, 2026"). */
function serviceDayOf(name: string | undefined): Date | null {
  if (!name) return null
  const d = new Date(name.replace(/(\d+)(st|nd|rd|th)/, '$1'))
  return Number.isNaN(d.getTime()) ? null : d
}

async function purgeOldServices(): Promise<number> {
  const cutoff = Date.now() - SERVICE_KEEP_MS
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  let removed = 0
  try {
    for (const f of (await readdir(servicesDir())).filter((n) => n.endsWith('.json'))) {
      const path = join(servicesDir(), f)
      try {
        const s: Service = JSON.parse(await readFile(path, 'utf8'))
        const saved = s.savedAt ? Date.parse(s.savedAt) : 0
        if (!saved || saved >= cutoff) continue
        const day = serviceDayOf(s.name)
        if (day && day.getTime() >= today.getTime()) continue // still to come
        await unlink(path)
        removed++
      } catch {
        // an unreadable file is not something to delete on a guess
      }
    }
  } catch {
    // no services directory yet
  }
  if (removed) console.log(`Cleared ${removed} saved service${removed === 1 ? '' : 's'} older than a day.`)
  return removed
}

async function listServices(): Promise<ServiceMeta[]> {
  try {
    const files = (await readdir(servicesDir())).filter((f) => f.endsWith('.json'))
    const metas = await Promise.all(
      files.map(async (f): Promise<ServiceMeta | null> => {
        try {
          const s: Service = JSON.parse(await readFile(join(servicesDir(), f), 'utf8'))
          return { id: s.id, name: s.name, savedAt: s.savedAt, itemCount: s.items?.length ?? 0 }
        } catch {
          return null
        }
      })
    )
    return metas
      .filter((m): m is ServiceMeta => m !== null)
      .sort((a, b) => (b.savedAt ?? '').localeCompare(a.savedAt ?? ''))
  } catch {
    return []
  }
}

const BUNDLED_TRANSLATIONS = new Set(['telugu', 'web'])
const translationCache = new Map<string, unknown>()

interface BundledTranslation {
  verses: { book: string; chapter: number; verse: number; text: string }[]
  [k: string]: unknown
}

/** Read + cache a bundled translation JSON (resources/bible/<id>.json). Ids are
 *  whitelisted so this can never read an arbitrary path; the (large) file is read
 *  once and the parsed result kept in memory. */
async function loadBundledTranslation(id: string): Promise<BundledTranslation | null> {
  if (!BUNDLED_TRANSLATIONS.has(id)) return null
  if (translationCache.has(id)) return translationCache.get(id) as BundledTranslation
  try {
    const file = join(app.getAppPath(), 'resources', 'bible', `${id}.json`)
    const data = JSON.parse(await readFile(file, 'utf8')) as BundledTranslation
    translationCache.set(id, data)
    return data
  } catch (err) {
    console.error(`Failed to load translation "${id}":`, err)
    return null
  }
}

/** Psalms verse numbers of a chapter from a bundled translation. */
function psalmMap(t: BundledTranslation | null, chapter: number): Map<number, string> {
  const m = new Map<number, string>()
  for (const v of t?.verses ?? []) if (v.book === 'Psalms' && v.chapter === chapter) m.set(v.verse, v.text)
  return m
}

/** Bilingual Psalms: Telugu OV (bundled) + English (bundled WEBBE, or ESV via the
 *  Crossway API). Paired by verse number — both English texts use English
 *  versification, so the numbers line up with the Telugu. */
async function psalmsResult(
  chapter: number,
  start: number | undefined,
  end: number | undefined,
  english: PsalmEnglish
): Promise<PsalmsResult | PsalmsError> {
  const [teDoc, webbeDoc] = await Promise.all([
    loadBundledTranslation('telugu'),
    loadBundledTranslation('web')
  ])
  const teMap = psalmMap(teDoc, chapter)
  const webbeMap = psalmMap(webbeDoc, chapter)

  const s = start != null && end != null ? Math.max(1, Math.floor(Number(start)) || 1) : undefined
  const e = s != null && end != null ? Math.max(s, Math.floor(Number(end)) || s) : undefined

  const pair = (enMap: Map<number, string>, used: PsalmEnglish, notice?: string): PsalmsResult => {
    let nums = [...new Set([...teMap.keys(), ...enMap.keys()])].sort((a, b) => a - b)
    if (s != null && e != null) nums = nums.filter((n) => n >= s && n <= e)
    return {
      english: used,
      notice,
      verses: nums.map((verse) => ({
        id: chapter * 1000 + verse,
        chapter,
        verse,
        telugu: teMap.get(verse) ?? '',
        english: enMap.get(verse) ?? ''
      }))
    }
  }

  if (english === 'esv') {
    const q = s != null && e != null ? `Psalm ${chapter}:${s}-${e}` : `Psalm ${chapter}`
    const esv = await esvPassage(q)
    if ('error' in esv) {
      // The key lives on the server now — nothing for the operator to fix in-app,
      // so always fall back to WEBBE with a note; a live service never breaks.
      const why = esv.needKey ? 'not configured on the server' : esv.error
      return pair(webbeMap, 'webbe', `ESV unavailable (${why}) — showing WEBBE.`)
    }
    return pair(new Map(esv.verses.map((v) => [v.verse, v.text])), 'esv')
  }
  return pair(webbeMap, 'webbe')
}

// ---- lifecycle -------------------------------------------------------------
/**
 * Load a local `.env` into process.env at runtime (dev / running from source),
 * without a dependency and WITHOUT baking anything into the build. Existing env
 * vars win. Used to pick up ESV_API_KEY from a gitignored .env — the key is
 * never committed or shipped. In a packaged app there is no .env here, so this is
 * a harmless no-op and the key comes from the env var or the app data dir.
 */
function loadDotEnv(): void {
  for (const dir of [process.cwd(), app.getAppPath()]) {
    let text: string
    try {
      text = readFileSync(join(dir, '.env'), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
      if (!m || m[1] in process.env) continue
      let v = m[2]
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      process.env[m[1]] = v
    }
    return
  }
}

app.whenReady().then(async () => {
  loadDotEnv()

  // Give the renderer a real web origin before any window asks for its URL.
  // Awaited rather than fired off: rendererUrl() reads the result, and a window
  // built a moment too early would silently go back to file:// — which is the
  // exact state this exists to get out of. In dev the vite server already
  // provides one.
  if (!(is.dev && process.env['ELECTRON_RENDERER_URL'])) {
    await startRendererServer(join(__dirname, '../renderer'))
  }

  // Serve local media files over the privileged scheme.
  protocol.handle(MEDIA_SCHEME, async (request) => {
    // url shape: lumen-media://local/<encodeURIComponent(absolutePath)>
    const url = new URL(request.url)
    const filePath = decodeURIComponent(url.pathname.replace(/^\//, ''))
    try {
      const size = (await stat(filePath)).size
      const type = mediaMime(filePath)
      // <video>/<audio> stream via HTTP Range requests and expect 206 + a range
      // header; without this a video background loads the whole file at once (or
      // fails to seek/loop). Images send no Range and get a plain 200.
      const range = request.headers.get('range')
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range)
        let start = m && m[1] ? parseInt(m[1], 10) : 0
        let end = m && m[2] ? parseInt(m[2], 10) : size - 1
        if (!Number.isFinite(start) || start < 0) start = 0
        if (!Number.isFinite(end) || end >= size) end = size - 1
        if (start > end) {
          start = 0
          end = size - 1
        }
        const body = Readable.toWeb(createReadStream(filePath, { start, end })) as unknown as ReadableStream
        return new Response(body, {
          status: 206,
          headers: {
            'Content-Type': type,
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${size}`,
            'Accept-Ranges': 'bytes'
          }
        })
      }
      const body = Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' }
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })

  await loadMotionChoice()
  registerIpc()
  // Forward phone-remote commands to the control window (which runs them against
  // the live deck). Wire the callback before initBroadcast so a listener that
  // starts as soon as config loads has somewhere to deliver.
  initControlListener((cmd, arg) => controlWindow?.webContents.send(IPC.remoteCommand, { cmd, arg }))
  // A newly cached library file reaches a projector already showing it.
  // …and to the control window's previews, which then stop streaming it.
  initBgLibrary({
    mediaUrl,
    onCacheChange: () => {
      broadcastLive()
      controlWindow?.webContents.send(IPC.bgLocalChanged, localMap())
    },
    onProgress: (p) => controlWindow?.webContents.send(IPC.bgCacheProgress, p)
  })
  void initBroadcast((s) => controlWindow?.webContents.send(IPC.broadcastStatus, s))
  createControlWindow()
  // Push, not poll: the relay tells us the moment a service is saved, edited or
  // removed, and the control window syncs on that.
  startServiceFeed(() => controlWindow)
  initAutoUpdate()

  const onDisplaysChanged = (): void => {
    pruneOutputs()
    // A display's mode can change under an open output (Lumen's own switch,
    // another presentation app's, or the room's). Keep each full-screen output
    // the size of its display, or it is left boxed in at the old size.
    for (const [displayId, win] of outputs) {
      if (win.isDestroyed() || win._windowed || win.isFullScreen()) continue
      const d = screen.getAllDisplays().find((x) => x.id === displayId)
      if (d) win.setBounds(d.bounds)
    }
    controlWindow?.webContents.send(IPC.displaysChanged, listDisplays())
    broadcastScreens()
  }
  screen.on('display-added', onDisplaysChanged)
  screen.on('display-removed', (_e, d) => {
    forgetDisplay(d.id)
    onDisplaysChanged()
  })
  screen.on('display-metrics-changed', onDisplaysChanged)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createControlWindow()
  })
})

app.on('will-quit', () => {
  restoreAllDisplaysSync()
  stopServiceFeed()
  stopRendererServer()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
