import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'

import type { DirEntry } from '../lib/events'
import { rekeyPath } from '../lib/files'
import { errorText, listDir } from '../lib/ipc'
import { iconOf } from '../lib/preview'
import { FileRowMenu, type FileAction } from './FileRowMenu'
import { SettingsIcon } from './SettingsRows'

type Props = {
  selected: string | null
  onSelectFile: (path: string) => void
  /// A folder the pane wants opened, from a breadcrumb: expanding the path to it
  /// is what makes the crumbs navigation rather than a label.
  reveal?: { path: string; nonce: number } | null
  /// A row's `+`: the same call the pane's own attach bar makes, for one path.
  onAttach: (paths: string[]) => void
  /// A row's menu. The pane runs it, because it owns the tabs an operation has
  /// to move or close.
  onAction: (action: FileAction, row: DirEntry) => void
  /// Bumped after an operation that changed the tree on disk. `moved` says the
  /// change was a rename, which has to re-key the open branches: this tree's
  /// state is keyed by path.
  revision: number
  moved?: { from: string; to: string } | null
}

type Row = DirEntry & { depth: number }

/// The tree is one flat list of rows, not nested lists: every tree key (up, down,
/// left, right) needs the row before and after this one, and depth is drawn with
/// padding. That is also what lets the row under the cursor be scrolled to.
///
/// Folders load once, on first expand, so opening a big repo costs one `list_dir`
/// per level the user actually looked at.
export function FileTree({ selected, onSelectFile, reveal, onAttach, onAction, revision, moved }: Props) {
  const [dirs, setDirs] = useState<Record<string, DirEntry[]>>({})
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /// The revision whose re-keys have been applied, which is adjusted while
  /// rendering rather than in an effect: see the block after the reveal effect.
  const [applied, setApplied] = useState(revision)
  const loading = useRef(new Set<string>())
  const cursorRow = useRef<HTMLDivElement>(null)
  // The cursor row's menu trigger, so Shift+F10 can open it without the tree
  // having to know how a popover works.
  const cursorMenu = useRef<HTMLButtonElement>(null)

  /// `force` is for a folder that is already listed: an operation changed it on
  /// disk, and the once-per-expand rule is about clicks, not about refreshes.
  const load = useCallback((path: string, force = false) => {
    if (loading.current.has(path) && !force) return
    loading.current.add(path)
    listDir(path).then(
      (entries) => setDirs((known) => ({ ...known, [path]: entries })),
      (err) => {
        loading.current.delete(path)
        setError(errorText(err))
      },
    )
  }, [])

  // The root is the one folder opened for free; everything else waits for a click.
  useEffect(() => {
    let alive = true
    listDir('').then(
      (entries) => alive && setDirs((known) => ({ ...known, '': entries })),
      (err) => alive && setError(errorText(err)),
    )
    return () => {
      alive = false
    }
  }, [])

  const revealed = useRef(0)
  useEffect(() => {
    if (!reveal || reveal.nonce === revealed.current) return
    revealed.current = reveal.nonce
    const parts = reveal.path.split('/').filter(Boolean)
    const folders = parts.map((_, index) => parts.slice(0, index + 1).join('/'))
    for (const folder of folders) load(folder)
    setOpen((known) => ({
      ...known,
      ...Object.fromEntries(folders.map((folder) => [folder, true])),
    }))
    setCursor(reveal.path)
  }, [reveal, load])

  // This tree's state is keyed by path, so a rename is applied to those keys
  // while rendering, the way the pane resets a view from a prop: an effect would
  // paint one frame of a folder that is no longer there, and the branch would
  // look like it had closed. The re-read below is the side effect, so that one
  // belongs in an effect.
  if (revision !== applied) {
    setApplied(revision)
    if (moved) {
      const rekey = (path: string) => rekeyPath(path, moved.from, moved.to)
      setOpen((known) => Object.fromEntries(Object.entries(known).map(([path, value]) => [rekey(path), value])))
      setDirs((known) => Object.fromEntries(Object.entries(known).map(([path, entries]) => [rekey(path), entries])))
      setCursor((path) => (path === null ? null : rekey(path)))
    }
  }

  // Every folder already listed is re-read, not the whole tree: an operation can
  // change a name in a folder the reader has since closed, and its cached
  // listing would still point at the old path.
  const reloaded = useRef(revision)
  useEffect(() => {
    if (reloaded.current === revision) return
    reloaded.current = revision
    // The root is listed from the first load and never appears in `open`, so
    // walking the cached listings covers it.
    for (const path of Object.keys(dirs)) load(path, true)
  }, [revision, dirs, load])

  useEffect(() => {
    cursorRow.current?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  // Rows are derived, not stored: one walk over the folders that are open is
  // cheaper to keep right than a list that has to be updated on every load.
  const rows: Row[] = []
  const walk = (path: string, depth: number) => {
    for (const entry of dirs[path] ?? []) {
      rows.push({ ...entry, depth })
      if (entry.isDir && open[entry.path]) walk(entry.path, depth + 1)
    }
  }
  walk('', 0)

  const at = rows.findIndex((row) => row.path === cursor)
  const step = (delta: number) => {
    if (rows.length === 0) return
    setCursor(rows[Math.min(Math.max(at + delta, 0), rows.length - 1)].path)
  }

  const activate = (row: Row) => {
    if (!row.isDir) {
      setCursor(row.path)
      onSelectFile(row.path)
      return
    }
    const opening = !open[row.path]
    if (opening) load(row.path)
    setOpen((known) => ({ ...known, [row.path]: opening }))
    setCursor(row.path)
  }

  // VS Code's tree keys: up and down move, right opens or enters, left closes or
  // goes to the parent, Enter acts. Everything handled here is prevented, or the
  // name button's own Enter would fire the click a second time.
  const onKeyDown = (event: KeyboardEvent) => {
    const row = rows[at]
    // The keyboard way to a row's menu, as in every file manager: Shift+F10 or
    // the context-menu key opens the popover the `…` button opens.
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      if (!row) return
      event.preventDefault()
      cursorMenu.current?.click()
      return
    }
    const keys: Record<string, () => void> = {
      ArrowDown: () => step(1),
      ArrowUp: () => step(-1),
      ArrowRight: () => {
        if (!row) return step(0)
        if (row.isDir && !open[row.path]) return activate(row)
        const child = rows[at + 1]
        if (child?.depth === row.depth + 1) setCursor(child.path)
      },
      ArrowLeft: () => {
        if (!row) return step(0)
        if (row.isDir && open[row.path]) {
          setOpen((known) => ({ ...known, [row.path]: false }))
          return setCursor(row.path)
        }
        const cut = row.path.lastIndexOf('/')
        setCursor(cut === -1 ? '' : row.path.slice(0, cut))
      },
      Enter: () => {
        if (row) activate(row)
      },
    }
    const run = keys[event.key]
    if (!run) return
    event.preventDefault()
    run()
  }

  return (
    <div className="tree" role="tree" aria-label="Workspace files" onKeyDown={onKeyDown}>
      {error && <p className="tree-error">{error}</p>}
      {!dirs[''] && !error && <p className="tree-loading">Loading…</p>}
      <div className="tree-list">
        {rows.map((row) => {
          const isCursor = row.path === cursor
          return (
            <div
              key={row.path}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={row.isDir ? !!open[row.path] : undefined}
              aria-selected={row.path === selected}
              tabIndex={isCursor ? 0 : -1}
              ref={isCursor ? cursorRow : undefined}
              className={row.path === selected ? 'tree-row is-selected' : 'tree-row'}
              style={{ paddingLeft: `${8 + row.depth * 14}px` }}
            >
              {/* The name is its own button because the row now holds two more,
                  and a button inside a button is not valid HTML. */}
              <button type="button" className="tree-row-main" tabIndex={-1} onClick={() => activate(row)}>
                <span className="tree-icon" data-icon={row.isDir ? undefined : iconOf(row.path)}>
                  {row.isDir ? (open[row.path] ? '▾' : '▸') : '▪'}
                </span>
                <span className="tree-name">{row.name}</span>
              </button>
              <div className="tree-row-actions">
                <button type="button" className="ghost" tabIndex={-1} title="Add this path to the prompt"
                  aria-label={`Attach ${row.name}`} onClick={() => onAttach([row.path])}>
                  <SettingsIcon name="plus" />
                </button>
                <FileRowMenu name={row.name} buttonRef={isCursor ? cursorMenu : undefined}
                  onAction={(action) => onAction(action, row)} />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
