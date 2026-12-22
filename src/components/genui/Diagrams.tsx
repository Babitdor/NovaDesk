import { useEffect, useId, useState } from 'react'

import 'katex/dist/katex.min.css'
import { appTheme } from './context'

/// Display math, typeset by KaTeX (loaded on first use). KaTeX builds its own
/// markup from the TeX and never runs commands that reach outside it: `trust`
/// stays off, so \href, \includegraphics and friends render as errors.
export function MathBlock({ tex, inline }: { tex: string; inline?: boolean }) {
  const [html, setHtml] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void import('katex').then(({ default: katex }) => {
      if (live) setHtml(katex.renderToString(tex, { displayMode: !inline, throwOnError: false, trust: false, strict: 'ignore', maxSize: 50, maxExpand: 500 }))
    })
    return () => { live = false }
  }, [tex, inline])
  if (html === null) return inline ? <code>{tex}</code> : <pre className="genui-math is-loading">{tex}</pre>
  return inline
    ? <span className="genui-math-inline" dangerouslySetInnerHTML={{ __html: html }} />
    : <div className="genui-math" dangerouslySetInnerHTML={{ __html: html }} />
}

let mermaidQueue: Promise<unknown> = Promise.resolve()

/// A Mermaid diagram (flowchart, sequence, gantt, class, state, mind map…),
/// drawn with Mermaid's strict security level: labels are text, never HTML,
/// and click handlers are ignored.
export function MermaidBlock({ code, onFail }: { code: string; onFail: (error: string) => void }) {
  const id = 'm' + useId().replace(/[^a-zA-Z0-9]/g, '')
  const [svg, setSvg] = useState('')
  useEffect(() => {
    let live = true
    // Mermaid renders through shared global state: one diagram at a time.
    mermaidQueue = mermaidQueue.then(async () => {
      const { default: mermaid } = await import('mermaid')
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: appTheme() === 'light' ? 'default' : 'dark', fontFamily: 'inherit' })
      try {
        const out = await mermaid.render(id, code)
        if (live) setSvg(out.svg)
      } catch (error) {
        document.getElementById('d' + id)?.remove()
        if (live) onFail(error instanceof Error ? error.message.split('\n')[0] : String(error))
      }
    })
    return () => { live = false }
  }, [code, id, onFail])
  if (!svg) return <div className="genui-card genui-pending"><span className="genui-shimmer" />Drawing diagram</div>
  return <figure className="genui-card genui-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
}
