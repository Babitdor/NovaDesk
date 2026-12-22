import { useContext, useMemo, useState, type FormEvent } from 'react'

import type {
  CalloutProps, CardsProps, ChartProps, ChoicesProps, Field, FileProps, FormProps, KanbanProps, MapProps,
  MediaProps, MindNode, MindmapProps, PanelsProps, ProgressProps, TableProps, TimelineProps,
} from '../../lib/genui'
import { openLink } from '../../lib/ipc'
import { Markdown } from '../Markdown'
import { Chart } from './Chart'
import { CopyButton } from './Code'
import { BlockKey, readSent, useGenUI, writeSent } from './context'
import { MathBlock } from './Diagrams'

/// Sends once: a button that already sent says so instead of sending again,
/// also after a reload.
function useSend() {
  const actions = useGenUI()
  const block = useContext(BlockKey)
  const [sent, setSent] = useState<string | null>(() => block ? readSent(block) : null)
  return {
    sent, can: !!actions && sent === null,
    send: (key: string, text: string) => {
      if (!actions || sent !== null) return
      setSent(key)
      if (block) writeSent(block, key)
      actions.send(text)
    },
  }
}

const toCsv = (rows: string[][]) => rows.map((r) => r.map((v) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v).join(',')).join('\n')
const PAGE = 50

function Table({ title, columns, rows: initial, editable }: TableProps) {
  const [rows, setRows] = useState(initial)
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const { send, can, sent } = useSend()
  const edited = rows !== initial
  const view = useMemo(() => {
    const q = query.trim().toLowerCase()
    let out = rows.map((row, index) => ({ row, index }))
    if (q) out = out.filter(({ row }) => row.some((v) => v.toLowerCase().includes(q)))
    if (sort) {
      const numeric = columns[sort.col].numeric
      const value = (v: string) => numeric ? Number(v.replace(/[,$%]/g, '')) || 0 : v.toLowerCase()
      out = [...out].sort((a, b) => {
        const x = value(a.row[sort.col]), y = value(b.row[sort.col])
        return (x < y ? -1 : x > y ? 1 : 0) * sort.dir
      })
    }
    return out
  }, [rows, query, sort, columns])
  const pages = Math.max(1, Math.ceil(view.length / PAGE))
  const shown = view.slice(page * PAGE, page * PAGE + PAGE)
  const header = columns.map((c) => c.label)
  return (
    <figure className="genui-card genui-table">
      <header>
        {title && <figcaption>{title}</figcaption>}
        <div className="genui-tools">
          {rows.length > 8 && <input type="search" placeholder="Filter" aria-label="Filter rows" value={query}
            onChange={(event) => { setQuery(event.target.value); setPage(0) }} />}
          <CopyButton text={toCsv([header, ...rows])} label="Copy CSV" />
          {editable && edited && <button type="button" className="genui-tool is-primary" disabled={!can}
            onClick={() => send('table', `Here is the table${title ? ` "${title}"` : ''} with my edits:\n\n\`\`\`table\n${toCsv([header, ...rows])}\n\`\`\``)}>
            {sent ? 'Sent' : 'Send edits'}
          </button>}
        </div>
      </header>
      <div className="genui-scroll">
        <table>
          <thead><tr>{columns.map((c, k) => <th key={k} data-numeric={c.numeric || undefined}
            aria-sort={sort?.col === k ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>
            <button type="button" onClick={() => setSort(sort?.col === k ? (sort.dir === 1 ? { col: k, dir: -1 } : null) : { col: k, dir: 1 })}>
              {c.label}<span aria-hidden="true">{sort?.col === k ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}</span>
            </button>
          </th>)}</tr></thead>
          <tbody>{shown.map(({ row, index }) => <tr key={index}>{row.map((v, k) =>
            <td key={k} data-numeric={columns[k].numeric || undefined}>
              {editable ? <input value={v} aria-label={`${columns[k].label}, row ${index + 1}`}
                onChange={(event) => setRows((current) => current.map((r, i) => i === index ? r.map((c, j) => j === k ? event.target.value : c) : r))} /> : v}
            </td>)}</tr>)}</tbody>
        </table>
      </div>
      {(pages > 1 || query) && <footer>
        <span>{view.length} of {rows.length} rows</span>
        {pages > 1 && <span className="genui-pager">
          <button type="button" className="genui-tool" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          {page + 1} / {pages}
          <button type="button" className="genui-tool" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</button>
        </span>}
      </footer>}
    </figure>
  )
}

function Cards({ title, items }: CardsProps) {
  const { send, can, sent } = useSend()
  return (
    <section className="genui-cards" aria-label={title || 'Cards'}>
      {title && <h4>{title}</h4>}
      <div className="genui-card-grid">
        {items.map((c, k) => <article key={k} className="genui-card genui-info" data-highlight={c.highlight || undefined}>
          {c.badge && <span className="genui-badge">{c.badge}</span>}
          {c.title && <h5>{c.title}</h5>}
          {c.subtitle && <small>{c.subtitle}</small>}
          {c.stats.length > 0 && <dl>{c.stats.map((s, i) => <div key={i}><dt>{s.label}</dt><dd>{s.value}</dd></div>)}</dl>}
          {c.body && <Markdown text={c.body} />}
          {c.bullets.length > 0 && <ul>{c.bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>}
          {c.send && <button type="button" className="genui-tool is-primary" disabled={!can} onClick={() => send(String(k), c.send)}>
            {sent === String(k) ? 'Sent' : 'Choose'}
          </button>}
        </article>)}
      </div>
    </section>
  )
}

function Timeline({ title, items }: TimelineProps) {
  return (
    <figure className="genui-card genui-timeline">
      {title && <figcaption>{title}</figcaption>}
      <ol>{items.map((e, k) => <li key={k} data-status={e.status || undefined}>
        <i aria-hidden="true" />
        <div>
          {e.time && <time>{e.time}</time>}
          <strong>{e.title}</strong>
          {e.body && <Markdown text={e.body} />}
        </div>
      </li>)}</ol>
    </figure>
  )
}

function Progress({ title, items }: ProgressProps) {
  return (
    <figure className="genui-card genui-progress">
      {title && <figcaption>{title}</figcaption>}
      {items.map((bar, k) => {
        const pct = Math.round((bar.value / bar.max) * 100)
        return <div key={k} className="genui-bar">
          <span>{bar.label}</span><b>{bar.max === 100 ? `${pct}%` : `${bar.value} / ${bar.max}`}</b>
          <div role="progressbar" aria-label={bar.label} aria-valuenow={bar.value} aria-valuemin={0} aria-valuemax={bar.max}>
            <i style={{ width: `${pct}%` }} />
          </div>
        </div>
      })}
    </figure>
  )
}

function Kanban({ title, columns: initial }: KanbanProps) {
  const [columns, setColumns] = useState(initial)
  const [drag, setDrag] = useState<{ col: number; card: number } | null>(null)
  const { send, can, sent } = useSend()
  const move = (to: number) => {
    if (!drag || drag.col === to) return
    setColumns((current) => {
      const card = current[drag.col].cards[drag.card]
      return current.map((c, k) => k === drag.col ? { ...c, cards: c.cards.filter((_, i) => i !== drag.card) }
        : k === to ? { ...c, cards: [...c.cards, card] } : c)
    })
    setDrag(null)
  }
  const summary = columns.map((c) => `**${c.title}**\n${c.cards.map((t) => `- ${t.title}`).join('\n') || '- (empty)'}`).join('\n\n')
  return (
    <figure className="genui-card genui-kanban">
      <header>
        {title && <figcaption>{title}</figcaption>}
        {columns !== initial && <button type="button" className="genui-tool is-primary" disabled={!can}
          onClick={() => send('board', `I rearranged the board${title ? ` "${title}"` : ''}:\n\n${summary}`)}>{sent ? 'Sent' : 'Send board'}</button>}
      </header>
      <div className="genui-columns">
        {columns.map((c, k) => <section key={k} onDragOver={(event) => event.preventDefault()} onDrop={() => move(k)}
          data-target={drag && drag.col !== k ? true : undefined}>
          <h5>{c.title}<small>{c.cards.length}</small></h5>
          {c.cards.map((t, i) => <article key={i} draggable onDragStart={() => setDrag({ col: k, card: i })} onDragEnd={() => setDrag(null)}>
            {t.tag && <span className="genui-badge">{t.tag}</span>}
            <strong>{t.title}</strong>
            {t.body && <p>{t.body}</p>}
          </article>)}
        </section>)}
      </div>
    </figure>
  )
}

function MindBranch({ node, depth }: { node: MindNode; depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  return <li>
    <button type="button" className="genui-node" data-depth={Math.min(depth, 3)} aria-expanded={node.children.length ? open : undefined}
      onClick={() => setOpen(!open)}>{node.label}{node.children.length > 0 && !open && <small> +{node.children.length}</small>}</button>
    {open && node.children.length > 0 && <ul>{node.children.map((c, k) => <MindBranch key={k} node={c} depth={depth + 1} />)}</ul>}
  </li>
}

function Mindmap({ title, root }: MindmapProps) {
  return <figure className="genui-card genui-mindmap">
    {title && <figcaption>{title}</figcaption>}
    <div className="genui-scroll"><ul className="genui-tree"><MindBranch node={root} depth={0} /></ul></div>
  </figure>
}

function FieldInput({ field, value, set }: { field: Field; value: Field['value']; set: (v: Field['value']) => void }) {
  const id = `f-${field.name}`
  switch (field.type) {
    case 'textarea': return <textarea id={id} value={String(value)} placeholder={field.placeholder} onChange={(e) => set(e.target.value)} rows={3} />
    case 'select': return <select id={id} value={String(value)} onChange={(e) => set(e.target.value)}>{field.options.map((o) => <option key={o}>{o}</option>)}</select>
    case 'radio': return <div className="genui-radios" role="radiogroup" aria-label={field.label}>{field.options.map((o) =>
      <label key={o}><input type="radio" name={id} checked={value === o} onChange={() => set(o)} />{o}</label>)}</div>
    case 'checkbox': return <input id={id} type="checkbox" checked={value === true} onChange={(e) => set(e.target.checked)} />
    case 'slider': return <span className="genui-slider">
      <input id={id} type="range" min={field.min ?? 0} max={field.max ?? 100} step={field.step ?? 1} value={Number(value)} onChange={(e) => set(Number(e.target.value))} />
      <output htmlFor={id}>{String(value)}</output>
    </span>
    case 'number': return <input id={id} type="number" min={field.min} max={field.max} step={field.step} value={String(value)}
      onChange={(e) => set(e.target.value === '' ? '' : Number(e.target.value))} />
    default: return <input id={id} type={field.type} value={String(value)} placeholder={field.placeholder} onChange={(e) => set(e.target.value)} />
  }
}

function Form({ title, description, fields, submit }: FormProps) {
  const { send, can, sent } = useSend()
  // A sent form shows what was sent: its key is the values themselves.
  const [values, setValues] = useState<Record<string, Field['value']>>(() => {
    try { if (sent) return JSON.parse(sent) as Record<string, Field['value']> } catch { /* An older key: fall back to defaults. */ }
    return Object.fromEntries(fields.map((f) => [f.name, f.value]))
  })
  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    const lines = fields.map((f) => `- ${f.label}: ${f.type === 'checkbox' ? (values[f.name] ? 'yes' : 'no') : String(values[f.name]) || '(blank)'}`)
    send(JSON.stringify(values), `${title ? `${title}:` : 'My answers:'}\n${lines.join('\n')}`)
  }
  return (
    <form className="genui-card genui-form" onSubmit={onSubmit}>
      {title && <h4>{title}</h4>}
      {description && <p>{description}</p>}
      <fieldset disabled={!!sent}>
        {fields.map((f) => <div key={f.name} className="genui-field" data-type={f.type}>
          <label htmlFor={`f-${f.name}`}>{f.label}</label>
          <FieldInput field={f} value={values[f.name]} set={(v) => setValues((current) => ({ ...current, [f.name]: v }))} />
        </div>)}
      </fieldset>
      <button type="submit" className="genui-tool is-primary" disabled={!can}>{sent ? 'Sent' : submit}</button>
    </form>
  )
}

function Choices({ prompt, options }: ChoicesProps) {
  const { send, can, sent } = useSend()
  return <div className="genui-choices" role="group" aria-label={prompt || 'Choices'}>
    {prompt && <p>{prompt}</p>}
    <div>{options.map((o, k) => <button key={k} type="button" disabled={!can} data-chosen={sent === String(k) || undefined}
      onClick={() => send(String(k), o.send)}>{o.label}</button>)}</div>
  </div>
}

function Panel({ item, index }: { item: PanelsProps['items'][number]; index: number }) {
  const block = useContext(BlockKey)
  return item.component
    ? <BlockKey value={`${block}.${index}`}><GenComponent lang={item.component.lang} props={item.component.props} /></BlockKey>
    : <Markdown text={item.markdown} />
}

function Tabs({ title, items }: PanelsProps) {
  const [tab, setTab] = useState(0)
  return <figure className="genui-card genui-tabs">
    {title && <figcaption>{title}</figcaption>}
    <div role="tablist">{items.map((p, k) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{p.label}</button>)}</div>
    <div role="tabpanel"><Panel item={items[tab]} index={tab} /></div>
  </figure>
}

function Accordion({ title, items }: PanelsProps) {
  return <section className="genui-accordion" aria-label={title || 'Sections'}>
    {title && <h4>{title}</h4>}
    {items.map((p, k) => <details key={k} className="genui-card"><summary>{p.label}</summary><Panel item={p} index={k} /></details>)}
  </section>
}

function Callout({ tone, title, body }: CalloutProps) {
  return <aside className="genui-callout" data-tone={tone} role={tone === 'danger' || tone === 'warning' ? 'alert' : 'note'}>
    {title && <strong>{title}</strong>}
    {body && <Markdown text={body} />}
  </aside>
}

function GeoMap({ title, places, zoom }: MapProps) {
  const [focus, setFocus] = useState(0)
  const place = places[focus]
  const lats = places.map((p) => p.lat), lons = places.map((p) => p.lon)
  const span = 360 / 2 ** zoom
  const bbox = places.length > 1
    ? [Math.min(...lons) - 0.05, Math.min(...lats) - 0.05, Math.max(...lons) + 0.05, Math.max(...lats) + 0.05]
    : [place.lon - span, place.lat - span / 2, place.lon + span, place.lat + span / 2]
  const src = `https://www.openstreetmap.org/export/embed.html?bbox=${bbox.map((n) => n.toFixed(5)).join('%2C')}&layer=mapnik&marker=${place.lat}%2C${place.lon}`
  return <figure className="genui-card genui-map">
    {title && <figcaption>{title}</figcaption>}
    {/* OpenStreetMap's own origin, never ours: its scripts cannot reach the app. */}
    <iframe title={title || 'Map'} src={src} sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" loading="lazy" />
    <footer>
      {places.length > 1 && places.map((p, k) => <button key={k} type="button" className="genui-tool" aria-pressed={k === focus} onClick={() => setFocus(k)}>{p.name || `${p.lat}, ${p.lon}`}</button>)}
      <button type="button" className="genui-tool" onClick={() => void openLink(`https://www.openstreetmap.org/?mlat=${place.lat}&mlon=${place.lon}#map=${zoom}/${place.lat}/${place.lon}`)}>Open map</button>
    </footer>
  </figure>
}

function Media({ kind, src, caption }: MediaProps) {
  // Remote media waits for a click: loading it tells that server the user's address.
  const [load, setLoad] = useState(src.startsWith('data:'))
  const host = src.startsWith('data:') ? '' : new URL(src).host
  return <figure className="genui-card genui-media">
    {!load ? <button type="button" className="genui-load" onClick={() => setLoad(true)}>Load {kind} from {host}</button>
      : kind === 'video' ? <video src={src} controls preload="metadata" />
        : kind === 'audio' ? <audio src={src} controls preload="metadata" />
          : <img src={src} alt={caption} referrerPolicy="no-referrer" />}
    {caption && <figcaption>{caption}</figcaption>}
  </figure>
}

function FileLink({ path, label }: FileProps) {
  const actions = useGenUI()
  return <button type="button" className="genui-file" disabled={!actions} onClick={() => actions?.openFile(path)} title={path}>
    <span aria-hidden="true">▤</span><span>{label}</span><small>Open in Files</small>
  </button>
}

/// The renderer for each registry entry. Props are already validated.
export function GenComponent({ lang, props }: { lang: string; props: unknown }) {
  switch (lang) {
    case 'chart': return <Chart {...props as ChartProps} />
    case 'table': return <Table {...props as TableProps} />
    case 'cards': return <Cards {...props as CardsProps} />
    case 'timeline': return <Timeline {...props as TimelineProps} />
    case 'progress': return <Progress {...props as ProgressProps} />
    case 'kanban': return <Kanban {...props as KanbanProps} />
    case 'mindmap': return <Mindmap {...props as MindmapProps} />
    case 'form': return <Form {...props as FormProps} />
    case 'choices': return <Choices {...props as ChoicesProps} />
    case 'tabs': return <Tabs {...props as PanelsProps} />
    case 'accordion': return <Accordion {...props as PanelsProps} />
    case 'callout': return <Callout {...props as CalloutProps} />
    case 'map': return <GeoMap {...props as MapProps} />
    case 'media': return <Media {...props as MediaProps} />
    case 'file': return <FileLink {...props as FileProps} />
    case 'math': return <MathBlock tex={props as string} />
    default: return null
  }
}
