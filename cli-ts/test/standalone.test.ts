import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packStandalone } from '../scripts/standalone.mjs'

test('the standalone executable launches its bundled program without Node on PATH', { timeout: 60_000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'obsidian-sea-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const input = join(base, 'main.cjs')
  const output = join(base, 'obsidian-export' + (process.platform === 'win32' ? '.exe' : ''))
  await writeFile(input, "console.log('sidecar:' + process.argv.slice(2).join('/'))")
  await packStandalone(input, output)
  const actual = execFileSync(output, ['你好', 'path with space'], {
    cwd: base, env: { ...process.env, PATH: '' }, encoding: 'utf-8',
  })
  assert.equal(actual.trimEnd(), 'sidecar:你好/path with space')
})
