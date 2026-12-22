import assert from 'node:assert/strict'
import { test } from 'node:test'
import { artifactDocument, collectArtifacts, scriptDocument, csv, parseInfo, segments, validate, type ChartProps, type TableProps } from './genui.ts'

test('segments split prose from fenced blocks and mark a block still streaming', () => {
  const parts = segments('Intro\n\n```chart\n{"a":1}\n```\nOutro\n~~~python\nprint(1)')
  assert.deepEqual(parts.map((p) => p.kind === 'block' ? `${p.lang}:${p.done}` : 'md'), ['md', 'chart:true', 'md', 'python:false'])
  assert.equal(parts[1].kind === 'block' && parts[1].body, '{"a":1}')
  // A longer opening fence is closed only by one at least as long, so a nested fence stays in the body.
  const nested = segments('````md\n```js\nx\n```\n````')
  assert.equal(nested.length, 1)
  assert.equal(nested[0].kind === 'block' && nested[0].body, '```js\nx\n```')
})

test('display math in $$ becomes a math block, on one line or several', () => {
  assert.deepEqual(segments('$$ e^{i\\pi} $$'), [{ kind: 'block', lang: 'math', attrs: {}, body: 'e^{i\\pi}', done: true }])
  const multi = segments('Before\n$$\na^2\n+ b^2\n$$\nAfter')
  assert.equal(multi[1].kind === 'block' && multi[1].body, 'a^2\n+ b^2')
})

test('info strings carry quoted and bare attributes', () => {
  assert.deepEqual(parseInfo('artifact id=calc title="Loan \\"pro\\" calc" kind=react'),
    { lang: 'artifact', attrs: { id: 'calc', title: 'Loan "pro" calc', kind: 'react' } })
  assert.deepEqual(parseInfo(''), { lang: '', attrs: {} })
})

test('chart validation normalizes numbers and rejects bad shapes', () => {
  const good = validate('chart', '{"type":"line","labels":["a","b"],"series":[{"name":"x","data":[1,"2.5"]}]}')
  assert.ok(good.ok)
  assert.deepEqual((good.props as ChartProps).series[0].data, [1, 2.5])
  assert.equal(validate('chart', '{"type":"radar","series":[{"data":[1]}]}').ok, false)
  assert.equal(validate('chart', '{"series":[{"data":["x"]}]}').ok, false)
  assert.equal(validate('chart', 'not json').ok, false)
  const scatter = validate('chart', '{"type":"scatter","series":[{"data":[[1,2],{"x":3,"y":4}]}]}')
  assert.ok(scatter.ok)
  assert.deepEqual((scatter.props as ChartProps).series[0].points, [[1, 2], [3, 4]])
})

test('a table accepts JSON rows, objects or CSV, and spots numeric columns', () => {
  const fromObjects = validate('table', '{"rows":[{"name":"a","n":"1,200"},{"name":"b","n":"3"}]}')
  assert.ok(fromObjects.ok)
  const props = fromObjects.props as TableProps
  assert.deepEqual(props.columns.map((c) => [c.key, c.numeric]), [['name', false], ['n', true]])
  const fromCsv = validate('table', 'city,pop\n"Paris, FR",2.1\nRome,2.8')
  assert.ok(fromCsv.ok)
  assert.deepEqual((fromCsv.props as TableProps).rows, [['Paris, FR', '2.1'], ['Rome', '2.8']])
  assert.deepEqual(csv('a,"b ""q"""\r\n1,2\n'), [['a', 'b "q"'], ['1', '2']])
})

test('forms need options for choices, and nested panels validate their components', () => {
  assert.equal(validate('form', '{"fields":[{"name":"x","type":"select"}]}').ok, false)
  assert.ok(validate('form', '{"fields":[{"name":"n","type":"slider","min":2,"max":9}]}').ok)
  const tabs = validate('tabs', '{"items":[{"label":"Chart","content":{"component":"chart","series":[{"data":[1]}]}},{"label":"Text","content":"**hi**"}]}')
  assert.ok(tabs.ok)
  const items = (tabs.props as { items: { component?: unknown; markdown: string }[] }).items
  assert.ok(items[0].component)
  assert.equal(items[1].markdown, '**hi**')
})

test('media only takes https or data URLs, and maps reject impossible places', () => {
  assert.equal(validate('media', '{"src":"javascript:alert(1)"}').ok, false)
  assert.equal(validate('media', '{"src":"http://example.com/a.png"}').ok, false)
  assert.ok(validate('media', '{"src":"https://example.com/a.png"}').ok)
  assert.equal(validate('map', '{"lat":91,"lon":0}').ok, false)
  assert.ok(validate('map', '{"places":[{"name":"x","lat":"48.85","lng":2.35}]}').ok)
  assert.equal(validate('nope', '{}').ok, false)
})

test('artifacts collect across replies as versions, with user edits after their base', () => {
  const items = [
    { id: '1', kind: 'assistant', text: '```artifact id=calc title="Calc"\n<p>v1</p>\n```' },
    { id: '2', kind: 'user', text: '```artifact id=calc\nignored\n```' },
    { id: '3', kind: 'assistant', text: 'Updated:\n```artifact id=calc kind=react\nexport default () => null\n```\n```artifact title="Notes" kind=md\n# hi' },
  ]
  const found = collectArtifacts(items, { calc: [{ source: '<p>mine</p>', base: 1, at: 5 }] })
  assert.deepEqual(found.map((a) => [a.id, a.kind, a.versions.length]), [['calc', 'react', 3], ['notes', 'markdown', 1]])
  assert.deepEqual(found[0].versions.map((v) => v.edited ?? false), [false, true, false])
  assert.equal(found[1].versions[0].done, false)
})

test('artifact documents wrap fragments and keep React source out of the markup', () => {
  assert.match(artifactDocument('html', '<p>x</p>', 'T', 'dark'), /^<!doctype html>[\s\S]*<p>x<\/p>/i)
  const page = '<!DOCTYPE html><html><head><title>x</title></head><body>full</body></html>'
  const served = artifactDocument('html', page, 'T', 'dark')
  assert.match(served, /^<!DOCTYPE html><html><head><script>window\.nova=[\s\S]*<title>x<\/title><\/head><body>full<\/body><\/html>$/)
  assert.match(artifactDocument('html', '<!doctype html><p>no head</p>', 'T', 'dark'), /^<script>window\.nova=/)
  const react = artifactDocument('react', 'const s = "</script><b>";\nexport default () => null', 'T', 'light')
  assert.ok(!react.includes('</script><b>'))
  assert.match(react, /importmap/)
})

test('a script preview embeds the code as data, never as markup', () => {
  const page = scriptDocument('console.log("</script><img src=x onerror=alert(1)>")', 'dark')
  assert.ok(!page.includes('</script><img'))
  assert.match(page, /type="module"/)
})
