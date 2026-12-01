import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { mkdtemp, open, rename, rm, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { HttpsProxyAgent } from 'https-proxy-agent'
import type { CliIO, CliServices } from './dispatch.ts'
import { eventLine } from './dispatch.ts'

const repo = 'ONEGAYI/obsidian-export-desktop'
const releaseUrl = 'https://api.github.com/repos/' + repo + '/releases/latest'
const maxDownload = 512 * 1024 * 1024
const maxReleaseInfo = 10 * 1024 * 1024
const u64Max = (1n << 64n) - 1n
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

interface ReleaseAsset {
  name: string
  browser_download_url: string
  size: number
}

interface Release {
  tag_name: string
  html_url: string
  body: string | null
  assets: ReleaseAsset[]
}

interface Transfer {
  version: string
  proxy?: string
  signal?: AbortSignal
  connectMs: number
  totalMs: number
  accept?: string
}

type UpdateStatus = { outcome: 'no-release' | 'up-to-date' }
  | { outcome: 'available'; version: string; htmlUrl: string; notes: string | null; asset?: ReleaseAsset }

class ParseReleaseError extends Error {}

export function parseVersion(value: string): [bigint, bigint, bigint] | undefined {
  const parts = value.trim().replace(/^[vV]+/, '').split(/[-+]/, 1)[0].trim().split('.')
  if (parts.length !== 3 || parts.some(part => !/^[0-9]+$/.test(part))) return undefined
  const significant = parts.map(part => part.replace(/^0+(?=[0-9])/, ''))
  if (significant.some(value => value.length > 20)) return undefined
  const parsed = significant.map(value => BigInt(value))
  if (parsed.some(value => value > u64Max)) return undefined
  return [parsed[0], parsed[1], parsed[2]]
}

function newer(remote: string, current: string): boolean {
  const a = parseVersion(remote), b = parseVersion(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

export function validAssetName(name: string): boolean {
  return name.length > 0 && !/[/\\:\p{Cc}]/u.test(name)
    && !/[. ]$/.test(name)
    && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name.split('.')[0])
}

export function releaseTarget(platform: string = process.platform, arch: string = process.arch): string | undefined {
  if (platform === 'win32' && arch === 'x64') return 'x86_64-pc-windows-msvc'
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-gnu'
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin'
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin'
  return undefined
}

function pickAsset(assets: readonly ReleaseAsset[], intent: 'cli' | 'desktop', triple: string | undefined) {
  if (intent === 'desktop') return assets.find(({ name }) => {
    const lower = name.toLowerCase()
    return lower.includes('setup') && lower.endsWith('.exe')
  })
  if (!triple) return undefined
  return assets.find(({ name }) => name.startsWith('obsidian-export-' + triple + '.')
    && !/\.sha256$/i.test(name))
}

function transferResponse(url: URL, policy: Transfer, controller: AbortController,
  proxy: HttpsProxyAgent<string> | undefined) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const signal = controller.signal
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new Error('unsupported URL protocol ' + url.protocol))
      return
    }
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = request(url, {
      agent: proxy ?? false, signal,
      headers: {
        'User-Agent': 'obsidian-export/' + policy.version,
        ...(policy.accept ? { Accept: policy.accept } : {}),
      },
    }, response => {
      clearTimeout(connectTimer)
      resolve(response)
    })
    // The proxy agent exposes the socket only after its CONNECT reply.
    // Apply the whole-request deadline to that reply, as on the Rust route.
    const connectTimer = proxy ? undefined
      : setTimeout(() => controller.abort(new Error('connection timed out')), policy.connectMs)
    req.on('socket', socket => {
      const done = () => clearTimeout(connectTimer)
      if (!socket.connecting) done()
      else socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', done)
    })
    req.on('error', err => {
      clearTimeout(connectTimer)
      reject(signal.aborted ? signal.reason : err)
    })
    req.end()
  })
}

/** The total timeout includes body consumption and redirects, not just response headers. */
async function transfer<T>(input: string, policy: Transfer, read: (response: IncomingMessage) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const cancel = () => controller.abort(policy.signal?.reason)
  const timer = setTimeout(() => controller.abort(new Error('request timed out')), policy.totalMs)
  const canonicalProxy = policy.proxy?.replace(/:\+?([0-9]+)$/, (_m, digits: string) => ':' + Number(digits))
  let agent: HttpsProxyAgent<string> | undefined
  policy.signal?.addEventListener('abort', cancel, { once: true })
  try {
    if (policy.signal?.aborted) cancel()
    // The CONNECT socket is not owned by ClientRequest until the proxy
    // answers. Pass the same abort signal to the agent's net.connect.
    if (canonicalProxy) {
      agent = new HttpsProxyAgent(canonicalProxy as `http://${string}`, { signal: controller.signal })
    }
    let url = new URL(input)
    for (let redirects = 0; ; redirects++) {
      const response = await transferResponse(url, policy, controller, agent)
      try {
        const status = response.statusCode ?? 0
        const location = response.headers.location
        if (location && [301, 302, 303, 307, 308].includes(status)) {
          if (redirects === 5) throw new Error('too many redirects')
          url = new URL(location, url)
          continue
        }
        return await read(response)
      } finally {
        if (!response.readableEnded) response.destroy()
      }
    }
  } finally {
    clearTimeout(timer)
    policy.signal?.removeEventListener('abort', cancel)
    agent?.destroy()
  }
}

async function readText(response: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const value of response) {
    const chunk = Buffer.from(value)
    size += chunk.length
    if (size > maxReleaseInfo) throw new Error('release info exceeds size limit')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
}

function parseRelease(text: string): Release {
  const value = JSON.parse(text) as Partial<Release> | null
  const data = value?.assets ?? []
  if (!value || typeof value.tag_name !== 'string'
    || (value.html_url !== undefined && typeof value.html_url !== 'string')
    || (value.body != null && typeof value.body !== 'string')
    || (value.assets !== undefined && !Array.isArray(value.assets))
    || data.some(a => !a || typeof a.name !== 'string' || typeof a.browser_download_url !== 'string'
      || !Number.isSafeInteger(a.size) || a.size < 0)) {
    throw new Error('invalid release response fields')
  }
  return { tag_name: value.tag_name, html_url: value.html_url ?? '',
    body: value.body?.trim() ? value.body : null, assets: data }
}

function httpError(text: string, status: number): string {
  let detail: unknown
  try { detail = JSON.parse(text)?.message } catch { /* Optional diagnostic. */ }
  if (typeof detail !== 'string' || !detail.trim()) return 'HTTP error: HTTP ' + status
  const count = Array.from(detail.trim())
  return 'HTTP error: HTTP ' + status + ' (' + count.slice(0, 200).join('')
    + (count.length > 200 ? '…' : '') + ')'
}

async function check(config: { latestUrl?: string; version: string; triple?: string },
  asset: 'cli' | 'desktop', signal: AbortSignal | undefined, proxy?: string): Promise<UpdateStatus> {
  let result
  try {
    result = await transfer(config.latestUrl ?? releaseUrl, {
      version: config.version, proxy, signal, connectMs: 5_000, totalMs: 10_000,
      accept: 'application/vnd.github+json',
    }, async response => ({ status: response.statusCode ?? 0, text: await readText(response) }))
  } catch (error) { throw new Error('network error: ' + errorMessage(error)) }
  if (result.status === 404) return { outcome: 'no-release' }
  if (result.status !== 200) throw new Error(httpError(result.text, result.status))
  let release
  try { release = parseRelease(result.text) }
  catch (error) { throw new ParseReleaseError('failed to parse release info: ' + errorMessage(error)) }
  if (!newer(release.tag_name, config.version)) return { outcome: 'up-to-date' }
  return {
    outcome: 'available', version: release.tag_name.trim().replace(/^[vV]+/, ''),
    htmlUrl: release.html_url, notes: release.body,
    asset: pickAsset(release.assets, asset, config.triple ?? releaseTarget()),
  }
}

async function download(asset: ReleaseAsset, dir: string, policy: Transfer,
  report: (downloaded: number, total: number | null, speed: number) => void) {
  await transfer(asset.browser_download_url, policy, async response => {
    if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error('HTTP ' + (response.statusCode ?? 0))
    }
    const total = response.headers['content-length'] === undefined ? null : Number(response.headers['content-length'])
    if (total !== null && total > maxDownload) {
      throw new Error('asset too large (' + total + ' bytes, limit ' + maxDownload + ')')
    }
    const tmp = await mkdtemp(join(dir, '.obsidian-export-'))
    try {
      const tmpFile = join(tmp, 'download')
      const out = await open(tmpFile, 'wx')
      let written = 0
      const started = performance.now()
      let last = started
      const speed = () => {
        const elapsed = Math.floor(performance.now() - started)
        return elapsed > 0 ? Math.floor(written * 1000 / elapsed) : 0
      }
      try {
        report(0, total, 0)
        for await (const value of response) {
          const chunk = Buffer.from(value)
          written += chunk.length
          if (written > maxDownload) throw new Error('asset exceeds size limit')
          await out.writeFile(chunk)
          if (performance.now() - last >= 200) {
            report(written, total, speed())
            last = performance.now()
          }
        }
        if (total !== null && written !== total) {
          throw new Error('truncated download: got ' + written + ' of ' + total + ' bytes')
        }
        policy.signal?.throwIfAborted()
      } finally {
        await out.close()
      }
      report(written, total, speed())
      try { await rename(tmpFile, join(dir, asset.name)) }
      catch (error) { throw new SaveError(errorMessage(error)) }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
}

class SaveError extends Error {}

function formatBytes(value: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let n = BigInt(value) * 10n, i = 0
  while (i < units.length - 1 && n >= 10240n) {
    n /= 1024n
    i++
  }
  return i === 0 ? (n / 10n) + ' B' : (n / 10n) + '.' + (n % 10n) + ' ' + units[i]
}

function showAvailable(ver: string, result: Extract<UpdateStatus, { outcome: 'available' }>, run: boolean, io: CliIO) {
  io.stdout('Current version: ' + ver)
  io.stdout('Latest version:  ' + result.version)
  io.stdout('Release page:    ' + result.htmlUrl)
  if (result.notes) {
    io.stdout('Notes:')
    for (const line of result.notes.replace(/\r?\n$/, '').split(/\r?\n/)) io.stdout('  ' + line)
  }
  if (result.asset) {
    io.stdout('Asset:           ' + result.asset.name + ' (' + formatBytes(result.asset.size) + ')')
    if (!run) io.stdout('\nRun with --download to fetch it.')
  } else io.stdout('\nNo asset matches this platform/target; download manually from the release page above.')
}

export function makeUpdateHandler(config: { version: string; triple?: string; latestUrl?: string }):
  NonNullable<CliServices['update']> {
  return async (options, progress, io) => {
    const emit = progress === 'json' ? (event: object) => io.stdout(eventLine(event)) : undefined
    let result: UpdateStatus
    let channel = 'direct'
    try {
      try { result = await check(config, options.asset, io.signal) }
      catch (error) {
        if (!options.proxy || io.signal?.aborted) throw error
        result = await check(config, options.asset, io.signal, options.proxy)
        channel = 'proxied'
      }
    } catch (error) {
      if (io.signal?.aborted) return 1
      io.stderr('Error: ' + errorMessage(error))
      const hint = error instanceof ParseReleaseError
        ? 'the release response was malformed; retrying will not help'
        : options.proxy
          ? 'this is usually transient (rate limiting or connectivity); check the proxy, or retry later'
          : 'this is usually transient (rate limiting or connectivity); retry later, or pass --proxy host:port to route through an HTTP proxy'
      io.stderr('\nHint: ' + hint)
      return 1
    }

    if (!emit && channel === 'proxied') io.stdout('Checked via proxy (the direct connection failed).')
    if (result.outcome !== 'available') {
      if (emit) emit({ type: 'update-result', outcome: result.outcome, channel })
      else io.stdout(result.outcome === 'no-release'
        ? 'No releases have been published yet.' : 'obsidian-export ' + config.version + ' is up to date.')
      return 0
    }
    const { asset, version, htmlUrl, notes } = result
    if (emit) emit({ type: 'update-result', outcome: 'available', channel,
      version, htmlUrl, notes, assetName: asset?.name ?? null, assetSize: asset?.size ?? null })
    else showAvailable(config.version, result, options.download, io)
    if (!asset || !options.download) return 0
    if (!validAssetName(asset.name)) {
      io.stderr('Error: refusing to save asset with unexpected name: ' + JSON.stringify(asset.name))
      return 1
    }
    let dir = options.output
    try { dir ??= process.cwd() }
    catch {
      io.stderr('Error: no --output given and the current directory is unavailable')
      return 1
    }
    if (!(await stat(dir).catch(() => null))?.isDirectory()) {
      io.stderr('Error: output directory does not exist: ' + dir)
      return 1
    }
    const reported = dir + ((dir.endsWith(sep) || (sep === '\\' && dir.endsWith('/'))) ? '' : sep) + asset.name
    const terminal = !emit && io.stderrIsTerminal ? io.stderrRaw : undefined
    let previousWidth = 0
    const report = (downloaded: number, total: number | null, bytesPerSecond: number) => {
      if (emit) emit({ type: 'download-progress', downloaded, total, bytesPerSecond })
      else if (terminal) {
        const speed = ' · ' + formatBytes(bytesPerSecond) + '/s'
        const line = 'Downloading... ' + formatBytes(downloaded) + (total
          ? ' / ' + formatBytes(total) + speed + ' · ' + Math.floor(downloaded * 100 / total) + '%' : speed)
        terminal('\r' + line.padEnd(previousWidth))
        previousWidth = line.length
      }
    }
    if (emit) emit({ type: 'download-start', total: asset.size })
    else if (terminal) report(0, asset.size || null, 0)
    else io.stderr('Downloading ' + asset.name + '...')
    try {
      await download(asset, dir, {
        version: config.version, proxy: options.proxy, signal: io.signal, connectMs: 15_000, totalMs: 600_000,
      }, report)
    } catch (error) {
      terminal?.('\n')
      if (!io.signal?.aborted) {
        io.stderr(error instanceof SaveError
          ? 'Error: failed to save ' + reported + ': ' + errorMessage(error)
          : 'Error: download failed: network error: ' + errorMessage(error))
      }
      return 1
    }
    terminal?.('\n')
    if (emit) emit({ type: 'download-end', path: reported })
    else {
      io.stdout('Saved to ' + reported)
      io.stdout(options.asset === 'cli' ? 'Extract the archive and replace the installed CLI files to complete the update.'
        : 'Run the installer to complete the update.')
    }
    return 0
  }
}
