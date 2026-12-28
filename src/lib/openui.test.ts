import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createParser } from '@openuidev/lang-core'

import { openuiPrompt } from '../../scripts/openui-prompt.mjs'
import { validate } from './genui.ts'
import { WIDGETS, buildLibrary } from './openui-schema.ts'

test('the committed guide matches the library', () => {
  const file = readFileSync(new URL('../../src-tauri/src/agent/openui.txt', import.meta.url), 'utf8')
  assert.equal(file.replace(/\r\n/g, '\n'), openuiPrompt(), 'run npm run openui:prompt')
})

test('what the parser yields for each component passes its widget validator', () => {
  const program = `root = Stack([chart, table, cards, note, steps, bars, form, picks])
chart = Chart("bar", ["Q1", "Q2"], [{name: "Sales", data: [3, 5]}])
table = Table(["Name", "Score"], [["a", 1]])
cards = Cards([{title: "A", bullets: ["x"], stats: [{label: "l", value: "v"}]}])
note = Callout("info", "Note", "Body")
steps = Timeline([{title: "Start", status: "done"}])
bars = Progress([{label: "Done", value: 40}])
form = Form("Survey", [{name: "n", label: "Name", type: "text"}])
picks = Choices(["Yes", "No"])`
  const library = buildLibrary(() => null)
  const { root, meta } = createParser(library.toJSONSchema(), 'Stack').parse(program)
  assert.deepEqual(meta.errors, [])
  const children = root!.props.children as { typeName: keyof typeof WIDGETS; props: unknown }[]
  assert.deepEqual(children.map((c) => c.typeName), Object.keys(WIDGETS))
  for (const child of children) {
    const checked = validate(WIDGETS[child.typeName].lang, JSON.stringify(child.props))
    assert.ok(checked.ok, `${child.typeName}: ${checked.ok ? '' : checked.error}`)
  }
})
