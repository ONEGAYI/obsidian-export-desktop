import { execFile } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const [reference, candidate, only] = process.argv.slice(2)
if (!reference || !candidate) {
  console.error('Usage: node cli-ts/scripts/parity.mjs <rust-executable> <ts-executable-or-cjs> [case-regexp]')
  process.exit(2)
}
const wanted = only && new RegExp(only)
const root = fileURLToPath(new URL('../../', import.meta.url))
const inputs = join(root, 'tests', 'testdata', 'input')
const fixture = name => join(inputs, name)
const runRoot = await mkdtemp(join(tmpdir(), 'obsidian-cli-parity-'))
const program = path => /\.cjs$/.test(path)
  ? [process.execPath, [resolve(path)]] : [resolve(path), []]
const a = program(reference), b = program(candidate)
const reports = []
let count = 0

function normalizeText(text, dest) {
  let value = text.replace(/\r\n/g, '\n')
  // Source-code location printed by Rust's eyre is not a program result.
  value = value.replace(/\n\nLocation:\n[ \t]+[^\n]*\n?/g, '\n')
  if (dest) value = value.replaceAll(dest, '<output>')
  return value.trimEnd()
}

function normalizeStderr(text, dest) {
  const normalized = normalizeText(text, dest)
  // Rayon reports failed files in completion order. Keep every path and
  // detail, but compare the aggregate item's order as a set.
  return normalized.replace(/^(Error: export completed with \d+ failing file\(s\):\n)((?:  [^\n]+\n)+)/m,
    (_all, heading, errors) => heading + errors.trimEnd().split('\n').sort().join('\n') + '\n')
}

function normalizeEvents(stdout, dest, sortExport) {
  const normalized = normalizeText(stdout)
  if (!normalized) return []
  // Normalize decoded strings: on Windows the physical path is escaped in
  // JSON Lines, but not inside an event's diagnostic string.
  const rows = normalized.split('\n').map(line => JSON.parse(line, (_key, value) =>
    dest && typeof value === 'string' ? value.replaceAll(dest, '<output>') : value))
  if (sortExport) {
    for (const event of rows) if (event.type === 'end') event.failed.sort()
    // Per-file events may interleave after start; diagram-render sequence and
    // the first/last control events are independently observable.
    let offset = 0
    while (offset < rows.length) {
      if (!['file-done', 'file-skipped', 'file-failed', 'warning', 'diagram-render'].includes(rows[offset].type)) {
        offset++
      } else {
        let end = offset + 1
        while (end < rows.length && ['file-done', 'file-skipped', 'file-failed', 'warning', 'diagram-render'].includes(rows[end].type)) end++
        rows.splice(offset, end - offset, ...rows.slice(offset, end).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
        offset = end
      }
    }
  }
  return rows
}

async function invoke([command, prefix], argv) {
  try {
    const { stdout, stderr } = await exec(command, [...prefix, ...argv], {
      cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30_000,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    if (typeof error.code !== 'number') throw error
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

async function files(dir, prefix = '', rows = new Map()) {
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const relative = join(prefix, entry.name)
    if (entry.isDirectory()) {
      rows.set(relative + '/', null)
      await files(dir, relative, rows)
    } else if (entry.isFile()) rows.set(relative, await readFile(join(dir, relative)))
    else rows.set(relative, '<non-file>')
  }
  return rows
}

function different(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) ? !a.equals(b) : a !== b
}

function preview(left, right) {
  if (!Buffer.isBuffer(left) || !Buffer.isBuffer(right)) return undefined
  if (left.includes(0) || right.includes(0)) return { rustBytes: left.length, tsBytes: right.length }
  const a = left.toString().split('\n'), b = right.toString().split('\n')
  const at = Array.from({ length: Math.max(a.length, b.length) }).findIndex((_, i) => a[i] !== b[i])
  return { line: at + 1, rust: a.slice(at, at + 3), ts: b.slice(at, at + 3) }
}

async function parity(name, args, mode, { dest = false } = {}) {
  if (wanted && !wanted.test(name)) return
  count++
  const diff = []
  const out = dest ? [join(runRoot, String(count), 'rust'), join(runRoot, String(count), 'ts')] : [undefined, undefined]
  if (dest) await Promise.all(out.map(path => mkdir(path, { recursive: true })))
  const [rust, ts] = await Promise.all([invoke(a, args(out[0])), invoke(b, args(out[1]))])
  if (rust.code !== ts.code) diff.push({ field: 'exit', rust: rust.code, ts: ts.code })
  const pick = (report, dir) => mode === 'text' ? normalizeText(report.stdout, dir)
    : normalizeEvents(report.stdout, dir, mode === 'export')
  const r = pick(rust, out[0]), t = pick(ts, out[1])
  if (JSON.stringify(r) !== JSON.stringify(t)) {
    if (Array.isArray(r) && Array.isArray(t)) {
      const at = Array.from({ length: Math.max(r.length, t.length) })
        .findIndex((_, index) => JSON.stringify(r[index]) !== JSON.stringify(t[index]))
      diff.push({ field: 'stdout', at, rust: r.slice(at, at + 3), ts: t.slice(at, at + 3), sizes: [r.length, t.length] })
    } else diff.push({ field: 'stdout', rust: r, ts: t })
  }
  const rErr = normalizeStderr(rust.stderr, out[0]), tErr = normalizeStderr(ts.stderr, out[1])
  if (rErr !== tErr) diff.push({ field: 'stderr', rust: rErr, ts: tErr })
  if (dest) {
    const [rt, tt] = await Promise.all(out.map(path => files(path)))
    const keys = [...new Set([...rt.keys(), ...tt.keys()])].sort()
    const differing = keys.filter(path => different(rt.get(path), tt.get(path)))
    if (differing.length) diff.push({ field: 'files', paths: differing, preview: differing.slice(0, 8).map(path => ({
      path, preview: preview(rt.get(path), tt.get(path)), rust: rt.has(path), ts: tt.has(path),
    })) })
  }
  if (diff.length) {
    reports.push({ case: name, diff })
    console.log('DIFF ' + name + ' ' + JSON.stringify(diff))
  } else console.log('PASS ' + name)
}

try {
  const lit = (name, argv) => parity(name, () => argv, 'text')
  await lit('version', ['--version'])
  await lit('help', ['--help'])
  await lit('check-help', ['check', '--help'])
  await lit('update-help', ['update', '--help'])
  await lit('arguments-empty', [])
  await lit('arguments-unknown', ['--unknown'])
  await lit('arguments-invalid-enum', ['vault', 'out', '--comments=invalid'])
  await lit('arguments-invalid-diagram', ['vault', 'out', '--diagram-bin=unknown=test'])
  const cases = (await readdir(inputs, { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  const flags = ['--progress', 'json', '--hidden', '--no-git']
  for (const name of cases) {
    const source = fixture(name)
    await parity('export:' + name, out => [source, out, ...flags], 'export', { dest: true })
    await parity('check:' + name, () => ['check', source, ...flags], 'check')
  }
  for (const comments of ['convert', 'strip']) {
    await parity('export:comments-' + comments,
      out => [fixture('comments'), out, ...flags, '--comments', comments], 'export', { dest: true })
  }
  for (const frontmatter of ['always', 'never']) {
    await parity('export:frontmatter-' + frontmatter, out => [
      fixture('main-samples'), out, ...flags, '--frontmatter', frontmatter,
    ], 'export', { dest: true })
  }
  await parity('export:main-samples-hard-linebreaks', out => [
    fixture('main-samples'), out, ...flags, '--hard-linebreaks',
  ], 'export', { dest: true })
  await parity('export:missing-section-fail', out => [
    fixture('missing-sections'), out, ...flags, '--missing-section', 'fail',
  ], 'export', { dest: true })
  await parity('export:non-recursive-cycle', out => [
    fixture('infinite-recursion'), out, ...flags, '--no-recursive-embeds',
  ], 'export', { dest: true })
  await parity('export:default-walk', out => [
    fixture('main-samples'), out, '--progress', 'json',
  ], 'export', { dest: true })
  const rendered = [
    ['diagrams', 'dot,mermaid,wavedrom,tikz', 'svg'],
    ['diagrams-alias', 'dot,mermaid', 'svg'],
    ['diagrams-png', 'dot,mermaid,wavedrom,tikz', 'png'],
    ['diagrams-fail', 'dot', 'svg'],
    ['excalidraw', 'excalidraw', 'png'],
    ['excalidraw-fail', 'excalidraw', 'svg'],
  ]
  if (!wanted || rendered.some(([name]) => wanted.test('render:' + name))) {
    const { mockTools } = await import('../test/diagram-fixture.ts')
    const cleanup = []
    const mocked = await mockTools({ after: callback => cleanup.push(callback) })
    try {
      const bins = []
      for (const [tool, original] of mocked.paths) {
        const path = process.platform === 'win32' ? join(mocked.dir, tool + '.cmd') : original
        if (path !== original) await copyFile(original, path)
        bins.push('--diagram-bin', tool + '=' + path)
      }
      for (const [name, engines, format] of rendered) {
        await parity('render:' + name, out => [
          fixture(name), out, ...flags, '--render-diagrams', engines, '--diagram-format', format, ...bins,
        ], 'export', { dest: true })
      }
    } finally {
      for (const callback of cleanup) await callback()
    }
  }
  console.log(JSON.stringify({ cases: count, pass: count - reports.length, differences: reports.map(item => item.case) }))
  if (!count || reports.length) process.exitCode = 1
} finally {
  await rm(runRoot, { recursive: true, force: true })
}
