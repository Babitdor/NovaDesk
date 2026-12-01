import { test } from 'node:test'
import assert from 'node:assert/strict'

import { formatCost, formatCount, resetsIn, tallyByAgent } from './usage.ts'

test('tasks are tallied per harness and tasks without usage are skipped', () => {
  const tally = tallyByAgent([
    { agent: 'claude', usage: { input: 10, output: 2 } },
    { agent: 'claude', usage: { input: 5, output: 1 } },
    { agent: 'codex' },
    { usage: { input: 1, output: 1 } },
  ])
  assert.deepEqual(tally.claude, { tasks: 2, input: 15, output: 3 })
  assert.equal(tally.codex, undefined)
})

test('counts, costs and reset times read compactly', () => {
  assert.equal(formatCount(999), '999')
  assert.equal(formatCount(1500), '1.5k')
  assert.equal(formatCount(2_500_000), '2.5M')
  assert.equal(formatCost(null), null)
  assert.equal(formatCost(0.001), '<$0.01')
  assert.equal(formatCost(3.456), '$3.46')
  assert.equal(resetsIn(null, 0), null)
  assert.equal(resetsIn(100, 200_000), null)
  assert.equal(resetsIn(3 * 3600 + 20 * 60, 0), 'in 3h 20m')
  assert.equal(resetsIn(2 * 86400 + 4 * 3600, 0), 'in 2d 4h')
})
