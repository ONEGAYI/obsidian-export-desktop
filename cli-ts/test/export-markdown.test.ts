import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { aggregateInlineText, analyzeNote, inlineText, parseNote } from '../src/export/note-analysis.ts'
import { rewriteComments } from '../src/export/comments.ts'
import { selectBlock, selectSection } from '../src/export/ranges.ts'
import { renderMarkdown } from '../src/export/serializer.ts'

const fixture = (tree: string, name: string) =>
  readFileSync(new URL('../../tests/testdata/' + tree + '/main-samples/' + name, import.meta.url), 'utf8')

test('CommonMark + GFM and math serialize byte-for-byte like the Rust CLI', () => {
  for (const name of ['pure-markdown-examples.md', 'alert.md', 'math.md']) {
    assert.equal(renderMarkdown(parseNote(fixture('input', name)).events), fixture('expected', name), name)
  }
})

test('note analysis reports raw wiki spans, Markdown links, headings, and blocks', () => {
  const raw = '---\ntags: test\n---\n# Hello *world* [[Some note|Pretty]]\n\n'
    + '[target](a.md) and ![[image.png|100]]\n\x60[[ignored]]\x60\n\n'
    + 'A block ^block-id\n\n[ref]: z.md\n\n[ref]\n'
  const actual = analyzeNote(raw)
  assert.deepEqual(actual.wikirefs, [
    { text: 'Some note|Pretty', embed: false, offset: raw.indexOf('Some note|Pretty') },
    { text: 'image.png|100', embed: true, offset: raw.indexOf('image.png|100') },
  ])
  assert.deepEqual(actual.markdownLinks, [
    { destination: 'a.md', image: false, offset: raw.indexOf('[target]') },
    { destination: 'z.md', image: false, offset: raw.lastIndexOf('[ref]') },
  ])
  assert.deepEqual(actual.headings, ['Hello world Pretty'])
  assert.deepEqual([...actual.blocks], ['block-id'])
  assert.equal(aggregateInlineText('Hello *world*'), 'Hello world')
})

test('comments repair crossed list and quote containers; code, math, links and tables stay immune', () => {
  for (const name of ['containers.md', 'immunity.md']) {
    const source = readFileSync(new URL('../../tests/testdata/input/comments/' + name, import.meta.url), 'utf8')
    const { events } = parseNote(source)
    for (const [mode, tree] of [['convert', 'comments'], ['strip', 'comments-strip']] as const) {
      const expected = readFileSync(new URL('../../tests/testdata/expected/' + tree + '/' + name, import.meta.url), 'utf8')
      assert.equal(renderMarkdown(rewriteComments(events, mode)), expected, name + ' ' + mode)
    }
  }
})

test('a section cut ends at the first peer heading and a block id selects its list item', () => {
  const note = parseNote('# Top\n\n## *Section*\n\nNested.\n\n### Detail\n\n8. Skip\n9. Keep ^item-id\n\n## Next\n\nOutside.\n')
  const section = selectSection(note.events, 'SECTION', inlineText)
  assert.ok(section)
  assert.equal(renderMarkdown(section), '## *Section*\n\nNested.\n\n### Detail\n\n8. Skip\n8. Keep ^item-id\n')
  const block = selectBlock(note.events, 'item-id')
  assert.ok(block)
  // Rust uses the parent list's opening ordinal for a cut, not the item ordinal.
  assert.equal(renderMarkdown(block), '8. Keep\n')
})
