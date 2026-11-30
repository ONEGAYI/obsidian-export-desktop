import assert from 'node:assert/strict'
import { access, mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { DiagramOptions, ExportEvent } from '../src/contracts.ts'
import { prepareDiagrams } from '../src/diagrams/index.ts'
import { mockTools } from './diagram-fixture.ts'

test('diagram prescan resolves only actual in-scope fences before any conversion writes', async (t) => {
  const mock = await mockTools(t)
  const dest = join(mock.dir, 'out')
  const scoped = join(mock.dir, 'scope')
  await mkdir(dest)
  await mkdir(scoped)
  const drawing = join(scoped, 'legacy.excalidraw')
  const note = join(scoped, 'note.md')
  const outside = join(mock.dir, 'outside.md')
  const unreadable = join(scoped, 'invalid-utf8.md')
  await Promise.all([
    writeFile(drawing, '{"elements":[]}'),
    writeFile(note, 'actual diagram'),
    writeFile(outside, 'outside'),
    writeFile(unreadable, Buffer.from([0xff])),
  ])
  const seen: string[] = []
  const events: ExportEvent[] = []
  const base: DiagramOptions = {
    files: [drawing, note, outside, unreadable],
    startAt: scoped,
    destination: dest,
    renderers: ['dot', 'excalidraw'],
    format: 'svg',
    bins: new Map([
      ['dot', join(mock.dir, 'absent')],
      ['excalidraw-export', mock.paths.get('excalidraw-export')!],
    ]),
    scanFences(file, content) {
      seen.push(file)
      assert.equal(content, 'actual diagram')
      return [{ info: 'dot', source: 'digraph {}' }]
    },
    emit: event => events.push(event),
    warn: () => assert.fail('resolution failed before any warning/render'),
  }
  await assert.rejects(prepareDiagrams(base), /diagram tool 'dot' required by renderer 'dot' is unavailable/)
  assert.deepEqual(seen, [note])
  assert.deepEqual(events, [])
  assert.deepEqual(await readdir(dest), [])
  await assert.rejects(access(mock.calls), { code: 'ENOENT' })

  const absent = await prepareDiagrams({
    ...base, renderers: ['dot'], scanFences: () => [],
  })
  assert.equal(await absent.renderFence({ info: 'rust', source: 'test' }, { source: note, destination: join(dest, 'note.md') }), undefined)
  await absent.close()
  assert.deepEqual(await readdir(dest), [])
})

test('a start-at with a parent component does not match a normalized vault path', async (t) => {
  const mock = await mockTools(t)
  const vault = join(mock.dir, 'vault')
  const sub = join(vault, 'sub')
  const dest = join(mock.dir, 'out')
  await mkdir(sub, { recursive: true })
  await mkdir(dest)
  const note = join(sub, 'note.md')
  const drawing = join(sub, 'legacy.excalidraw')
  await writeFile(note, 'diagram note')
  await writeFile(drawing, '{"elements":[]}')
  const scanned: string[] = []
  const events: ExportEvent[] = []
  const options: DiagramOptions = {
    files: [note, drawing],
    // Both spellings open the same directory, but the Rust walker preserves components.
    startAt: `${vault}/../vault/sub`,
    destination: dest,
    renderers: ['dot'],
    format: 'svg',
    bins: new Map([['dot', join(mock.dir, 'absent')]]),
    scanFences(file) {
      scanned.push(file)
      return [{ info: 'dot', source: 'digraph {}' }]
    },
    emit: event => events.push(event),
    warn: () => {},
  }
  await t.test('the DOT tool is not required', async () => {
    const session = await prepareDiagrams(options)
    await session.close()
    assert.deepEqual(scanned, [])
  })
  await t.test('the drawing is not converted', async () => {
    const session = await prepareDiagrams({
      ...options, files: [drawing], renderers: ['excalidraw'], bins: mock.paths,
    })
    await session.close()
    assert.deepEqual(await readdir(dest), [])
    assert.deepEqual(events, [])
    assert.equal(session.covers(drawing), false)
    assert.deepEqual(session.drawing(drawing), { kind: 'out-of-scope' })
    await assert.rejects(access(mock.calls), { code: 'ENOENT' })
  })
})

test('aliases, progress, PNG-to-SVG fallback, cache hits and stale debris keep the Rust behaviour', async (t) => {
  const mock = await mockTools(t)
  const note = join(mock.dir, '笔记 (1).md')
  const destination = join(mock.dir, 'out', '笔记 (1).md')
  const assets = join(mock.dir, 'out', 'assets')
  await writeFile(note, 'given structurally by the exporter')
  const warnings: [string | null, string][] = []
  const events: ExportEvent[] = []
  const fence = { info: 'WAVEDROM with attrs', source: '{"signal":[]}\n' }
  const options: DiagramOptions = {
    files: [note], startAt: note, destination, renderers: ['wavedrom'], format: 'png',
    bins: mock.paths,
    scanFences: () => [fence],
    emit: event => events.push(event),
    warn: (path, msg) => warnings.push([path, msg]),
  }
  const session = await prepareDiagrams(options)
  const reference = await session.renderFence(fence, { source: note, destination })
  assert.match(reference?.url ?? '', /^assets\/笔记%20%281%29-[0-9a-f]{16}\.svg$/)
  assert.equal(reference?.alt, 'diagram (WAVEDROM)')
  const filename = (await readdir(assets))[0]
  assert.equal(await readFile(join(assets, filename), 'utf8'), '<svg/>\n')
  const stale = join(assets, '.render-old.svg')
  const recent = join(assets, '.render-fresh.svg')
  await Promise.all([writeFile(stale, 'old'), writeFile(recent, 'fresh')])
  const old = (Date.now() - 620_000) / 1000
  await utimes(stale, old, old)

  const cacheRun = await prepareDiagrams(options)
  assert.deepEqual(await cacheRun.renderFence(fence, { source: note, destination }), reference)
  await assert.rejects(access(stale), { code: 'ENOENT' })
  assert.equal(await readFile(recent, 'utf8'), 'fresh')
  assert.equal((await readFile(mock.calls, 'utf8')).trim().split('\n').length, 1)
  assert.deepEqual(events, [
    { type: 'diagram-render', language: 'WAVEDROM', index: 1, total: 1 },
    { type: 'diagram-render', language: 'WAVEDROM', index: 1, total: 1 },
  ])
  const fallbackWarnings = warnings.filter(([, message]) => message.includes('fell back to svg'))
  assert.equal(fallbackWarnings.length, 2)
  assert.ok(fallbackWarnings.every(([path]) => path === null))

  assert.equal(await session.renderFence({ ...fence, source: 'FAIL' }, { source: note, destination }), undefined)
  assert.ok(warnings.some(([path, msg]) => path === null && msg.includes('failed to render WAVEDROM diagram')))
  assert.deepEqual(events[2], { type: 'diagram-render', language: 'WAVEDROM', index: 2, total: 1 })
  assert.deepEqual((await readdir(assets)).sort(), ['.render-fresh.svg', filename].sort())
  await session.close()
  await cacheRun.close()
})

test('drawings settle before note rendering; asset twins skip and failed/out-of-scope embeds stay links', async (t) => {
  const mock = await mockTools(t)
  const vault = join(mock.dir, 'vault')
  const sub = join(vault, 'sub')
  const dest = join(mock.dir, 'out')
  await mkdir(sub, { recursive: true })
  await mkdir(dest)
  const legacy = join(sub, 'legacy.excalidraw')
  const plain = join(sub, 'frontmatter drawing.md')
  const failed = join(sub, 'broken.excalidraw')
  const outside = join(vault, 'outer.md')
  const note = join(sub, 'note.md')
  const scene = '{"elements":[]}'
  const mdScene = '---\nexcalidraw-plugin: parsed\n---\n\n## Drawing\n```json\n' + scene + '\n```\n'
  for (const [path, text] of [[legacy, scene], [plain, mdScene], [failed, '{"elements":[],"note":"FAIL"}'], [outside, mdScene], [note, '# Note']]) {
    await writeFile(path, text)
  }
  const events: ExportEvent[] = []
  const warnings: [string | null, string][] = []
  const start: DiagramOptions = {
    files: [legacy, plain, failed, outside, note, join(sub, 'legacy.svg')],
    startAt: sub, destination: dest, renderers: ['excalidraw', 'dot'],
    format: 'png', bins: mock.paths,
    scanFences: file => file === note ? [{ info: 'dot', source: 'digraph {}' }] : [],
    emit: event => events.push(event),
    warn: (path, msg) => warnings.push([path, msg]),
  }
  const session = await prepareDiagrams(start)
  const vaultAsset = join(sub, 'legacy.png')
  assert.equal(session.assetPath(legacy), vaultAsset)
  assert.deepEqual(session.drawing(legacy), { kind: 'converted', assetPath: vaultAsset })
  assert.deepEqual(session.drawing(failed), { kind: 'failed' })
  assert.deepEqual(session.drawing(outside), { kind: 'out-of-scope' })
  assert.equal(session.drawing(note), undefined)
  assert.equal(session.covers(join(sub, 'legacy.svg')), true)
  assert.equal(session.covers(join(sub, 'legacy.png')), true)
  assert.equal(session.covers(legacy), true)
  assert.equal(session.covers(failed), true)
  assert.equal(session.covers(outside), false)
  assert.equal(session.covers(note), false)
  assert.deepEqual(await readdir(dest), ['frontmatter drawing.png', 'legacy.png'])
  assert.equal(await readFile(join(dest, 'legacy.png'), 'utf8'), '<svg/>\n')
  assert.ok(warnings.some(([path, msg]) => path === failed && msg.includes('degrade to plain links')))
  assert.deepEqual(events, [1, 2, 3].map(index => ({ type: 'diagram-render', language: 'excalidraw', index, total: 4 })))
  await session.renderFence({ info: 'dot', source: 'digraph {}' }, { source: note, destination: join(dest, 'note.md') })
  assert.deepEqual(events[3], { type: 'diagram-render', language: 'dot', index: 4, total: 4 })

  const oneDirectory = join(mock.dir, 'single-directory')
  await mkdir(oneDirectory)
  const only = { ...start, files: [legacy], startAt: legacy, renderers: ['excalidraw'] as const, emit: undefined }
  const intoDir = await prepareDiagrams({ ...only, destination: oneDirectory })
  assert.deepEqual(await readdir(oneDirectory), ['legacy.png'])
  const oneFile = join(mock.dir, 'explicit-file.md')
  const intoFile = await prepareDiagrams({ ...only, destination: oneFile })
  assert.equal(await readFile(join(mock.dir, 'legacy.png'), 'utf8'), '<svg/>\n')
  await assert.rejects(access(oneFile), { code: 'ENOENT' })
  await Promise.all([session.close(), intoDir.close(), intoFile.close()])
})
