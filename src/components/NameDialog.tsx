import { useEffect, useRef, useState } from 'react'

import { entryNameIsValid } from '../lib/files'
import { ActionButton } from './SettingsRows'

/// One dialog for the four answers a row menu needs: a name for a new file or
/// folder, a new name for an existing one, and a confirmation before a delete.
/// The pane keeps the request and runs the call; this only collects the answer.
export type NameRequest = {
  kind: 'newFile' | 'newFolder' | 'rename' | 'delete'
  /// The row the menu was opened on: a folder names itself, a file stands
  /// beside itself, and rename and delete act on it directly.
  path: string
  name: string
  isDir: boolean
}

const COPY = {
  newFile: { title: 'New file', confirm: 'Create', placeholder: 'name.ts' },
  newFolder: { title: 'New folder', confirm: 'Create', placeholder: 'name' },
  rename: { title: 'Rename', confirm: 'Rename', placeholder: '' },
  delete: { title: 'Delete', confirm: 'Delete', placeholder: '' },
} as const

export function NameDialog({ request, onCancel, onConfirm }: {
  request: NameRequest
  onCancel: () => void
  /// The typed name; empty when there is nothing to name, which is Delete.
  onConfirm: (name: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const copy = COPY[request.kind]
  const naming = request.kind !== 'delete'
  const [name, setName] = useState(naming ? request.name : '')
  // The name rule is the Rust one (see `entry_name`), so a bad name is a
  // disabled button here instead of an error from a finished round trip.
  const valid = entryNameIsValid(name)
  useEffect(() => { dialog.current?.showModal() }, [])
  const submit = () => { if (!naming || valid) onConfirm(name.trim()) }
  return (
    <dialog ref={dialog} className="file-dialog" aria-labelledby="file-dialog-title"
      onCancel={(event) => { event.preventDefault(); onCancel() }}>
      <h2 id="file-dialog-title">{copy.title}</h2>
      {naming ? (
        <label className="file-dialog-field">
          <span>{request.kind === 'rename' ? 'New name' : 'Name'}</span>
          <input autoFocus value={name} placeholder={copy.placeholder} spellCheck={false}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              // No form element: a form submit would reload the surface, and the
              // Enter key has to mean "confirm" here anyway.
              if (event.key === 'Enter') { event.preventDefault(); submit() }
            }} />
        </label>
      ) : (
        <p className="file-dialog-warning">
          Delete <strong>{request.path}</strong>?
          {request.isDir ? ' The folder and everything in it is removed.' : ''} This cannot be undone.
        </p>
      )}
      <div className="file-dialog-actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <ActionButton icon={request.kind === 'delete' ? 'trash' : 'check'}
          data-danger={request.kind === 'delete' ? '' : undefined}
          disabled={naming && !valid} onClick={submit}>{copy.confirm}</ActionButton>
      </div>
    </dialog>
  )
}
