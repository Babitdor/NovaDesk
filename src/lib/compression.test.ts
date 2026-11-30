import assert from 'node:assert/strict'
import test from 'node:test'

import {
  compressedPrompt, compressionDirective, defaultCompression, fitLevel, levelsFor, migrateCompression,
  parseCompression, withCompression, type Compression,
} from './compression.ts'
import { SKILLS } from './compression-skills.ts'

const on = (mode: Compression['mode'], level: Compression['level']): Compression => ({ mode, level })

test('the embedded skills are the upstream files, not paraphrases', () => {
  // Phrases that only the published SKILL.md files contain.
  assert.match(SKILLS.caveman, /^# caveman/)
  assert.match(SKILLS.caveman, /Respond terse like smart caveman/)
  assert.match(SKILLS.ultracave, /Then cut again\./)
  assert.match(SKILLS.megacave, /文言/)
  assert.match(SKILLS.ponytail, /^# Ponytail/)
  assert.match(SKILLS.ponytail, /lazy senior developer/)
  assert.ok(!SKILLS.ponytail.startsWith('---'), 'frontmatter is dropped')
})

test('each caveman level is its own official skill; ponytail is one skill with a level', () => {
  assert.ok(compressionDirective(on('caveman', 'full')).includes(SKILLS.caveman))
  assert.ok(compressionDirective(on('caveman', 'ultra')).includes(SKILLS.ultracave))
  assert.ok(compressionDirective(on('caveman', 'wenyan')).includes(SKILLS.megacave))
  for (const level of ['lite', 'full', 'ultra'] as const) {
    const text = compressionDirective(on('ponytail', level))
    assert.ok(text.includes(SKILLS.ponytail))
    assert.ok(text.includes(`Active level: ${level}.`))
  }
})

test('levels are the ones upstream publishes', () => {
  assert.deepEqual(levelsFor('caveman').map(({ id }) => id), ['full', 'ultra', 'wenyan'])
  assert.deepEqual(levelsFor('ponytail').map(({ id }) => id), ['lite', 'full', 'ultra'])
  assert.deepEqual(levelsFor('off'), [])
})

test('off sends the prompt untouched', () => {
  assert.deepEqual(compressedPrompt('fix it', defaultCompression, undefined, true), { prompt: 'fix it', sent: undefined })
  assert.equal(withCompression('fix it', defaultCompression), 'fix it')
})

test('the first turn carries the whole skill, the prompt after it byte for byte', () => {
  const prompt = 'why does\n  `a < b` fail?\n'
  const { prompt: sent, sent: marker } = compressedPrompt(prompt, on('caveman', 'ultra'), undefined, true)
  assert.ok(sent.startsWith('[Reply style: caveman, ultra]'))
  assert.ok(sent.endsWith('\n\n' + prompt))
  assert.equal(marker, 'caveman:ultra')
})

test('later turns of the same session get a one-line reminder, not the skill again', () => {
  const first = compressedPrompt('one', on('caveman', 'full'), undefined, true)
  const second = compressedPrompt('two', on('caveman', 'full'), first.sent, false)
  assert.ok(second.prompt.length < 120 + 'two'.length)
  assert.match(second.prompt, /still on: caveman, full/)
  assert.ok(!second.prompt.includes(SKILLS.caveman))
  assert.equal(second.sent, 'caveman:full')
})

test('a changed level, or a session with no memory, gets the full skill again', () => {
  assert.ok(compressedPrompt('x', on('caveman', 'ultra'), 'caveman:full', false).prompt.includes(SKILLS.ultracave))
  assert.ok(compressedPrompt('x', on('caveman', 'full'), 'caveman:full', true).prompt.includes(SKILLS.caveman))
})

test('turning it off tells the session once, then goes quiet', () => {
  const off = compressedPrompt('x', defaultCompression, 'caveman:full', false)
  assert.match(off.prompt, /Reply style off/)
  assert.equal(off.sent, undefined)
  assert.equal(compressedPrompt('y', defaultCompression, off.sent, false).prompt, 'y')
})

test('slash commands and blank prompts are never touched, and do not change what was sent', () => {
  for (const prompt of ['/model', '  /restore 3', '   ']) {
    assert.deepEqual(compressedPrompt(prompt, on('caveman', 'full'), 'x', true), { prompt, sent: 'x' })
  }
})

test('/compress words apply in either order and keep what is not named', () => {
  assert.deepEqual(parseCompression('caveman ultra', defaultCompression), on('caveman', 'ultra'))
  assert.deepEqual(parseCompression('ultra caveman', defaultCompression), on('caveman', 'ultra'))
  assert.deepEqual(parseCompression('caveman wenyan', defaultCompression), on('caveman', 'wenyan'))
  assert.deepEqual(parseCompression('ponytail', on('caveman', 'ultra')), on('ponytail', 'ultra'))
  assert.deepEqual(parseCompression('ponytail', on('caveman', 'wenyan')), on('ponytail', 'full'))
  assert.deepEqual(parseCompression('off', on('caveman', 'ultra')), on('off', 'ultra'))
  assert.deepEqual(parseCompression('ultra', on('ponytail', 'lite')), on('ponytail', 'ultra'))
  assert.deepEqual(parseCompression('', on('caveman', 'ultra')), on('caveman', 'ultra'))
})

test('a level the mode does not publish is refused, as is any unknown word', () => {
  assert.equal(parseCompression('caveman lite', defaultCompression), null)
  assert.equal(parseCompression('ponytail wenyan', defaultCompression), null)
  assert.equal(parseCompression('caveman extreme', defaultCompression), null)
})

test('stored junk falls back; off remembers its level; a stale level is refitted', () => {
  assert.deepEqual(migrateCompression(undefined), defaultCompression)
  assert.deepEqual(migrateCompression('caveman'), defaultCompression)
  assert.deepEqual(migrateCompression({ mode: 'caveman', level: 'nope' }), on('caveman', 'full'))
  assert.deepEqual(migrateCompression({ mode: 'ponytail', level: 'lite' }), on('ponytail', 'lite'))
  assert.deepEqual(migrateCompression({ mode: 'off', level: 'lite' }), on('off', 'lite'))
  assert.deepEqual(migrateCompression({ mode: 'caveman', level: 'lite' }), on('caveman', 'full'))
  assert.equal(fitLevel('off', 'bogus'), 'full')
})
