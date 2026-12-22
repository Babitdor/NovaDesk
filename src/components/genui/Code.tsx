import { useEffect, useState, type ReactNode } from 'react'

import { artifactDocument, scriptDocument } from '../../lib/genui'
import { appTheme } from './context'
import { SandboxFrame } from './Sandbox'

type Token = { text: string; cls: string } | null

/// Colors code with the same Lezer grammars the editor uses. The grammar loads
/// on demand, so a reply shows its code as plain text first and colored a moment
/// later; an unknown language just stays plain.
function useHighlight(lang: string, code: string): Token[] | null {
  const [tokens, setTokens] = useState<{ key: string; tokens: Token[] } | null>(null)
  const key = lang + '\0' + code
  useEffect(() => {
    if (!lang || code.length > 200_000) return
    let live = true
    void (async () => {
      const [{ languages }, { LanguageDescription }, { highlightCode, classHighlighter }] = await Promise.all([
        import('@codemirror/language-data'), import('@codemirror/language'), import('@lezer/highlight'),
      ])
      const description = LanguageDescription.matchLanguageName(languages, lang, true)
      if (!description) return
      const support = await description.load()
      const out: Token[] = []
      highlightCode(code, support.language.parser.parse(code), classHighlighter,
        (text, cls) => out.push({ text, cls }), () => out.push(null))
      if (live) setTokens({ key, tokens: out })
    })().catch(() => {})
    return () => { live = false }
  }, [lang, code, key])
  return tokens?.key === key ? tokens.tokens : null
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [state, setState] = useState('')
  return <button type="button" className="genui-tool" onClick={() => {
    void navigator.clipboard?.writeText(text).then(() => setState('Copied'), () => setState('Copy failed'))
    setTimeout(() => setState(''), 1600)
  }}>{state || label}</button>
}

export function Highlighted({ lang, code }: { lang: string; code: string }) {
  const tokens = useHighlight(lang, code)
  if (!tokens) return <code>{code}</code>
  const nodes: ReactNode[] = tokens.map((token, k) => token === null ? '\n'
    : token.cls ? <span key={k} className={token.cls}>{token.text}</span> : token.text)
  return <code>{nodes}</code>
}

const PREVIEWABLE = new Set(['html', 'svg', 'js', 'javascript', 'mjs'])

/// A fenced code block: highlighted, copyable, and for HTML, SVG and JavaScript
/// a live preview (JavaScript runs and shows its console), in the sandbox like
/// any generated page.
export function CodeBlock({ lang, code, note, streaming }: { lang: string; code: string; note?: string; streaming?: boolean }) {
  const [preview, setPreview] = useState(false)
  const canPreview = PREVIEWABLE.has(lang) && !streaming
  return (
    <figure className="genui-code">
      <header>
        <span>{lang || 'text'}</span>
        {note && <small className="genui-note" title={note}>Shown as code: {note}</small>}
        <div className="genui-tools">
          {canPreview && <button type="button" className="genui-tool" aria-pressed={preview} onClick={() => setPreview(!preview)}>
            {preview ? 'Code' : lang === 'html' || lang === 'svg' ? 'Preview' : 'Run'}
          </button>}
          <CopyButton text={code} />
        </div>
      </header>
      {preview && canPreview
        ? lang === 'svg'
          ? <img className="genui-svg" alt="SVG preview" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}`} />
          : lang === 'html'
            ? <SandboxFrame className="genui-preview" title="HTML preview" html={artifactDocument('html', code, 'Preview', appTheme())} />
            : <SandboxFrame className="genui-preview is-console" title="Script output" html={scriptDocument(code, appTheme())} />
        : <pre><Highlighted lang={lang} code={code} /></pre>}
    </figure>
  )
}
