import { execFile, execFileSync } from 'child_process'

/**
 * Fill the projector: run it at its own shape while Lumen is presenting on it.
 *
 * A projector whose panel is 16:10 or 4:3 can be handed a 16:9 signal by the
 * Mac. It then shows that picture letterboxed: a band of black above and below,
 * which no app can draw into because it is outside the signal. Presentation
 * apps such as ProPresenter avoid this by switching the screen to its native
 * resolution when they take it over; Lumen did not, so the same projector
 * filled for them and was boxed in for Lumen.
 *
 * So when an output opens on an external Mac display, Lumen switches that
 * display to the native mode its EDID reports, but only if the current mode is
 * a different SHAPE (the size alone is no reason to make a projector resync).
 * The mode it found is put back when the output closes or Lumen quits, so
 * whatever the room had set is what the room gets again.
 *
 * Done through CoreGraphics from JavaScript for Automation (osascript), which
 * ships with every Mac: no native module to build or sign. Electron's display
 * ids on macOS are CGDirectDisplayIDs, so they pass straight through.
 */

const SCRIPT = `
function run(argv) {
  ObjC.import('CoreGraphics')
  const action = argv[0], d = Number(argv[1]), want = argv[2]
  const opts = $.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithBool(true), 'kCGDisplayShowDuplicateLowResolutionModes')
  const list = ObjC.castRefToObject($.CGDisplayCopyAllDisplayModes(d, opts))
  const read = (m) => ({ m, w: +$.CGDisplayModeGetWidth(m), h: +$.CGDisplayModeGetHeight(m), pw: +$.CGDisplayModeGetPixelWidth(m), ph: +$.CGDisplayModeGetPixelHeight(m), hz: Math.round(+$.CGDisplayModeGetRefreshRate(m)), flags: +$.CGDisplayModeGetIOFlags(m), ok: !!$.CGDisplayModeIsUsableForDesktopGUI(m) })
  const key = (x) => [x.w, x.h, x.pw, x.ph, x.hz].join('x')
  const modes = []
  for (let k = 0; k < list.count; k++) modes.push(read(list.objectAtIndex(k)))
  const cur = read($.CGDisplayCopyDisplayMode(d))
  const usable = modes.filter((x) => x.ok)
  if (action === 'fill') {
    const flagged = usable.filter((x) => x.flags & 0x02000000)
    const pool = flagged.length ? flagged : usable
    if (!pool.length) return JSON.stringify({ changed: false, reason: 'no modes', from: key(cur) })
    const best = pool.reduce((a, b) => (b.pw * b.ph > a.pw * a.ph ? b : a))
    if (Math.abs(cur.w / cur.h - best.w / best.h) < 0.01) return JSON.stringify({ changed: false, reason: 'already that shape', from: key(cur) })
    const same = usable.filter((x) => x.pw === best.pw && x.ph === best.ph)
    same.sort((a, b) => (a.w === a.pw ? 0 : 1) - (b.w === b.pw ? 0 : 1) || Math.abs((a.hz || 60) - 60) - Math.abs((b.hz || 60) - 60))
    const pick = same[0] || best
    if (argv[2] === 'dry') return JSON.stringify({ changed: false, reason: 'dry run', from: key(cur), to: key(pick) })
    const err = $.CGDisplaySetDisplayMode(d, pick.m, $())
    return JSON.stringify({ changed: err === 0, err, from: key(cur), to: key(pick) })
  }
  if (action === 'set') {
    if (key(cur) === want) return JSON.stringify({ changed: false, reason: 'already', from: key(cur) })
    const t = usable.find((x) => key(x) === want)
    if (!t) return JSON.stringify({ changed: false, reason: 'mode gone', from: key(cur) })
    const err = $.CGDisplaySetDisplayMode(d, t.m, $())
    return JSON.stringify({ changed: err === 0, err, from: key(cur), to: want })
  }
  return JSON.stringify({ changed: false, reason: 'unknown action' })
}
`

type Result = { changed: boolean; reason?: string; err?: number; from?: string; to?: string }

/** The mode each display was in before Lumen changed it, to put back later. */
const saved = new Map<number, string>()

// One change at a time: closing and at once reopening an output must not let
// the restore land after the refill.
let queue: Promise<unknown> = Promise.resolve()
function serial<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job, job)
  queue = next.catch(() => undefined)
  return next
}

function osa(args: string[]): Promise<Result> {
  return new Promise((resolve) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', SCRIPT, ...args], { timeout: 8000 }, (error, stdout) => {
      if (error) return resolve({ changed: false, reason: error.message })
      try {
        resolve(JSON.parse(stdout.trim()) as Result)
      } catch {
        resolve({ changed: false, reason: `unreadable: ${stdout.trim()}` })
      }
    })
  })
}

/** Switch an external display to its native shape. Resolves true if it changed. */
export function fillDisplay(displayId: number): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  return serial(async () => {
    const r = await osa(['fill', String(displayId)])
    console.log(`[display] fill ${displayId}:`, JSON.stringify(r))
    // Keep the FIRST mode seen, so a second fill while already switched does
    // not overwrite what the room had.
    if (r.changed && r.from && !saved.has(displayId)) saved.set(displayId, r.from)
    return r.changed
  })
}

/** Put back the mode Lumen found on this display, if Lumen changed it. */
export function restoreDisplay(displayId: number): Promise<void> {
  const was = saved.get(displayId)
  if (process.platform !== 'darwin' || !was) return Promise.resolve()
  saved.delete(displayId)
  return serial(async () => {
    const r = await osa(['set', String(displayId), was])
    console.log(`[display] restore ${displayId}:`, JSON.stringify(r))
  })
}

/** The display went away: there is nothing to put back. */
export function forgetDisplay(displayId: number): void {
  saved.delete(displayId)
}

/** On quit: synchronously, because the process will not wait for a promise. */
export function restoreAllDisplaysSync(): void {
  if (process.platform !== 'darwin') return
  for (const [displayId, was] of saved) {
    try {
      execFileSync('osascript', ['-l', 'JavaScript', '-e', SCRIPT, 'set', String(displayId), was], { timeout: 8000 })
    } catch {
      // Quitting regardless: a projector left at its native mode still works.
    }
  }
  saved.clear()
}

