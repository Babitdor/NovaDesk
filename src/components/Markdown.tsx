import { memo, useEffect, useMemo, useRef } from 'react'
import { Marked, Renderer } from 'marked'

import { openLink } from '../lib/ipc'

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char] ?? char)

const renderer = new Renderer()
renderer.html = ({ text }) => escape(text)
renderer.image = ({ text }) => escape(text)
renderer.link = function ({ href, tokens }) {
  const label = this.parser.parseInline(tokens)
  try {
    const url = new URL(href)
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return `<a href="${escape(url.href)}">${label}</a>`
    }
  } catch { /* A transcript has no base URL for relative links. */ }
  return label
}
const markdown = new Marked({ renderer, gfm: true, async: false })

/// `\( … \)` and `\[ … \]` are TeX. Marked would eat their backslashes, so
/// each is swapped for a private-use placeholder before parsing and for a span
/// holding the raw TeX after; KaTeX (loaded only when there is math) typesets it.
const MATH = /\\\((.+?)\\\)|\\\[([\s\S]+?)\\\]/g
function parse(text: string): string {
  const found: { tex: string; display: boolean }[] = []
  const swapped = text.replace(MATH, (_, inline: string | undefined, display: string | undefined) => {
    found.push({ tex: inline ?? display ?? '', display: display !== undefined })
    return `\uE000${found.length - 1}\uE001`
  })
  const html = markdown.parse(swapped, { async: false })
  return found.length ? html.replace(/\uE000(\d+)\uE001/g, (_, n: string) => {
    const math = found[Number(n)]
    return math ? `<span class="markdown-tex" data-display="${math.display}" data-tex="${escape(math.tex)}">${escape(math.tex)}</span>` : ''
  }) : html
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => parse(text), [text])
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const spans = root.current?.querySelectorAll<HTMLElement>('.markdown-tex')
    if (!spans?.length) return
    void import('katex').then(({ default: katex }) => spans.forEach((span) => {
      if (span.isConnected) katex.render(span.dataset.tex ?? '', span, { displayMode: span.dataset.display === 'true', throwOnError: false, trust: false, strict: 'ignore', maxSize: 50, maxExpand: 500 })
    }))
  }, [html])
  return (
    <div className="markdown" ref={root} dangerouslySetInnerHTML={{ __html: html }}
      onAuxClick={(event) => event.preventDefault()}
      onClick={(event) => {
        const link = (event.target as HTMLElement).closest('a')
        if (!link) return
        event.preventDefault()
        void openLink(link.href).catch(() => {})
      }} />
  )
})
