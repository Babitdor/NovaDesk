/// Picked files become prompt text: every harness already reads a path it is
/// given, so attaching is one line of the prompt and nothing in the protocol.
/// A path with whitespace is quoted so a shell-ish reader still sees one word.
export const attachmentPrompt = (draft: string, paths: string[]) => {
  if (!paths.length) return draft
  const list = paths.map((path) => /\s/.test(path) && !/^["'].*["']$/.test(path) ? `"${path}"` : path)
    .join(' ')
  const head = draft.trimEnd()
  return head ? head + ' ' + list : list
}

export type AttachmentRequest = { chatId: string; paths: string[]; nonce: string }

/// One picked file, folder or sketch waiting above the composer. `sketch` marks
/// the PNGs the drawing dialog wrote: the only ones the pencil can reopen.
export type Attachment = { path: string; sketch: boolean }

/// Sketches land in a fixed folder (see `save_sketch_png` in Rust), which is
/// what tells a redrawable sketch from any other picked PNG.
export const isSketch = (path: string) => /(^|\/)\.nova\/attachments\//.test(path)

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i

/// The last segment, which is what the chip is wide enough to show. Labels
/// arrive with forward slashes and no trailing one, except the workspace root.
export const attachmentName = (path: string) => {
  const trimmed = path.replace(/\/+$/, '')
  if (trimmed === '' || trimmed === '.') return './'
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

/// The second chip line: what the thing is, plus its pixel size once the
/// thumbnail decoded. A label with no extension reads as a folder — a relative
/// path cannot tell `src` from `Makefile`, and one wrong word costs less than
/// a stat round trip per chip.
export const attachmentMeta = (path: string, size?: { width: number; height: number }) => {
  const kind = isSketch(path) ? 'Sketch' : (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toUpperCase() || 'Folder'
  return size ? `${kind} · ${size.width} × ${size.height}` : kind
}

/// Images are the only chips with a thumbnail, so they are the only ones worth
/// a decode.
export const isImage = (path: string) => IMAGE.test(path)
