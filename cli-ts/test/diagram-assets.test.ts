import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { assetFilename, imageUrl } from '../src/diagrams/assets.ts'

test('asset names match the Rust v26.11.0 FNV identifier and preserve the effective format', () => {
  const name = assetFilename('note', 'mermaid', 'mermaid', 'graph TD; A-->B', 'svg')
  assert.equal(name, 'note-1f555c3f4c133669.svg')
  assert.notEqual(name, assetFilename('note', 'mermaid', 'MERMAID', 'graph TD; A-->B', 'svg'))
  assert.notEqual(name, assetFilename('note', 'mermaid', 'mermaid', 'graph TD; A-->B\n', 'svg'))
  assert.match(assetFilename('note', 'mermaid', 'mermaid', 'graph TD; A-->B', 'png'), /^note-[0-9a-f]{16}\.png$/)
  assert.ok(assetFilename('📈'.repeat(90), 'dot', 'dot', 'digraph {}', 'svg').startsWith('📈'.repeat(80) + '-'))
  assert.ok(!assetFilename('📈'.repeat(90), 'dot', 'dot', 'digraph {}', 'svg').startsWith('📈'.repeat(81)))
})

test('asset links match the Markdown destination encoding', () => {
  const asset = join('out', 'my dir', 'assets', '笔记 (1)%#-abc.svg')
  const note = join('out', 'my dir', 'note (1).md')
  assert.equal(imageUrl(asset, note), 'assets/笔记%20%281%29%25%23-abc.svg')
})
