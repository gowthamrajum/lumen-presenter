import { useState } from 'react'
import type { Background, ServiceItem } from '@shared/types'
import { useStore } from '../../store/useStore'
import { BackgroundChoices, screenBackgroundLabel } from './ScreenBackgroundPicker'
import { Icon } from '../../shared/Icon'

/** Items whose slides are words — the ones a background sits behind. A clip's
 *  video is the slide itself, so it has nothing to put a background behind. */
export const takesBackground = (it: ServiceItem | null): boolean =>
  !!it && it.kind !== 'video' && it.kind !== 'media'

/**
 * The selected item's own background: one song on the snow, every Praise &
 * Worship card on gold. Sits in the slides header; opens the chooser.
 */
export function ItemBackgroundButton({ item }: { item: ServiceItem }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        className={`btn tiny with-ico item-bg-btn${item.background ? ' is-set' : ''}`}
        onClick={() => setOpen(true)}
        title="A background for this item only"
      >
        <Icon name="image" />
        {item.background ? screenBackgroundLabel(item.background) : 'Background'}
      </button>
      {open && <ItemBackgroundDialog item={item} onClose={() => setOpen(false)} />}
    </>
  )
}

function ItemBackgroundDialog({ item, onClose }: { item: ServiceItem; onClose: () => void }): JSX.Element {
  const items = useStore((s) => s.items)
  const setItemBackground = useStore((s) => s.setItemBackground)
  // Items with the same title — the Praise & Worship card in front of each
  // song — are usually meant to look alike, so they are offered together.
  const twins = items.filter((it) => it.id !== item.id && it.title.trim() === item.title.trim() && takesBackground(it))
  const [together, setTogether] = useState(twins.length > 0)
  const ids = (): string[] => [item.id, ...(together ? twins.map((t) => t.id) : [])]

  const pick = (bg: Background | null): void => {
    setItemBackground(ids(), bg)
    onClose()
  }

  const fromFile = async (): Promise<void> => {
    const f = (await window.lumen.pickMedia())[0]
    if (!f || f.isAudio) return
    pick({ type: f.isVideo ? 'video' : 'image', value: f.url, fit: 'cover' })
  }

  const isSong = item.kind === 'song'

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal item-bg-dialog" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Background for “{item.title}”</h2>
          <button className="modal-close" onClick={onClose} title="Close">
            ×
          </button>
        </div>
        <div className="modal-body">
          {twins.length > 0 && (
            <label className="item-bg-twins">
              <input type="checkbox" checked={together} onChange={(e) => setTogether(e.target.checked)} />
              Also the other {twins.length} “{item.title}” item{twins.length === 1 ? '' : 's'}
            </label>
          )}
          <button className="btn with-ico item-bg-file" onClick={() => void fromFile()}>
            <Icon name="image" /> Choose a file on this computer…
          </button>
          <BackgroundChoices
            current={item.background}
            onPick={pick}
            onColor={(bg) => setItemBackground(ids(), bg)}
            noneLabel="Same as service"
            hint={
              isSong
                ? 'Behind every slide of this item that has no background of its own. The rest of the service keeps its own.'
                : 'Behind every slide of this item that has no background of its own. A moving background plays behind songs only — here it shows the still.'
            }
          />
        </div>
      </div>
    </div>
  )
}
