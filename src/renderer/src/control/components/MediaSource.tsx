import { useEffect, useState } from 'react'
import type { Background, LibraryBackground, MediaFile } from '@shared/types'
import { useStore } from '../../store/useStore'
import { mediaSlide, pptxSlides } from '../slides'
import { renderPdfDeck } from '../pdf'
import { BACKGROUND_PRESETS, BACKGROUND_CATEGORIES } from '../presets'
import { Icon } from '../../shared/Icon'
import { youtubeId } from '@shared/youtube'
import { progressText, useBgCacheProgress } from '../useBgCacheProgress'

// Presets grouped into their categories, in display order (empty groups dropped).
const BG_GROUPS = BACKGROUND_CATEGORIES.map((cat) => ({
  cat,
  presets: BACKGROUND_PRESETS.filter((p) => p.category === cat)
})).filter((g) => g.presets.length > 0)

const swatchBg = (bg: Background): React.CSSProperties =>
  bg.type === 'image'
    ? { backgroundImage: `url(${bg.value})`, backgroundSize: 'cover', backgroundPosition: 'center' }
    : { background: bg.value }

/** The library's groups, as the web's admin page names them. */
const USE_LABEL: Record<string, string> = {
  'use:welcome': 'Welcome',
  'use:worship': 'Praise & Worship',
  'use:songs': 'Songs',
  'use:sermon': 'Sermon',
  'use:cards': 'Other cards'
}

export function MediaSource(): JSX.Element {
  const media = useStore((s) => s.media)
  const importMedia = useStore((s) => s.importMedia)
  const importPptx = useStore((s) => s.importPptx)
  const importPdf = useStore((s) => s.importPdf)
  const addMediaLink = useStore((s) => s.addMediaLink)
  const addItem = useStore((s) => s.addItem)
  const setBackground = useStore((s) => s.setBackground)
  const background = useStore((s) => s.background)

  const [pptxNote, setPptxNote] = useState('')
  const [pdfNote, setPdfNote] = useState('')
  const [pdfBusy, setPdfBusy] = useState(false)
  const [linkVal, setLinkVal] = useState('')

  /**
   * The shared video library: added by an admin in Cantica's Background
   * Library and offered here on every presenter, read-only — nobody at the
   * projection desk can add to it or delete from it. null while it loads; []
   * when the relay is unreachable (with a note) or simply empty.
   */
  const [library, setLibrary] = useState<LibraryBackground[] | null>(null)
  const [libNote, setLibNote] = useState('')
  const bgDl = useBgCacheProgress()
  /** Finding one in a growing library: by name or tag, or a tapped tag. */
  const [bgQuery, setBgQuery] = useState('')
  const [bgTag, setBgTag] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void window.lumen.bgLibrary().then((list) => {
      if (!alive) return
      setLibrary(list ?? [])
      if (!list) setLibNote('Couldn’t reach the background library — check the internet connection.')
    })
    return () => {
      alive = false
    }
  }, [])

  // A YouTube link, or a bare id, or any http(s) media URL — the store classifies
  // it and adds a video/media item that plays on the audience screen.
  const linkOk = (v: string): boolean => /^https?:\/\//i.test(v.trim()) || !!youtubeId(v)
  const submitLink = (): void => {
    const u = linkVal.trim()
    if (!linkOk(u)) return
    addMediaLink(u)
    setLinkVal('')
  }
  // Which background categories are collapsed (persisted). All start collapsed.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      const s = localStorage.getItem('bg-cat-collapsed')
      if (s) return new Set(JSON.parse(s) as string[])
    } catch {
      /* ignore */
    }
    return new Set(BACKGROUND_CATEGORIES)
  })
  const toggleCat = (c: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(c)) next.delete(c)
      else next.add(c)
      try {
        localStorage.setItem('bg-cat-collapsed', JSON.stringify([...next]))
      } catch {
        /* ignore */
      }
      return next
    })

  const isActiveBg = (bg: Background): boolean =>
    background.type === bg.type && background.value === bg.value

  const asBackground = (m: MediaFile): void => {
    // A sound is not a background — there is nothing to look at — so the button
    // isn't offered for one (see the row below).
    const bg: Background = { type: m.isVideo ? 'video' : 'image', value: m.url, fit: 'cover' }
    setBackground(bg)
  }

  const addAsSlide = (m: MediaFile): void => {
    addItem({
      title: m.name,
      kind: m.isVideo ? 'video' : 'media',
      slides: [mediaSlide(m.url, m.name, m.isVideo, m.isAudio)],
      // A track added as its own item is there to be HEARD: it would otherwise
      // arrive muted like a video backdrop and do nothing at all.
      sound: m.isAudio || undefined
    })
  }

  const importFromPptx = async (): Promise<void> => {
    setPptxNote('Importing…')
    const decks = await importPptx()
    if (!decks.length) return setPptxNote('') // dialog canceled
    let total = 0
    for (const d of decks) {
      const slides = pptxSlides(d)
      if (!slides.length) continue
      addItem({ title: d.name, kind: 'ppt', slides }) // one service item per file
      total += slides.length
    }
    if (!total) return setPptxNote('No slides found in that file.')
    const from = decks.length === 1 ? decks[0].name : `${decks.length} files`
    setPptxNote(`Added ${total} slide${total === 1 ? '' : 's'} from ${from}.`)
  }

  const importFromPdf = async (): Promise<void> => {
    const files = await importPdf()
    if (!files.length) return // dialog canceled
    setPdfBusy(true)
    setPdfNote('Rendering…')
    let total = 0
    let done = 0
    try {
      // Render one document at a time (a page at a time within it), so a big PDF
      // reports progress and its item lands as soon as it is ready.
      for (const file of files) {
        const multi = files.length > 1
        const deck = await renderPdfDeck(file, (p, n) =>
          setPdfNote(multi ? `Rendering ${file.name} — page ${p} of ${n}…` : `Rendering page ${p} of ${n}…`)
        )
        if (!deck.slides.length) continue
        addItem({ title: deck.name, kind: 'pdf', slides: deck.slides }) // one item per file
        total += deck.slides.length
        done += 1
      }
    } catch (err) {
      setPdfBusy(false)
      return setPdfNote(`Couldn't import that PDF: ${err instanceof Error ? err.message : String(err)}`)
    }
    setPdfBusy(false)
    if (!total) return setPdfNote('No pages found in that file.')
    const from = done === 1 ? files[0].name.replace(/\.pdf$/i, '') : `${done} files`
    setPdfNote(`Added ${total} page${total === 1 ? '' : 's'} from ${from}.`)
  }

  return (
    <div className="source media-source">
      <button className="btn btn-primary full" onClick={() => void importMedia()}>
        + Add image / video / audio…
      </button>

      <button className="btn full" onClick={() => void importFromPptx()}>
        + Import PowerPoint (.pptx)…
      </button>
      {pptxNote && <div className="empty-note">{pptxNote}</div>}

      <button className="btn full" onClick={() => void importFromPdf()} disabled={pdfBusy}>
        + Import PDF (.pdf)…
      </button>
      {pdfNote && <div className="empty-note">{pdfNote}</div>}

      <div className="media-url-row" title="Paste a YouTube link (or any direct video/image URL) to add it as a slide that plays on the audience screen">
        <input
          className="search"
          placeholder="Paste a YouTube or video link…"
          value={linkVal}
          onChange={(e) => setLinkVal(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submitLink()}
        />
        <button className="btn tiny with-ico" onClick={submitLink} disabled={!linkOk(linkVal)}>
          <Icon name="link" /> Add
        </button>
      </div>

      <div className="section-label">Backgrounds</div>

      {/* Videos first: the shared library is what this church has chosen,
          the built-in sets below are the fallback. */}
      {(() => {
        const open = !collapsed.has('Videos')
        return (
          <div className={`bg-cat ${open ? 'open' : ''}`}>
            <button className="bg-cat-head" onClick={() => toggleCat('Videos')} aria-expanded={open}>
              <Icon name={open ? 'chevron-down' : 'chevron-right'} />
              <span className="bg-cat-name">Videos</span>
              <span className="bg-cat-count">{library?.length ?? '…'}</span>
            </button>
            {open && (
              <>
                {bgDl?.active && (() => {
                  const { label, fraction } = progressText(bgDl)
                  return (
                    <div className="bg-dl-panel">
                      <div className="bg-dl-panel-text">
                        Downloading to this computer — {label}
                        {bgDl.name && <span className="bg-dl-name">{bgDl.name}</span>}
                      </div>
                      <span className="bg-dl-bar">
                        <span style={{ width: `${fraction * 100}%` }} />
                      </span>
                    </div>
                  )
                })()}
                {libNote && <div className="empty-note">{libNote}</div>}
                {library && library.length === 0 && !libNote && (
                  <div className="empty-note">
                    No video backgrounds yet. An admin adds them in Cantica’s Background Library, and they appear
                    here on every computer.
                  </div>
                )}
                {library && library.length > 0 && (() => {
                  const counts = new Map<string, number>()
                  for (const b of library) for (const t of b.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1)
                  // The library's groups (set on the web: "use:songs") come
                  // first, by name; the descriptive tags follow, most used first.
                  const isGroup = (t: string): boolean => t.startsWith('use:')
                  const tags = [...counts.entries()].sort(
                    (a, b) =>
                      Number(isGroup(b[0])) - Number(isGroup(a[0])) || b[1] - a[1] || a[0].localeCompare(b[0])
                  )
                  const q = bgQuery.trim().toLowerCase().replace(/^#/, '')
                  const shown = library.filter(
                    (b) =>
                      (!bgTag || (b.tags ?? []).includes(bgTag)) &&
                      (!q || b.name.toLowerCase().includes(q) || (b.tags ?? []).some((t) => t.includes(q)))
                  )
                  return (
                    <>
                      <input
                        className="bg-search"
                        type="search"
                        placeholder="Search backgrounds — name or tag"
                        value={bgQuery}
                        onChange={(e) => setBgQuery(e.target.value)}
                      />
                      {tags.length > 0 && (
                        <div className="bg-tags">
                          {tags.map(([t, n]) => (
                            <button
                              key={t}
                              className={`bg-tag ${bgTag === t ? 'active' : ''}`}
                              onClick={() => setBgTag((cur) => (cur === t ? null : t))}
                            >
                              {isGroup(t) ? (USE_LABEL[t] ?? t.slice(4)) : `#${t}`} <span>{n}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {!shown.length && <div className="empty-note">No backgrounds match.</div>}
                  <div className="bg-gallery">
                    {shown.map((b) => {
                      const bg: Background = { type: 'video', value: b.url, fit: 'cover' }
                      return (
                        <div
                          key={b.id}
                          role="button"
                          tabIndex={0}
                          className={`bg-tile ${isActiveBg(bg) ? 'active' : ''}`}
                          title={b.name}
                          onClick={() => setBackground(bg)}
                          onKeyDown={(e) => e.key === 'Enter' && setBackground(bg)}
                        >
                          <span className="bg-swatch bg-video">
                            {/* This computer's copy once it has one — a tile
                                that streams from the cloud on every hover is
                                a lot of network for a thumbnail. */}
                            <video
                              src={b.local ?? b.url}
                              muted
                              loop
                              playsInline
                              preload="metadata"
                              onMouseEnter={(e) => void e.currentTarget.play().catch(() => {})}
                              onMouseLeave={(e) => e.currentTarget.pause()}
                            />
                          </span>
                          <span className="bg-name">{b.name}</span>
                        </div>
                      )
                    })}
                  </div>
                    </>
                  )
                })()}
              </>
            )}
          </div>
        )
      })()}
      {BG_GROUPS.map(({ cat, presets }) => {
        const open = !collapsed.has(cat)
        return (
          <div key={cat} className={`bg-cat ${open ? 'open' : ''}`}>
            <button className="bg-cat-head" onClick={() => toggleCat(cat)} aria-expanded={open}>
              <Icon name={open ? 'chevron-down' : 'chevron-right'} />
              <span className="bg-cat-name">{cat}</span>
              <span className="bg-cat-count">{presets.length}</span>
            </button>
            {open && (
              <div className="bg-gallery">
                {presets.map((p) => (
                  <button
                    key={p.id}
                    className={`bg-tile ${isActiveBg(p.background) ? 'active' : ''}`}
                    title={p.name}
                    onClick={() => setBackground(p.background)}
                  >
                    <span className="bg-swatch" style={swatchBg(p.background)} />
                    <span className="bg-name">{p.name}</span>
                  </button>
                ))}
                {cat === 'Neutral' && (
                  <label className="bg-tile custom" title="Custom color">
                    <span className="bg-swatch rainbow" />
                    <span className="bg-name">Custom</span>
                    <input
                      type="color"
                      value={background.type === 'color' ? background.value : '#000000'}
                      onChange={(e) => setBackground({ type: 'color', value: e.target.value })}
                    />
                  </label>
                )}
              </div>
            )}
          </div>
        )
      })}

      <div className="section-label">Library</div>
      {media.length === 0 && <div className="empty-note">No media yet. Add images, videos or audio above.</div>}
      <div className="media-grid">
        {media.map((m) => (
          <div key={m.path} className="media-tile" title={m.name}>
            <div className="media-thumb">
              {m.isAudio ? (
                <div className="media-audio-thumb">
                  <Icon name="sound" />
                </div>
              ) : m.isVideo ? (
                <video src={m.url} muted />
              ) : (
                <img src={m.url} alt={m.name} />
              )}
              {m.isVideo && <span className="badge"><Icon name="play" /></span>}
              {m.isAudio && <span className="badge"><Icon name="sound" /></span>}
            </div>
            <div className="media-name">{m.name}</div>
            <div className="media-actions">
              {/* A sound has nothing to look at, so it cannot be a background. */}
              {!m.isAudio && (
                <button className="btn tiny" onClick={() => asBackground(m)} title="Use as stage background">
                  Background
                </button>
              )}
              <button className="btn tiny" onClick={() => addAsSlide(m)} title="Add as a slide">
                + Slide
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
