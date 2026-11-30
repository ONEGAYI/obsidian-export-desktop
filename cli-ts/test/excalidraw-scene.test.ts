import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  decompressFromBase64, extractScene, isExcalidrawPath, markdownHasExcalidrawFrontmatter,
} from '../src/diagrams/excalidraw.ts'

test('decodes Excalidraw compression vectors, including chunks, CJK and surrogates', () => {
  assert.equal(decompressFromBase64('BYUwNmD2AE\r\n\r\nDukCcwBMg='), 'hello world')
  assert.equal(decompressFromBase64('Q==='), '')
  assert.equal(decompressFromBase64('rRynDTTStoq9GFj/gwKoptaDg5QQPp0NvWguJQASHhyQ8H+YFMBbAewCsBLIA==='), '中文测试：同步与异步毛刺 ✏️ emoji')
  assert.equal(decompressFromBase64('IY18ZXTt/DFOS1b0c17Pd/wYUcSaWeRZVdTbXTEA').length, 1000)
  assert.throws(() => decompressFromBase64('BYUwNmD2!AEDukCcwBMg='), /invalid base64 character/)
  assert.throws(() => decompressFromBase64('BYUw'), /unexpectedly/)
})

test('extracts the exact scene rather than changing its serialization', async () => {
  const fixtures = new URL('../../tests/testdata/input/excalidraw/', import.meta.url)
  for (const name of ['glitch.excalidraw.md', 'drawing.md', 'legacy.excalidraw']) {
    const source = await readFile(new URL(name, fixtures), 'utf8')
    const scene = extractScene(source)
    assert.equal(typeof scene, 'string')
    assert.ok(Array.isArray(JSON.parse(scene).elements), name)
  }
  const bare = '{ "elements" : [] }\r\n'
  assert.equal(extractScene('\uFEFF  ' + bare), bare)
  const fence = '## Drawing\nSome explanation\n```json\n' + bare + '```\n'
  assert.equal(extractScene(fence), bare.trimEnd())
  assert.throws(() => extractScene('```compressed-json\nBYUwNmD2!AEDukCcwBMg=\n```\n' + fence), /invalid|unexpectedly/)
  assert.throws(() => extractScene('plain prose'), /no drawing section/)
  assert.throws(() => extractScene('{"elements":null}'), /not an Excalidraw scene/)
  assert.throws(() => extractScene('{"elements":'), /scene is not valid JSON/)
})

test('drawing detection only accepts the exact path suffix or an opening frontmatter key', () => {
  assert.equal(isExcalidrawPath('vault/sketch.excalidraw'), true)
  assert.equal(isExcalidrawPath('vault/sketch.excalidraw.md'), true)
  assert.equal(isExcalidrawPath('vault/sketch.EXCALIDRAW.md'), false)
  assert.equal(isExcalidrawPath('vault/sketch.excalidraw.svg'), false)
  assert.equal(markdownHasExcalidrawFrontmatter('\uFEFF---\r\n  excalidraw-plugin: parsed\r\n---\r\n'), true)
  assert.equal(markdownHasExcalidrawFrontmatter('---\ntitle: excalidraw-plugin: parsed\n---\n'), false)
  assert.equal(markdownHasExcalidrawFrontmatter('---\n---\nexcalidraw-plugin: parsed\n'), false)
  assert.equal(markdownHasExcalidrawFrontmatter('\n---\nexcalidraw-plugin: parsed\n---\n'), false)
})
