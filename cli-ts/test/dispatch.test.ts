import test from 'node:test'
import assert from 'node:assert/strict'
import { runCli } from '../src/dispatch.ts'
import type { CliServices } from '../src/dispatch.ts'

function harness(overrides: Partial<CliServices> = {}) {
  const stdout: string[] = [], stderr: string[] = []
  let exportCalls = 0
  const services: CliServices = {
    version: '26.11.0',
    isDirectory: () => false,
    async exportVault(_options, runtime) {
      exportCalls++
      runtime.emit?.({ type: 'start', total: 1 })
      runtime.emit?.({ type: 'file-done', path: 'example.md' })
      runtime.emit?.({ type: 'end', failed: [] })
    },
    async checkVault() {
      return { filesChecked: 1, broken: 1, totalLinks: 1, skipped: 0, reports: [
        { source: 'example.md', line: 3, raw: 'Missing', kind: 'wiki-link',
          status: { type: 'missing-file', target: 'Missing' } },
      ] }
    },
    ...overrides,
  }
  return {
    stdout, stderr, exportCalls: () => exportCalls,
    run: (args: string[]) => runCli(args, services, {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    }),
  }
}

test('dispatch retains stream schema, control events and text silence', async () => {
  const json = harness()
  assert.equal(await json.run(['one', 'out', '--progress', 'json']), 0)
  assert.deepEqual(json.stdout.map(line => JSON.parse(line)), [
    { type: 'schema', version: 1 }, { type: 'start', total: 1 },
    { type: 'file-done', path: 'example.md' }, { type: 'end', failed: [] },
  ])
  assert.deepEqual(json.stderr, [])
  const text = harness()
  assert.equal(await text.run(['one', 'out']), 0)
  assert.deepEqual(text.stdout, [])
})

test('check reports a broken link with exit 1, not a runtime failure', async () => {
  const text = harness({ isDirectory: () => true })
  assert.equal(await text.run(['check', 'source']), 1)
  assert.match(text.stderr[0], /To export from it, use '\.\/check'/)
  assert.equal(text.stdout[0], "example.md:3: broken: file not found 'Missing' [Missing]")
  assert.equal(text.stdout[1], '\n1 file(s) checked, 1 link(s) found, 1 broken, 0 skipped (external)')
  const json = harness()
  assert.equal(await json.run(['check', 'source', '--progress=json']), 1)
  assert.deepEqual(json.stdout.map(line => JSON.parse(line)), [
    { type: 'schema', version: 1 }, { type: 'check-start', files: 1 },
    { type: 'link-report', source: 'example.md', line: 3, raw: 'Missing', kind: 'wiki-link',
      status: { type: 'missing-file', target: 'Missing' } },
    { type: 'check-end', filesChecked: 1, totalLinks: 1, broken: 1, skipped: 0 },
  ])
})

test('invalid flags never start an operation and preflight failures only emit schema', async () => {
  const invalid = harness()
  assert.equal(await invalid.run(['vault', '--progress=json']), 2)
  assert.equal(invalid.exportCalls(), 0)
  assert.equal(invalid.stdout.length, 0)
  const missing = harness({ async exportVault() { throw new Error('No such file or directory: example') } })
  assert.equal(await missing.run(['example', 'out', '--progress=json']), 1)
  assert.deepEqual(missing.stdout, ['{"type":"schema","version":1}'])
  assert.deepEqual(missing.stderr, ['Error: No such file or directory: example'])
})

test('preflight diagnostics retain nested causes without repeating messages already present', async () => {
  const failed = harness({ async exportVault() {
    const denied = new Error('Permission denied')
    const attributes = new Error('could not read attributes: Permission denied', { cause: denied })
    throw new Error("Encountered an error while trying to walk 'vault'", { cause: attributes })
  } })
  assert.equal(await failed.run(['vault', 'out', '--progress=json']), 1)
  assert.deepEqual(failed.stdout, ['{"type":"schema","version":1}'])
  assert.deepEqual(failed.stderr, [
    "Error: Encountered an error while trying to walk 'vault': could not read attributes: Permission denied",
  ])
})
