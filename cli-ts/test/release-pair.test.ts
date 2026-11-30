import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addLiteChecksums, stageLite } from '../scripts/stage-lite.mjs'

test('Lite preserves ZIP bytes and corrects the filename in both checksums', async t => {
  const source = await mkdtemp(join(tmpdir(), 'obsidian-dist-lite-in-'))
  const destination = await mkdtemp(join(tmpdir(), 'obsidian-dist-lite-out-'))
  t.after(() => Promise.all([source, destination].map(dir => rm(dir, { recursive: true, force: true }))))
  const target = 'x86_64-pc-windows-msvc'
  const input = 'obsidian-export-' + target + '.zip'
  const output = 'obsidian-export-lite-' + target + '.zip'
  const digest = 'a'.repeat(64)
  await writeFile(join(source, input), 'archive bytes')
  await writeFile(join(source, input + '.sha256'), digest + ' *' + input + '\n')
  await writeFile(join(destination, 'sha256.sum'), 'original line\n')
  await stageLite(source, destination, target)
  await addLiteChecksums(destination)
  assert.equal(await readFile(join(destination, output), 'utf8'), 'archive bytes')
  const line = digest + ' *' + output + '\n'
  assert.equal(await readFile(join(destination, output + '.sha256'), 'utf8'), line)
  assert.equal(await readFile(join(destination, 'sha256.sum'), 'utf8'), 'original line\n' + line)
})
