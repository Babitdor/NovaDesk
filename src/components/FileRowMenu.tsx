import { useId, useState, type CSSProperties, type Ref } from 'react'

import { navigateComposerMenu } from '../lib/menu'
import { SettingsIcon } from './SettingsRows'

/// What a row's `…` can do. The pane runs these, because it is the only place
/// that knows which tabs a rename or a delete has to move with it.
export type FileAction = 'newFile' | 'newFolder' | 'rename' | 'delete' | 'copyPath' | 'reveal' | 'open'

const ITEMS: { id: FileAction; label: string; icon: 'file' | 'folder' | 'edit' | 'trash' | 'copy' | 'external' }[] = [
  { id: 'newFile', label: 'New File', icon: 'file' },
  { id: 'newFolder', label: 'New Folder', icon: 'folder' },
  { id: 'rename', label: 'Rename', icon: 'edit' },
  { id: 'delete', label: 'Delete', icon: 'trash' },
  { id: 'copyPath', label: 'Copy Path', icon: 'copy' },
  { id: 'reveal', label: 'Reveal in OS', icon: 'folder' },
  { id: 'open', label: 'Open in Default App', icon: 'external' },
]

/// One row's menu. The items exist only while it is open: a tree is mostly
/// closed, and seven buttons per row would be a thousand nodes nobody can see.
/// `navigateComposerMenu` gives it the same arrow keys as the composer menus.
export function FileRowMenu({ name, onAction, buttonRef }: {
  name: string
  onAction: (action: FileAction) => void
  /// Set for the cursor row only: `Shift+F10` opens that menu, and the tree
  /// clicks this trigger to do it.
  buttonRef?: Ref<HTMLButtonElement>
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  // The popover hangs off this row's own trigger, and anchor names have to be
  // unique, so the generated id — minus what a custom ident cannot hold — is it.
  const anchor = `--row-menu-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`
  return <>
    <button type="button" className="ghost tree-row-more" tabIndex={-1} ref={buttonRef}
      aria-label={`Actions for ${name}`} title="Actions" style={{ anchorName: anchor } as CSSProperties}
      aria-haspopup="menu" aria-expanded={open} aria-controls={id} popoverTarget={id}>
      …
    </button>
    <div id={id} className="tree-row-menu" popover="auto" role="menu" aria-label={`Actions for ${name}`}
      style={{ positionAnchor: anchor } as CSSProperties}
      onToggle={(event) => setOpen(event.newState === 'open')} onKeyDown={navigateComposerMenu}>
      {open && ITEMS.map((item, index) => (
        <button key={item.id} type="button" role="menuitem" tabIndex={-1}
          data-danger={item.id === 'delete' ? '' : undefined}
          ref={(button) => { if (index === 0) button?.setAttribute('autofocus', '') }}
          onClick={(event) => {
            // Close first: an item that opens a dialog must not leave a popover
            // in the top layer over it.
            event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover()
            onAction(item.id)
          }}>
          <SettingsIcon name={item.icon} /><span>{item.label}</span>
        </button>
      ))}
    </div>
  </>
}
