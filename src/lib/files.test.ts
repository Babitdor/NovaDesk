import { test } from 'node:test'
import assert from 'node:assert/strict'
import { absolutePath, entryNameIsValid, parentOf, rekeyPath } from './files.ts'

test('the parent of a path is everything before the last separator', () => {
  assert.equal(parentOf('src/lib/a.ts'), 'src/lib')
  assert.equal(parentOf('a.ts'), '')
  assert.equal(parentOf(''), '')
})

test('a name is one segment: no separators, no dot paths, nothing empty', () => {
  for (const bad of ['', '   ', '.', '..', 'a/b', 'a\\b', 'a\u0000b']) {
    assert.equal(entryNameIsValid(bad), false, JSON.stringify(bad))
  }
  assert.equal(entryNameIsValid('a.ts'), true)
  assert.equal(entryNameIsValid('  a b.ts '), true)
})

test('copy path gives an absolute path in the host separator', () => {
  assert.equal(absolutePath('B:\\ws', 'src/a.ts'), 'B:\\ws\\src\\a.ts')
  assert.equal(absolutePath('B:\\ws', ''), 'B:\\ws')
  assert.equal(absolutePath('B:\\ws\\', 'src'), 'B:\\ws\\src')
})

test('a verbatim root loses the prefix a person would never type', () => {
  assert.equal(absolutePath('\\\\?\\B:\\ws', 'a.ts'), 'B:\\ws\\a.ts')
  assert.equal(absolutePath('\\\\?\\UNC\\srv\\share', 'a.ts'), '\\\\srv\\share\\a.ts')
})

test('a rename re-points the path and everything under it, and nothing else', () => {
  assert.equal(rekeyPath('src/a.ts', 'src/a.ts', 'src/b.ts'), 'src/b.ts')
  assert.equal(rekeyPath('src/a/b.ts', 'src/a', 'src/c'), 'src/c/b.ts')
  assert.equal(rekeyPath('src-notes/a.ts', 'src', 'lib'), 'src-notes/a.ts')
  assert.equal(rekeyPath('other/x.ts', 'src', 'lib'), 'other/x.ts')
})
