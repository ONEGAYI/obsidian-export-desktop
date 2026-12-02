
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, parse, posix, relative, resolve, sep } from 'node:path'
import type { DiagramSession, ExportDrawingStatus, ExportOptions, WikiTargetResolver } from '../contracts.ts'
import { displayWikiReference, formatAnchor, parseWikiReference } from '../vault/index.ts'
import { pathUnder } from '../vault/paths.ts'
import { end, start, text, wrap, type Event, type Tag } from './events.ts'
import { FrontmatterDecodeError } from './frontmatter.ts'
import { aggregateInlineText, inlineText, parseAlias, parseNote, type ParsedNote } from './note-analysis.ts'
import { selectBlock, selectSection } from './ranges.ts'

type Reference = ReturnType<typeof parseWikiReference>
type Warn = (path: string | null, message: string) => void
type DrawingMarkup = { tag?: Tag; after: Event[] }
type LinkScope = { linkDepth: number; deferredDrawings: Event[] }

const recursionLimit = 10
const images = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class RecursionLimitError extends Error {
  readonly paths: readonly string[]
  constructor(paths: readonly string[]) {
    super('Recursion limit exceeded')
    this.paths = paths
  }
}

export class SectionNotFoundError extends Error {
  readonly section: string
  readonly path: string
  constructor(section: string, path: string) {
    super("Section '" + section + "' not found in '" + path + "'")
    this.section = section
    this.path = path
  }
}

export async function loadNote(source: string, signal?: AbortSignal): Promise<ParsedNote> {
  let content: string
  try {
    const bytes = await readFile(source, { signal })
    try {
      content = utf8.decode(bytes)
    } catch (error) {
      throw new Error('stream did not contain valid UTF-8', { cause: error })
    }
  } catch (error) {
    throw new Error("failed to read from '" + source + "': " + errorMessage(error), { cause: error })
  }
  try {
    return parseNote(content)
  } catch (error) {
    throw new FrontmatterDecodeError(source, error)
  }
}

export const errorMessage = (value: unknown): string => value instanceof Error ? value.message : String(value)
// Rust Path::file_name and Path::parent ignore trailing current-directory
// components. Keep the original path for reads and for event messages.
export function trimTrailingCurrentDirs(path: string): string {
  while (basename(path) === '.') {
    const parent = dirname(path)
    if (parent === path) break
    path = parent
  }
  return path
}

export const markdownFile = (source: string): boolean => extname(trimTrailingCurrentDirs(source)) === '.md'

function samePath(a: string, b: string): boolean {
  return a === b || pathUnder(a, b)?.length === 0
}

function displayEvents(reference: Reference): Event[] {
  return reference.label ? parseAlias(reference.label) : [text(displayWikiReference(reference))]
}

function headingText(events: readonly Event[]): string {
  return inlineText(events, raw => displayWikiReference(parseWikiReference(raw)))
}

function cut(events: readonly Event[], section: string): Event[] | undefined {
  return section.startsWith('^')
    ? selectBlock(events, section.slice(1))
    : selectSection(events, aggregateInlineText(section), headingText)
}

function encodeDestination(path: string): string {
  return path.replace(/[\u0000-\u0020\u007f()%?#]/g,
    char => '%' + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
}

function sourceDestination(target: string, files: readonly string[]): string {
  // An embed can be nested many levels deep. Its links still belong to the
  // outermost source note's location, not to the note that supplied the text.
  return encodeDestination(relative(dirname(trimTrailingCurrentDirs(files[0])), target).replaceAll('\\', '/'))
}

function linkEvents(target: string, reference: Reference, files: readonly string[], image = false, omitSection = false): Event[] {
  let url = sourceDestination(target, files)
  if (!omitSection && reference.section) url += '#' + formatAnchor(reference.section)
  return wrap({ kind: image ? 'image' : 'link', url }, displayEvents(reference))
}

function withoutSize(reference: Reference): Reference {
  return reference.label && /^[0-9]+$/.test(reference.label)
    ? { ...reference, label: undefined }
    : reference
}

function embeddedLink(event: Event, directoryFromOrigin: string): Event {
  if (event.type !== 'start' && event.type !== 'end') return event
  const { tag } = event
  if ((tag.kind !== 'link' && tag.kind !== 'image') || tag.url === undefined || tag.linkKind === 'angle') return event
  const isReference = tag.linkKind === 'reference' || tag.linkKind === 'collapsed' || tag.linkKind === 'shortcut'
  let url = tag.url
  if (directoryFromOrigin && url && !/^(?:[a-z][a-z\d+.-]*:|[/#?])/i.test(url)) {
    const suffixAt = url.search(/[?#]/)
    const localPath = suffixAt < 0 ? url : url.slice(0, suffixAt)
    const suffix = suffixAt < 0 ? '' : url.slice(suffixAt)
    url = posix.join(directoryFromOrigin, localPath) + suffix
  }
  if (!isReference && url === tag.url) return event
  // Definitions belong to their source note, independent of whether its URL
  // needed rebasing. Inlining keeps the resolved target/title without a label
  // that could be captured by the outer note or by a different embed.
  return { ...event, tag: { ...tag, url, linkKind: 'inline' } }
}

function localPathKey(...parts: string[]): string {
  const path = resolve(...parts)
  return sep === '\\' ? path.toLowerCase() : path
}

export function createTransformer(settings: ExportOptions, resolveWikiTarget: WikiTargetResolver, vaultFiles: readonly string[], warn: Warn, signal?: AbortSignal, diagrams?: DiagramSession, isHostSession = false) {
  const at = (files: readonly string[]) => files[files.length - 1]
  // Native destinations are relative to the current note, not wiki suffixes.
  // Only offer files from the filtered walk to the session, in their original spelling.
  const localFiles = diagrams && new Map(vaultFiles.map(file => [localPathKey(file), file]))

  function nativeImageTarget({ url, linkKind }: Tag, current: string) {
    if (!url || linkKind === 'angle' || /^(?:[a-z][a-z\d+.-]*:|[/\\#?])/i.test(url)) return
    const suffix = url.search(/[?#]/)
    let path = suffix < 0 ? url : url.slice(0, suffix)
    try { path = decodeURIComponent(path) } catch { /* Keep malformed escapes literal. */ }
    const { base, root } = parse(path)
    if (root || base === '.' || base === '..' || path.endsWith('/') || path.endsWith(sep)) return
    const target = localFiles?.get(localPathKey(dirname(trimTrailingCurrentDirs(current)), path))
    if (target === undefined) return
    const hash = url.indexOf('#')
    return { target, section: hash < 0 ? undefined : url.slice(hash + 1) || undefined }
  }

  function lookup(file: string, source: string) {
    return resolveWikiTarget(trimTrailingCurrentDirs(source), file)
  }

  function warnUnresolved(kind: 'referenced' | 'embedded', reference: Reference, from: string, cause: 'missing' | 'ambiguous') {
    const message = cause === 'ambiguous'
      ? 'Ambiguous ' + kind + ' note; specify a path relative to the source note'
      : 'Unable to find ' + kind + ' note'
    warn(from, message + "\n\tReference: '" + (reference.file ?? from) + "'\n\tSource: '" + from + "'\n")
  }

  function resolvedLink(target: string, reference: Reference, files: readonly string[], image = false): Event[] {
    // Only hosts supply degraded statuses; the CLI's drawing lookup can read the target note.
    const status = isHostSession ? diagrams?.drawing(target) : undefined
    if (status?.kind === 'degraded-link') {
      if (status.warning) warn(target, status.warning)
      const destination = status.assetPath ?? target
      const omitSection = localPathKey(target) !== localPathKey(destination)
      return linkEvents(destination, reference, files, image, omitSection)
    }
    if (status?.kind === 'degraded-text') {
      if (status.warning) warn(target, status.warning)
      return displayEvents(reference)
    }
    return linkEvents(diagrams?.assetPath(target) ?? target, reference, files, image)
  }

  async function link(reference: Reference, files: readonly string[]): Promise<Event[]> {
    const current = at(files)
    if (reference.file === undefined) return resolvedLink(current, reference, files)
    const target = await lookup(reference.file, current)
    if (target.type !== 'found') {
      warnUnresolved('referenced', reference, current, target.type)
      return wrap({ kind: 'emphasis' }, displayEvents(reference))
    }
    return resolvedLink(target.path, reference, files)
  }

  function limit(tree: readonly string[]) {
    if (tree.length > recursionLimit) throw new RecursionLimitError(tree)
  }

  function missingSection(section: string, source: string, from: string, original: readonly Event[]): readonly Event[] {
    switch (settings.missingSection) {
      case 'embed-full': return original
      case 'fail': throw new SectionNotFoundError(section, source)
      case 'skip':
        warn(from, "Unable to find section '" + section + "' in note '" + source + "'\n\tSource: '" + from + "'\n")
        return []
    }
  }

  async function drawingStatus(target: string, files: readonly string[]) {
    return diagrams?.drawing(target) ?? await diagrams?.resolveEmbeddedFile?.({ path: target, source: at(files), origin: files[0] })
  }

  function drawingMarkup(target: string, drawing: ExportDrawingStatus, files: readonly string[], section?: string, title?: string): DrawingMarkup {
    if (drawing.kind === 'converted') {
      if (section !== undefined) {
        warn(target, "Section reference on Excalidraw drawing '" + target + "' has no image equivalent; embedding the whole drawing\n")
      }
      return { tag: { kind: 'image', url: sourceDestination(drawing.assetPath, files), title, linkKind: 'inline' }, after: [] }
    }
    if (drawing.kind === 'degraded-text') {
      if (drawing.warning) warn(target, drawing.warning)
      return { tag: undefined, after: [] }
    }
    const linkTarget = drawing.kind === 'degraded-link' ? drawing.assetPath ?? target : target
    const tag: Tag = { kind: 'link', url: sourceDestination(linkTarget, files), title, linkKind: 'inline' }
    if (drawing.kind === 'degraded-link') {
      if (drawing.warning) warn(target, drawing.warning)
      return { tag, after: [] }
    }
    if (drawing.kind === 'out-of-scope') {
      warn(target, "Excalidraw drawing '" + target + "' is outside the export scope; the embed degrades to a plain link\n")
    }
    return { tag, after: [
      { type: 'softBreak' },
      ...wrap({ kind: 'emphasis' }, [text('Excalidraw drawing not rendered; the link points at the original vault file')]),
    ] }
  }

  function drawingEvents({ tag, after }: DrawingMarkup, label: Event[], links?: LinkScope): Event[] {
    if (tag && (!isHostSession || tag.kind === 'image')) return [...wrap(tag, label), ...after]
    if (tag && !links?.linkDepth) {
      const inner = label.filter(event => (event.type !== 'start' && event.type !== 'end') || event.tag.kind !== 'link')
      return [...wrap(tag, inner), ...after]
    }
    // Keep the alt text's inline formatting without carrying over links or images.
    const display = label.filter(event => (event.type !== 'start' && event.type !== 'end') ||
      (event.tag.kind !== 'link' && event.tag.kind !== 'image'))
    if (tag && links) links.deferredDrawings.push(text(' '), ...wrap(tag, display), ...after)
    return display
  }

  async function embedDrawing(target: string, reference: Reference, files: readonly string[], links?: LinkScope): Promise<Event[] | undefined> {
    const drawing = await drawingStatus(target, files)
    if (drawing === undefined) return undefined
    return drawingEvents(drawingMarkup(target, drawing, files, reference.section),
      displayEvents({ ...withoutSize(reference), section: undefined }), links)
  }

  async function sameFile(reference: Reference, original: readonly Event[], files: readonly string[], links?: LinkScope): Promise<Event[]> {
    if (!reference.section) return link(reference, files)
    const current = at(files)
    if (settings.noRecursiveEmbeds || files.filter(file => samePath(file, current)).length > 1) {
      return [text('→ '), ...resolvedLink(current, reference, files)]
    }
    const tree = [...files, current]
    limit(tree)

    let selected = cut(original, reference.section)
    if (!selected && files.length > 1) {
      try {
        const full = await loadNote(current, signal)
        selected = cut(full.events, reference.section)
      } catch (error) {
        signal?.throwIfAborted()
        warn(current, "Failed to re-read '" + current + "' for the whole-file fallback: " + errorMessage(error) + '\n')
      }
    }
    return expand(selected ?? missingSection(reference.section, current, current, original), tree, links)
  }

  async function embed(reference: Reference, original: readonly Event[], files: readonly string[], links?: LinkScope): Promise<Event[]> {
    if (reference.file === undefined) return sameFile(reference, original, files, links)
    const current = at(files)
    const resolution = await lookup(reference.file, current)
    if (resolution.type !== 'found') {
      warnUnresolved('embedded', reference, current, resolution.type)
      return []
    }
    const target = resolution.path

    const tree = [...files, target]
    limit(tree)
    if (settings.noRecursiveEmbeds && files.some(file => samePath(file, target))) {
      return [text('→ '), ...resolvedLink(target, reference, tree)]
    }
    if (diagrams) {
      const drawing = await embedDrawing(target, reference, files, links)
      if (drawing) return drawing
    }
    if (markdownFile(target)) {
      const embedded = await loadNote(target, signal)
      const chosen = reference.section === undefined
        ? embedded.events
        : (cut(embedded.events, reference.section) ?? missingSection(reference.section, target, current, embedded.events))
      return expand(chosen, tree, links)
    }
    const image = images.has(extname(target))
    // embedDrawing already checked the drawing status.
    return linkEvents(diagrams?.assetPath(target) ?? target, image ? withoutSize(reference) : reference, tree, image)
  }

  async function expand(events: readonly Event[], files: readonly string[],
    links: LinkScope | undefined = isHostSession ? { linkDepth: 0, deferredDrawings: [] } : undefined,
  ): Promise<Event[]> {
    const expanded: Event[] = []
    const isEmbedded = !samePath(files[0], at(files))
    const directoryFromOrigin = isEmbedded ? encodeDestination(relative(
      dirname(trimTrailingCurrentDirs(files[0])), dirname(trimTrailingCurrentDirs(at(files))),
    ).replaceAll('\\', '/')) : ''
    // Pair image boundaries by depth while leaving the alt events in the normal expansion pass.
    // Only a degraded image discards the links deferred by its alt text.
    const imageRewrites: ({ markup: DrawingMarkup; labelStart: number; deferredStart?: number } | undefined)[] = []
    for (const [index, event] of events.entries()) {
      signal?.throwIfAborted()
      if (diagrams && (event.type === 'start' || event.type === 'end') && event.tag.kind === 'image') {
        if (event.type === 'start') {
          const local = nativeImageTarget(event.tag, at(files))
          if (local) {
            const drawing = await drawingStatus(local.target, files)
            if (drawing !== undefined) {
              const markup = drawingMarkup(local.target, drawing, files, local.section, event.tag.title)
              imageRewrites.push({
                markup, labelStart: expanded.length,
                deferredStart: markup.tag?.kind !== 'image' ? links?.deferredDrawings.length : undefined,
              })
              const next = events[index + 1]
              if (markup.tag?.kind !== 'image' && next?.type === 'end' && next.tag.kind === 'image') {
                expanded.push(text(basename(local.target)))
              }
              continue
            }
          }
          imageRewrites.push(undefined)
        } else {
          const replacement = imageRewrites.pop()
          if (replacement) {
            const label = expanded.splice(replacement.labelStart)
            if (links && replacement.deferredStart !== undefined) {
              links.deferredDrawings.length = replacement.deferredStart
            }
            expanded.push(...drawingEvents(replacement.markup, label, links))
            continue
          }
        }
      }
      if (event.type !== 'wiki') {
        expanded.push(isEmbedded ? embeddedLink(event, directoryFromOrigin) : event)
        if (links && (event.type === 'start' || event.type === 'end') && event.tag.kind === 'link') {
          if (event.type === 'start') links.linkDepth++
          else if (--links.linkDepth === 0) {
            for (const deferred of links.deferredDrawings) expanded.push(deferred)
            links.deferredDrawings.length = 0
          }
        }
        continue
      }
      const ref = parseWikiReference(event.text)
      const addition = await (event.embed ? embed(ref, events, files, links) : link(ref, files))
      for (const segment of addition) expanded.push(segment)
    }
    return expanded
  }

  return { expand }
}
