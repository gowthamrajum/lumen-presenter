import { useEffect, useMemo, useState } from 'react'
import type { Background, LibraryBackground, ServiceItem } from '@shared/types'
import { useStore } from '../../store/useStore'
import { linkBackground } from '../slides'
import {
  OCCASIONS,
  STANDARD_WELCOME,
  loadOccasionVideos,
  occasionOf,
  saveOccasionVideo,
  type Occasion,
  type OccasionVideo
} from '../welcomeVideo'
import { Icon } from '../../shared/Icon'

/** Whether an item is the service's welcome clip — the one this bar is for. */
export const isWelcomeItem = (it: ServiceItem | null): boolean =>
  !!it && /^welcome$/i.test(it.title.trim()) && (it.kind === 'video' || it.kind === 'media')

const sameBg = (a?: Background, b?: Background): boolean => !!a && !!b && a.type === b.type && a.value === b.value

/**
 * Which welcome video this service opens on: the standard one, Christmas's,
 * Easter's, or a one-off. Sits above the Welcome item's slide.
 *
 * Choosing an occasion with no video yet asks for one, and it is remembered on
 * this computer — so the next Christmas service opens on it by itself.
 */
export function WelcomeVideoBar({ item }: { item: ServiceItem }): JSX.Element | null {
  const setSlideBackground = useStore((s) => s.setSlideBackground)
  const [saved, setSaved] = useState(loadOccasionVideos)
  const [picking, setPicking] = useState<Occasion | 'custom' | null>(null)
  const slide = item.slides[0]
  if (!slide) return null

  const current = slide.background
  const active: Occasion | 'standard' | 'custom' = sameBg(current, STANDARD_WELCOME)
    ? 'standard'
    : (OCCASIONS.find((o) => sameBg(current, saved[o.id]?.background))?.id ?? 'custom')
  const apply = (bg: Background): void => setSlideBackground(slide.id, bg)
  const season = occasionOf()

  const choose = (o: Occasion): void => {
    const v = saved[o]
    if (v) apply(v.background)
    else setPicking(o)
  }

  const chosen = (v: OccasionVideo): void => {
    if (picking && picking !== 'custom') {
      saveOccasionVideo(picking, v)
      setSaved(loadOccasionVideos())
    }
    apply(v.background)
    setPicking(null)
  }

  const forget = (o: Occasion): void => {
    saveOccasionVideo(o, null)
    setSaved(loadOccasionVideos())
    if (active === o) apply(STANDARD_WELCOME)
    setPicking(null)
  }

  return (
    <div className="welcome-bar">
      <div className="welcome-bar-row">
        <span className="welcome-bar-label">Welcome video</span>
        <div className="seg" role="radiogroup" aria-label="Welcome video">
          <button
            type="button"
            role="radio"
            aria-checked={active === 'standard'}
            className={`seg-btn${active === 'standard' ? ' active' : ''}`}
            onClick={() => apply(STANDARD_WELCOME)}
          >
            Standard
          </button>
          {OCCASIONS.map((o) => (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={active === o.id}
              className={`seg-btn${active === o.id ? ' active' : ''}`}
              onClick={() => choose(o.id)}
              title={saved[o.id] ? `${o.name}: ${saved[o.id]!.name}` : `Choose a ${o.name} welcome video`}
            >
              {o.name}
              {!saved[o.id] && <span className="welcome-bar-plus">+</span>}
            </button>
          ))}
          <button
            type="button"
            role="radio"
            aria-checked={active === 'custom'}
            className={`seg-btn${active === 'custom' ? ' active' : ''}`}
            onClick={() => setPicking('custom')}
            title="Use any video for this service only"
          >
            Custom…
          </button>
        </div>
      </div>
      <p className="welcome-bar-note">
        {OCCASIONS.map((o, i) => (
          <span key={o.id}>
            {i > 0 && ' · '}
            {o.name}:{' '}
            {saved[o.id] ? (
              <>
                <b>{saved[o.id]!.name}</b>{' '}
                <button type="button" className="link-btn" onClick={() => setPicking(o.id)}>
                  Change
                </button>
              </>
            ) : (
              <button type="button" className="link-btn" onClick={() => setPicking(o.id)}>
                Choose a video
              </button>
            )}
          </span>
        ))}
        <br />
        {season && saved[season]
          ? `This is a ${OCCASIONS.find((o) => o.id === season)!.name} service, so new orders open on its video.`
          : 'Christmas (services Dec 20–31) and Easter Sunday open on their own video once one is chosen.'}
      </p>
      {picking && (
        <WelcomeVideoDialog
          target={picking}
          current={picking !== 'custom' ? saved[picking] : undefined}
          onChoose={chosen}
          onForget={picking !== 'custom' && saved[picking] ? () => forget(picking) : undefined}
          onClose={() => setPicking(null)}
        />
      )}
    </div>
  )
}

/**
 * Where a welcome video comes from: a file on this computer, the shared
 * background library (uploaded once by an admin, cached on every presenter, and
 * the only kind that also reaches phones from every computer), or a link.
 */
function WelcomeVideoDialog({
  target,
  current,
  onChoose,
  onForget,
  onClose
}: {
  target: Occasion | 'custom'
  current?: OccasionVideo
  onChoose: (v: OccasionVideo) => void
  onForget?: () => void
  onClose: () => void
}): JSX.Element {
  const occasion = target === 'custom' ? null : OCCASIONS.find((o) => o.id === target)!
  const [library, setLibrary] = useState<LibraryBackground[] | null>(null)
  const [query, setQuery] = useState('')
  const [link, setLink] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    void window.lumen.bgLibrary().then((list) => alive && setLibrary(list ?? []))
    return () => {
      alive = false
    }
  }, [])

  // The occasion's own tag first ("christmas"), then everything else.
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = (library ?? []).filter(
      (b) => !q || b.name.toLowerCase().includes(q) || (b.tags ?? []).some((t) => t.includes(q))
    )
    const tagged = (b: LibraryBackground): number => (occasion && b.tags?.includes(occasion.id) ? 0 : 1)
    return [...list].sort((a, b) => tagged(a) - tagged(b))
  }, [library, query, occasion])

  const fromFile = async (): Promise<void> => {
    const files = await window.lumen.pickMedia()
    const f = files[0]
    if (!f) return
    if (f.isAudio) {
      setError('That is a sound file — choose a video or a picture.')
      return
    }
    onChoose({ name: f.name, background: { type: f.isVideo ? 'video' : 'image', value: f.url, fit: 'cover' } })
  }

  const fromLink = (): void => {
    const u = link.trim()
    const { bg, name } = linkBackground(u)
    if (!/^https?:\/\//i.test(u) && bg.type !== 'youtube') {
      setError('Paste a YouTube link or a link to a video file.')
      return
    }
    onChoose({ name, background: bg })
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal welcome-dialog" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>{occasion ? `${occasion.name} welcome video` : 'A welcome video for this service'}</h2>
          <button className="modal-close" onClick={onClose} title="Close">
            ×
          </button>
        </div>
        <div className="modal-body">
          <p className="confirm-message">
            {occasion
              ? `Remembered on this computer: ${occasion.when} open on it, and the Welcome item can switch to it any time.`
              : 'Used for this service only. Christmas and Easter keep their own.'}
            {current && (
              <>
                {' '}
                Now: <b>{current.name}</b>.
              </>
            )}
          </p>

          <div className="welcome-src">
            <button className="btn with-ico" onClick={() => void fromFile()}>
              <Icon name="image" /> Choose a file on this computer…
            </button>
            <div className="media-url-row welcome-link">
              <input
                className="search"
                placeholder="Or paste a YouTube link or https://…/welcome.mp4"
                value={link}
                onChange={(e) => {
                  setLink(e.target.value)
                  setError('')
                }}
                onKeyDown={(e) => e.key === 'Enter' && fromLink()}
              />
              <button className="btn tiny" onClick={fromLink} disabled={!link.trim()}>
                Use link
              </button>
            </div>
          </div>
          <p className="welcome-hint">
            A file plays in the room. A link or a library video also reaches the phones, and a library video is
            on every presenter computer.
          </p>

          <div className="welcome-lib-head">
            <span className="welcome-bar-label">From the shared library</span>
            <input
              className="search"
              placeholder="Search by name or tag"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {library === null ? (
            <div className="empty-note">Loading the library…</div>
          ) : !shown.length ? (
            <div className="empty-note">
              {library.length ? 'Nothing matches.' : 'The library is empty or out of reach.'}
            </div>
          ) : (
            <div className="bg-gallery welcome-gallery">
              {shown.map((b) => (
                <div
                  key={b.id}
                  role="button"
                  tabIndex={0}
                  className={`bg-tile${current?.background.value === b.url ? ' active' : ''}`}
                  title={b.name}
                  onClick={() => onChoose({ name: b.name, background: { type: b.kind, value: b.url, fit: 'cover' } })}
                  onKeyDown={(e) =>
                    e.key === 'Enter' &&
                    onChoose({ name: b.name, background: { type: b.kind, value: b.url, fit: 'cover' } })
                  }
                >
                  <span className="bg-swatch bg-video">
                    {b.kind === 'video' ? (
                      <video
                        src={b.local ?? b.url}
                        muted
                        loop
                        playsInline
                        preload="metadata"
                        onMouseEnter={(e) => void e.currentTarget.play().catch(() => {})}
                        onMouseLeave={(e) => e.currentTarget.pause()}
                      />
                    ) : (
                      <img src={b.local ?? b.url} alt="" />
                    )}
                  </span>
                  <span className="bg-name">{b.name}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="modal-foot">
          {error && <span className="modal-error">{error}</span>}
          {onForget && (
            <button className="btn" onClick={onForget} style={{ marginRight: error ? 0 : 'auto' }}>
              Stop using a {occasion?.name} video
            </button>
          )}
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
