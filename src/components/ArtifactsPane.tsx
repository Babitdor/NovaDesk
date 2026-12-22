import { lazy, Suspense, useEffect, useMemo, useState } from 'react'

import type { ChatItem } from '../lib/chat'
import { artifactDocument, collectArtifacts, type Artifact, type ArtifactVersion } from '../lib/genui'
import { Markdown } from './Markdown'
import { CopyButton, Highlighted } from './genui/Code'
import { appTheme } from './genui/context'
import { MermaidBlock } from './genui/Diagrams'
import { SandboxFrame } from './genui/Sandbox'

const ArtifactEditor = lazy(() => import('./genui/ArtifactEditor').then((m) => ({ default: m.ArtifactEditor })))

/// User edits live beside the transcript, keyed by task and artifact; the
/// model's versions are the transcript itself.
type Edit = { source: string; base: number; at: number }
type Edits = Record<string, Record<string, Edit[]>>
const STORE = 'nova.artifacts.v1'
const loadEdits = (): Edits => { try { return JSON.parse(localStorage.getItem(STORE) ?? '{}') as Edits } catch { return {} } }

const EXT: Record<string, string> = { react: 'html', html: 'html', markdown: 'md', slides: 'md', svg: 'svg', mermaid: 'mmd' }
const LANG: Record<string, string> = { html: 'html', react: 'tsx', markdown: 'markdown', slides: 'markdown', svg: 'xml', mermaid: 'text' }
const languageOf = (a: Artifact) => a.kind === 'code' ? a.language || 'text' : LANG[a.kind]

/// A fence that outlasts every run of backticks inside the source.
const fence = (source: string) => '`'.repeat(Math.max(3, ...[...source.matchAll(/`+/g)].map((m) => m[0].length + 1)))

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

function Slides({ source }: { source: string }) {
  const slides = source.split(/^\s*---\s*$/m).map((s) => s.trim()).filter(Boolean)
  const [at, setAt] = useState(0)
  const index = Math.min(at, Math.max(slides.length - 1, 0))
  return <div className="artifact-slides" tabIndex={0} onKeyDown={(event) => {
    if (event.key === 'ArrowRight' || event.key === ' ') setAt(Math.min(index + 1, slides.length - 1))
    if (event.key === 'ArrowLeft') setAt(Math.max(index - 1, 0))
  }}>
    <div className="artifact-slide"><Markdown text={slides[index] ?? ''} /></div>
    <footer>
      <button type="button" className="genui-tool" disabled={index === 0} onClick={() => setAt(index - 1)}>Previous</button>
      <span>{index + 1} / {slides.length}</span>
      <button type="button" className="genui-tool" disabled={index >= slides.length - 1} onClick={() => setAt(index + 1)}>Next</button>
    </footer>
  </div>
}

function Preview({ artifact, version, onRequest }: { artifact: Artifact; version: ArtifactVersion; onRequest: (text: string) => void }) {
  const [mermaidError, setMermaidError] = useState('')
  const source = version.source
  switch (artifact.kind) {
    case 'html':
    case 'react':
      return <SandboxFrame className="artifact-frame" title={artifact.title} onSend={onRequest}
        html={artifactDocument(artifact.kind, source, artifact.title, appTheme())} />
    case 'markdown': return <div className="artifact-doc"><Markdown text={source} /></div>
    case 'slides': return <Slides source={source} />
    case 'svg': return <div className="artifact-doc artifact-image">
      <img alt={artifact.title} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`} />
    </div>
    case 'mermaid': return mermaidError
      ? <div className="artifact-doc"><p className="genui-note">{mermaidError}</p><pre><code>{source}</code></pre></div>
      : <div className="artifact-doc"><MermaidBlock code={source} onFail={setMermaidError} /></div>
    case 'code': return <pre className="artifact-source"><Highlighted lang={languageOf(artifact)} code={source} /></pre>
  }
}

type Mode = 'preview' | 'source' | 'edit'

/// The workspace beside the chat for what a reply built: pages, React apps,
/// documents, slides, diagrams and code. Every version the model wrote is kept
/// and so is every edit the user saved; asking for changes goes back to the
/// model as a message, and its answer arrives as the next version. The panel
/// keys it by task, so switching tasks starts it fresh.
export function ArtifactsPane({ items, chatId, open, onSend }: {
  items: ChatItem[]; chatId: string; open: { id: string; nonce: number } | null; onSend: (text: string) => void
}) {
  const [edits, setEdits] = useState<Edits>(loadEdits)
  const artifacts = useMemo(() => collectArtifacts(items, edits[chatId]), [items, edits, chatId])
  const [selected, setSelected] = useState<string | null>(open?.id ?? null)
  /// The version the user picked, or null to follow the newest.
  const [pinned, setPinned] = useState<{ id: string; index: number } | null>(null)
  const [mode, setMode] = useState<Mode>('preview')
  const [draft, setDraft] = useState<string | null>(null)
  const [full, setFull] = useState(false)
  const [ask, setAsk] = useState('')
  /// A message the page offered through window.nova.send, waiting for the user.
  const [offer, setOffer] = useState<string | null>(null)

  // A request to open an artifact resets the view to it, once per request.
  const [handled, setHandled] = useState(open)
  if (open !== handled) {
    setHandled(open)
    if (open) { setSelected(open.id); setPinned(null); setDraft(null); setMode('preview') }
  }
  useEffect(() => {
    if (!full) return
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setFull(false) }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [full])

  const artifact = artifacts.find((a) => a.id === selected) ?? artifacts[artifacts.length - 1]
  if (!artifact) return <div className="artifacts-empty">
    <strong>No artifacts in this task yet</strong>
    <p>Ask for a web page, an app, a document, slides or a diagram, and it opens here to preview, edit and refine.</p>
  </div>

  const last = artifact.versions.length - 1
  const index = pinned?.id === artifact.id ? Math.min(pinned.index, last) : last
  const version = artifact.versions[index]
  const writing = !version.done
  const view: Mode = draft !== null ? 'edit' : writing && mode === 'preview' && (artifact.kind === 'html' || artifact.kind === 'react' || artifact.kind === 'mermaid') ? 'source' : mode
  const base = artifact.versions.slice(0, index + 1).filter((v) => !v.edited).length
  const language = languageOf(artifact)

  const saveEdit = () => {
    if (draft === null) return
    if (draft !== version.source) {
      const next = { ...edits, [chatId]: { ...edits[chatId], [artifact.id]: [...(edits[chatId]?.[artifact.id] ?? []), { source: draft, base, at: Date.now() }] } }
      setEdits(next)
      localStorage.setItem(STORE, JSON.stringify(next))
      setPinned(null)
    }
    setDraft(null); setMode('preview')
  }
  const request = (text: string) => {
    const mine = version.edited ? `\n\nStart from my edited version:\n${fence(version.source)}${language}\n${version.source}\n${fence(version.source)}` : ''
    onSend(`${text}${mine}`)
  }
  const exportFile = () => artifact.kind === 'html' || artifact.kind === 'react'
    ? download(`${artifact.id}.html`, artifactDocument(artifact.kind, version.source, artifact.title, 'light'), 'text/html')
    : download(`${artifact.id}.${EXT[artifact.kind] ?? (artifact.language || 'txt')}`, version.source, 'text/plain')

  return (
    <div className={full ? 'artifacts is-full' : 'artifacts'}>
      {artifacts.length > 1 && <div className="artifact-tabs" role="tablist" aria-label="Artifacts">
        {artifacts.map((a) => <button key={a.id} type="button" role="tab" aria-selected={a.id === artifact.id}
          onClick={() => { setSelected(a.id); setPinned(null); setDraft(null) }}>{a.title}</button>)}
      </div>}
      <header className="artifact-bar">
        <div className="artifact-title">
          <strong>{artifact.title}</strong>
          {writing ? <small className="artifact-live"><span className="genui-shimmer" />Writing</small>
            : <select aria-label="Version" value={index} onChange={(event) => setPinned({ id: artifact.id, index: Number(event.target.value) })}>
              {artifact.versions.map((v, k) => <option key={k} value={k}>v{k + 1}{v.edited ? ' · your edit' : ''}{k === last ? ' · latest' : ''}</option>)}
            </select>}
        </div>
        <div className="genui-tools">
          {draft === null ? <>
            <div className="artifact-modes" role="group" aria-label="View">
              <button type="button" aria-pressed={view === 'preview'} onClick={() => setMode('preview')}>Preview</button>
              <button type="button" aria-pressed={view === 'source'} onClick={() => setMode('source')}>Code</button>
              <button type="button" disabled={writing} onClick={() => setDraft(version.source)}>Edit</button>
            </div>
            <CopyButton text={version.source} />
            <button type="button" className="genui-tool" disabled={writing} onClick={exportFile}>Download</button>
            <button type="button" className="genui-tool" aria-pressed={full} title="Full screen (Esc to leave)" onClick={() => setFull(!full)}>{full ? 'Exit full screen' : 'Full screen'}</button>
          </> : <>
            <button type="button" className="genui-tool" onClick={() => setDraft(null)}>Cancel</button>
            <button type="button" className="genui-tool is-primary" onClick={saveEdit}>Save version</button>
          </>}
        </div>
      </header>
      <div className="artifact-body">
        {view === 'edit' && draft !== null
          ? <Suspense fallback={<pre className="artifact-source">{draft}</pre>}>
            <ArtifactEditor key={`${artifact.id}:${index}`} text={draft} language={language} onText={setDraft} />
          </Suspense>
          : view === 'source' ? <pre className="artifact-source"><Highlighted lang={language} code={version.source} /></pre>
            : <Preview key={`${artifact.id}:${index}`} artifact={artifact} version={version} onRequest={setOffer} />}
      </div>
      {offer !== null && <div className="artifact-offer" role="alertdialog" aria-label={`${artifact.title} wants to send a message`}>
        <small>{artifact.title} wants to send:</small>
        <blockquote>{offer}</blockquote>
        <div className="genui-tools">
          <button type="button" className="genui-tool" onClick={() => setOffer(null)}>Dismiss</button>
          <button type="button" className="genui-tool is-primary" onClick={() => { onSend(offer); setOffer(null) }}>Send</button>
        </div>
      </div>}
      <form className="artifact-ask" onSubmit={(event) => {
        event.preventDefault()
        if (!ask.trim()) return
        request(`Update the artifact "${artifact.title}" (id=${artifact.id}): ${ask.trim()}`)
        setAsk('')
      }}>
        <input value={ask} onChange={(event) => setAsk(event.target.value)} placeholder={`Ask for changes to ${artifact.title}`} aria-label="Ask for changes" disabled={writing} />
        <button type="submit" className="genui-tool is-primary" disabled={writing || !ask.trim()}>Send</button>
        <button type="button" className="genui-tool" disabled={writing}
          onClick={() => request(`Regenerate the artifact "${artifact.title}" (id=${artifact.id}) with a fresh take, keeping its purpose. Reply with the whole artifact under the same id.`)}>Regenerate</button>
      </form>
    </div>
  )
}
