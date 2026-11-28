import { useEffect, useState } from 'react'
import { readFileDataUrl } from '../lib/ipc'
import { attachmentMeta, attachmentName, isImage, type Attachment } from '../lib/attachments'
import { SettingsIcon } from './SettingsRows'

type Size = { width: number; height: number }

/// One attachment above the composer: what was picked, what it is, and the two
/// things the composer can do with it. The pencil is the drawing dialog's, so a
/// sketch is the only chip that gets one.
export function AttachmentChip({ item, onEdit, onRemove }: {
  item: Attachment
  onEdit?: () => void
  onRemove: () => void
}) {
  const [image, setImage] = useState<(Size & { url: string }) | null>(null)
  const thumbnail = isImage(item.path)
  useEffect(() => {
    if (!thumbnail) return
    let live = true
    // Decoded here rather than in <img> because the size is part of the chip
    // text; a path outside the workspace or an unreadable file just keeps the
    // glyph.
    void readFileDataUrl(item.path).then((url) => new Promise<HTMLImageElement>((done, fail) => {
      const probe = new Image()
      probe.onload = () => done(probe)
      probe.onerror = fail
      probe.src = url
    })).then((probe) => {
      if (live) setImage({ url: probe.src, width: probe.naturalWidth, height: probe.naturalHeight })
    }).catch(() => {})
    return () => { live = false }
  }, [item.path, thumbnail])
  const name = attachmentName(item.path)
  return (
    <li className="attachment-chip">
      <span className="attachment-chip-art" aria-hidden="true">
        {image ? <img src={image.url} alt="" /> : <SettingsIcon name={item.sketch ? 'edit' : thumbnail ? 'file' : 'folder'} />}
      </span>
      <span className="attachment-chip-text">
        <span className="attachment-chip-name" title={item.path}>{name}</span>
        <span className="attachment-chip-meta">{attachmentMeta(item.path, image ?? undefined)}</span>
      </span>
      {onEdit && <button type="button" className="ghost attachment-chip-action" title="Edit this sketch"
        aria-label={'Edit ' + name} onClick={onEdit}><SettingsIcon name="edit" /></button>}
      <button type="button" className="ghost attachment-chip-action" title="Remove this attachment"
        aria-label={'Remove ' + name} onClick={onRemove}><SettingsIcon name="close" /></button>
    </li>
  )
}
