import { useEffect, useRef } from 'react'
import { basicSetup } from 'codemirror'
import { Compartment } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { LanguageDescription, syntaxHighlighting } from '@codemirror/language'
import { languages } from '@codemirror/language-data'

import { colors } from '../../lib/codeColors'

/// A plain CodeMirror over an artifact's source. Loaded only when Edit is
/// chosen; the pane owns saving, so this only reports text.
export function ArtifactEditor({ text, language, onText }: { text: string; language: string; onText: (text: string) => void }) {
  const host = useRef<HTMLDivElement>(null)
  const report = useRef(onText)
  useEffect(() => { report.current = onText })
  useEffect(() => {
    const grammar = new Compartment()
    const view = new EditorView({
      parent: host.current!,
      doc: text,
      extensions: [basicSetup, grammar.of([]), syntaxHighlighting(colors), EditorView.lineWrapping,
        EditorView.updateListener.of((update) => { if (update.docChanged) report.current(update.state.doc.toString()) })],
    })
    const description = LanguageDescription.matchLanguageName(languages, language, true)
    void description?.load().then((support) => view.dispatch({ effects: grammar.reconfigure(support) }))
    return () => view.destroy()
    // The editor starts from the text it opened with; later text is its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return <div className="code-editor genui-editor" ref={host} />
}
