import { app, dialog, net, shell } from 'electron'
import electronUpdater from 'electron-updater'

const { autoUpdater } = electronUpdater

const REPO = 'gowthamrajum/lumen-presenter'
const RELEASES_URL = `https://github.com/${REPO}/releases/latest`

/** a.b.c newer-than compare (missing parts = 0). */
function isNewer(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  }
  return false
}

/**
 * $0 auto-update. Windows (NSIS) self-updates from GitHub Releases via
 * electron-updater — works unsigned. macOS/Linux builds are unsigned and can't
 * self-apply, so we just check the Releases API and offer to open the download
 * page. No paid certs, no update server.
 */
export function initAutoUpdate(): void {
  if (!app.isPackaged) return // never in dev

  if (process.platform === 'win32') {
    autoUpdater.autoDownload = true
    autoUpdater.on('error', (err) => console.error('auto-update:', err?.message ?? err))
    // Download in the background; install on next quit, and notify when ready.
    autoUpdater.checkForUpdatesAndNotify().catch((e) => console.error('auto-update:', e))
    return
  }

  // macOS / Linux: lightweight version check against the Releases API.
  void checkAndNotify()
}

/**
 * Whether this Mac is Apple Silicon — asked of the hardware, not of the build.
 *
 * An Intel build on an M-series Mac reports `process.arch` as x64, because
 * Rosetta translates it; `runningUnderARM64Translation` is what gives that
 * away. Getting this wrong is not cosmetic: on 2026-12-25 the Intel build was
 * installed on the M1 presenter Mac from the release page (its plain
 * "Cantica-x.y.z.dmg" reads like the default), and everything ran through
 * translation — the whole app was very slow.
 */
const appleSilicon = (): boolean =>
  process.platform === 'darwin' && (process.arch === 'arm64' || app.runningUnderARM64Translation)

/** The right disk image for this Mac, straight from the release. */
function macDmgUrl(version: string): string {
  const v = version.replace(/^v/, '')
  return `https://github.com/${REPO}/releases/download/v${v}/Cantica-${v}${appleSilicon() ? '-arm64' : ''}.dmg`
}

async function checkAndNotify(): Promise<void> {
  // The Intel build on Apple Silicon works, slowly. Say so on every launch until
  // it is replaced — a dialog once per session is cheaper than a slow Sunday.
  const translated = process.platform === 'darwin' && app.runningUnderARM64Translation
  let latest = ''
  let page = RELEASES_URL
  try {
    const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' }
    })
    if (res.ok) {
      const data = (await res.json()) as { tag_name?: string; html_url?: string }
      latest = String(data.tag_name ?? '').replace(/^v/, '')
      page = data.html_url ?? RELEASES_URL
    }
  } catch (e) {
    console.error('update check:', e)
  }
  const newer = !!latest && isNewer(latest, app.getVersion())
  if (!newer && !translated) return

  // On a Mac the button downloads the disk image for THIS Mac rather than
  // opening a page that lists both and leaves the choice to whoever clicks.
  const target = newer ? latest : app.getVersion()
  const url = process.platform === 'darwin' ? macDmgUrl(target) : page
  const r = await dialog.showMessageBox({
    type: translated ? 'warning' : 'info',
    buttons: ['Download', 'Later'],
    defaultId: 0,
    cancelId: 1,
    title: translated ? 'Cantica is running slowly' : 'Update available',
    message: translated
      ? newer
        ? `Cantica ${latest} is available — get the Apple Silicon version.`
        : 'This is the Intel version of Cantica, on an Apple Silicon Mac.'
      : `Cantica ${latest} is available.`,
    detail: translated
      ? 'It runs through translation (Rosetta), which makes everything slow. Download the Apple Silicon version — the same app, at full speed — then quit Cantica, open the download and drag Cantica into Applications, replacing this one.'
      : process.platform === 'darwin'
        ? `Downloads the ${appleSilicon() ? 'Apple Silicon' : 'Intel'} version for this Mac. Quit Cantica, open the download and drag Cantica into Applications.`
        : 'Open the download page to get the latest version.'
  })
  if (r.response === 0) void shell.openExternal(url)
}
