import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCommand } from '../src/arguments.ts'

const full = { version: '26.11.0', updates: true }
const lite = { ...full, updates: false }

test('version is a first-position shortcut in every real invocation', () => {
  for (const args of [['-v', '--bogus'], ['check', '--version'], ['update', '-v']]) {
    assert.deepEqual(parseCommand(args, full), {
      kind: 'print', code: 0, text: 'obsidian-export 26.11.0',
    })
  }
})

test('ordinary options never steal a version flag consumed as a value', () => {
  const command = parseCommand(['--ignore-file', '--version', 'notes', 'out'], full)
  assert.equal(command.kind, 'export')
  if (command.kind === 'export') assert.equal(command.options.ignoreFile, '--version')
})

test('the lite CLI has no update subcommand, independently of help and aliases', () => {
  const help = parseCommand(['update', '--help'], lite)
  assert.equal(help.kind, 'print')
  if (help.kind === 'print') {
    assert.equal(help.code, 0)
    assert.doesNotMatch(help.text, /obsidian-export update/)
  }
  const misuse = parseCommand(['update', '--asset', 'desktop'], lite)
  assert.equal(misuse.kind, 'print')
  if (misuse.kind === 'print') {
    assert.equal(misuse.code, 2)
    assert.match(misuse.text, /^Error: unrecognized option `--asset`/)
  }
})

test('argument errors and diagram-specific errors preserve the different usage outputs', () => {
  for (const [args, pattern] of [
    [['--help', '--xyz'], /^Error: unrecognized option `--xyz`\n\nPositional/],
    [['--progress', 'bad'], /^Error: invalid argument to option `--progress`: must be one of: none, json\n\n/],
    [['--hidden=true', 'a', 'b'], /^Error: option `--hidden` does not accept an argument/],
    [['a', 'b', 'c'], /^Error: unexpected free argument `c`/],
    [['check', '--version=no'], /^Error: option `--version` does not accept an argument/],
    [['update', 'file'], /^Error: unexpected free argument `file`/],
    [['a', 'b', '--diagram-bin', 'mmdc'], /^Error: --diagram-bin expects TOOL=PATH, got 'mmdc'$/],
  ] as const) {
    const command = parseCommand(args, full)
    assert.equal(command.kind, 'print')
    if (command.kind === 'print') {
      assert.equal(command.code, 2)
      assert.match(command.text, pattern)
    }
  }
})

test('export options keep positional order, per-command defaults, lists and repeats', () => {
  const cmd = parseCommand([
    'vault here', '--start-at', 'vault here/单篇.md', 'dest',
    '--skip-tags=t1', '--skip-tags', 't2', '--hidden', '--preserve-mtime',
    '--comments', 'convert', '--render-diagrams=dot,tikz, dot', '--diagram-bin', 'dot= C:/dot.exe ',
    '--diagram-format=png', '--progress=json',
  ], full)
  assert.equal(cmd.kind, 'export')
  if (cmd.kind !== 'export') return
  assert.equal(cmd.progress, 'json')
  assert.equal(cmd.options.source, 'vault here')
  assert.equal(cmd.options.destination, 'dest')
  assert.equal(cmd.options.startAt, 'vault here/单篇.md')
  assert.deepEqual(cmd.options.skipTags, ['t1', 't2'])
  assert.deepEqual(cmd.options.onlyTags, [])
  assert.equal(cmd.options.frontmatter, 'auto')
  assert.equal(cmd.options.missingSection, 'skip')
  assert.equal(cmd.options.ignoreFile, '.export-ignore')
  assert.equal(cmd.options.hidden, true)
  assert.equal(cmd.options.preserveMtime, true)
  assert.equal(cmd.options.comments, 'convert')
  assert.deepEqual(cmd.options.renderers, ['dot', 'tikz'])
  assert.equal(cmd.options.diagramBins.get('dot'), 'C:/dot.exe')
  assert.equal(cmd.options.diagramFormat, 'png')
  assert.equal(parseCommand(['--', 'check', 'out'], full).kind, 'export')
})
