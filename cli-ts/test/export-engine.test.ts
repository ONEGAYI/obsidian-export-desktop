
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ExportEvent, ExportOptions } from '../src/contracts.ts'
import { exportVault } from '../src/export/index.ts'

const fixtureRoot = fileURLToPath(new URL('../../tests/testdata/', import.meta.url))
const input = (name: string) => join(fixtureRoot, 'input', name)
const expected = (name: string) => join(fixtureRoot, 'expected', name)
const oraclePath = process.env.OBSIDIAN_EXPORT_RUST_ORACLE
const defaults = (source: string, destination: string, opts: Partial<ExportOptions> = {}): ExportOptions => ({
  source, destination, ignoreFile: '.export-ignore', hidden: false, noGit: true,
  frontmatter: 'auto', skipTags: [], onlyTags: [], noRecursiveEmbeds: false, preserveMtime: false,
  missingSection: 'skip', comments: 'keep', failFast: false, hardLinebreaks: false,
  renderers: [], diagramFormat: 'svg', diagramBins: new Map(), ...opts,
})

function fileTree(root: string, directory = root): Record<string, Buffer> {
  const files: Record<string, Buffer> = {}
  for (const child of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, child.name)
    if (child.isDirectory()) Object.assign(files, fileTree(root, path))
    else files[relative(root, path).replaceAll('\\', '/')] = readFileSync(path)
  }
  return files
}

function canonicalEvents(events: readonly ExportEvent[]) {
  return events.map(event => event.type === 'end' ? { ...event, failed: event.failed.slice().sort() } : event)
    .map(event => JSON.stringify(event, Object.keys(event).sort()))
    .sort()
}

test('default export honors markdown goldens and copies binary assets', async t => {
  const destination = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-default-'))
  t.after(() => rmSync(destination, { recursive: true, force: true }))
  const events: ExportEvent[] = []
  await exportVault(defaults(input('main-samples'), destination), { emit: event => events.push(event) })
  for (const [path, contents] of Object.entries(fileTree(expected('main-samples')))) {
    assert.deepEqual(readFileSync(join(destination, path)), contents, path)
  }
  assert.deepEqual(readFileSync(join(destination, 'white.png')), readFileSync(join(input('main-samples'), 'white.png')))
  assert.ok(!Object.hasOwn(fileTree(destination), 'excluded-note.md'))
  assert.ok(events[0]?.type === 'start')
  assert.deepEqual(events.at(-1), { type: 'end', failed: [] })
})

test('one-file export uses the full vault for resolution and a destination filename as given', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-start-at-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const destination = join(directory, 'custom.md')
  const source = input('start-at')
  const startAt = join(source, 'subdir', 'Note B.md')
  await exportVault(defaults(source, destination, { startAt }))
  assert.deepEqual(readFileSync(destination), readFileSync(join(expected('start-at'), 'single-file', 'Note B.md')))
  assert.deepEqual(readdirSync(directory), ['custom.md'])
})

test('missing input does not emit start or create output; recursive export closes its event stream', async t => {
  const destination = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-failure-'))
  t.after(() => rmSync(destination, { recursive: true, force: true }))
  const events: ExportEvent[] = []
  const runtime = { emit: (event: ExportEvent) => events.push(event) }
  await assert.rejects(exportVault(defaults(join(destination, 'absent'), destination), runtime), /No such file or directory/)
  assert.deepEqual(events, [])
  await assert.rejects(exportVault(defaults(input('infinite-recursion'), destination), runtime), /failing file/)
  assert.ok(events[0]?.type === 'start')
  assert.equal(events.filter(event => event.type === 'file-failed').length, 3)
  const end = events.at(-1)
  assert.ok(end?.type === 'end' && end.failed.length === 3)
  assert.deepEqual(readdirSync(destination), [])
})



test('frontmatter parse errors report the rejected token and collection context', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-yaml-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'source')
  const destination = join(sandbox, 'out')
  mkdirSync(source)
  mkdirSync(destination)
  const sequence = join(source, 'array.md')
  const map = join(source, 'map.md')
  writeFileSync(sequence, '---\ntags: [unclosed\n---\n\nA note.\n')
  writeFileSync(map, '---\nroot:\n  x: {value: 1\n---\n\nAnother note.\n')
  const events: ExportEvent[] = []
  await assert.rejects(exportVault(defaults(source, destination, { hidden: true }), {
    emit: event => events.push(event),
  }), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /FrontMatterDecodeError \{ path:/)
    assert.ok(error.message.includes('problem: "did not find expected \',\' or \']\'"'))
    assert.ok(error.message.includes('context: "while parsing a flow sequence", context_mark: Mark { line: 1, column: 7 }'))
    assert.ok(error.message.includes('context: "while parsing a flow mapping", context_mark: Mark { line: 2, column: 6 }'))
    return true
  })
  const failures = events.filter(event => event.type === 'file-failed')
  assert.deepEqual(failures.map(event => event.path).sort(), [sequence, map].sort())
  assert.ok(failures.every(event => event.message.includes('Failed to decode YAML frontmatter')))
  assert.ok(failures.find(event => event.path === sequence)?.message.endsWith(
    "did not find expected ',' or ']' at line 2 column 1, while parsing a flow sequence at line 1 column 7"))
  assert.ok(failures.find(event => event.path === map)?.message.endsWith(
    "did not find expected ',' or '}' at line 3 column 1, while parsing a flow mapping at line 2 column 6"))
  assert.deepEqual(readdirSync(destination), [])
})

type OracleCase = { name: string; inputName?: string; opts?: Partial<ExportOptions>; args?: string[] }

async function compareToRust(t: TestContext, cases: readonly OracleCase[]) {
  assert.ok(oraclePath)
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-diff-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  for (const entry of cases) {
    const source = input(entry.inputName ?? entry.name)
    await t.test(entry.name, async () => {
      const rustOutput = join(sandbox, entry.name, 'rust')
      const tsOutput = join(sandbox, entry.name, 'ts')
      mkdirSync(rustOutput, { recursive: true })
      mkdirSync(tsOutput, { recursive: true })
      const rust = spawnSync(oraclePath, [source, rustOutput, '--no-git', '--progress', 'json', ...(entry.args ?? [])], { encoding: 'utf8' })
      assert.equal(rust.status, 0, rust.stderr)
      const events: ExportEvent[] = []
      await exportVault(defaults(source, tsOutput, entry.opts), { emit: event => events.push(event) })
      const rustFiles = fileTree(rustOutput)
      const tsFiles = fileTree(tsOutput)
      assert.deepEqual(Object.keys(tsFiles).sort(), Object.keys(rustFiles).sort())
      for (const [file, bytes] of Object.entries(rustFiles)) {
        if (!tsFiles[file].equals(bytes)) {
          if (file.endsWith('.md')) assert.equal(tsFiles[file].toString('utf8'), bytes.toString('utf8'), file)
          else assert.fail(file + ': payload differs from Rust output')
        }
      }
      const rustEvents = rust.stdout.trim().split(/\r?\n/).slice(1).map(line => JSON.parse(line) as ExportEvent)
      assert.deepEqual(canonicalEvents(events), canonicalEvents(rustEvents))
    })
  }
}

test('export output trees and unordered progress match the Rust v26.11.0 executable', { skip: !oraclePath }, async t => {
  await compareToRust(t, [
    { name: 'main-samples' }, { name: 'comments', opts: { comments: 'convert' }, args: ['--comments', 'convert'] },
    { name: 'comments-strip', inputName: 'comments', opts: { comments: 'strip' }, args: ['--comments', 'strip'] },
    { name: 'same-filename-different-directories' }, { name: 'non-ascii' }, { name: 'block-refs' },
    { name: 'infinite-recursion', opts: { noRecursiveEmbeds: true }, args: ['--no-recursive-embeds'] },
    { name: 'frontmatter-always', inputName: 'main-samples', opts: { frontmatter: 'always' }, args: ['--frontmatter', 'always'] },
    { name: 'frontmatter-never', inputName: 'main-samples', opts: { frontmatter: 'never' }, args: ['--frontmatter', 'never'] },
  ])
})

test('Rust extra-vault oracle: nested headings, aliases, relatives, tags and line breaks', { skip: !oraclePath }, async t => {
  const startAt = join(input('start-at'), 'subdir')
  await compareToRust(t, [
    ...[
      'block-refs-edge', 'block-refs-self-loop', 'chinese-anchor', 'embed-order',
      'escaped-pipe-refs', 'formatting-refs', 'heading-wikilink', 'image-size',
      'numbered-section', 'relative-references', 'section-variants', 'missing-sections',
    ].map(name => ({ name })),
    { name: 'embed-full', inputName: 'missing-sections', opts: { missingSection: 'embed-full' }, args: ['--missing-section', 'embed-full'] },
    { name: 'tag-selection', inputName: 'filter-by-tags', opts: { onlyTags: ['export'] }, args: ['--only-tags', 'export'] },
    { name: 'start-at-dir', inputName: 'start-at', opts: { startAt }, args: ['--start-at', startAt] },
    { name: 'soft-breaks', inputName: 'postprocessors', opts: { hardLinebreaks: true }, args: ['--hard-linebreaks'] },
  ])
})
