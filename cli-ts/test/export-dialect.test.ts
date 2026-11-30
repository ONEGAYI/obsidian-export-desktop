
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { exportVault } from '../src/export/index.ts'

test('canonical output preserves Rust Markdown dialect details beyond the golden corpus', async t => {
  const sandbox = mkdtempDisposableSync(join(tmpdir(), 'obsidian-export-ts-dialect-'))
  t.after(() => sandbox.remove())
  const source = join(sandbox.path, 'source')
  const destination = join(sandbox.path, 'out')
  mkdirSync(source)
  mkdirSync(destination)
  const samples: Record<string, { source: string; expected: string }> = {
    'plain.md': {
      source: 'Visit https://example.com/a or www.example.com, or mail me@example.com.\n\n<https://example.com/a>\n',
      expected: 'Visit https://example.com/a or www.example.com, or mail me@example.com.\n\n<https://example.com/a>\n',
    },
    'image.md': {
      source: '![**strong** italic *two*](image.png "title")\n\n![\x60code\x60](image.png)\n',
      expected: '![**strong** italic *two*](image.png "title")\n\n![\x60code\x60](image.png)\n',
    },
    'yaml.md': {
      source: '# Note\n\n---\nkey: "string: data"\ntags: [a]\n---\n\nBody.\n',
      expected: "---\nkey: 'string: data'\ntags:\n- a\n---\n\n# Note\n\nBody.\n",
    },
    'escapes.md': {
      source: 'A\\*B and \\[x\\] and X\\#\n\n\\# Not a heading\n',
      expected: 'A\\*B and \\[x\\] and X\\#\n\n\\# Not a heading\n',
    },
    'references.md': {
      source: '[[target|X \x60]\x60 ok]] and [[target|MATH $[a]$ ]] and \\[[target]].\n',
      expected: '[X \x60]\x60 ok](target.md) and [MATH $[a]$ ](target.md) and [target](target.md).\n',
    },
    'target.md': { source: 'Body.\n', expected: 'Body.\n' },
  }
  for (const [name, sample] of Object.entries(samples)) writeFileSync(join(source, name), sample.source)
  await exportVault({
    source, destination, ignoreFile: '.export-ignore', hidden: true, noGit: true,
    frontmatter: 'auto', skipTags: [], onlyTags: [], noRecursiveEmbeds: false, preserveMtime: false,
    missingSection: 'skip', comments: 'keep', failFast: false, hardLinebreaks: false,
    renderers: [], diagramFormat: 'svg', diagramBins: new Map(),
  })
  for (const [name, sample] of Object.entries(samples)) {
    await t.test(name, () => assert.equal(readFileSync(join(destination, name), 'utf8'), sample.expected))
  }
})
