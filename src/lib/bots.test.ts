import assert from 'node:assert/strict'
import { test } from 'node:test'
import { explain, foldAll, type Entry } from './bots.ts'

test('cards wait until answered and questions close on the next message', () => {
  const approval = { id: 'a', type: 'approval', title: 'Gmail: send email', asks: [], detail: '{}', status: 'pending' } as const
  const question = { id: 'q', type: 'question', question: 'Which?', options: ['A'], status: 'pending' } as const
  const rows: Entry[] = [
    { kind: 'user', text: 'mail Bo', at: 1 },
    { kind: 'event', turn: 't', event: { type: 'messageFinal', text: 'Asking first.', replacePreview: false, plain: false } },
    { kind: 'card', card: approval },
    { kind: 'card', card: question },
  ]
  const waiting = foldAll(rows)
  assert.deepEqual(waiting.cards.map((card) => card.id), ['a', 'q'])
  assert.deepEqual(waiting.items.map((item) => item.kind), ['user', 'assistant'])

  const done = foldAll([...rows, { kind: 'cardStatus', id: 'a', status: 'always' }, { kind: 'user', text: 'A', from: null, at: 2 }])
  assert.deepEqual(done.cards, [])
  const notice = done.items.find((item) => item.kind === 'notice')
  assert.equal(notice?.kind === 'notice' && notice.text, 'Always allowed: Gmail: send email')
})

test('group posts read as messages from their author', () => {
  const { items } = foldAll([{ kind: 'post', from: 'Ada', text: 'On it.', at: 1 }])
  assert.equal(items[0].kind === 'assistant' && items[0].author, 'Ada')
})

test("a bot's own reply is labelled with its name, not its agent id", () => {
  const { items } = foldAll([{ kind: 'event', turn: 't', event: { type: 'messageFinal', text: 'Hi', author: 'bot-f0f8383289f74aa9', replacePreview: false, plain: false } }])
  assert.equal(items[0].kind === 'assistant' && items[0].author, undefined)
})

test('computer failures read as what to do, with the sizes Cua gave', () => {
  const disk = explain('insufficient disk: not enough disk space to pull x: it needs about 2.6 GiB and cua keeps 5.0 GiB free, but only 4.4 GiB is available on C:\\x', 'Ada')
  assert.equal(disk.title, 'Not enough disk space')
  assert.match(disk.text, /about 2\.6 GiB.*\(4\.4 GiB free now\)/)
  assert.equal(explain('QEMU WHPX: Unexpected VP exit code 4', 'Ada').title, 'The virtual machine could not boot')
  assert.equal(explain("The bot's screen is not reachable", 'Ada').title, "Ada's computer is not answering")
  assert.equal(explain('boom', 'Ada').title, 'The computer hit a problem')
})
