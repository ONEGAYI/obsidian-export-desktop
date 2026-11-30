import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeUpdateHandler, parseVersion, validAssetName } from '../src/update.ts'

const triple = 'x86_64-pc-windows-msvc'
const asset = 'obsidian-export-' + triple + '.zip'
const payload = Buffer.from('fixture archive bytes')
async function listening(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}
const recorder = () => {
  const stdout: string[] = [], stderr: string[] = []
  return { stdout, stderr, io: { stdout: (s: string) => stdout.push(s), stderr: (s: string) => stderr.push(s) } }
}
const events = (r: ReturnType<typeof recorder>) => r.stdout.map(text => JSON.parse(text))

test('calver comparison retains all three Rust u64 components and asset names cannot exit a directory', () => {
  assert.deepEqual(parseVersion(' vv26.12.0-rc.1+test '), [26n, 12n, 0n])
  assert.deepEqual(parseVersion('v18446744073709551615.1.0'), [18446744073709551615n, 1n, 0n])
  assert.equal(parseVersion('18446744073709551616.1.0'), undefined)
  assert.equal(parseVersion('v26.12'), undefined)
  for (const name of ['', '..', '../evil.exe', 'C:evil', 'foo\\evil', 'AUX.zip', 'hello.zip.']) {
    assert.equal(validAssetName(name), false, name)
  }
  assert.equal(validAssetName(asset), true)
})

test('check prefers direct, excludes checksum/Lite, and downloads atomically including redirects', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'obsidian-ts-update-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  let port: number
  const server = createServer((req, res) => {
    if (req.url === '/latest') {
      assert.equal(req.headers.accept, 'application/vnd.github+json')
      assert.equal(req.headers['user-agent'], 'obsidian-export/26.11.0')
      const prefix = 'http://127.0.0.1:' + port
      res.end(JSON.stringify({
        tag_name: 'v26.12.0', html_url: prefix + '/release', body: '  Update notes  ',
        assets: [asset + '.sha256', 'obsidian-export-lite-' + triple + '.zip', asset].map(name => ({
          name, size: payload.length, browser_download_url: prefix + '/asset'
        })),
      }))
    } else if (req.url === '/asset') {
      res.writeHead(302, { Location: '/redirected' }).end()
    } else if (req.url === '/redirected') {
      res.writeHead(200, { 'Content-Length': payload.length }).end(payload)
    } else { res.writeHead(404).end() }
  })
  port = await listening(server)
  t.after(() => server.close())
  const handle = makeUpdateHandler({ version: '26.11.0', triple, latestUrl: 'http://127.0.0.1:' + port + '/latest' })
  const check = recorder()
  assert.equal(await handle({ asset: 'cli', download: false, proxy: 'http://127.0.0.1:1' }, 'json', check.io), 0)
  assert.deepEqual(events(check)[0], {
    type: 'update-result', outcome: 'available', channel: 'direct', version: '26.12.0',
    htmlUrl: 'http://127.0.0.1:' + port + '/release',
    notes: '  Update notes  ', assetName: asset, assetSize: payload.length,
  })
  const download = recorder()
  assert.equal(await handle({ asset: 'cli', download: true, output: dir }, 'json', download.io), 0)
  assert.deepEqual(events(download).map(e => e.type),
    ['update-result', 'download-start', 'download-progress', 'download-progress', 'download-end'])
  assert.deepEqual(await readdir(dir), [asset])
  assert.deepEqual(await readFile(join(dir, asset)), payload)
})

test('malformed direct release data retries exactly once through explicit HTTP proxy', async t => {
  let hits = 0, tunnels = 0
  const origin = createServer((_req, res) => {
    if (++hits === 1) res.end('{ malformed')
    else res.end(JSON.stringify({ tag_name: 'v26.11.0' }))
  })
  const originPort = await listening(origin)
  t.after(() => origin.close())
  const proxy = createServer()
  proxy.on('connect', (request, socket, first) => {
    tunnels++
    assert.equal(request.url, '127.0.0.1:' + originPort)
    const target = connect(originPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (first.length) target.write(first)
      socket.pipe(target).pipe(socket)
    })
    target.on('error', () => socket.destroy())
  })
  const proxyPort = await listening(proxy)
  t.after(() => proxy.close())
  const handle = makeUpdateHandler({ version: '26.11.0', triple,
    latestUrl: 'http://127.0.0.1:' + originPort + '/latest' })
  const r = recorder()
  assert.equal(await handle({ asset: 'cli', download: false, proxy: 'http://127.0.0.1:' + proxyPort }, 'json', r.io), 0)
  assert.deepEqual(events(r), [{ type: 'update-result', outcome: 'up-to-date', channel: 'proxied' }])
  assert.deepEqual([hits, tunnels], [2, 1])
})

test('truncated assets leave no file or download-end event', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'obsidian-ts-update-failed-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  let port: number
  const server = createServer((req, res) => {
    if (req.url === '/latest') {
      res.end(JSON.stringify({ tag_name: 'v99.1.0', assets: [{
        name: asset, size: 75, browser_download_url: 'http://127.0.0.1:' + port + '/asset',
      }] }))
    } else {
      res.writeHead(200, { 'Content-Length': '75', Connection: 'close' }).end('short')
    }
  })
  port = await listening(server)
  t.after(() => server.close())
  const handle = makeUpdateHandler({ version: '26.11.0', triple, latestUrl: 'http://127.0.0.1:' + port + '/latest' })
  const r = recorder()
  assert.equal(await handle({ asset: 'cli', download: true, output: dir }, 'json', r.io), 1)
  assert.ok(!events(r).some(event => event.type === 'download-end'))
  assert.deepEqual(await readdir(dir), [])
  assert.match(r.stderr.at(-1)!, /download failed: network error:/)
})

test('a proxy that accepts TCP but never answers CONNECT is bounded and closed', { timeout: 13_000 }, async t => {
  const origin = createServer((_req, res) => res.writeHead(503).end())
  const originPort = await listening(origin)
  t.after(() => origin.close())
  const pending = new Set<import('node:stream').Duplex>()
  const proxy = createServer()
  proxy.on('connect', (_request, socket) => {
    pending.add(socket)
    socket.on('close', () => pending.delete(socket))
    socket.on('end', () => socket.end())
    // Consume the TCP stream so the fixture will observe a peer FIN.
    socket.resume()
  })
  const proxyPort = await listening(proxy)
  t.after(() => {
    for (const socket of pending) socket.destroy()
    proxy.close()
  })
  const handle = makeUpdateHandler({ version: '26.11.0', triple,
    latestUrl: 'http://127.0.0.1:' + originPort + '/latest' })
  const r = recorder()
  assert.equal(await handle({ asset: 'cli', download: false, proxy: 'http://127.0.0.1:' + proxyPort }, 'json', r.io), 1)
  assert.deepEqual(r.stdout, [])
  assert.match(r.stderr[0], /network error: request timed out/)
  // Let the server observe the peer disconnect. The test hook must not be
  // the first thing that removes the hanging proxy socket.
  if (pending.size) await Promise.all([...pending].map(socket => once(socket, 'close')))
  assert.equal(pending.size, 0)
})
