import assert from 'node:assert/strict'
import test from 'node:test'

import type { ChatItem } from './chat.ts'
import { transcriptMarkdown } from './transcript.ts'

const items: ChatItem[] = [
  { id: '1', kind: 'user', text: 'fix the build' },
  { id: '2', kind: 'thinking', text: 'secret reasoning', active: false },
  { id: '3', kind: 'tool', callId: 'a', label: 'bash `npm test`', input: '', ok: false },
  { id: '4', kind: 'tool', callId: 'b', label: 'edit src/a.ts', input: '', ok: true },
  { id: '5', kind: 'assistant', text: 'half an ans', provisional: true },
  { id: '6', kind: 'assistant', text: 'Fixed.', author: 'Claude Code' },
  { id: '7', kind: 'error', text: 'boom' },
]

test('a transcript keeps the conversation and drops reasoning and previews', () => {
  const text = transcriptMarkdown('Fix build', items)
  assert.equal(text, [
    '# Fix build', '',
    '## You', '', 'fix the build', '',
    "- `bash 'npm test'` (failed)",
    '- `edit src/a.ts`', '',
    '## Claude Code', '', 'Fixed.', '',
    '> **Error:** boom', '',
  ].join('\n'))
  assert.ok(!text.includes('secret'))
  assert.ok(!text.includes('half an ans'))
})

test('an empty task is a title and nothing else', () => {
  assert.equal(transcriptMarkdown('New task', []), '# New task\n\n\n')
})
