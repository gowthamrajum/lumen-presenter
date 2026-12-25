import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { DEFAULT_LINE_SPACING, GO_LIVE_LINE_SPACING, countdownRemaining, formatClock, type Background, type LiveState, type SlideContent, type ThemeStyle } from '@shared/types'
import { AUTO_SPACING_TARGET, useFitText } from './useFitText'
import { Icon } from './Icon'
import { YouTubeBackground } from './YouTubeStage'
import { useLocalMedia } from './localMedia'
import { OUTLINE_CAPTION_SHADOW, outlineOn, textEffect } from '@shared/textEffect'
import { smartRows } from '@shared/smartRows'
import { DEFAULT_MAX_FRACTION, fontsMeasuredVersion, measurerFor } from './songSizing'

/** Re-render once the web fonts have loaded, so measurements use the real ones. */
function useFontsVersion(): number {
  const [v, setV] = useState(fontsMeasuredVersion)
  useEffect(() => {
    if (!document.fonts) return
    let alive = true
    const bump = (): void => {
      if (alive) setV(fontsMeasuredVersion())
    }
    void document.fonts.ready.then(bump)
    document.fonts.addEventListener?.('loadingdone', bump)
    return () => {
      alive = false
      document.fonts.removeEventListener?.('loadingdone', bump)
    }
  }, [])
  return v
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

const NBSP = String.fromCharCode(0xa0)
/** Pin a ||repeat|| marker exactly two non-breaking spaces after the lyric so it
 *  never collapses, grows a ragged gap, or wraps onto its own line — matching the
 *  composer's single-line look in the output / OBS / web views. */
function formatLyric(line: string): string {
  return line
    .replace(/\s+/g, ' ')
    .replace(/^\s+|\s+$/g, '')
    .replace(/(\S)\s*(\|\|[^|]+\|\|)/g, '$1' + NBSP + NBSP + '$2')
}

/** Self-ticking countdown / clock rendered locally in each window. In preview
 *  (thumbnail) mode it renders a static snapshot — no interval.
 *
 *  A countdown ticks only while it is the live slide; anywhere else it shows
 *  the time it is holding at, with no interval running. The store decides which
 *  by handing the slide a `countdownTo` (running) or a `countdownRemainMs`. */
function TimerDisplay({
  slide,
  theme,
  preview
}: {
  slide: SlideContent
  theme: ThemeStyle
  preview?: boolean
}): JSX.Element {
  const [now, setNow] = useState<number>(() => Date.now())
  const held = slide.kind === 'countdown' && slide.countdownTo == null
  // A clock without seconds only changes each minute; one with seconds is polled
  // faster than it ticks so the digit turns within a frame of the real second
  // rather than drifting up to a second behind it.
  const coarse = slide.kind === 'clock' && !slide.clockSeconds
  useEffect(() => {
    if (preview) return // thumbnails don't need to tick
    if (held) return // a countdown that isn't on air has nothing to count
    const id = setInterval(() => setNow(Date.now()), coarse ? 1000 : 250)
    return () => clearInterval(id)
  }, [preview, held, coarse, slide.kind])

  let text: string
  if (slide.kind === 'clock') {
    text = formatClock(slide, now)
  } else {
    const remain = Math.round(countdownRemaining(slide, now) / 1000)
    const h = Math.floor(remain / 3600)
    const m = Math.floor((remain % 3600) / 60)
    const s = remain % 60
    text = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
  }

  return (
    <div className="stage-timerwrap">
      {slide.message && (
        <div className="stage-timer-msg" style={{ color: theme.captionColor }}>
          {slide.message}
        </div>
      )}
      <div
        className="stage-timer"
        style={{
          color: theme.textColor,
          fontFamily: theme.fontFamily,
          textShadow: textEffect(theme)
        }}
      >
        {text}
      </div>
    </div>
  )
}

/**
 * `sound` marks the live item as a clip rather than a backdrop: it plays once
 * and holds its last frame instead of looping. The audience output and the
 * operator's LIVE preview both set it, so the preview stops when the audience
 * screen does; thumbnails and the NEXT preview deliberately don't — they aren't
 * what is on screen, and one frozen on a clip's black final frame would look
 * broken before it ever went live.
 *
 * `audio` is the separate permission to actually make noise, and only the
 * audience output window is ever given it: every preview, the stage monitor and
 * the export host stay silent whatever the item says.
 */
function BackgroundLayer({
  bg,
  live,
  sound,
  audio,
  still,
  onEnded,
  onEl
}: {
  bg: Background
  /** A thumbnail: show a video's first frame, don't play it. Forty slide
   *  thumbnails each looping their own copy of a 1080p background was enough
   *  to stall the machine, the projector included. */
  still?: boolean
  /** true only on the audience Go Live screen — where a YouTube link actually
   *  plays (elsewhere it stands in as its poster still) */
  live?: boolean
  sound?: boolean
  audio?: boolean
  onEnded?: () => void
  /** the element actually playing, so a transport elsewhere can drive it */
  onEl?: (el: HTMLMediaElement | null) => void
}): JSX.Element {
  // A shared-library background plays this computer's cached copy where it has
  // one (the output windows are already sent it; this covers the previews).
  const src = useLocalMedia(bg.value)
  if (bg.type === 'youtube') {
    return <YouTubeBackground id={bg.value} live={live} sound={sound} audio={audio} onEnded={onEnded} />
  }
  if (bg.type === 'color' || bg.type === 'gradient') {
    // `value` is a CSS color or any CSS gradient string; `anim` adds motion.
    const cls = `stage-bg${bg.anim ? ` anim-${bg.anim}` : ''}`
    return <div className={cls} style={{ background: bg.value }} />
  }
  if (bg.type === 'video') {
    if (still || bg.still) {
      // #t=0.1 makes the browser decode a frame to show while paused; at 0 it
      // can sit on black until played. A video held still for good starts a
      // second in, past the fade from black most loops open with.
      return (
        <video
          className="stage-bg"
          style={{ objectFit: bg.fit ?? 'cover' }}
          src={`${src}#t=${bg.still ? 1 : 0.1}`}
          muted
          playsInline
          preload="metadata"
        />
      )
    }
    const heard = !!sound && !!audio
    return (
      <video
        ref={onEl}
        className="stage-bg"
        style={{ objectFit: bg.fit ?? 'cover' }}
        src={src}
        autoPlay
        loop={!sound}
        muted={!heard}
        playsInline
        onEnded={heard ? onEnded : undefined}
      />
    )
  }
  return (
    <img
      className="stage-bg"
      style={{ objectFit: bg.fit ?? 'cover' }}
      src={src}
      alt=""
    />
  )
}

/**
 * Sound with no picture of its own.
 *
 * Audio is not a background — it has nothing to show — so it plays OVER
 * whatever the slide would have shown anyway: lyrics or a verse stay on the
 * screen with a track underneath. The rules are a clip's: only the audience
 * output is ever unmuted, and a track played for its sound plays once and hands
 * over when it ends.
 */
function AudioLayer({
  src,
  sound,
  audio,
  onEnded,
  onEl
}: {
  src: string
  sound?: boolean
  audio?: boolean
  onEnded?: () => void
  onEl?: (el: HTMLMediaElement | null) => void
}): JSX.Element {
  const heard = !!sound && !!audio
  return (
    <audio
      ref={onEl}
      src={src}
      autoPlay
      loop={!sound}
      muted={!heard}
      onEnded={heard ? onEnded : undefined}
    />
  )
}

/**
 * Pure presentational render of a LiveState. Fills its parent; the parent
 * decides the size (fullscreen on the output window, small on previews).
 *
 * `live` marks the one instance that IS the Go Live audience screen. It is the
 * only render that honours `theme.lineSpacing`; every other surface (operator
 * previews, thumbnails, the stage monitor, the export host) keeps
 * DEFAULT_LINE_SPACING. See ThemeStyle.lineSpacing.
 */
export function Stage({
  state,
  preview,
  live,
  audio,
  onMediaEl
}: {
  state: LiveState
  preview?: boolean
  live?: boolean
  /** This render may play sound. The audience output window passes it when the
   *  main process has named it the audio owner; nothing else ever does. */
  audio?: boolean
  /** Called with the <video>/<audio> this render is playing (or null when it
   *  stops playing one), so the operator's transport can drive it. */
  onMediaEl?: (el: HTMLMediaElement | null) => void
}): JSX.Element {
  const { slide, theme } = state
  // A slide whose "background" is a sound has no picture in it, so the picture
  // stays whatever the service is set to and the sound plays on top.
  const slideBg = slide?.background
  const track = slideBg?.type === 'audio' ? slideBg.value : null
  const bg = track ? state.background : slideBg ?? state.background
  const lines = slide?.lines ?? []
  // Extra full-bleed image layers (e.g. a transparent lyrics PNG from an
  // imported PowerPoint) drawn over the background; hidden by blackout.
  const overlays = state.blackout ? [] : slide?.overlays ?? []
  const isTimer = slide?.kind === 'countdown' || slide?.kind === 'clock'
  const composed = slide?.composed
  const visible = !state.blackout && !state.clearText && !state.showLogo
  const hasComposed = visible && !isTimer && !!composed && composed.length > 0
  const showText = visible && !isTimer && !hasComposed && lines.length > 0
  const showTimer = visible && isTimer && !!slide
  const qr = visible && !isTimer ? slide?.qr : undefined
  const qrLabel = qr ? slide?.qrLabel : undefined
  // Drop a trailing "(ESV)" version tag from the caption — the footer no longer
  // carries the version marker (covers decks built before this change).
  const caption = (slide?.caption ?? '').replace(/\s*\(ESV\)\s*$/i, '')
  // A sermon outline's caption is its title — the header the points sit under —
  // so it is drawn ABOVE them as a heading, not at the foot where a verse's
  // reference goes. (Not beside a QR code: that layout is a row.)
  const heading = slide?.outline && caption && !qr ? caption : ''

  // The Go Live screen spaces itself: with the text auto-fitted, a fixed line
  // spacing just trades font size for air and leaves whatever room is spare
  // unused. `lineSpacing` undefined = auto (the default); a value means the
  // operator deliberately overrode it. Every other surface stays fixed.
  const autoSpacing = !!live && theme.lineSpacing == null
  const fixedLineHeight = live ? theme.lineSpacing ?? GO_LIVE_LINE_SPACING : DEFAULT_LINE_SPACING

  /**
   * The same Spacing setting, as a factor, for composed (Canvas) slides. Those
   * lines are absolutely positioned at their own y with line-height:1, so the
   * text path above cannot reach them — a song added via Canvas ignored Spacing
   * entirely. Here the gaps are stretched about the block's centre instead, which
   * is the positional equivalent, and clamped so a wide setting can never push a
   * line off the slide.
   */
  const composedSpread = (): number => {
    // Canvas slides carry absolute positions, so auto spacing reaches them as a
    // stretch about the block's centre — using the same target the fitted text
    // aims for, otherwise a Canvas song would sit tight beside an airy one.
    const want = (autoSpacing ? AUTO_SPACING_TARGET : fixedLineHeight) / DEFAULT_LINE_SPACING
    if (want === 1 || !composed || composed.length < 2) return 1
    const ys = composed.map((l) => l.y)
    const half = (Math.max(...ys) - Math.min(...ys)) / 2
    if (half <= 0) return 1
    const tallest = Math.max(...composed.map((l) => l.fontSize))
    // keep the whole block inside 92% of the 540-tall reference canvas
    const room = (540 * 0.92) / 2 - tallest / 2
    return Math.max(1, Math.min(want, room / half))
  }
  const spread = composedSpread()
  const composedMid = composed?.length
    ? (Math.min(...composed.map((l) => l.y)) + Math.max(...composed.map((l) => l.y))) / 2
    : 0

  const textStyle: CSSProperties = {
    color: theme.textColor,
    fontFamily: theme.fontFamily,
    textAlign: theme.textAlign,
    textTransform: theme.uppercase ? 'uppercase' : 'none',
    textShadow: textEffect(theme),
    lineHeight: fixedLineHeight,
    fontWeight: 700
  }

  // lineHeight and `live` are deps: each changes the space the text has to fit
  // into, so the auto-fit has to re-solve or the text overflows its box.
  //
  // Each slide is sized to its OWN text. Matching every slide in a run to its
  // busiest sibling was tried and removed: it left slides filling only ~64% of
  // the screen, and one 142-character verse dragged a whole psalm down with it.
  // Pressing through a song now varies in size, which is the accepted trade for
  // each slide actually using the screen.
  // ---- smart rows and the song's band (song lyrics only) ----
  // The box the text is fitted into, measured, so the layout can be chosen
  // against the real width and height rather than guessed.
  const boxRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<{ w: number; h: number } | null>(null)
  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const update = (): void =>
      setBox((b) => (b && b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }))
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [showText])
  const fontsVersion = useFontsVersion()
  const scale = theme.fontScale * (slide?.textScale ?? 1)
  // A song slide may not run above its song's band (songSizing) — the ceiling
  // comes down to it; the operator's Size bias still multiplies on top.
  const maxFraction = Math.min(DEFAULT_MAX_FRACTION, slide?.sizeCap ?? DEFAULT_MAX_FRACTION)
  const linesKey = lines.join('\n')
  const rows = useMemo(
    () =>
      slide?.singleLine && box
        ? smartRows(lines, {
            measure: measurerFor(theme.fontFamily, theme.uppercase),
            boxW: box.w,
            boxH: box.h,
            lineHeight: autoSpacing ? AUTO_SPACING_TARGET : fixedLineHeight,
            cap: box.h * maxFraction * scale
          })
        : lines,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [linesKey, slide?.singleLine, box?.w, box?.h, theme.fontFamily, theme.uppercase, autoSpacing, fixedLineHeight, maxFraction, scale, fontsVersion]
  )

  const { ref, fontSize, lineHeight } = useFitText(
    [
      rows.join('\n'),
      maxFraction,
      theme.fontScale,
      theme.uppercase,
      slide?.singleLine,
      !!qr,
      fixedLineHeight,
      autoSpacing,
      live,
      slide?.textScale
    ],
    {
      // A slide may ask to sit below the usual ceiling (a title card, which
      // would otherwise fill the screen); the operator's Size bias still
      // multiplies on top of it.
      scale,
      maxFraction,
      autoSpacing,
      lineHeight: fixedLineHeight
    }
  )

  return (
    <div className={`stage${qr ? ' has-qr' : ''}${live ? ' is-live' : ''}`}>
      <BackgroundLayer
        bg={bg}
        live={live}
        still={preview}
        sound={state.sound}
        audio={audio}
        onEnded={() => window.lumen?.mediaEnded()}
        onEl={track ? undefined : onMediaEl}
      />
      {track && (
        <AudioLayer
          src={track}
          sound={state.sound}
          audio={audio}
          onEnded={() => window.lumen?.mediaEnded()}
          onEl={onMediaEl}
        />
      )}
      {!state.blackout && theme.scrim > 0 && (
        <div className="stage-scrim" style={{ opacity: theme.scrim }} />
      )}

      {overlays.map((src, i) => (
        <img key={i} className="stage-bg stage-overlay" style={{ objectFit: 'cover' }} src={src} alt="" />
      ))}

      {state.blackout && <div className="stage-black" />}

      {state.showLogo && !state.blackout && (
        <div className="stage-logo">
          <span className="logo-mark">
            <Icon name="flame" />
          </span>
          <span className="logo-word">CANTICA</span>
        </div>
      )}

      {showTimer && slide && <TimerDisplay slide={slide} theme={theme} preview={preview} />}

      {hasComposed && composed && (
        <div className="stage-composed">
          {composed.map((l) => (
            <div
              key={l.id}
              className="stage-cline"
              style={{
                left: `${(l.x / 960) * 100}%`,
                // Spacing stretches the gaps about the block's centre (spread is
                // 1 everywhere but the Go Live screen, so this is a no-op there).
                top: `${((composedMid + (l.y - composedMid) * spread) / 540) * 100}%`,
                transform: 'translate(-50%, -50%)',
                fontSize: `${(l.fontSize / 540) * 100}cqh`,
                color: l.color || theme.textColor,
                fontFamily: theme.fontFamily,
                textAlign: l.align || 'center',
                textShadow: textEffect(theme),
                textTransform: theme.uppercase ? 'uppercase' : 'none'
              }}
            >
              {formatLyric(l.text)}
            </div>
          ))}
        </div>
      )}

      {showText && (
        <div className="stage-textwrap">
          {heading && (
            <div
              className="stage-heading"
              style={{
                color: theme.captionColor,
                fontFamily: theme.fontFamily,
                ...(outlineOn(theme) ? { textShadow: OUTLINE_CAPTION_SHADOW } : {})
              }}
            >
              {heading}
            </div>
          )}
          <div className="stage-fitbox" ref={boxRef}>
            <div
              ref={ref}
              className={`stage-text${slide?.singleLine ? ' oneline' : ''}`}
              style={{ ...textStyle, fontSize, lineHeight }}
            >
              {rows.map((l, i) => (
                <div key={i}>{formatLyric(l) || ' '}</div>
              ))}
            </div>
          </div>
          {caption && !heading && (
            <div
              className="stage-caption"
              style={{
                color: theme.captionColor,
                fontFamily: theme.fontFamily,
                ...(outlineOn(theme) ? { textShadow: OUTLINE_CAPTION_SHADOW } : {})
              }}
            >
              {caption}
            </div>
          )}
          {qr && (
            <div className="stage-qr">
              {qrLabel && (
                <div className="stage-qr-label" style={{ color: theme.captionColor, fontFamily: theme.fontFamily }}>
                  {qrLabel}
                </div>
              )}
              <img src={qr} alt="QR code" />
            </div>
          )}
        </div>
      )}

      {qr && !showText && !hasComposed && (
        <div className="stage-textwrap">
          <div className="stage-qr solo">
            {qrLabel && (
              <div className="stage-qr-label" style={{ color: theme.captionColor, fontFamily: theme.fontFamily }}>
                {qrLabel}
              </div>
            )}
            <img src={qr} alt="QR code" />
          </div>
        </div>
      )}
    </div>
  )
}
