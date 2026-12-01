import { test } from 'node:test'
import assert from 'node:assert/strict'

import { applyEvent, appendUser, type ChatItem } from './chat.ts'
import { subagentSummary, subagentsOf } from './subagents.ts'

const fold = (items: ChatItem[], events: Parameters<typeof applyEvent>[1][]) => events.reduce((acc, event) => applyEvent(acc, event), items)

test('subagent rows of the latest turn carry status and a short preview', () => {
  let items = appendUser([], 'old turn')
  items = fold(items, [{ type: 'subagentTask', taskId: 'old', status: 'completed', label: 'Old' }])
  items = appendUser(items, 'new turn')
  items = fold(items, [
    { type: 'subagentTask', taskId: 'a', status: 'running', label: 'Find the bug', subagentType: 'explore' },
    { type: 'subagentPreview', taskId: 'a', text: 'one\ntwo\nthree\nfour\nfive\n' },
    { type: 'subagentTask', taskId: 'b', status: 'running', label: 'Write tests' },
    { type: 'subagentTask', taskId: 'b', status: 'error' },
  ])
  const rows = subagentsOf(items, true)
  assert.deepEqual(rows.map((row) => [row.label, row.status]), [['Find the bug', 'running'], ['Write tests', 'failed']])
  assert.equal(rows[0].preview, 'two\nthree\nfour\nfive')
  assert.equal(subagentSummary(rows), '1 running · 1 done')
})

test('a tool result closes a subagent dispatched as a tool call', () => {
  let items = appendUser([], 'go')
  items = fold(items, [
    { type: 'subagentTask', taskId: 'toolu_1', status: 'running', label: 'Research' },
    { type: 'toolResult', callId: 'toolu_1', ok: true, output: 'Found it in parser.rs' },
  ])
  const [row] = subagentsOf(items, true)
  assert.equal(row.status, 'finished')
  assert.match(row.detail, /Found it in parser\.rs/)
})

test('a subagent left running when the turn ended reads as stopped', () => {
  const items = fold(appendUser([], 'go'), [{ type: 'subagentTask', taskId: 'x', status: 'running', label: 'X' }])
  assert.equal(subagentsOf(items, false)[0].status, 'stopped')
})
