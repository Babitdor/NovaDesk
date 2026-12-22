/// The generative-UI protocol: how a reply asks for more than text.
///
/// A component is a fenced block whose info string names it, with a JSON (or,
/// for diagrams, math and pages, a plain-text) body:
///
///     ```chart
///     {"type": "bar", "labels": ["Q1", "Q2"], "series": [{"name": "Sales", "data": [3, 5]}]}
///     ```
///
/// Fences because every harness already writes them, they stream as plain text,
/// they copy as something readable, and a block that does not parse or validate
/// simply shows as the code block it is. Artifacts use the same shape with
/// attributes on the info string (`artifact id=calc title="Loan calculator" kind=html`);
/// writing the same id again is a new version of that artifact.
///
/// This module is pure: splitting a reply into segments, reading info strings and
/// validating component bodies. The renderers live in components/genui.

export type Segment =
  | { kind: 'markdown'; text: string }
  /// `done` is false for a block still streaming: its closing fence has not arrived.
  | { kind: 'block'; lang: string; attrs: Record<string, string>; body: string; done: boolean }

const OPEN = /^ {0,3}(`{3,}|~{3,})([^`]*)$/

/// Splits a reply into Markdown and fenced blocks. `$$ … $$` on their own lines
/// become `math` blocks too, the way people write display math.
export function segments(text: string): Segment[] {
  const out: Segment[] = []
  const lines = text.split('\n')
  let prose: string[] = []
  const flush = () => {
    if (prose.join('').trim()) out.push({ kind: 'markdown', text: prose.join('\n') })
    prose = []
  }
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i])
    const math = lines[i].trim().startsWith('$$')
    if (!open && !math) {
      prose.push(lines[i])
      continue
    }
    if (math) {
      const first = lines[i].trim().slice(2)
      if (first.endsWith('$$') && first.length >= 2) {  // $$ x $$ on one line
        flush()
        out.push({ kind: 'block', lang: 'math', attrs: {}, body: first.slice(0, -2).trim(), done: true })
        continue
      }
      const body = [first]
      let j = i + 1
      while (j < lines.length && !lines[j].trim().endsWith('$$')) body.push(lines[j++])
      if (j < lines.length) body.push(lines[j].trim().slice(0, -2))
      flush()
      out.push({ kind: 'block', lang: 'math', attrs: {}, body: body.join('\n').trim(), done: j < lines.length })
      i = j
      continue
    }
    const [, fence, info] = open!
    const close = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`)
    const body: string[] = []
    let j = i + 1
    while (j < lines.length && !close.test(lines[j])) body.push(lines[j++])
    flush()
    const { lang, attrs } = parseInfo(info)
    out.push({ kind: 'block', lang, attrs, body: body.join('\n'), done: j < lines.length })
    i = j
  }
  flush()
  return out
}

/// `artifact id=calc title="Loan calculator"` → lang and attributes. Values may
/// be bare words or double-quoted; the first bare word is the language.
export function parseInfo(info: string): { lang: string; attrs: Record<string, string> } {
  const attrs: Record<string, string> = {}
  let lang = ''
  for (const match of info.trim().matchAll(/([\w:.-]+)(?:=("(?:[^"\\]|\\.)*"|\S+))?/g)) {
    const [, key, raw] = match
    if (raw === undefined) {
      if (!lang) lang = key.toLowerCase()
      continue
    }
    attrs[key.toLowerCase()] = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : raw
  }
  return { lang, attrs }
}

// ---------------------------------------------------------------------------
// Component schemas. Each validator takes the parsed JSON and returns the props
// its renderer draws, or throws with a reason the fallback can show. Hand-written
// rather than a schema library: the shapes are small, and a validator that also
// normalizes (a bare string where an object was expected, a number as a string)
// is kinder to model output than a strict schema.
// ---------------------------------------------------------------------------

type Json = unknown
const fail = (why: string): never => { throw new Error(why) }
const obj = (value: Json, what: string): Record<string, Json> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, Json> : fail(`${what} must be an object`)
const arr = (value: Json, what: string): Json[] => Array.isArray(value) ? value : fail(`${what} must be a list`)
const str = (value: Json, fallback = ''): string =>
  typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : fallback
const num = (value: Json, what: string): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) ? n : fail(`${what} must be a number`)
}
const optNum = (value: Json): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) ? n : undefined
}
const MAX_ITEMS = 2000

export type ChartProps = {
  type: 'bar' | 'line' | 'area' | 'pie' | 'donut' | 'scatter'
  title: string
  labels: string[]
  series: { name: string; data: number[]; points?: [number, number][] }[]
  unit: string
  stacked: boolean
}

function chart(json: Json): ChartProps {
  const o = obj(json, 'chart')
  const type = str(o.type, 'bar') as ChartProps['type']
  if (!['bar', 'line', 'area', 'pie', 'donut', 'scatter'].includes(type)) fail(`unknown chart type ${type}`)
  let series = arr(o.series ?? (o.data ? [{ name: str(o.title), data: o.data }] : undefined), 'series')
  if (series.length === 0 || series.length > 24) fail('series must hold 1 to 24 entries')
  series = series.slice(0, 24)
  const parsed = series.map((entry, index) => {
    const s = obj(entry, `series ${index + 1}`)
    const data = arr(s.data, `series ${index + 1} data`).slice(0, MAX_ITEMS)
    if (type === 'scatter') {
      const points = data.map((p, k): [number, number] => {
        const pair = Array.isArray(p) ? p : [obj(p, 'point').x, obj(p, 'point').y]
        return [num(pair[0], `point ${k + 1} x`), num(pair[1], `point ${k + 1} y`)]
      })
      return { name: str(s.name, `Series ${index + 1}`), data: points.map((p) => p[1]), points }
    }
    return { name: str(s.name, `Series ${index + 1}`), data: data.map((v, k) => num(v, `value ${k + 1}`)) }
  })
  const longest = Math.max(...parsed.map((s) => s.data.length))
  const labels = (Array.isArray(o.labels) ? o.labels : Array.from({ length: longest }, (_, k) => k + 1)).map((l) => str(l))
  return { type, title: str(o.title), labels, series: parsed, unit: str(o.unit), stacked: o.stacked === true }
}

export type Column = { key: string; label: string; numeric: boolean }
export type TableProps = { title: string; columns: Column[]; rows: string[][]; editable: boolean }

/// CSV for a table body that is not JSON: the first row is the header.
export function csv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], cell = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++ }
      else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === ',' || c === '\t') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(cell); cell = ''
      if (row.some((v) => v.trim())) rows.push(row)
      row = []
    } else cell += c
  }
  row.push(cell)
  if (row.some((v) => v.trim())) rows.push(row)
  return rows
}

function table(json: Json): TableProps {
  if (typeof json === 'string') {
    const [head, ...rest] = csv(json)
    if (!head) fail('the table is empty')
    json = { columns: head, rows: rest }
  }
  const o = obj(json, 'table')
  const rawRows = arr(o.rows ?? o.data, 'rows').slice(0, MAX_ITEMS)
  let columns: Column[] = Array.isArray(o.columns)
    ? o.columns.map((c, k) => typeof c === 'object' && c
      ? { key: str((c as Record<string, Json>).key, str((c as Record<string, Json>).label, `c${k}`)), label: str((c as Record<string, Json>).label, str((c as Record<string, Json>).key)), numeric: false }
      : { key: str(c), label: str(c), numeric: false })
    : []
  if (!columns.length) {
    const first = rawRows[0]
    if (first && typeof first === 'object' && !Array.isArray(first)) columns = Object.keys(first).map((k) => ({ key: k, label: k, numeric: false }))
    else fail('the table needs columns')
  }
  const rows = rawRows.map((r) => Array.isArray(r)
    ? columns.map((_, k) => str(r[k]))
    : columns.map((c) => str(obj(r, 'row')[c.key])))
  columns = columns.map((c, k) => ({
    ...c, numeric: rows.length > 0 && rows.every((r) => r[k] === '' || Number.isFinite(Number(r[k].replace(/[,$%]/g, '')))),
  }))
  return { title: str(o.title), columns, rows, editable: o.editable === true }
}

export type Card = { title: string; subtitle: string; body: string; badge: string; bullets: string[]; stats: { label: string; value: string }[]; highlight: boolean; send: string }
export type CardsProps = { title: string; items: Card[] }

function cards(json: Json): CardsProps {
  const o = Array.isArray(json) ? { items: json } : obj(json, 'cards')
  const items = arr(o.items ?? o.cards, 'items').slice(0, 48).map((entry, k) => {
    const c = typeof entry === 'string' ? { title: entry } : obj(entry, `card ${k + 1}`)
    return {
      title: str(c.title), subtitle: str(c.subtitle), body: str(c.body ?? c.description), badge: str(c.badge),
      bullets: Array.isArray(c.bullets) ? c.bullets.map((b) => str(b)) : Array.isArray(c.features) ? c.features.map((b) => str(b)) : [],
      stats: Array.isArray(c.stats) ? c.stats.map((s) => ({ label: str(obj(s, 'stat').label), value: str(obj(s, 'stat').value) })) : [],
      highlight: c.highlight === true, send: str(c.send),
    }
  })
  if (!items.length) fail('cards needs at least one item')
  return { title: str(o.title), items }
}

export type TimelineProps = { title: string; items: { time: string; title: string; body: string; status: 'done' | 'active' | 'todo' | '' }[] }

function timeline(json: Json): TimelineProps {
  const o = Array.isArray(json) ? { items: json } : obj(json, 'timeline')
  const items = arr(o.items ?? o.events ?? o.steps, 'items').slice(0, 200).map((entry, k) => {
    const e = typeof entry === 'string' ? { title: entry } : obj(entry, `event ${k + 1}`)
    const status = str(e.status)
    return { time: str(e.time ?? e.date), title: str(e.title ?? e.label), body: str(e.body ?? e.description),
      status: (['done', 'active', 'todo'].includes(status) ? status : '') as TimelineProps['items'][number]['status'] }
  })
  if (!items.length) fail('timeline needs at least one item')
  return { title: str(o.title), items }
}

export type ProgressProps = { title: string; items: { label: string; value: number; max: number }[] }

function progress(json: Json): ProgressProps {
  const o = Array.isArray(json) ? { items: json } : obj(json, 'progress')
  const items = arr(o.items ?? (o.value !== undefined ? [o] : undefined), 'items').slice(0, 100).map((entry, k) => {
    const e = obj(entry, `bar ${k + 1}`)
    const max = optNum(e.max) ?? 100
    return { label: str(e.label ?? e.title), value: Math.max(0, Math.min(max, num(e.value, `bar ${k + 1} value`))), max: max > 0 ? max : 100 }
  })
  return { title: str(o.title), items }
}

export type KanbanProps = { title: string; columns: { title: string; cards: { title: string; body: string; tag: string }[] }[] }

function kanban(json: Json): KanbanProps {
  const o = obj(json, 'kanban')
  const columns = arr(o.columns, 'columns').slice(0, 12).map((entry, k) => {
    const c = obj(entry, `column ${k + 1}`)
    return { title: str(c.title, `Column ${k + 1}`), cards: arr(c.cards ?? c.items ?? [], 'cards').slice(0, 200).map((card) => {
      const t = typeof card === 'string' ? { title: card } : obj(card, 'card')
      return { title: str(t.title), body: str(t.body ?? t.description), tag: str(t.tag ?? t.label) }
    }) }
  })
  if (!columns.length) fail('kanban needs columns')
  return { title: str(o.title), columns }
}

export type MindNode = { label: string; children: MindNode[] }
export type MindmapProps = { title: string; root: MindNode }

function mindNode(value: Json, depth: number): MindNode {
  if (depth > 8) fail('the mind map is nested too deeply')
  if (typeof value === 'string') return { label: value, children: [] }
  const n = obj(value, 'node')
  return { label: str(n.label ?? n.title ?? n.name), children: Array.isArray(n.children) ? n.children.slice(0, 40).map((c) => mindNode(c, depth + 1)) : [] }
}

function mindmap(json: Json): MindmapProps {
  const o = obj(json, 'mindmap')
  return { title: str(o.title), root: mindNode(o.root ?? o, 0) }
}

export type Field = {
  name: string; label: string
  type: 'text' | 'number' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'slider' | 'date'
  options: string[]; min?: number; max?: number; step?: number; value: string | number | boolean; placeholder: string
}
export type FormProps = { title: string; description: string; fields: Field[]; submit: string }

function form(json: Json): FormProps {
  const o = obj(json, 'form')
  const types = ['text', 'number', 'textarea', 'select', 'radio', 'checkbox', 'slider', 'date']
  const fields = arr(o.fields, 'fields').slice(0, 40).map((entry, k): Field => {
    const f = obj(entry, `field ${k + 1}`)
    const type = (types.includes(str(f.type)) ? str(f.type) : 'text') as Field['type']
    const options = Array.isArray(f.options) ? f.options.map((v) => str(v)) : []
    if ((type === 'select' || type === 'radio') && !options.length) fail(`field ${k + 1} needs options`)
    const fallback = type === 'checkbox' ? false : type === 'slider' || type === 'number' ? optNum(f.min) ?? 0 : type === 'select' || type === 'radio' ? options[0] : ''
    const raw = f.value ?? f.default
    const value = type === 'checkbox' ? raw === true : type === 'slider' || type === 'number' ? optNum(raw) ?? fallback : str(raw, fallback as string)
    return { name: str(f.name, str(f.label, `field${k + 1}`)), label: str(f.label, str(f.name)), type, options,
      min: optNum(f.min), max: optNum(f.max), step: optNum(f.step), value, placeholder: str(f.placeholder) }
  })
  if (!fields.length) fail('form needs fields')
  return { title: str(o.title), description: str(o.description), fields, submit: str(o.submit, 'Send') }
}

export type ChoicesProps = { prompt: string; options: { label: string; send: string }[] }

function choices(json: Json): ChoicesProps {
  const o = Array.isArray(json) ? { options: json } : obj(json, 'choices')
  const options = arr(o.options ?? o.buttons, 'options').slice(0, 12).map((entry) => {
    const b = typeof entry === 'string' ? { label: entry } : obj(entry, 'option')
    return { label: str(b.label), send: str(b.send ?? b.message, str(b.label)) }
  })
  if (!options.length) fail('choices needs options')
  return { prompt: str(o.prompt ?? o.title), options }
}

/// Tabs and accordion sections hold Markdown, or a nested component as
/// `{"component": "chart", ...props}`.
export type Panel = { label: string; markdown: string; component?: { lang: string; props: unknown } }
export type PanelsProps = { title: string; items: Panel[] }

function panels(json: Json, depth: number): PanelsProps {
  const o = Array.isArray(json) ? { items: json } : obj(json, 'panels')
  const items = arr(o.items ?? o.tabs ?? o.sections, 'items').slice(0, 24).map((entry, k): Panel => {
    const p = obj(entry, `section ${k + 1}`)
    const label = str(p.label ?? p.title, `Section ${k + 1}`)
    const content = p.content ?? p.body ?? ''
    if (content && typeof content === 'object' && !Array.isArray(content)) {
      const lang = str((content as Record<string, Json>).component ?? (content as Record<string, Json>).type)
      const spec = REGISTRY[lang]
      if (spec && !spec.text && depth < 3) return { label, markdown: '', component: { lang, props: spec.validate(content, depth + 1) } }
    }
    return { label, markdown: str(content) }
  })
  if (!items.length) fail('needs at least one section')
  return { title: str(o.title), items }
}

export type CalloutProps = { tone: 'info' | 'success' | 'warning' | 'danger'; title: string; body: string }

function callout(json: Json): CalloutProps {
  const o = obj(json, 'callout')
  const tone = str(o.tone ?? o.type, 'info')
  return { tone: (['info', 'success', 'warning', 'danger'].includes(tone) ? tone : 'info') as CalloutProps['tone'], title: str(o.title), body: str(o.body ?? o.text) }
}

export type Place = { name: string; lat: number; lon: number }
export type MapProps = { title: string; places: Place[]; zoom: number }

function map(json: Json): MapProps {
  const o = obj(json, 'map')
  const list = Array.isArray(o.places) ? o.places : [o]
  const places = list.slice(0, 50).map((entry, k) => {
    const p = obj(entry, `place ${k + 1}`)
    const lat = num(p.lat ?? p.latitude, `place ${k + 1} lat`), lon = num(p.lon ?? p.lng ?? p.longitude, `place ${k + 1} lon`)
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) fail(`place ${k + 1} is off the map`)
    return { name: str(p.name ?? p.label), lat, lon }
  })
  return { title: str(o.title), places, zoom: Math.max(1, Math.min(18, optNum(o.zoom) ?? 13)) }
}

export type MediaProps = { kind: 'image' | 'video' | 'audio'; src: string; caption: string }

function media(json: Json): MediaProps {
  const o = obj(json, 'media')
  const src = str(o.src ?? o.url)
  if (!/^https:\/\/\S+$/i.test(src) && !/^data:(image|audio|video)\/[\w.+-]+;base64,/i.test(src)) fail('media needs an https or data URL')
  const kind = str(o.kind ?? o.type, 'image')
  return { kind: (['image', 'video', 'audio'].includes(kind) ? kind : 'image') as MediaProps['kind'], src, caption: str(o.caption ?? o.alt) }
}

export type FileProps = { path: string; label: string }

function file(json: Json): FileProps {
  const o = typeof json === 'string' ? { path: json } : obj(json, 'file')
  const path = str(o.path)
  if (!path || path.includes('\0')) fail('file needs a path')
  return { path, label: str(o.label, path) }
}

type Spec = {
  /// Text-bodied components get the raw body; the rest get parsed JSON.
  text?: boolean
  validate: (body: Json, depth: number) => unknown
  /// What the placeholder says while the block streams.
  pending: string
}

/// Every component the renderer knows. The names are what goes on the fence.
export const REGISTRY: Record<string, Spec> = {
  chart: { validate: chart, pending: 'Drawing chart' },
  table: { validate: table, pending: 'Building table' },
  cards: { validate: cards, pending: 'Laying out cards' },
  timeline: { validate: timeline, pending: 'Building timeline' },
  progress: { validate: progress, pending: 'Measuring progress' },
  kanban: { validate: kanban, pending: 'Building board' },
  mindmap: { validate: mindmap, pending: 'Mapping ideas' },
  form: { validate: form, pending: 'Building form' },
  choices: { validate: choices, pending: 'Preparing choices' },
  tabs: { validate: (b, d) => panels(b, d), pending: 'Building tabs' },
  accordion: { validate: (b, d) => panels(b, d), pending: 'Building sections' },
  callout: { validate: callout, pending: 'Writing note' },
  map: { validate: map, pending: 'Placing map' },
  media: { validate: media, pending: 'Loading media' },
  file: { validate: file, pending: 'Finding file' },
  math: { text: true, validate: (b) => str(b), pending: 'Typesetting' },
  mermaid: { text: true, validate: (b) => str(b), pending: 'Drawing diagram' },
}

export type Validated = { ok: true; props: unknown } | { ok: false; error: string }

/// Parses and validates one block for its component. Never throws.
export function validate(lang: string, body: string): Validated {
  const spec = REGISTRY[lang]
  if (!spec) return { ok: false, error: `unknown component ${lang}` }
  try {
    if (spec.text) return { ok: true, props: spec.validate(body.trim(), 0) }
    let json: Json
    try {
      json = JSON.parse(body)
    } catch {
      if (lang !== 'table') throw new Error('the block is not valid JSON')
      json = body  // A table may be CSV.
    }
    return { ok: true, props: spec.validate(json, 0) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

export const ARTIFACT_KINDS = ['html', 'react', 'markdown', 'slides', 'svg', 'mermaid', 'code'] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export type ArtifactVersion = { source: string; itemId: string; done: boolean; edited?: boolean; at?: number }
export type Artifact = { id: string; title: string; kind: ArtifactKind; language: string; versions: ArtifactVersion[] }

/// The artifact kind for a fence's attributes; a code artifact keeps its language.
export function artifactKind(attrs: Record<string, string>): { kind: ArtifactKind; language: string } {
  const raw = (attrs.kind ?? attrs.type ?? 'html').toLowerCase()
  if ((ARTIFACT_KINDS as readonly string[]).includes(raw)) return { kind: raw as ArtifactKind, language: attrs.language ?? attrs.lang ?? '' }
  if (raw === 'md' || raw === 'document' || raw === 'doc') return { kind: 'markdown', language: '' }
  if (raw === 'jsx' || raw === 'tsx') return { kind: 'react', language: '' }
  if (raw === 'presentation') return { kind: 'slides', language: '' }
  return { kind: 'code', language: raw }
}

/// An artifact's id, from its fence alone so the chat card and the pane agree.
/// One without an id or title is "artifact": its rewrites are its versions.
export const artifactSlug = (attrs: Record<string, string>): string =>
  (attrs.id ?? attrs.title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'artifact'

/// Every artifact in a transcript, each a list of versions in reply order: the
/// transcript is already saved, so artifacts persist with no store of their own.
/// User edits (kept beside the chat) slot in after the version they were made from.
export function collectArtifacts(
  items: { id: string; kind: string; text?: string }[],
  edits: Record<string, { source: string; base: number; at: number }[]> = {},
): Artifact[] {
  const found = new Map<string, Artifact>()
  for (const item of items) {
    if (item.kind !== 'assistant' || !item.text?.includes('artifact')) continue
    for (const segment of segments(item.text)) {
      if (segment.kind !== 'block' || segment.lang !== 'artifact') continue
      const id = artifactSlug(segment.attrs)
      const { kind, language } = artifactKind(segment.attrs)
      const artifact = found.get(id) ?? { id, title: segment.attrs.title ?? id, kind, language, versions: [] }
      artifact.title = segment.attrs.title ?? artifact.title
      artifact.kind = segment.attrs.kind || segment.attrs.type ? kind : artifact.kind
      artifact.language = language || artifact.language
      artifact.versions.push({ source: segment.body, itemId: item.id, done: segment.done })
      found.set(id, artifact)
    }
  }
  for (const artifact of found.values()) {
    const own = (edits[artifact.id] ?? []).slice().sort((a, b) => a.at - b.at)
    if (!own.length) continue
    const merged: ArtifactVersion[] = []
    artifact.versions.forEach((version, k) => {
      merged.push(version)
      for (const edit of own) if (edit.base === k + 1) merged.push({ source: edit.source, itemId: version.itemId, done: true, edited: true, at: edit.at })
    })
    artifact.versions = merged
  }
  return [...found.values()]
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/// JSON that is safe inside a <script>: no `</script>` or `<!--` can close it.
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

/// The page a sandboxed frame loads for an artifact or a code preview. Whole
/// documents are served as written; fragments get a minimal page in the app's
/// theme. React components are compiled in the frame (Babel from a CDN) and
/// imports resolve through esm.sh, so a component can `import` the packages a
/// model reaches for. The frame's own CSP (sandbox.rs) allows those CDNs and
/// nothing else to load, and no connection at all.
/// `window.nova.send(text)` in every generated page. It only posts to the
/// parent; the Artifacts pane shows the text and sends it only if the user
/// confirms, so a page can offer a message but never send one by itself.
const BRIDGE = `<script>window.nova={send:function(t){parent.postMessage({nova:'send',text:String(t).slice(0,4000)},'*')}}</script>`

export function artifactDocument(kind: 'html' | 'react', source: string, title: string, theme: 'dark' | 'light'): string {
  const head = BRIDGE + `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="color-scheme" content="${theme}"><title>${escapeHtml(title)}</title>`
    + `<style>html,body{margin:0}body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px}</style>`
  if (kind === 'html') {
    if (/^\s*(<!doctype|<html[\s>])/i.test(source)) {
      // A whole page keeps its markup; the bridge goes first in its head.
      const at = /<head[^>]*>/i.exec(source) ?? /<html[^>]*>/i.exec(source)
      return at ? source.slice(0, at.index + at[0].length) + BRIDGE + source.slice(at.index + at[0].length) : BRIDGE + source
    }
    return `<!doctype html><html><head>${head}</head><body>${source}</body></html>`
  }
  const imports = {
    react: 'https://esm.sh/react@19', 'react/': 'https://esm.sh/react@19/',
    'react-dom': 'https://esm.sh/react-dom@19', 'react-dom/': 'https://esm.sh/react-dom@19/',
  }
  return `<!doctype html><html><head>${head}
<script type="importmap">${scriptJson({ imports })}</script>
<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
<script src="https://cdn.jsdelivr.net/npm/@babel/standalone@7/babel.min.js"></script>
</head><body><div id="root"></div>
<script type="module">
const source = ${scriptJson(source)};
const fail = (error) => {
  const pre = document.createElement('pre');
  pre.style.cssText = 'color:#e5484d;white-space:pre-wrap;font:12px/1.5 ui-monospace,monospace;margin:0';
  pre.textContent = String((error && (error.stack || error.message)) || error);
  document.body.replaceChildren(pre);
};
window.addEventListener('error', (event) => fail(event.error || event.message));
try {
  let code = Babel.transform(source, { filename: 'App.tsx', presets: [['react', { runtime: 'automatic' }], ['typescript', { isTSX: true, allExtensions: true }]] }).code;
  // Bare imports other than React load from esm.sh, sharing this page's React.
  code = code.replace(/((?:from|import)\\s*\\(?\\s*)(["'])([^"'./][^"']*)\\2/g, (match, lead, quote, spec) =>
    /^(react|react-dom)(\\/|$)|^https?:/.test(spec) ? match : lead + quote + 'https://esm.sh/' + spec + '?external=react,react-dom' + quote);
  const mod = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  const App = mod.default ?? Object.values(mod).find((value) => typeof value === 'function');
  if (!App) throw new Error('The component needs a default export.');
  const { createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  createRoot(document.getElementById('root')).render(createElement(App));
} catch (error) { fail(error); }
</script></body></html>`
}

/// A page that runs a JavaScript block as a module and prints what it logs,
/// throws or returns: the run preview for ```js blocks.
export function scriptDocument(code: string, theme: 'dark' | 'light'): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="${theme}">
<style>body{margin:0;padding:10px 14px;font:12px/1.6 ui-monospace,Consolas,monospace}div{white-space:pre-wrap;border-bottom:1px solid #8883;padding:2px 0}.error{color:#e5484d}.warn{color:#d9a400}.muted{opacity:.6}</style>
</head><body><script type="module">
const print = (cls, parts) => {
  const line = document.createElement('div');
  line.className = cls;
  line.textContent = parts.map((p) => typeof p === 'string' ? p : (() => { try { return JSON.stringify(p, null, 2) ?? String(p) } catch { return String(p) } })()).join(' ');
  document.body.append(line);
};
for (const level of ['log', 'info', 'debug', 'warn', 'error']) console[level] = (...parts) => print(level === 'warn' || level === 'error' ? level : '', parts);
window.addEventListener('error', (event) => print('error', [String(event.error ?? event.message)]));
window.addEventListener('unhandledrejection', (event) => print('error', ['Unhandled rejection: ' + String(event.reason)]));
try {
  await import(URL.createObjectURL(new Blob([${scriptJson(code)}], { type: 'text/javascript' })));
  if (!document.body.children.length) print('muted', ['(no output)']);
} catch (error) { print('error', [String(error && error.stack || error)]); }
</script></body></html>`
}
