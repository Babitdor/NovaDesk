import { Suspense, lazy, memo, useEffect, useMemo, useRef, useState } from 'react'

import { REGISTRY, artifactKind, artifactSlug, segments, validate, type Segment } from '../../lib/genui'
import { Markdown } from '../Markdown'
import { CodeBlock } from './Code'
import { BlockKey, useGenUI } from './context'
import { MermaidBlock } from './Diagrams'
import { GenComponent } from './Widgets'

const OpenUI = lazy(() => import('./OpenUI'))

function Pending({ label }: { label: string }) {
  return <div className="genui-card genui-pending" aria-busy="true"><span className="genui-shimmer" />{label}…</div>
}

const KIND_LABEL: Record<string, string> = {
  html: 'Web page', react: 'React app', markdown: 'Document', slides: 'Slides', svg: 'Image', mermaid: 'Diagram', code: 'Code',
}

/// The chat's handle on an artifact: the page itself opens beside the chat.
/// A card that appears while its reply is still writing opens the pane once,
/// so a new artifact builds where the user can watch it.
function ArtifactCard({ block, streaming }: { block: Extract<Segment, { kind: 'block' }>; streaming: boolean }) {
  const actions = useGenUI()
  const id = artifactSlug(block.attrs)
  const { kind, language } = artifactKind(block.attrs)
  const writing = streaming && !block.done
  const opened = useRef(false)
  useEffect(() => {
    if (writing && !opened.current) { opened.current = true; actions?.openArtifact(id) }
  }, [writing, actions, id])
  const lines = block.body.split('\n').length
  return (
    <button type="button" className="genui-artifact" data-writing={writing || undefined} onClick={() => actions?.openArtifact(id)} disabled={!actions}>
      <span className="genui-artifact-icon" aria-hidden="true">{kind === 'react' || kind === 'html' ? '◧' : kind === 'slides' ? '▭' : kind === 'code' ? '❮❯' : '▤'}</span>
      <span>
        <strong>{block.attrs.title ?? id}</strong>
        <small>{KIND_LABEL[kind]}{language ? ` · ${language}` : ''} · {writing ? `writing, ${lines} lines` : `${lines} lines`}</small>
      </span>
      <span className="genui-artifact-open">{writing ? <span className="genui-shimmer" /> : 'Open'}</span>
    </button>
  )
}

function Mermaid({ code }: { code: string }) {
  const [error, setError] = useState('')
  if (error) return <CodeBlock lang="mermaid" code={code} note={error} />
  return <MermaidBlock code={code} onFail={setError} />
}

function Block({ block, streaming }: { block: Extract<Segment, { kind: 'block' }>; streaming: boolean }) {
  const pending = streaming && !block.done
  const spec = REGISTRY[block.lang]
  const checked = useMemo(() => spec && !pending ? validate(block.lang, block.body) : null, [spec, pending, block.lang, block.body])
  if (block.lang === 'artifact') return <ArtifactCard block={block} streaming={streaming} />
  if (block.lang === 'openui-lang') return <Suspense fallback={<Pending label="Laying out" />}><OpenUI source={block.body} streaming={pending} /></Suspense>
  if (!spec) return <CodeBlock lang={block.lang} code={block.body} streaming={pending} />
  if (pending) return <Pending label={spec.pending} />
  if (!checked?.ok) return <CodeBlock lang={block.lang} code={block.body} note={checked?.error} />
  if (block.lang === 'mermaid') return <Mermaid code={checked.props as string} />
  return <GenComponent lang={block.lang} props={checked.props} />
}

/// A reply as the generative-UI protocol reads it: Markdown with components in
/// place of their fenced blocks. Anything that does not validate shows as the
/// code it is, so a malformed component costs a pretty view, never the text.
export const RichReply = memo(function RichReply({ id, text, streaming }: { id: string; text: string; streaming: boolean }) {
  const parts = useMemo(() => segments(text), [text])
  if (parts.length === 1 && parts[0].kind === 'markdown') return <Markdown text={text} />
  return <div className="genui-reply">
    {parts.map((part, k) => part.kind === 'markdown'
      ? <Markdown key={k} text={part.text} />
      : <BlockKey key={k} value={`${id}:${k}`}><Block block={part} streaming={streaming} /></BlockKey>)}
  </div>
})
