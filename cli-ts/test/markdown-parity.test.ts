import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { checkVault, exportVault, type ExportOptions } from '../src/index.ts'

const oracle = process.env.OBSIDIAN_EXPORT_RUST_ORACLE
const traversal = { ignoreFile: '.export-ignore', hidden: false, noGit: true }

async function fixture(t: TestContext, markdown: string) {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-markdown-parity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'note.md')
  await writeFile(source, markdown)
  return { source, root }
}

async function matchesExport(t: TestContext, input: string, expected: string) {
  const { source, root } = await fixture(t, input)
  const destination = join(root, 'export.md')
  const options: ExportOptions = {
    ...traversal, source, destination, frontmatter: 'auto', skipTags: [], onlyTags: [],
    noRecursiveEmbeds: false, preserveMtime: false, missingSection: 'skip', comments: 'keep',
    failFast: false, hardLinebreaks: false, renderers: [], diagramFormat: 'svg', diagramBins: new Map(),
  }
  if (oracle) {
    const reference = join(root, 'reference.md')
    const result = spawnSync(oracle, ['--no-git', source, reference], { encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await readFile(reference, 'utf8'), expected, 'Rust golden')
  }
  await exportVault(options, { stderr: () => {} })
  assert.equal(await readFile(destination, 'utf8'), expected, JSON.stringify(input))
}

async function matchesReports(t: TestContext, input: string, expected: [string, string, string][]) {
  const { source } = await fixture(t, input)
  if (oracle) {
    const result = spawnSync(oracle, ['check', '--no-git', '--progress', 'json', source], { encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, expected.some(r => r[2] === 'missing-file') ? 1 : 0, result.stderr)
    const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    assert.deepEqual(events.filter(event => event.type === 'link-report')
      .map(({kind, raw, status}) => [kind, raw, status.type]), expected, 'Rust golden')
  }
  const result = await checkVault({ ...traversal, source })
  assert.equal(result.broken, expected.filter(r => r[2] === 'missing-file').length)
  assert.deepEqual(result.reports.map(({kind, raw, status}) => [kind, raw, status.type]), expected)
  return result
}

const exportsByRule = {
  'an escape on the second opening bracket stays literal, not on the first': [
    ['[\\[literal]]\n', '\\[\\[literal\\]\\]\n'],
    ['\\[\\[literal]]\n', '\\[\\[literal\\]\\]\n'],
    ['\\[[literal]]\n', '*literal*\n'],
    ['!\\[[literal]]\n', '!*literal*\n'],
    ['![\\[literal]]\n', '![\\[literal\\]\\]\n'],
    ['[[a\\[b]]\n', '*a\\[b*\n'],
    ['[[a|alias\\|text]]\n', '*alias|text*\n'],
  ],
  'escaped closing brackets keep the Rust reference boundary': [
    ['[[literal\\]]]\n', '*literal\\*\\]\n'],
    ['[[literal\\]]\n', '*literal\\*\n'],
    ['[[literal]\\]\n', '*literal*\n'],
  ],
  'a standalone escaped closing bracket does not flow into inline syntax': [
    ['[[a\\]*b*]]\n', '\\[\\[a\\]*b*\\]\\]\n'],
    ['[[a\\]* b]]\n', '\\[\\[a\\]\\* b\\]\\]\n'],
    ['[[a\\]*b]]\n', '\\[\\[a\\]\\*b\\]\\]\n'],
    ['[[a\\]**b**]]\n', '\\[\\[a\\]**b**\\]\\]\n'],
    ['[[a\\]`b`]]\n', '\\[\\[a\\]`b`\\]\\]\n'],
    ['[[a\\]<i>b</i>]]\n', '\\[\\[a\\]<i>b</i>\\]\\]\n'],
    ['[[a\\]~~b~~]]\n', '\\[\\[a\\]~~b~~\\]\\]\n'],
    ['[[a\\]~~~b~~~]]\n', '*a\\]~~~b~~~*\n'],
    ['[[a\\][inner]]\n', '\\[\\[a\\]\\[inner\\]\\]\n'],
  ],
  'callouts allow only whitespace after the marker line': [
    ['> [!NOTE]  \n> Body\n', '\n > [!NOTE]\n > Body\n'],
    ['> [!NOTE]\t\n> Body\n', '\n > [!NOTE]\n > Body\n'],
    ['> [!NOTE]   \r\n> Body\r\n', '\n > [!NOTE]\n > Body\n'],
    ['> [!NOTE] ordinary words\n> Body\n', '\n > \n > \\[!NOTE\\] ordinary words\n > Body\n'],
    ['> [!NOTE]  \n> **Bold**\n', '\n > [!NOTE]\n > **Bold**\n'],
    ['> [!NOTE]  \n', '\n > [!NOTE]\n'],
    ['> [!NOTE]  \n> \n> A\n', '\n > [!NOTE]\n > A\n'],
    ['> [!NOTE]   \n> [[missing]]\n', '\n > [!NOTE]\n > *missing*\n'],
    ['> [!NOTE]\r> Body\r', '\n > [!NOTE]\n > Body\n'],
    ['> [!nOtE]\t\n> Body\n', '\n > [!NOTE]\n > Body\n'],
  ],
  'callout marker stays separate from Setext headings and thematic breaks': [
    ['> [!NOTE]  \n> ---\n> Body\n', '\n > [!NOTE]\n > ---\n > \n > Body\n'],
    ['> [!NOTE]  \n> Heading\n> =======\n', '\n > [!NOTE]\n > # Heading\n'],
    ['> [!TIP]  \n> Heading\n> -------\n', '\n > [!TIP]\n > ## Heading\n'],
    ['> Ordinary heading\n> ---\n> Body\n', '\n > \n > ## Ordinary heading\n > \n > Body\n'],
    ['> [!NOTE] Inline words\n> =======\n', '\n > \n > # \\[!NOTE\\] Inline words\n'],
    ['> [!NOTE]\n> # An ATX heading\n', '\n > [!NOTE]\n > # An ATX heading\n'],
    ['> \n> [!NOTE]  \n> Heading\n> =======\n', '\n > \n > # \\[!NOTE\\]  \n > Heading\n'],
    ['> \n> [!NOTE]\n> Body\n', '\n > \n > \\[!NOTE\\]\n > Body\n'],
    [' > [!nOtE]   \r\n > Heading\r\n > -------\r\n', '\n > [!NOTE]\n > ## Heading\n'],
    ['> > [!NOTE]  \n> > Heading\n> > =======\n', '\n > \n >  > [!NOTE]\n >  > # Heading\n'],
    ['- [ ] \n\n  > [!NOTE]  \n  > Heading\n  > =======\n', '* [ ] \n\n > [!NOTE]\n > # Heading\n'],
    ['> \\[!NOTE]  \n> Heading\n> =======\n', '\n > \n > # \\[!NOTE\\]  \n > Heading\n'],
    ['> [!NOTE]\nHeading\n=======\n', '\n > [!NOTE]\n > Heading\n > =======\n'],
  ],
  'quoted separators cannot close YAML metadata; raw top-level pairs still can': [
    ['> [!NOTE]\n> ---\n> Body\n> ---\n', '\n > [!NOTE]\n > ---\n > \n > ## Body\n'],
    ['> ---\n> title: Quoted rule\n> ---\n', '\n > \n > ---\n > \n > ## title: Quoted rule\n'],
    ['> [!NOTE]\n> ---\n> title: Quoted rule\n> ...\n', '\n > [!NOTE]\n > ---\n > \n > title: Quoted rule\n > ...\n'],
    ['- ---\n  title: A rule\n  ---\n', '---\n\n## title: A rule\n'],
    ['---\ntitle: first\n---\n\nBody\n', '---\ntitle: first\n---\n\nBody\n'],
    ['Before\n\n---\ntitle: Later\n---\n\nAfter\n', '---\ntitle: Later\n---\n\nBefore\n\nAfter\n'],
    ['---\na: first\n---\n\nBefore\n\n---\nb: second\n...\n\nAfter\n', '---\na: first\nb: second\n---\n\nBefore\n\nAfter\n'],
    ['---\ntitle: Anchored\n  ---\n', '---\n\n## title: Anchored\n'],
  ],
  'line-leading inline HTML stays in a paragraph, real HTML blocks stay opaque': [
    ['<span>**Bold**</span>\n', '<span>**Bold**</span>\n'],
    ['<mark>[[missing]]</mark>\n', '<mark>*missing*</mark>\n'],
    ['<div>\n[[missing]]\n</div>\n', '<div>\n[[missing]]\n</div>\n\n'],
    ['<span>\n[[missing]]\n</span>\n', '<span>\n[[missing]]\n</span>\n\n'],
    ['> <span>**Bold**</span>\n', '\n > \n > <span>**Bold**</span>\n'],
    ['continued\n<span>**Bold**</span>\n', 'continued\n<span>**Bold**</span>\n'],
    ['<!--hello-->after\n', '<!--hello-->after\n\n'],
    ['| A |\n| --- |\n| <span>**Bold**</span> |\n', '|A|\n|-|\n|<span>**Bold**</span>|\n'],
    ['* <span>**Bold**</span>\n', '* <span>**Bold**</span>\n'],
  ],
  'empty checkboxes respect following whitespace, checked state and literal escapes': [
    ['- [ ] \n', '* [ ] \n'],
    ['- [ ]\n', '* [ ] \n'],
    ['- [x]\n', '* [x] \n'],
    ['- [X] \n', '* [x] \n'],
    ['1. [ ] \n2. [x] \n', '1. [ ] \n1. [x] \n'],
    ['- [ ]\t\n', '* [ ] \n'],
    ['- [ ]\n  continuation\n', '* [ ] continuation\n'],
    ['- \\[ ] \n', '* \\[ \\]\n'],
    ['- [ ]\n  - child\n', '* [ ] \n  * child\n'],
    ['- [\t] \n', '* [ ] \n'],
    ['- [ ]\r\n  continuation\r\n', '* [ ] continuation\n'],
    ['- [ ] \r\n', '* [ ] \n'],
    ['- [ ]', '* \\[ \\]\n'],
    ['- [ ]  ', '* [ ] \n'],
  ],
  'a blank line after an empty task can end the list item': [
    ['- [ ] \n\n  [letters](url)\n', '* [ ] \n\n[letters](url)\n'],
    ['- [x]\n\n  * child\n', '* [x] \n\n* child\n'],
    ['1. [ ]\n\n   continuation\n', '1. [ ] \n\ncontinuation\n'],
    ['> - [ ]\n> \n>   continuation\n', '\n > \n > * [ ] \n > \n > continuation\n'],
    ['- [ ]\n\n  continuation\n\n- next\n', '* [ ] \n\ncontinuation\n\n* next\n'],
    ['- [ ] \n\n  paragraph\n- next\n', '* [ ] \n\nparagraph\n\n* next\n'],
    ['- [ ]\n  - child\n', '* [ ] \n  * child\n'],
    ['- [ ] body\n\n  paragraph\n', '* [ ] body\n  \n  paragraph\n'],
    ['- [ ]\n\n    code\n', '* [ ] \n\n    code\n    \n'],
    ['- [ ] \n\n  para\n\n  - sub\n', '* [ ] \n\npara\n\n* sub\n'],
    ['- [ ] \n\n  [x]: url\n\n  [x]\n', '* [ ] \n\n[x]\n\n[x]: url\n'],
  ],
}

for (const [rule, examples] of Object.entries(exportsByRule)) {
  test(rule, async t => {
    for (const [input, expected] of examples) {
      await t.test(JSON.stringify(input), child => matchesExport(child, input, expected))
    }
  })
}

test('a link after an empty task keeps its source line after normalization', async t => {
  const markdown = '- [ ] \n\n  [letters](url)\n'
  const result = await matchesReports(t, markdown, [['markdown-link', 'url', 'missing-file']])
  assert.equal(result.reports[0]?.line, 3)
})

test('link checks recognize the same escaped wiki delimiters as export', async t => {
  const input = '[\\[literal]]\n\\[\\[literal]]\n![\\[literal]]\n\\[[live]]\n[[ending]\\]\n[[other\\]]\n[[a\\]b]]\n'
  await matchesReports(t, input, [
    ['wiki-link', 'live', 'missing-file'],
    ['wiki-link', 'ending', 'missing-file'],
    ['wiki-link', 'other\\', 'missing-file'],
    ['wiki-link', 'a\\]b', 'missing-file'],
  ])
})

test('escaped closing brackets still belong to continuous reference text', async t => {
  const cases: [string, [string, string, string][]][] = [
    ['[[a\\]*b*]]\n', []],
    ['[[a\\]* b]]\n', []],
    ['[[a\\]b *c*]]\n', [['wiki-link', 'a\\]b *c*', 'missing-file']]],
    ['[[a\\] *b*]]\n', [['wiki-link', 'a\\] *b*', 'missing-file']]],
    ['[[a|`\\]*b*`]]\n', [['wiki-link', 'a|`\\]*b*`', 'missing-file']]],
    ['[[a\\]~~~b~~~]]\n', [['wiki-link', 'a\\]~~~b~~~', 'missing-file']]],
    ['[[a\\][$one](missing)]]\n', [['markdown-link', 'missing', 'missing-file']]],
  ]
  for (const [input, expected] of cases) {
    await t.test(JSON.stringify(input), child => matchesReports(child, input, expected))
  }
})

test('link checks scan inline HTML content but not HTML block bodies', async t => {
  await matchesReports(t, '<mark>[[missing]]</mark>\n\n<div>\n[[opaque]]\n</div>\n', [
    ['wiki-link', 'missing', 'missing-file'],
  ])
})

test('angle email checks use the literal address without changing rendered autolinks', async t => {
  const input = '<user@example.org>\n<mailto:user@example.org>\n<https://example.org>\n'
    + 'user@example.org\n[label](mailto:user@example.org)\n'
  await matchesExport(t, input, input)
  await matchesReports(t, input, [
    ['markdown-link', 'user@example.org', 'missing-file'],
    ['markdown-link', 'mailto:user@example.org', 'external-skipped'],
    ['markdown-link', 'https://example.org', 'external-skipped'],
    ['markdown-link', 'mailto:user@example.org', 'external-skipped'],
  ])
})
