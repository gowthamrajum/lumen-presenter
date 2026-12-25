import type { Background } from '@shared/types'
import { serviceSunday } from './firstSunday'

/**
 * The welcome video for special occasions.
 *
 * Every service opens on the same welcome clip — except Christmas and Easter,
 * which have their own. Each occasion's video is chosen once on this computer
 * (a file, a link, or one from the shared library) and remembered, and the
 * Sunday template opens with it whenever the service falls on that occasion.
 * The operator can still switch the Welcome item to any of them, or to a
 * one-off video, from the item itself.
 */

/** The church site serves the service clips; they need a direct URL because the
 *  projector, the phones and OBS each load them into a plain <video>. */
export const MEDIA_BASE = 'https://cantica-web.onrender.com/media'
export const STANDARD_WELCOME: Background = { type: 'video', value: `${MEDIA_BASE}/welcome.mp4`, fit: 'cover' }

export type Occasion = 'christmas' | 'easter'
export const OCCASIONS: { id: Occasion; name: string; when: string }[] = [
  { id: 'christmas', name: 'Christmas', when: 'services from Dec 20 to Dec 31' },
  { id: 'easter', name: 'Easter', when: 'Easter Sunday' }
]

/** An occasion's video, as remembered: what plays, and what to call it. */
export interface OccasionVideo {
  name: string
  background: Background
}

const KEY = 'lumen.welcomeVideos'

export function loadOccasionVideos(): Partial<Record<Occasion, OccasionVideo>> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

export function saveOccasionVideo(o: Occasion, v: OccasionVideo | null): void {
  const all = loadOccasionVideos()
  if (v) all[o] = v
  else delete all[o]
  try {
    localStorage.setItem(KEY, JSON.stringify(all))
  } catch {
    /* storage full or blocked: it still applies to this service */
  }
}

/** Easter Sunday of a year (Gregorian, the anonymous/Meeus algorithm). */
export function easterSunday(year: number): Date {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return new Date(year, month - 1, day)
}

const sameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

/**
 * Which occasion a service is for.
 *
 * Christmas is a season here, not a day: the Sunday before it, Christmas Eve
 * and Day, and the Sunday after all want the Christmas welcome, so any service
 * from Dec 20 to Dec 31 gets it. Easter is the Sunday itself.
 *
 * `date` is the service's own date when it is known (a service pulled from the
 * Service Builder carries one); otherwise it is worked out from today the way
 * the template does it — today, then the coming Sunday, so an order put
 * together midweek for Easter Sunday still opens on the Easter welcome. Good
 * Friday is the exception: its own service is not Easter's, so building one
 * that day does not reach ahead to the Sunday.
 */
export function occasionOf(date?: Date): Occasion | null {
  const christmas = (d: Date): boolean => d.getMonth() === 11 && d.getDate() >= 20
  const easter = (d: Date): boolean => sameDay(d, easterSunday(d.getFullYear()))
  if (date) return christmas(date) ? 'christmas' : easter(date) ? 'easter' : null

  const today = new Date()
  if (christmas(today)) return 'christmas'
  const goodFriday = easterSunday(today.getFullYear())
  goodFriday.setDate(goodFriday.getDate() - 2)
  if (sameDay(today, goodFriday)) return null
  const sunday = serviceSunday(today)
  return christmas(sunday) ? 'christmas' : easter(sunday) ? 'easter' : null
}

/** The welcome clip a service opens on: its occasion's, if one is set here. */
export function welcomeBackground(date?: Date): { background: Background; occasion: Occasion | null } {
  const occasion = occasionOf(date)
  const v = occasion ? loadOccasionVideos()[occasion] : undefined
  return v?.background ? { background: v.background, occasion } : { background: STANDARD_WELCOME, occasion: null }
}
