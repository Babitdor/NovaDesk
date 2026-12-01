import { test } from 'node:test'
import assert from 'node:assert/strict'

import { answerFor, parseQuestion, skipped } from './questions.ts'

test('questions are bounded and fall back to the active task', () => {
  const question = parseQuestion({ question: '  Which DB? ', options: ['Postgres', '', 'SQLite', 3], multiple: true }, 'chat-1', 'q1')
  assert.equal(question.question, 'Which DB?')
  assert.deepEqual(question.options, ['Postgres', 'SQLite'])
  assert.equal(question.chatId, 'chat-1')
  assert.equal(question.multiple, true)
  assert.equal(parseQuestion({ question: 'x', allowFreeText: false }, 'c', 'q').allowFreeText, true, 'no options means typing is allowed')
  assert.throws(() => parseQuestion({}, 'c', 'q'))
})

test('the answer joins choices and typed text, and single choice keeps one', () => {
  const multi = parseQuestion({ question: 'Pick', options: ['a', 'b', 'c'], multiple: true }, 'c', 'q')
  assert.deepEqual(answerFor(multi, [0, 2], ' also d '), { answer: 'a; c; also d', selected: ['a', 'c'], skipped: false })
  const single = parseQuestion({ question: 'Pick', options: ['a', 'b'] }, 'c', 'q')
  assert.deepEqual(answerFor(single, [1, 0], '').selected, ['b'])
  const closed = parseQuestion({ question: 'Pick', options: ['a', 'b'], allowFreeText: false }, 'c', 'q')
  assert.equal(answerFor(closed, [0], 'ignored').answer, 'a')
  assert.equal(skipped('gone').skipped, true)
})
