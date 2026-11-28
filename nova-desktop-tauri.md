
## Composer attachment chips (Nova-Desktop, 2026-11)
- Attachments no longer live in the draft text: `Composer` keeps a per-chat `attached` list (path + `sketch` flag), renders it as chips via `src/components/AttachmentChip.tsx`, and `attachmentPrompt` folds the paths into the prompt only at send time. Slash commands never carry paths.
- Chip meta/name logic is pure in `src/lib/attachments.ts` (`attachmentName`, `attachmentMeta`, `isSketch`, `isImage`) with node:test cases — keep new chip wording there, not in JSX.
- Only sketches (`.nova/attachments/*.png`, written by `save_sketch`) get the pencil: it reopens `SketchDialog` with `edit={path}`, which paints the saved PNG as the canvas underlay and writes a *new* PNG, so the composer swaps the chip.
- Thumbnails and pixel sizes come from `readFileDataUrl` + an `Image` probe in the frontend; paths outside the workspace fail `guard.resolve` and fall back to a glyph — no Rust work was needed.