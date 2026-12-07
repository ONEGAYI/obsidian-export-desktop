
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ExportEvent, ExportOptions } from '../src/contracts.ts'
import { checkVault } from '../src/check/index.ts'
import { exportVault } from '../src/export/index.ts'
import { analyzeNote } from '../src/export/note-analysis.ts'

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

test('wikilink alias headings embed by their visible text', async t => {
  const destination = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-heading-alias-'))
  t.after(() => rmSync(destination, { recursive: true, force: true }))
  const events: ExportEvent[] = []
  await exportVault(defaults(input('heading-wikilink'), destination), { emit: event => events.push(event) })

  const note = readFileSync(join(destination, 'note.md'), 'utf8')
  for (const expected of [
    '## [Code alias `arg`](mid.md)', 'Code alias body.',
    '## [Math alias $x$](mid.md)', 'Math alias body.',
    'Leading alias body.', 'Padded math body.', 'Strike alias body.',
    '[Padded code](target.md#pad-arg)', '[Padded math](target.md#math-space-x)',
    '[Read pipe](target.md#pipe-ab)',
    '[Read math](target.md#math-alias-x)',
  ]) assert.ok(note.includes(expected), 'Missing ' + expected + ':\n' + note)

  const target = readFileSync(join(destination, 'target.md'), 'utf8')
  assert.ok(target.split('## Same note preview\n')[1]?.includes('Code alias body.'), target)
  assert.deepEqual(events.filter(event => event.type === 'warning'), [])
  const output = await checkVault(defaults(destination, destination))
  assert.deepEqual(output.reports.filter(report => report.status.type !== 'ok'), [])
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

test('relative attachment embeds render the first resolved target', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-attachment-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = join(directory, 'vault')
  const startAt = join(source, 'notes', 'Note.md')
  const destination = join(directory, 'copy.md')
  mkdirSync(join(source, 'notes', 'assets', 'assets'), { recursive: true })
  for (const file of ['notes/assets/logo.png', 'notes/assets/assets/logo.png', 'root-logo.png', 'notes/assets/manual.pdf']) {
    writeFileSync(join(source, file), 'fixture')
  }
  writeFileSync(startAt, [
    '![[./assets/logo.png|320]]', '![[../root-logo.png|Root]]',
    '![[logo.png|Short]]', '![[./assets/manual.pdf|Manual]]',
  ].join('\n\n'))
  const events: ExportEvent[] = []
  await exportVault(defaults(source, destination, { startAt }), { emit: event => events.push(event) })
  assert.equal(readFileSync(destination, 'utf8'), [
    '![./assets/logo.png](assets/logo.png)', '![Root](../root-logo.png)',
    '![Short](assets/logo.png)', '[Manual](assets/manual.pdf)',
  ].join('\n\n') + '\n')
  assert.deepEqual(events.filter(event => event.type === 'warning'), [])
})

test('links inside a note embed keep their source directory after expansion', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-embed-links-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = join(directory, 'vault')
  const startAt = join(source, 'Top.md')
  const destination = join(directory, 'copy.md')
  mkdirSync(join(source, 'Nested Notes', 'figures'), { recursive: true })
  writeFileSync(join(source, 'Nested Notes', 'figures', 'plot.svg'), '<svg/>')
  writeFileSync(startAt, '[Root][picture]\n\n![[Nested Notes/Note#Topic]]\n\n[picture]: root.svg\n')
  writeFileSync(join(source, 'Nested Notes', 'Note.md'), [
    '# Topic',
    '![diagram](figures/plot.svg)',
    '[Adjacent](Other.md#Topic)',
    '![suffix](../shared/a%20b.svg?raw=1#crop "kept")',
    '![from reference][picture]',
    '[External](https://example.test/image.svg?raw=1#crop)',
    '![CDN](//example.test/image.svg)',
    '[Within](#topic)',
    '[Query](?q=1)',
    '![[./figures/plot.svg|wiki]]',
    '[picture]: figures/different.svg "title"',
  ].join('\n\n'))
  await exportVault(defaults(source, destination, { startAt }))
  const output = readFileSync(destination, 'utf8')
  for (const link of [
    '[Root][picture]', '[picture]: root.svg',
    '![diagram](Nested%20Notes/figures/plot.svg)', '[Adjacent](Nested%20Notes/Other.md#Topic)',
    '![suffix](shared/a%20b.svg?raw=1#crop "kept")',
    '![from reference](Nested%20Notes/figures/different.svg "title")',
    '[External](https://example.test/image.svg?raw=1#crop)', '![CDN](//example.test/image.svg)',
    '[Within](#topic)', '[Query](?q=1)', '![wiki](Nested%20Notes/figures/plot.svg)',
  ]) assert.ok(output.includes(link), `Expected ${link} in:\n${output}`)
  assert.equal(output.match(/^\[picture\]:/gm)?.length, 1)
})

test('embedded reference labels stay scoped to their source even without a path change', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-embed-reference-scope-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = join(directory, 'vault')
  const startAt = join(source, 'Top.md')
  const destination = join(directory, 'copy.md')
  mkdirSync(join(source, 'Nested'), { recursive: true })
  writeFileSync(startAt, '![cover][photo]\n\n![[Sibling]]\n\n![[Nested/External]]\n\n[photo]: root.svg\n')
  writeFileSync(join(source, 'Sibling.md'), '![figure][photo]\n\n[photo]: other.svg "local title"\n')
  writeFileSync(join(source, 'Nested', 'External.md'),
    '![external][photo]\n\n[photo]: https://example.test/other.svg "external title"\n')
  await exportVault(defaults(source, destination, { startAt }))
  const output = readFileSync(destination, 'utf8')
  assert.deepEqual(analyzeNote(output).markdownLinks.filter(link => link.image).map(link => link.destination),
    ['root.svg', 'other.svg', 'https://example.test/other.svg'])
  assert.match(output, /!\[cover\]\[photo\]/)
  assert.match(output, /!\[figure\]\(other\.svg "local title"\)/)
  assert.match(output, /!\[external\]\(https:\/\/example\.test\/other\.svg "external title"\)/)
  assert.equal(output.match(/^\[photo\]:/gm)?.length, 1)
})

test('library reference policy controls both links and embeds within the filtered vault', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-wiki-policy-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = join(directory, 'vault')
  const folder = join(source, 'folder')
  const startAt = join(folder, 'Main.md')
  const destination = join(directory, 'copy.md')
  const sameFolder = join(folder, 'Details.md')
  const excluded = join(source, 'Ignored.md')
  mkdirSync(folder, { recursive: true })
  writeFileSync(startAt, '[[Details.md]]\n\n![[Details.md]]\n\n[[Duplicate]]\n\n![[Ignored]]\n')
  writeFileSync(sameFolder, 'Same folder body.\n')
  writeFileSync(join(source, 'Details.md'), 'Legacy root body.\n')
  writeFileSync(excluded, 'An ignored note.\n')
  writeFileSync(join(source, '.export-ignore'), '/Ignored.md\n')

  const options = defaults(source, destination, { startAt })
  const events: ExportEvent[] = []
  await exportVault(options, {
    createWikiTargetResolver: files => {
      assert.ok(files.includes(sameFolder))
      assert.ok(!files.includes(excluded))
      return async (from, file) => {
        assert.equal(from, startAt)
        if (file === 'Details.md') return { type: 'found', path: sameFolder }
        if (file === 'Duplicate') return { type: 'ambiguous' }
        return { type: 'found', path: excluded }
      }
    },
    emit: event => events.push(event),
  })
  const output = readFileSync(destination, 'utf8')
  assert.match(output, /\[Details\.md\]\(Details\.md\)/)
  assert.match(output, /Same folder body/)
  assert.doesNotMatch(output, /Legacy root body|An ignored note/)
  assert.ok(events.some(event => event.type === 'warning' && /[Aa]mbiguous.*Duplicate/s.test(event.message)))
  assert.ok(events.some(event => event.type === 'warning' && /Unable to find embedded note.*Ignored/s.test(event.message)))

  // Omit the hook: standalone export keeps the original Obsidian ordering.
  await exportVault(options, { emit() {} })
  assert.match(readFileSync(destination, 'utf8'), /\[Details\.md\]\(\.\.\/Details\.md\)[\s\S]*Legacy root body/)
})

function runRustStartAt(source: string, startAt: string, destination: string) {
  assert.ok(oraclePath)
  const rust = spawnSync(oraclePath, ['--hidden', '--no-git', '--progress', 'json',
    source, destination, '--start-at', startAt], { encoding: 'utf8' })
  assert.ifError(rust.error)
  return {
    status: rust.status,
    stderr: rust.stderr,
    events: rust.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)),
  }
}

async function assertStartAtRejected(source: string, startAt: string, destination: string) {
  const message = "start-at path '" + startAt + "' is not under the export root '" + source + "'"
  if (oraclePath) {
    const rust = runRustStartAt(source, startAt, destination)
    assert.equal(rust.status, 1)
    assert.equal(rust.stderr.split(/\r?\n/, 1)[0], 'Error: ' + message)
    assert.deepEqual(rust.events, [{ type: 'schema', version: 1 }])
  }
  const events: ExportEvent[] = []
  await assert.rejects(exportVault(defaults(source, destination, { startAt, hidden: true }),
    { emit: event => events.push(event) }), { message })
  assert.deepEqual(events, [])
}

test('start-at root containment is checked before the output: absolute vs relative', async t => {
  const out = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-start-at-root-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const destination = join(out, 'not-created')
  const absolute = input('start-at')
  const relativePath = relative(process.cwd(), absolute)
  await t.test('relative root and absolute start', () => assertStartAtRejected(relativePath, absolute, destination))
  await t.test('absolute root and relative start', () => assertStartAtRejected(absolute, relativePath, destination))
  assert.deepEqual(readdirSync(out), [])
})

test('start-at compares path component case even on Windows', { skip: process.platform !== 'win32' }, async t => {
  const out = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-start-at-case-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  await assertStartAtRejected(input('start-at'), join(input('START-AT'), 'subdir'), join(out, 'not-created'))
})

test('start-at does not collapse parent components when choosing files', async t => {
  const destination = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-start-at-parent-'))
  t.after(() => rmSync(destination, { recursive: true, force: true }))
  const source = input('start-at')
  const startAt = [source, '..', 'start-at', 'subdir'].join(sep)
  const events: ExportEvent[] = []
  await exportVault(defaults(source, destination, { startAt, hidden: true }), { emit: event => events.push(event) })
  assert.deepEqual(events, [{ type: 'start', total: 0 }, { type: 'end', failed: [] }])
  assert.deepEqual(readdirSync(destination), [])
  if (oraclePath) {
    const rust = runRustStartAt(source, startAt, destination)
    assert.equal(rust.status, 0, rust.stderr)
    assert.deepEqual(rust.events.slice(1), events)
    assert.deepEqual(readdirSync(destination), [])
  }
})

test('start-at ignores interior and trailing dots but preserves event path spelling', async t => {
  const destination = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-start-at-dots-'))
  t.after(() => rmSync(destination, { recursive: true, force: true }))
  const source = '.' + sep + relative(process.cwd(), input('start-at'))
  const startAt = [source, '.', 'subdir', '.'].join(sep)
  const events: ExportEvent[] = []
  await exportVault(defaults(source, destination, { startAt, hidden: true }), { emit: event => events.push(event) })
  assert.deepEqual(fileTree(destination), fileTree(join(expected('start-at'), 'subdir')))
  assert.deepEqual(events[0], { type: 'start', total: 2 })
  assert.deepEqual(events.filter(event => event.type === 'file-done').map(event => event.path).sort(),
    ['Note B.md', 'Note C.md'].map(name => [source, 'subdir', name].join(sep)))
  assert.deepEqual(events.at(-1), { type: 'end', failed: [] })
  if (oraclePath) {
    const rust = runRustStartAt(source, startAt, destination)
    assert.equal(rust.status, 0, rust.stderr)
    assert.deepEqual(canonicalEvents(rust.events.slice(1)), canonicalEvents(events))
  }
})

test('start-at single file uses its final normal component for output and relative links', { skip: process.platform !== 'win32' }, async t => {
  const destination = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-start-at-file-dots-'))
  t.after(() => rmSync(destination, { recursive: true, force: true }))
  const source = input('start-at')
  const startAt = [source, 'subdir', 'Note B.md', '.', '.'].join(sep)
  const events: ExportEvent[] = []
  await exportVault(defaults(source, destination, { startAt, hidden: true }), { emit: event => events.push(event) })
  assert.deepEqual(fileTree(destination), fileTree(join(expected('start-at'), 'single-file')))
  assert.deepEqual(events, [{ type: 'start', total: 1 }, { type: 'file-done', path: startAt }, { type: 'end', failed: [] }])
  if (oraclePath) {
    const rust = runRustStartAt(source, startAt, destination)
    assert.equal(rust.status, 0, rust.stderr)
    assert.deepEqual(rust.events.slice(1), events)
    assert.deepEqual(fileTree(destination), fileTree(join(expected('start-at'), 'single-file')))
  }
})

test('preserve-mtime carries submillisecond timestamps to notes and copied assets', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-mtime-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'source')
  const destination = join(sandbox, 'out')
  mkdirSync(source)
  mkdirSync(destination)
  const files = ['note.md', 'asset.bin']
  writeFileSync(join(source, files[0]), 'A note.\n')
  writeFileSync(join(source, files[1]), Buffer.from([0, 137, 42]))
  for (const file of files) utimesSync(join(source, file), '1600000000', '1700000000.123456789')

  await exportVault(defaults(source, destination, { preserveMtime: true, hidden: true }))
  for (const file of files) {
    const expected = statSync(join(source, file), { bigint: true }).mtimeNs
    assert.notEqual(expected % 1_000_000n, 0n, 'test setup should retain a submillisecond mtime')
    const actual = statSync(join(destination, file), { bigint: true }).mtimeNs
    const error = actual - expected
    assert.ok(error >= -1_000n && error <= 1_000n, file + ': mtime changed by ' + error + ' ns')
  }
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



test('frontmatter retains precise integers, decimal-like strings, and nested custom tags', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-yaml-values-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'source.md')
  const destination = join(sandbox, 'out.md')
  writeFileSync(source, [
    '---',
    'id: 9007199254740993',
    'code: 00123',
    'x: !custom test',
    'largeDecimal: 1e20',
    'smallDecimal: 1e-6',
    'negativeZero: -0.0',
    "nested: { values: [!custom 'quoted string', -01, 0x10] }",
    '---',
    'A note.',
    '',
  ].join('\n'))
  const expected = [
    '---',
    'id: 9007199254740993',
    "code: '00123'",
    'x: !custom test',
    'largeDecimal: 1e20',
    'smallDecimal: 1e-6',
    'negativeZero: -0.0',
    'nested:',
    '  values:',
    '  - !custom quoted string',
    "  - '-01'",
    '  - 16',
    '---',
    '',
    'A note.',
    '',
  ].join('\n')
  if (oraclePath) {
    const oracle = join(sandbox, 'rust.md')
    const rust = spawnSync(oraclePath, ['--no-git', source, oracle], { encoding: 'utf8' })
    assert.equal(rust.status, 0, rust.stderr)
    assert.equal(readFileSync(oracle, 'utf8'), expected)
  }
  await exportVault(defaults(source, destination))
  assert.equal(readFileSync(destination, 'utf8'), expected)
})

test('frontmatter keeps neighboring large integer keys distinct', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-yaml-keys-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'source.md')
  const destination = join(sandbox, 'out.md')
  const expected = '---\n9007199254740992: left\n9007199254740993: right\n---\n\nA note.\n'
  writeFileSync(source, expected)
  if (oraclePath) {
    const oracle = join(sandbox, 'rust.md')
    const rust = spawnSync(oraclePath, ['--no-git', source, oracle], { encoding: 'utf8' })
    assert.equal(rust.status, 0, rust.stderr)
    assert.equal(readFileSync(oracle, 'utf8'), expected)
  }
  await exportVault(defaults(source, destination))
  assert.equal(readFileSync(destination, 'utf8'), expected)
})

test('frontmatter aliases preserve typed values and filter only plain strings even in never mode', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-yaml-aliases-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'source.md')
  const destination = join(sandbox, 'out.md')
  writeFileSync(source, [
    '---',
    'tags: [!custom private, &tag 00123, *tag]',
    'values: { !!str id: !!float "4", data: &data [true, !type "0b11", 0b11], again: *data }',
    '---',
    'A note.',
    '',
  ].join('\n'))
  const expected = [
    '---',
    'tags:',
    '- !custom private',
    "- '00123'",
    "- '00123'",
    'values:',
    '  id: 4.0',
    '  data:',
    '  - true',
    "  - !type '0b11'",
    '  - 3',
    '  again:',
    '  - true',
    "  - !type '0b11'",
    '  - 3',
    '---',
    '',
    'A note.',
    '',
  ].join('\n')
  for (const frontmatter of ['auto', 'never'] as const) {
    const expectedOutput = frontmatter === 'auto' ? expected : 'A note.\n'
    if (oraclePath) {
      const oracle = join(sandbox, 'rust.md')
      const rust = spawnSync(oraclePath, [
        '--no-git', '--skip-tags', 'private', '--only-tags', '00123', '--frontmatter', frontmatter, source, oracle,
      ], { encoding: 'utf8' })
      assert.equal(rust.status, 0, rust.stderr)
      assert.equal(readFileSync(oracle, 'utf8'), expectedOutput)
    }
    await exportVault(defaults(source, destination, {
      frontmatter, skipTags: ['private'], onlyTags: ['00123'],
    }))
    assert.equal(readFileSync(destination, 'utf8'), expectedOutput)
  }
})

const checkFrontmatter = (source: string) => checkVault({
  source, ignoreFile: '.export-ignore', hidden: false, noGit: true,
})

test('frontmatter comment-only documents are empty mappings, not explicit nulls', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-yaml-empty-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'source.md')
  writeFileSync(source, '---\n# comment only\n---\n\nA note.\n')
  for (const frontmatter of ['auto', 'always'] as const) {
    const destination = join(sandbox, frontmatter + '.md')
    const expected = frontmatter === 'auto' ? 'A note.\n' : '---\n---\n\nA note.\n'
    if (oraclePath) {
      const oracle = join(sandbox, frontmatter + '.rust.md')
      const rust = spawnSync(oraclePath, ['--no-git', '--frontmatter', frontmatter, source, oracle], { encoding: 'utf8' })
      assert.equal(rust.status, 0, rust.stderr)
      assert.equal(readFileSync(oracle, 'utf8'), expected)
    }
    await exportVault(defaults(source, destination, { frontmatter }))
    assert.equal(readFileSync(destination, 'utf8'), expected)
    assert.equal((await checkFrontmatter(destination)).broken, 0)
  }
  assert.equal((await checkFrontmatter(source)).broken, 0)
  writeFileSync(source, '---\nnull\n---\n\nA note.\n')
  if (oraclePath) {
    const rust = spawnSync(oraclePath, ['--no-git', source, join(sandbox, 'null.rust.md')], { encoding: 'utf8' })
    assert.equal(rust.status, 1, rust.stderr)
    assert.match(rust.stderr, /expected a YAML mapping/)
  }
  await assert.rejects(exportVault(defaults(source, join(sandbox, 'null.md'))), /invalid type: unit, expected a YAML mapping/)
  assert.equal((await checkFrontmatter(source)).reports[0]?.status.type, 'file-unreadable')
})

test('frontmatter rejects duplicate keys after resolving aliases and collection types', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-yaml-duplicate-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const cases = [
    { name: 'alias', yaml: '&key foo: first\n*key : second' },
    { name: 'tags', yaml: 'name: &key tags\n*key : [first]\ntags: [second]' },
    { name: 'sequence', yaml: '? [1, safe]\n: first\n? [1, safe]\n: second' },
    { name: 'nested mapping', yaml: [
      'outer:',
      "  ? { left: [1], right: '1' }",
      '  : first',
      "  ? { right: '1', left: [1] }",
      '  : second',
    ].join('\n') },
  ]
  for (const [i, { name, yaml }] of cases.entries()) await t.test(name, async () => {
    const source = join(sandbox, 'source-' + i + '.md')
    const destination = join(sandbox, 'out-' + i + '.md')
    writeFileSync(source, '---\n' + yaml + '\n---\n\nA note.\n')
    if (oraclePath) {
      const rust = spawnSync(oraclePath, ['--no-git', source, join(sandbox, 'rust-' + i + '.md')], { encoding: 'utf8' })
      assert.equal(rust.status, 1, rust.stderr)
      assert.match(rust.stderr, /duplicate/i)
    }
    await assert.rejects(exportVault(defaults(source, destination)), /duplicate|keys must be unique/i)
    assert.ok(!readdirSync(sandbox).includes('out-' + i + '.md'))
    const result = await checkFrontmatter(source)
    assert.equal(result.reports[0]?.status.type, 'file-unreadable')
  })
})

test('frontmatter readback distinguishes typed collection keys and resolves a valid tags key alias', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'obsidian-export-ts-yaml-key-types-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const source = join(sandbox, 'source.md')
  const destination = join(sandbox, 'out.md')
  const readback = join(sandbox, 'readback.md')
  writeFileSync(source, [
    '---',
    'name: &key tags',
    '*key : [keep]',
    '? [1]',
    ': integer key',
    "? ['1']",
    ': string key',
    '---',
    '',
    'A note.',
    '',
  ].join('\n'))
  const opts = { onlyTags: ['keep'] }
  await exportVault(defaults(source, destination, opts))
  await exportVault(defaults(destination, readback, opts))
  const file = readFileSync(destination, 'utf8')
  assert.match(file, /integer key[\s\S]+string key/)
  if (oraclePath) {
    const oracle = join(sandbox, 'rust.md')
    const rust = spawnSync(oraclePath, ['--no-git', '--only-tags', 'keep', source, oracle], { encoding: 'utf8' })
    assert.equal(rust.status, 0, rust.stderr)
    assert.equal(file, readFileSync(oracle, 'utf8'))
  }
  assert.equal(readFileSync(readback, 'utf8'), file)
  assert.equal((await checkFrontmatter(destination)).broken, 0)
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
