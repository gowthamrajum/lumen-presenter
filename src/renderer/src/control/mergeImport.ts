import type { Background, ItemSource, ServiceItem } from '@shared/types'
import { isOutline, outlineIndex } from './outline'

/** The cards a merge files things against, by the title they are built with. */
const SUNDAY_SCHOOL = /sunday school/i
const SERMON = /sermon|వాక్యోపదేశం/i
const OFFERINGS = /offering|కానుక/i
const ANNOUNCEMENTS = /announcement|ప్రకటన/i
/** The card clips are filed under — off both broadcasts, so they inherit it. */
const MEDIA = /^media$|వీడియో/i

/**
 * Merge Service-Builder items into an order that already exists, instead of
 * replacing it.
 *
 * A file exported FROM Cantica carries no slots and is a whole service — that
 * still replaces, as it always did. A file (or a pull) from the Service Builder
 * stamps every item with one, and is a pick-list meant to land inside the
 * Sunday order:
 *
 *   Welcome · Clock · **Praise & Worship · song · Praise & Worship · song ·
 *   Praise & Worship** · Sunday School · Sermon · **the communion song** · Offerings ·
 *   **the offering song** · Benediction · Media · **the clips** · Announcements …
 *
 * Worship goes early — between the clock and Sunday School, not before the
 * Sermon — and each song gets its own Praise & Worship card in front of it,
 * rather than one card over the block. A reading in the worship slot does not:
 * the card announces a song being sung, and a psalm is read.
 *
 * The communion song lands after the Sermon and before the Offerings card,
 * which is where the Table is served. The offering song sits against the
 * Offerings card. Neither gets a Praise & Worship card: each is one song in its
 * moment, not a section of the service.
 *
 * A song chosen for BOTH roles arrives as two items, one in each slot, and so
 * appears once in each place — which is what picking it twice meant.
 *
 * The sermon outline is not an item of its own at all: it goes INSIDE the
 * Sermon card, straight after it, replacing any outline already there.
 *
 * Returns null when there's nothing to merge INTO — no anchor item, or an empty
 * schedule — so the caller can build the order first rather than quietly
 * dropping songs at the end.
 */
export function mergeBySlot(
  current: ServiceItem[],
  incoming: ServiceItem[],
  /** stamped on every inserted item when the deck came from the relay */
  source?: ItemSource,
  /** the "స్తుతి ఆరాధన / Praise & Worship" card, built by the caller */
  bookend?: () => ServiceItem
): ServiceItem[] | null {
  if (!current.length) return null
  const at = (re: RegExp): number => current.findIndex((it) => re.test(it.title))
  if (at(SUNDAY_SCHOOL) < 0 && at(SERMON) < 0 && at(OFFERINGS) < 0) return null

  const offering = incoming.filter((it) => it.slot === 'offering')
  const communion = incoming.filter((it) => it.slot === 'communion')
  // Anything not claimed by a named slot is worship — which is what an older
  // Service Builder's items, carrying no slot at all, have always meant.
  const media = incoming.filter((it) => it.slot === 'media')
  const sermon = incoming.filter((it) => it.slot === 'sermon')
  const worship = incoming.filter(
    (it) => it.slot !== 'offering' && it.slot !== 'communion' && it.slot !== 'media' && it.slot !== 'sermon'
  )

  /**
   * Songs and scripture go out on EVERY channel — they are the words the room
   * and the stream are both following, and a lower third with the lyrics missing
   * is the one thing a viewer at home can't work around. Anything else inserted
   * broadcasts like the item it was filed against, so a merge can't quietly put
   * something on a channel the rest of the order is off.
   */
  const like = (host: ServiceItem | undefined, it: ServiceItem): ServiceItem => {
    const { slot, ...rest } = it
    // The slot moves onto the source stamp rather than being dropped: it is half
    // of what identifies this item in the NEXT version of the same service.
    const marked = source ? { ...rest, source: { ...source, slot } } : rest
    if (it.kind === 'song' || it.kind === 'scripture') {
      return { ...marked, noBroadcastUsers: false, noBroadcastStream: false }
    }
    return host
      ? { ...marked, noBroadcastUsers: host.noBroadcastUsers, noBroadcastStream: host.noBroadcastStream }
      : marked
  }

  const out = current.slice()
  const find = (re: RegExp): number => out.findIndex((it) => re.test(it.title))

  // Offering first: inserting worship earlier would shift the Offerings index.
  if (offering.length) {
    const i = find(OFFERINGS)
    const host = i >= 0 ? out[i] : out[out.length - 1]
    const placed = offering.map((it) => like(host, it))
    if (i >= 0) out.splice(i + 1, 0, ...placed)
    else out.push(...placed)
  }

  // Media first of the three, being the latest in the order: a clip belongs
  // just before the announcements, where the service is over and the room is
  // being told things. Failing that it goes at the end, which is where an
  // unslotted item has always gone.
  if (media.length) {
    const m = find(MEDIA)
    if (m >= 0) {
      /**
       * INTO the Media section, not beside it.
       *
       * Clips are one section of the service, not a run of separate rows in the
       * order — five videos should read as "Media", openable, rather than five
       * things to scroll past. The section is empty until a service fills it.
       *
       * The section carries the source stamp of whatever filled it, so
       * re-pulling that service can find it again. It is a container, so
       * withoutSource empties it rather than deleting it — the place stays even
       * when what was in it does not.
       */
      const host = out[m]
      out[m] = {
        ...host,
        slides: [...host.slides, ...media.flatMap((it) => it.slides)],
        ...(source ? { source: { ...source, slot: 'media' as const } } : {})
      }
    } else {
      // An order with no Media section — from before this existed. The clips go
      // ahead of the announcements as loose items, which is where they went then.
      const i = find(ANNOUNCEMENTS)
      const host = i >= 0 ? out[i] : undefined
      const placed = media.map((it) => like(host, it))
      if (i >= 0) out.splice(i, 0, ...placed)
      else out.push(...placed)
    }
  }

  // The outline, into the Sermon card. Inserting slides moves no item, so where
  // this happens among the others doesn't matter.
  const outline = sermon.flatMap((it) => it.slides).filter(isOutline)
  if (outline.length) {
    const i = find(SERMON)
    if (i >= 0) {
      const host = out[i]
      const at = outlineIndex(host.slides)
      const old = host.slides.filter(isOutline).map((sl) => sl.id)
      const rest = host.slides.filter((sl) => !isOutline(sl))
      // Stamped with the service rather than the card being stamped: the card
      // is the operator's, and a re-pull deletes whatever carries the service.
      // Every slide of a split outline comes in, together, in place of the
      // outline already there — whose ids they take by position, so one on the
      // screen stays up.
      const placed = outline.map((sl, k) => ({
        ...sl,
        ...(old[k] ? { id: old[k] } : {}),
        ...(source ? { fromService: source.serviceId } : {})
      }))
      const where = at >= 0 ? at : Math.min(1, rest.length)
      out[i] = { ...host, slides: [...rest.slice(0, where), ...placed, ...rest.slice(where)] }
    } else {
      // No Sermon card to fold it into: it stands as its own item, at the end.
      out.push(...sermon.map((it) => like(undefined, it)))
    }
  }

  // Then communion, between the Sermon and the Offerings card. Anchored on
  // Offerings rather than on the Sermon so it lands after the Table's own card
  // when the month's first Sunday put one there, and still after the Sermon
  // when it did not.
  if (communion.length) {
    const i = find(OFFERINGS)
    const host = i >= 0 ? out[i] : undefined
    const placed = communion.map((it) => like(host, it))
    if (i >= 0) out.splice(i, 0, ...placed)
    else {
      const j = find(SERMON)
      if (j >= 0) out.splice(j + 1, 0, ...placed)
      else out.push(...placed)
    }
  }

  if (worship.length) {
    // Ahead of Sunday School; failing that ahead of the Sermon, which is where
    // worship used to go and is still better than the end of the service.
    let i = find(SUNDAY_SCHOOL)
    if (i < 0) i = find(SERMON)
    const host = i >= 0 ? out[i] : undefined
    // A card in front of EACH song, not one over the block. Every card carries
    // the same source stamp, so re-pulling the service takes them back out with
    // the songs instead of leaving headings over nothing — but each keeps its
    // OWN channels, because a heading is not a song whatever it is filed under.
    //
    // Only in front of songs: a psalm arrives in this slot too, and announcing
    // a reading as praise and worship is simply wrong.
    const block: ServiceItem[] = []
    const card = (): ServiceItem => {
      const c = bookend!()
      return source ? { ...c, source: { ...source, slot: 'worship' as const } } : c
    }
    for (const it of worship) {
      if (bookend && it.kind === 'song') block.push(card())
      block.push(like(host, it))
    }
    // …and one after the LAST song, so worship closes on its card before
    // Sunday School rather than running straight from the final song into it.
    // Straight after that song, so a reading that followed it stays after the
    // card. Same stamp as the rest: a re-pull takes it back out with them.
    const lastSong = block.map((it) => it.kind).lastIndexOf('song')
    if (bookend && lastSong >= 0) block.splice(lastSong + 1, 0, card())
    if (i >= 0) out.splice(i, 0, ...block)
    else out.push(...block)
  }
  return out
}

/** Whether an order has anywhere to file worship or an offering song — the
 *  question `mergeBySlot` answers by returning null, asked on its own so a
 *  caller can build the order first instead of merging twice to find out. */
export const canMerge = (items: ServiceItem[]): boolean =>
  items.some((it) => SUNDAY_SCHOOL.test(it.title) || SERMON.test(it.title) || OFFERINGS.test(it.title))

/**
 * Take out an outline a web service folded into one of the operator's own
 * items, leaving the item. The other half of `withoutSource`, for the one thing
 * a service puts inside an item rather than beside it.
 */
export const withoutOutlineFrom = (items: ServiceItem[], serviceId: number): ServiceItem[] =>
  items.map((it) =>
    it.slides.some((sl) => sl.fromService === serviceId)
      ? { ...it, slides: it.slides.filter((sl) => sl.fromService !== serviceId) }
      : it
  )

/** The items a given web service put into this order. */
export const itemsFrom = (items: ServiceItem[], serviceId: number): ServiceItem[] =>
  items.filter((it) => it.source?.serviceId === serviceId)

/**
 * Take out everything a web service contributed, leaving the rest of the order
 * exactly as it was — the first half of re-importing an edited service.
 *
 * Anything the operator added by hand has no `source`, so it survives; so does a
 * block imported from a DIFFERENT web service.
 */
export const withoutSource = (items: ServiceItem[], serviceId: number): ServiceItem[] =>
  items
    // The Media section is a container the template put there, filled by a
    // service. Taking that service back out empties it; deleting it would take
    // the place along with the clips, and the next pull would have nowhere to
    // put them.
    .map((it) =>
      it.source?.serviceId === serviceId && MEDIA.test(it.title)
        ? { ...it, slides: [], source: undefined }
        : it
    )
    .filter((it) => it.source?.serviceId !== serviceId)

/**
 * The cards a background can be set for on the web, by section. Lumen builds
 * these cards itself (the template, and the Praise & Worship card in front of
 * each song), so the web cannot send them as items — it names the section and
 * the background, and they are applied here.
 */
export type SectionId =
  | 'welcome'
  | 'clock'
  | 'worship'
  | 'sundayschool'
  | 'sermon'
  | 'communion'
  | 'offerings'
  | 'benediction'
  | 'announcements'
  | 'thankyou'
export type SectionBackgrounds = Partial<Record<SectionId, Background>>
const SECTION_IDS: SectionId[] = [
  'welcome',
  'clock',
  'worship',
  'sundayschool',
  'sermon',
  'communion',
  'offerings',
  'benediction',
  'announcements',
  'thankyou'
]
/** The template's clips: for these the web's choice IS the video, not a
 *  background behind words. */
const CLIPS: SectionId[] = ['welcome', 'sundayschool', 'thankyou']

function sectionOf(it: ServiceItem): SectionId | null {
  const t = it.title.trim()
  if (/^praise & worship$|^స్తుతి ఆరాధన$/i.test(t)) return 'worship'
  // Everything below is a card, never a song or a reading that happens to
  // share a word with one ("Offering song", "Communion hymn").
  if (it.kind === 'song' || it.kind === 'scripture') return null
  if (it.kind === 'video' || it.kind === 'media') {
    if (/^welcome$/i.test(t)) return 'welcome'
    if (SUNDAY_SCHOOL.test(t)) return 'sundayschool'
    if (/^thank you$/i.test(t)) return 'thankyou'
    return null
  }
  if (it.kind === 'countdown' || /^clock$/i.test(t)) return 'clock'
  if (SERMON.test(t)) return 'sermon'
  if (/communion|ప్రభు భోజనం/i.test(t)) return 'communion'
  if (OFFERINGS.test(t)) return 'offerings'
  if (/benediction|blessing|దీవెన/i.test(t)) return 'benediction'
  if (ANNOUNCEMENTS.test(t)) return 'announcements'
  return null
}

/** A web service's section backgrounds, or null when it predates them (then
 *  the cards are left exactly as they are). */
export function sectionBackgroundsOf(service: unknown): SectionBackgrounds | null {
  const raw = (service as { sectionBackgrounds?: unknown } | null)?.sectionBackgrounds
  if (!raw || typeof raw !== 'object') return null
  const out: SectionBackgrounds = {}
  for (const id of SECTION_IDS) {
    const bg = (raw as Record<string, unknown>)[id] as Background | undefined
    if (bg && typeof bg === 'object' && typeof bg.value === 'string' && typeof bg.type === 'string') out[id] = bg
  }
  return out
}

/**
 * Put the web's section backgrounds on the cards. The web is the only place
 * they are chosen, so a section it leaves unset goes back to the service's
 * background. A card that brought its own slide background (Communion's wine)
 * keeps it unless the web picks one for it.
 */
export function applySectionBackgrounds(
  items: ServiceItem[],
  sections: SectionBackgrounds | null,
  /** what a clip goes back to when the web leaves it unset (the standard
   *  video, or this computer's Christmas/Easter welcome) */
  clipDefaults: Partial<Record<SectionId, Background>> = {}
): ServiceItem[] {
  if (!sections) return items
  return items.map((it) => {
    const id = sectionOf(it)
    if (!id) return it
    const bg = sections[id]
    if (CLIPS.includes(id)) {
      // The clip's one wordless slide carries the video.
      const video = bg ?? clipDefaults[id]
      if (!video || it.slides.length !== 1 || it.slides[0].lines?.some((l) => l.trim())) return it
      return {
        ...it,
        kind: video.type === 'image' ? 'media' : 'video',
        slides: [{ ...it.slides[0], background: video }]
      }
    }
    if (bg) {
      return {
        ...it,
        background: bg,
        // the item's background sits behind slides with none of their own, so
        // a card's built-in one would hide it
        slides: it.slides.map((sl) => (sl.background && sl.lines?.length ? { ...sl, background: undefined } : sl))
      }
    }
    if (!it.background) return it
    const { background: _bg, ...rest } = it
    return rest
  })
}
