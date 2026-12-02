
import { copyFile, mkdir, stat, utimes, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { cpus } from 'node:os'
import { basename, dirname } from 'node:path'
import type { DiagramFence, DiagramSession, ExportOptions, ExportRuntime, WikiTargetResolver } from '../contracts.ts'
import { assetFilename, imageUrl } from '../diagrams/assets.ts'
import { isExcalidrawPath, markdownHasExcalidrawFrontmatter } from '../diagrams/excalidraw.ts'
import { prepareDiagrams } from '../diagrams/index.ts'
import { buildVaultIndex, resolveWikiFile, walkVault } from '../vault/index.ts'
import { appendPath, pathUnder } from '../vault/paths.ts'
import { rewriteComments } from './comments.ts'
import { text, wrap, type Event } from './events.ts'
import { FrontmatterDecodeError, type Frontmatter } from './frontmatter.ts'
import { parseNoteEvents } from './note-analysis.ts'
import { renderMarkdown } from './serializer.ts'
import { createTransformer, errorMessage, loadNote, markdownFile, RecursionLimitError, SectionNotFoundError, trimTrailingCurrentDirs } from './transform.ts'

async function pathStat(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

const nanosPerSecond = 1_000_000_000n
function timestampSeconds(nanos: bigint): string {
  const magnitude = nanos < 0n ? -nanos : nanos
  const sign = nanos < 0n ? '-' : ''
  const fraction = (magnitude % nanosPerSecond).toString().padStart(9, '0')
  // A decimal string reaches utimes without a Date's millisecond rounding
  // or the special treatment of a negative number as the current time.
  return sign + (magnitude / nanosPerSecond) + '.' + fraction
}

const missingPath = (path: string) => new Error('No such file or directory: ' + path)

function createExportWikiResolver(
  files: readonly string[],
  factory: ExportRuntime['createWikiTargetResolver'],
): WikiTargetResolver {
  if (factory) {
    const allowed = new Set(files)
    const resolve = factory(files)
    return async (source, file) => {
      const result = await resolve(source, file)
      return result.type === 'found' && !allowed.has(result.path) ? { type: 'missing' } : result
    }
  }
  const index = buildVaultIndex(files)
  return (source, file) => {
    const result = resolveWikiFile(index, source, file)
    return result.type === 'out-of-bounds' ? { type: 'missing' } : result
  }
}

function tagSkipped(frontmatter: Frontmatter | undefined, options: ExportOptions): boolean {
  const tags = frontmatter ? frontmatter.tags : []
  if (tags === null) return false
  return options.skipTags.some(tag => tags.includes(tag)) ||
    (options.onlyTags.length > 0 && !options.onlyTags.some(tag => tags.includes(tag)))
}

function frontmatterText(frontmatter?: Frontmatter): string {
  if (!frontmatter || frontmatter.empty) return '---\n---\n\n'
  return '---\n' + frontmatter.yaml() + '---\n\n'
}

function fencedBlocks(events: readonly Event[]): { from: number; to: number; fence: DiagramFence }[] {
  const blocks: { from: number; to: number; fence: DiagramFence }[] = []
  let opening: { from: number; info: string } | undefined
  let content = ''
  for (const [at, event] of events.entries()) {
    if (event.type === 'start' && event.tag.kind === 'codeBlock' && event.tag.info !== undefined) {
      opening = { from: at, info: event.tag.info }
      content = ''
    } else if (opening && event.type === 'text') content += event.value
    else if (opening && event.type === 'end' && event.tag.kind === 'codeBlock') {
      blocks.push({ from: opening.from, to: at, fence: { info: opening.info, source: content } })
      opening = undefined
    }
  }
  return blocks
}

async function replaceDiagrams(events: readonly Event[], session: DiagramSession, source: string, destination: string): Promise<Event[]> {
  const result: Event[] = []
  let cursor = 0
  for (const { from, to, fence } of fencedBlocks(events)) {
    const asset = await session.renderFence(fence, { source, destination })
    if (!asset) continue
    for (const event of events.slice(cursor, from)) result.push(event)
    result.push(...wrap({ kind: 'image', url: asset.url }, [text(asset.alt)]), { type: 'softBreak' })
    cursor = to + 1
  }
  for (const event of events.slice(cursor)) result.push(event)
  return result
}

async function writeAsset(input: string, output: string, content: string | undefined, signal?: AbortSignal) {
  signal?.throwIfAborted()
  // Match Rust's create/copy semantics: create the output parent only
  // when the original write fails because a parent is missing.
  function write() {
    return content === undefined ? copyFile(input, output) : writeFile(output, content, { signal })
  }
  try {
    try {
      await write()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await mkdir(dirname(output), { recursive: true })
      await write()
    }
  } catch (error) {
    throw new Error("failed to write to '" + output + "': " + errorMessage(error), { cause: error })
  }
}

class FileExportError extends Error {
  readonly path: string
  readonly reason: unknown
  constructor(path: string, reason: unknown) {
    super("Failed to export '" + path + "': " + errorMessage(reason), { cause: reason })
    this.path = path
    this.reason = reason
  }
}

function finishError(error: FileExportError) {
  if (!(error.reason instanceof RecursionLimitError)) return error
  const tree = error.reason.paths.map((path, index) => '  ' + '  '.repeat(index) + '-> ' + path).join('\n')
  return new Error("'" + error.path + "' exceeds the maximum nesting limit of embeds\n\nFile tree:\n"
    + tree + '\n\nHint: Ensure notes are non-recursive, or specify --no-recursive-embeds to break cycles', { cause: error })
}

function debugError(error: FileExportError): string {
  const cause = error.reason
  let detail = errorMessage(cause)
  if (cause instanceof RecursionLimitError) detail = 'RecursionLimitExceeded { file_tree: ['
    + cause.paths.map(path => JSON.stringify(path)).join(', ') + '] }'
  else if (cause instanceof FrontmatterDecodeError) detail = cause.debug()
  else if (cause instanceof SectionNotFoundError) detail = 'SectionNotFound { section: ' + JSON.stringify(cause.section)
    + ', path: ' + JSON.stringify(cause.path) + ' }'
  return 'FileExportError { path: ' + JSON.stringify(error.path) + ', source: ' + detail + ' }'
}

function aggregateError(errors: readonly FileExportError[]): Error {
  return new Error('export completed with ' + errors.length + ' failing file(s):\n'
    + errors.map(error => '  ' + error.path + ': ' + debugError(error)).join('\n')
    + '\n\nHint: the first error per file is usually the root cause; re-run with --fail-fast to abort on the first failure')
}

export async function exportVault(options: ExportOptions, runtime: ExportRuntime = {}): Promise<void> {
  const signal = runtime.signal
  const emit = (event: Parameters<NonNullable<ExportRuntime['emit']>>[0]) => runtime.emit?.(event)
  function warn(path: string | null, message: string) {
    if (runtime.emit) emit({ type: 'warning', path, message })
    else runtime.stderr?.('Warning: ' + message)
  }

  signal?.throwIfAborted()
  const root = options.source
  const rootMetadata = await pathStat(root)
  if (!rootMetadata) throw missingPath(root)
  const startAt = options.startAt ?? root
  const underRoot = pathUnder(root, startAt)
  const startMetadata = underRoot?.length === 0 ? rootMetadata : await pathStat(startAt)
  if (!startMetadata) throw missingPath(startAt)
  if (underRoot === undefined) throw new Error("start-at path '" + startAt + "' is not under the export root '" + root + "'")

  const files = await walkVault(root, options)
  const resolveWikiTarget = createExportWikiResolver(files, runtime.createWikiTargetResolver)
  const one = rootMetadata.isFile() || startMetadata.isFile()
  const destinationMetadata = await pathStat(options.destination)
  if (one && !destinationMetadata?.isDirectory()) {
    const parent = dirname(options.destination)
    if (!(await pathStat(parent))) throw missingPath(parent)
  } else if (!one && !destinationMetadata) throw missingPath(options.destination)

  function scanFences(_path: string, raw: string): readonly DiagramFence[] {
    const events = parseNoteEvents(raw)
    const visible = options.comments === 'keep' ? events : rewriteComments(events, 'strip')
    return fencedBlocks(visible).map(block => block.fence)
  }

  const hostDiagrams = runtime.createDiagramSession ? await runtime.createDiagramSession({
    files, startAt, destination: options.destination, format: options.diagramFormat, singleFile: one,
    emit, warn, signal, scanFences, isExcalidrawPath, markdownHasExcalidrawFrontmatter, assetFilename, imageUrl,
  }) : undefined
  const diagrams = hostDiagrams ?? (options.renderers.length ? await prepareDiagrams({
    files, startAt, destination: options.destination, renderers: options.renderers, format: options.diagramFormat,
    bins: options.diagramBins, emit, warn, signal, scanFences,
  }) : undefined)

  let primaryFailed = false
  try {
    // Keep the built-in CLI renderer's Markdown output unchanged.
    const worker = createTransformer(options, resolveWikiTarget, files, warn, signal, diagrams, hostDiagrams !== undefined)
    const jobs: { source: string; destination: string }[] = []
    if (one) {
      const destination = destinationMetadata?.isDirectory()
        ? appendPath(options.destination, basename(trimTrailingCurrentDirs(startAt))) : options.destination
      jobs.push({ source: startAt, destination })
    } else {
      for (const source of files) {
        const suffix = pathUnder(startAt, source)
        if (suffix !== undefined) jobs.push({ source, destination: suffix.reduce(appendPath, options.destination) })
      }
    }
    const failures: FileExportError[] = []
    signal?.throwIfAborted()
    emit({ type: 'start', total: jobs.length })

    async function run(source: string, destination: string): Promise<boolean> {
      if (diagrams?.covers(source)) return false
      let markdown: string | undefined
      if (markdownFile(source)) {
        const note = await loadNote(source, signal)
        let events = await worker.expand(note.events, [source])
        if (options.hardLinebreaks) events = events.map(event => event.type === 'softBreak' ? { type: 'hardBreak' } : event)
        let visible = rewriteComments(events, options.comments)
        if (tagSkipped(note.frontmatter, options)) return false
        if (diagrams) visible = await replaceDiagrams(visible, diagrams, source, destination)
        const header = options.frontmatter === 'always' || options.frontmatter === 'auto' && note.frontmatter?.empty === false
        markdown = (header ? frontmatterText(note.frontmatter) : '') + renderMarkdown(visible)
      }
      await writeAsset(source, destination, markdown, signal)
      if (options.preserveMtime) {
        let sourceMtime: bigint
        try {
          sourceMtime = (await stat(source, { bigint: true })).mtimeNs
        } catch (error) {
          throw new Error("Failed to read the mtime of '" + source + "': " + errorMessage(error), { cause: error })
        }
        try {
          const { atimeNs, mtimeNs } = await stat(destination, { bigint: true })
          if (mtimeNs !== sourceMtime) await utimes(destination, timestampSeconds(atimeNs), timestampSeconds(sourceMtime))
        } catch (error) {
          throw new Error("Failed to set the mtime of '" + destination + "': " + errorMessage(error), { cause: error })
        }
      }
      return true
    }

    // Bound open files without promising an event order. On a fatal error,
    // stop taking new jobs but keep the session open until active jobs settle.
    let next = 0
    let cancelled = false
    let fatal: { error: unknown } | undefined
    async function consume() {
      try {
        while (!fatal && next < jobs.length && (!options.failFast || failures.length === 0)) {
          if (signal?.aborted) { cancelled = true; break }
          const { source, destination } = jobs[next++]
          let written: boolean
          try {
            written = await run(source, destination)
          } catch (error) {
            if (signal?.aborted) { cancelled = true; break }
            const failure = new FileExportError(source, error)
            failures.push(failure)
            emit({ type: 'file-failed', path: source, message: failure.message })
            continue
          }
          emit({ type: written ? 'file-done' : 'file-skipped', path: source })
        }
      } catch (error) {
        fatal ??= { error }
      }
    }
    const concurrency = Math.min(jobs.length, Math.max(1, Math.min(16, cpus().length)))
    await Promise.all(Array.from({ length: concurrency }, consume))
    if (fatal) throw fatal.error
    emit({ type: 'end', failed: failures.map(error => error.path) })
    if (cancelled) signal?.throwIfAborted()
    if (failures.length) throw (one || options.failFast ? finishError(failures[0]) : aggregateError(failures))
  } catch (error) {
    primaryFailed = true
    throw error
  } finally {
    try {
      await diagrams?.close()
    } catch (error) {
      if (!primaryFailed) throw error
    }
  }
}
