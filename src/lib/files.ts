/// The Files pane's path arithmetic. Every path the tree hands around is
/// workspace-relative, forward-slashed and has no trailing separator (see
/// `display_relative` in src-tauri/src/workspace.rs), so this is string maths —
/// and `node:path` is not importable from app code anyway.
export const parentOf = (path: string) => {
  const cut = path.lastIndexOf('/')
  return cut === -1 ? '' : path.slice(0, cut)
}

/// The rule `entry_name` in src-tauri/src/commands/workspace.rs enforces, so the
/// dialog can disable its button before a round trip instead of after one.
const SEPARATOR = /[/\\]/

export const entryNameIsValid = (name: string) => {
  const trimmed = name.trim()
  return trimmed !== '' && trimmed !== '.' && trimmed !== '..'
    && !SEPARATOR.test(trimmed) && !trimmed.includes('\u0000')
}

/// Windows canonicalises the workspace root to the verbatim form ($\\?\B:\...$);
/// the prefix is plumbing, so a path pasted into a terminal or an address bar
/// does not carry it. Display only — every path handed back stays verbatim.
const unverbatim = (root: string) => root.replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '')

/// Copy Path: the root joined to the relative path, in the host's separator.
export const absolutePath = (root: string, path: string) => {
  const absolute = unverbatim(root).replace(/\\$/, '')
  return path ? `${absolute}\\${path.replace(/\//g, '\\')}` : absolute
}

/// One rename re-points everything that named the old path: the open tabs, the
/// file on screen, and the tree's own keys. A prefix test is the whole rule, and
/// it is what keeps a rename of `src` away from `src-notes/a.ts`.
export const rekeyPath = (path: string, from: string, to: string) =>
  path === from || path.startsWith(`${from}/`) ? to + path.slice(from.length) : path
