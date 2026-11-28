import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attachmentMeta, attachmentName, attachmentPrompt, isImage, isSketch } from './attachments.ts'

test('an empty draft becomes just the paths', () => {
  assert.equal(attachmentPrompt('', ['src/a.ts', 'src/b.ts']), 'src/a.ts src/b.ts')
})

test('paths follow existing text with exactly one separating space', () => {
  assert.equal(attachmentPrompt('fix this  \n', ['src/a.ts']), 'fix this src/a.ts')
  assert.equal(attachmentPrompt('   ', ['src/a.ts']), 'src/a.ts')
})

test('a path with whitespace is quoted, an already quoted one is left alone', () => {
  assert.equal(attachmentPrompt('', ['C:/My Files/a.ts']), '"C:/My Files/a.ts"')
  assert.equal(attachmentPrompt('', ['"C:/My Files/a.ts"']), '"C:/My Files/a.ts"')
})

test('no paths is a no-op, even with trailing whitespace', () => {
  assert.equal(attachmentPrompt('half typed  ', []), 'half typed  ')
})

test('a chip is named by its last path segment, folders included', () => {
  assert.equal(attachmentName('src/lib/ipc.ts'), 'ipc.ts')
  assert.equal(attachmentName('./'), './')
  assert.equal(attachmentName('.nova/attachments/sketch-2.png'), 'sketch-2.png')
})

test('only the drawing dialog folder counts as an editable sketch', () => {
  assert.equal(isSketch('.nova/attachments/sketch-2.png'), true)
  assert.equal(isSketch('shots/mockup.png'), false)
})

test('the meta line names the kind and adds the size when it is known', () => {
  assert.equal(attachmentMeta('.nova/attachments/sketch-2.png', { width: 1000, height: 600 }), 'Sketch · 1000 × 600')
  assert.equal(attachmentMeta('shots/mockup.png'), 'PNG')
  assert.equal(attachmentMeta('src'), 'Folder')
  assert.equal(attachmentMeta('.nova/attachments/sketch-2.png'), 'Sketch')
})

test('only image extensions get a thumbnail decode', () => {
  assert.equal(isImage('shots/mockup.PNG'), true)
  assert.equal(isImage('src/lib/ipc.ts'), false)
})

test('folder and drawing paths keep the same editable prompt format', () => {
  assert.equal(attachmentPrompt('Inspect', ['./', 'design notes/', '.nova/attachments/sketch-1.png']), 'Inspect ./ "design notes/" .nova/attachments/sketch-1.png')
})
