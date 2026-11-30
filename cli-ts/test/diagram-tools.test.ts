import assert from 'node:assert/strict'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import test from 'node:test'
import { renderWithTool, resolveTools, runCommand } from '../src/diagrams/tools.ts'
import { mockTools } from './diagram-fixture.ts'

const windows = process.platform === 'win32'

test('only discovers requested tools; production ignores Rust debug-only override variables', async (t) => {
  const mock = await mockTools(t)
  const dot = mock.paths.get('dot')!
  assert.deepEqual([...await resolveTools([], new Map(), {})], [])
  assert.equal((await resolveTools(['dot'], mock.paths, {})).get('dot')?.path, dot)
  if (!windows) assert.equal((await resolveTools(['dot'], new Map(), { PATH: mock.dir })).get('dot')?.path, dot)
  else {
    await writeFile(join(mock.dir, 'dot.cmd'), '@echo off\r\n')
    assert.equal((await resolveTools(['dot'], new Map(), { PATH: mock.dir, PATHEXT: '.EXE;.CMD' })).get('dot')?.path, join(mock.dir, 'dot.cmd'))
  }
  const debug = { OBSIDIAN_EXPORT_DIAGRAM_BIN_DOT: dot }
  await assert.rejects(resolveTools(['dot'], new Map([['dot', 'absent-explicit']]), debug), /diagram tool 'dot'.*explicit path 'absent-explicit' does not exist/)
  await assert.rejects(resolveTools(['tikz'], new Map(), { PATH: mock.dir + '-absent' }), /diagram tool 'latex'.*renderer 'tikz'.*TeX/)
})

test('runs all tools with their original argument shapes and output handling', async (t) => {
  const saved = process.env.OBS_EXPORT_TEST_NAME
  process.env.OBS_EXPORT_TEST_NAME = 'should not substitute a literal percent-delimited name'
  t.after(() => {
    if (saved === undefined) delete process.env.OBS_EXPORT_TEST_NAME
    else process.env.OBS_EXPORT_TEST_NAME = saved
  })
  const mock = await mockTools(t)
  const resolved = await resolveTools(['dot', 'mermaid', 'wavedrom', 'tikz', 'excalidraw'], mock.paths)
  const out = join(mock.dir, 'diagram 图 & name.svg')
  for (const renderer of ['dot', 'mermaid', 'wavedrom', 'tikz', 'excalidraw'] as const) {
    await renderWithTool(renderer, 'scene', renderer === 'dot' ? 'png' : 'svg', resolved, out)
    assert.equal(await readFile(out, 'utf8'), '<svg/>\n')
  }
  const calls: string[][] = (await readFile(mock.calls, 'utf8')).trimEnd().split('\n').map(s => JSON.parse(s))
  assert.deepEqual(calls.map(args => args[0]), ['dot', 'mmdc', 'wavedrom', 'latex', 'dvisvgm', 'excalidraw-export'])
  assert.deepEqual(calls.map((args, i) => i === 5 ? args[2] : args[1]), ['-Tpng', '-i', '--input', '-interaction=nonstopmode', '--no-fonts', '--svg'])
  assert.equal(basename(calls[0][2]), 'diagram.dot')
  assert.equal(basename(calls[1][2]), 'diagram.mmd')
  assert.equal(basename(calls[2][2]), 'diagram.json5')
  assert.equal(basename(calls[3][5]), 'diagram.tex')
  assert.equal(basename(calls[4][5]), 'diagram.dvi')
  assert.equal(basename(calls[5][1]), 'drawing.excalidraw')
  await assert.rejects(lstat(calls[0][2]), { code: 'ENOENT' })
})

test('renderer failures report diagnostic tails and distinguish missing outputs', async (t) => {
  const mock = await mockTools(t)
  const tools = await resolveTools(['dot', 'wavedrom', 'tikz', 'excalidraw'], mock.paths)
  const out = join(mock.dir, 'missing.svg')
  await assert.rejects(renderWithTool('dot', 'FAIL', 'svg', tools, out), /exited with exit (?:status|code): 1: renderer failed intentionally/)
  await assert.rejects(renderWithTool('tikz', 'FAIL', 'svg', tools, out), /TeX failed intentionally/)
  await assert.rejects(renderWithTool('tikz', 'NO_OUTPUT', 'svg', tools, out), /produced no diagram.dvi output/)
  await assert.rejects(renderWithTool('wavedrom', 'NO_OUTPUT', 'svg', tools, out), /produced no SVG on stdout output/)
  await assert.rejects(renderWithTool('excalidraw', 'NO_OUTPUT', 'svg', tools, out), /produced no svg output/)
})

test('captures stdio and bounds the runtime of an owned renderer process', async () => {
  const tool = { path: process.execPath }
  const done = await runCommand(tool, ['--eval', 'process.stdout.write("out"); process.stderr.write("err")'])
  assert.equal(done.stdout.toString(), 'out')
  assert.equal(done.stderr.toString(), 'err')
  assert.equal(done.code, 0)

  await assert.rejects(runCommand(tool, ['--eval', 'setInterval(() => {}, 1000)'], undefined, 40), /timed out/)
  const abort = new AbortController()
  const computation = runCommand(tool, ['--eval', 'setInterval(() => {}, 1000)'], abort.signal)
  abort.abort(new Error('cancelled during render'))
  await assert.rejects(computation, /cancelled during render/)
})
