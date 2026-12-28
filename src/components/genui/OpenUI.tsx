/// ```openui-lang blocks: an OpenUI Lang program composing the same widgets the
/// JSON blocks draw. Loaded on demand (RichReply), so chats that never see one
/// do not pay for the parser.

import { Renderer, useIsStreaming, type ComponentRenderProps, type ComponentRenderer } from '@openuidev/react-lang'
import { useContext, useState, type ReactNode } from 'react'

import { validate } from '../../lib/genui'
import { WIDGETS, buildLibrary, type WidgetName } from '../../lib/openui-schema'
import { Markdown } from '../Markdown'
import { CodeBlock } from './Code'
import { BlockKey } from './context'
import { GenComponent } from './Widgets'

/// These copy their props into state when they mount, so they wait for the whole
/// program rather than keep the first half of it.
const HELD = new Set<WidgetName>(['Form', 'Choices', 'Table'])

function Widget({ name, props, statementId }: { name: WidgetName; props: unknown; statementId?: string }) {
  const block = useContext(BlockKey)
  const streaming = useIsStreaming()
  if (streaming && HELD.has(name)) return null
  const { lang } = WIDGETS[name]
  const json = JSON.stringify(props)
  const checked = validate(lang, json)
  if (!checked.ok) return streaming ? null : <CodeBlock lang={lang} code={json} note={checked.error} />
  // Its own key, so two forms in one program remember "Sent" separately.
  return <BlockKey value={`${block}:${statementId ?? json}`}><GenComponent lang={lang} props={checked.props} /></BlockKey>
}

type Draw = ComponentRenderer<Record<string, unknown>>

const library = buildLibrary<Draw>((name) => {
  if (name === 'Text') return ({ props }: ComponentRenderProps) => <Markdown text={String(props.markdown ?? '')} />
  if (name === 'Section') return ({ props, renderNode }) => <section className="openui-stack"><h4>{String(props.title ?? '')}</h4>{renderNode(props.children) as ReactNode}</section>
  if (name === 'Stack') return ({ props, renderNode }) => <div className="openui-stack" data-direction={props.direction === 'row' ? 'row' : undefined}>{renderNode(props.children) as ReactNode}</div>
  return ({ props, statementId }) => <Widget name={name} props={props} statementId={statementId} />
})

/// A program that draws nothing, or that the parser rejects, shows as its source:
/// a bad block costs the layout, never the text.
export default function OpenUI({ source, streaming }: { source: string; streaming: boolean }) {
  const [empty, setEmpty] = useState(false)
  const [error, setError] = useState('')
  const failed = !streaming && (empty || !!error)
  return <>
    <div hidden={failed}>
      <Renderer response={source} library={library} isStreaming={streaming} publishObservability={false}
        onParseResult={(result) => setEmpty(!result?.root)} onError={(errors) => setError(errors[0]?.message ?? '')} />
    </div>
    {failed && <CodeBlock lang="openui-lang" code={source} note={error || 'no layout found'} />}
  </>
}
