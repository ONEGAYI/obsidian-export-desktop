import { readFileSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, normalize } from 'node:path'
import type { DiagramFence, DiagramFormat, DiagramOptions, DiagramRenderer, DiagramSession } from '../contracts.ts'
import { pathUnder } from '../vault/paths.ts'
import { assetFilename, imageUrl } from './assets.ts'
import { extractScene, isExcalidrawPath, markdownHasExcalidrawFrontmatter } from './excalidraw.ts'
import { percentCmdScripts, renderWithTool, resolveTools, withRenderTemp, type Toolset } from './tools.ts'

const staleAgeMs = 600_000
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

function decode(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes)
  } catch (error) {
    throw new Error('stream did not contain valid UTF-8', { cause: error })
  }
}

function extension(file: string, format: DiagramFormat): string {
  return file.slice(0, file.length - extname(file).length) + '.' + format
}

function rendererFor(language: string): DiagramRenderer | undefined {
  switch (language.toLowerCase()) {
    case 'dot': case 'graphviz': return 'dot'
    case 'mermaid': case 'mmd': return 'mermaid'
    case 'wavedrom': return 'wavedrom'
    case 'tikz': return 'tikz'
  }
}

const languageOf = (info: string) => info.match(/[^\p{White_Space}]+/u)?.[0] ?? ''

function isFile(path: string): Promise<boolean> {
  return stat(path).then(info => info.isFile(), () => false)
}

async function sweepStaleAssets(directory: string) {
  const entries = await readdir(directory).catch(() => [])
  const cutoff = Date.now() - staleAgeMs
  for (const name of entries) {
    if (!name.startsWith('.render-')) continue
    const file = join(directory, name)
    const info = await lstat(file).catch(() => undefined)
    if (info && info.mtimeMs < cutoff) await unlink(file).catch(() => {})
  }
}

async function writeDrawing(
  file: string,
  destination: string,
  suffix: readonly string[],
  format: DiagramFormat,
  tools: Toolset,
  signal?: AbortSignal,
): Promise<void> {
  const source = await readFile(file).then(decode).catch(error => {
    throw new Error(`failed to read file: ${message(error)}`, { cause: error })
  })
  const scene = extractScene(source)
  await withRenderTemp(async directory => {
    const rendered = join(directory, `drawing-out.${format}`)
    await renderWithTool('excalidraw', scene, format, tools, rendered, signal)
    const position = suffix.length > 0
      ? join(destination, ...suffix)
      : join(await stat(destination).then(info => info.isDirectory(), () => false) ? destination : dirname(destination), basename(file))
    const target = extension(position, format)
    try {
      await mkdir(dirname(target), { recursive: true })
      await copyFile(rendered, target)
    } catch (error) {
      throw new Error(`failed to write asset: ${message(error)}`, { cause: error })
    }
  })
}

type FenceImage = { url: string; alt: string }
type Drawing = NonNullable<ReturnType<DiagramSession['drawing']>>

/**
 * Start one render session. The caller validates the destination first; tool
 * resolution for the complete prescan must succeed before any drawing writes.
 * Fences come from the exporter's structure-aware Markdown parser.
 */
export async function prepareDiagrams(input: DiagramOptions): Promise<DiagramSession> {
  const { startAt, destination, signal } = input
  signal?.throwIfAborted()
  const enabled = new Set(input.renderers)
  const excalidraw = enabled.has('excalidraw')
  // The walk keeps literal parent components, so compare its spelling, not an absolute path.
  const scoped = input.files.filter(file => pathUnder(startAt, file) !== undefined)
  const drawingSources = excalidraw ? scoped.filter(isExcalidrawPath) : []
  const needed = new Set<DiagramRenderer>()
  let total = 0
  for (const file of scoped) {
    signal?.throwIfAborted()
    if (extname(file) !== '.md') continue
    // An unreadable note is reported by the export pass as a per-file error.
    const text = await readFile(file).then(decode).catch(() => undefined)
    if (text === undefined) continue
    if (excalidraw && !isExcalidrawPath(file) && markdownHasExcalidrawFrontmatter(text)) {
      drawingSources.push(file)
    }
    for (const fence of input.scanFences(file, text)) {
      const renderer = rendererFor(languageOf(fence.info))
      if (renderer && enabled.has(renderer)) {
        total++
        needed.add(renderer)
      }
    }
  }
  if (drawingSources.length) {
    total += drawingSources.length
    needed.add('excalidraw')
  }
  const tools = await resolveTools([...needed], input.bins)
  signal?.throwIfAborted()
  for (const [tool, path] of percentCmdScripts(tools)) {
    input.warn(null,
      `tool '${tool}' resolved to cmd script '${path}': the path contains '%', which the cmd.exe wrapper expands as environment variables (quotes do not protect); if rendering misbehaves, point --diagram-bin at an '.exe' instead`)
  }

  let progress = 0
  const renderProgress = (language: string) => {
    const index = ++progress
    input.emit?.({ type: 'diagram-render', language, index, total })
  }
  const drawings = new Map<string, Drawing>()
  const covered = new Set<string>()
  for (const file of drawingSources) {
    signal?.throwIfAborted()
    const key = normalize(file)
    renderProgress('excalidraw')
    for (const name of [file, extension(file, 'svg'), extension(file, 'png')]) {
      covered.add(normalize(name))
    }
    try {
      // Every drawing comes from the scoped walk (whether matched by name or by frontmatter).
      await writeDrawing(file, destination, pathUnder(startAt, file)!, input.format, tools, signal)
      drawings.set(key, { kind: 'converted', assetPath: extension(file, input.format) })
    } catch (error) {
      signal?.throwIfAborted()
      input.warn(file, `failed to render Excalidraw drawing '${file}': ${message(error)}; the file is not exported and references to it degrade to plain links`)
      drawings.set(key, { kind: 'failed' })
    }
  }

  let tmpId = 0
  let closed = false
  const pending = new Set<Promise<FenceImage | undefined>>()

  async function renderAsset(
    renderer: DiagramRenderer,
    language: string,
    source: string,
    format: DiagramFormat,
    noteDestination: string,
  ) {
    const assets = join(dirname(noteDestination), 'assets')
    const stem = basename(noteDestination, extname(noteDestination)) || 'note'
    const target = join(assets, assetFilename(stem, renderer, language, source, format))
    // Even an all-cache-hit run cleans debris from a previously killed run.
    await sweepStaleAssets(assets)
    if (await isFile(target)) return target
    await mkdir(assets, { recursive: true }).catch(err => {
      throw new Error(`failed to create assets directory '${assets}': ${message(err)}`, { cause: err })
    })
    const temp = join(assets, `.render-${process.pid}-${tmpId++}.${format}`)
    try {
      await renderWithTool(renderer, source, format, tools, temp, signal)
      signal?.throwIfAborted()
      try {
        await rename(temp, target)
      } catch {
        await copyFile(temp, target).catch(err => {
          throw new Error(`failed to move asset into place at '${target}': ${message(err)}`, { cause: err })
        })
      }
    } finally {
      await unlink(temp).catch(() => {})
    }
    return target
  }

  async function renderFence(fence: DiagramFence, noteDestination: string): Promise<FenceImage | undefined> {
    signal?.throwIfAborted()
    const language = languageOf(fence.info)
    const renderer = rendererFor(language)
    if (!renderer || !enabled.has(renderer)) return
    const format = renderer === 'wavedrom' || renderer === 'tikz' ? 'svg' : input.format
    renderProgress(language)
    let asset
    try {
      asset = await renderAsset(renderer, language, fence.source, format, noteDestination)
    } catch (error) {
      signal?.throwIfAborted()
      input.warn(null, `failed to render ${language} diagram in '${noteDestination}': ${message(error)}`)
      return
    }
    if (format !== input.format) {
      input.warn(null, `renderer '${renderer}' cannot produce ${input.format} output; fell back to ${format} for a diagram in '${noteDestination}'`)
    }
    return { url: imageUrl(asset, noteDestination), alt: `diagram (${language})` }
  }

  return {
    renderFence(fence, { destination: noteDestination }) {
      if (closed) return Promise.reject(new Error('diagram session is closed'))
      const operation = Promise.resolve().then(() => renderFence(fence, noteDestination))
      pending.add(operation)
      return operation.finally(() => { pending.delete(operation) })
    },
    covers(file) {
      return covered.has(normalize(file))
    },
    assetPath(file) {
      const state = drawings.get(normalize(file))
      return state?.kind === 'converted' ? state.assetPath : undefined
    },
    drawing(file) {
      if (!excalidraw) return
      const state = drawings.get(normalize(file))
      if (state) return state
      if (isExcalidrawPath(file)) return { kind: 'out-of-scope' }
      if (extname(file) !== '.md') return
      try {
        if (markdownHasExcalidrawFrontmatter(decode(readFileSync(file)))) return { kind: 'out-of-scope' }
      } catch {
        // Like the Rust engine, unclassified files keep default embed handling.
      }
    },
    async close() {
      closed = true
      await Promise.allSettled(pending)
    },
  }
}
