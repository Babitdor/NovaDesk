import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SpeechSentences } from './speechQueue.ts'

test('only final sentences stream, and the final replacement is deduplicated', () => {
  const queue = new SpeechSentences()
  assert.deepEqual(queue.accept({ type:'messagePreview', text:'Private thought. ' }), [])
  assert.deepEqual(queue.accept({ type:'messageDelta', text:'Provisional. ' }), [])
  assert.deepEqual(queue.accept({ type:'finalAnswerDelta', text:'First sentence. More' }), ['First sentence.'])
  assert.deepEqual(queue.accept({ type:'finalAnswerDelta', text:' words' }), [])
  queue.accept({ type:'messageFinal', text:'First sentence. More words', replacePreview:true, plain:false })
  assert.deepEqual(queue.accept({ type:'turnFinished', reason:'completed' }), ['More words'])
  assert.deepEqual(queue.accept({ type:'turnFinished', reason:'completed' }), [])
})

test('fallback speaks only the last user-facing answer at completion', () => {
  const queue = new SpeechSentences()
  queue.accept({ type:'messageFinal', text:'Provisional plan.', plain:false, replacePreview:true })
  queue.accept({ type:'messageFinal', text:'Teammate message.', author:'Nora', plain:false, replacePreview:false })
  queue.accept({ type:'messageFinal', text:'Done. ```code``` Remaining 1.5 seconds.', plain:false, replacePreview:true })
  assert.deepEqual(queue.accept({ type:'turnFinished', reason:'completed' }), ['Done.', 'Remaining 1.5 seconds.'])
})

test('cancellation and plain reports produce no speech', () => {
  const queue = new SpeechSentences()
  queue.accept({ type:'messageFinal', text:'tool output', plain:true, replacePreview:false })
  assert.deepEqual(queue.accept({ type:'turnFinished', reason:'cancelled' }), [])
})

test('a live call reads the bot as it writes, one message at a time', () => {
  const queue = new SpeechSentences(true)
  assert.deepEqual(queue.accept({ type:'messagePreview', text:'Let me check. ' }), ['Let me check.'])
  assert.deepEqual(queue.accept({ type:'messagePreview', text:'Your next mee' }), [])
  assert.deepEqual(queue.accept({ type:'messagePreview', text:'ting is at three. And' }), ['Your next meeting is at three.'])
  // The message ends: the unfinished tail is flushed from the final text, not repeated.
  assert.deepEqual(queue.accept({ type:'messageFinal', text:'Let me check. Your next meeting is at three. And then lunch.', replacePreview:true, plain:false }), ['And then lunch.'])
  // A second message in the same turn starts clean.
  assert.deepEqual(queue.accept({ type:'messagePreview', text:'Done. ' }), ['Done.'])
  assert.deepEqual(queue.accept({ type:'messageFinal', text:'Done.', replacePreview:true, plain:false }), [])
  assert.deepEqual(queue.accept({ type:'turnFinished', reason:'completed' }), [])
})

test('a live call drops discarded text, plain reports and cancelled turns', () => {
  const queue = new SpeechSentences(true)
  queue.accept({ type:'messagePreview', text:'Half a thought' })
  queue.accept({ type:'textDiscard' })
  assert.deepEqual(queue.accept({ type:'messageFinal', text:'tool output', replacePreview:false, plain:true }), [])
  assert.deepEqual(queue.accept({ type:'messageFinal', text:'Hello there.', replacePreview:false, plain:false }), ['Hello there.'])
  queue.accept({ type:'messagePreview', text:'Unfinished and cut off' })
  assert.deepEqual(queue.accept({ type:'turnFinished', reason:'cancelled' }), [])
})
