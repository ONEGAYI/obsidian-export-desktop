
import { readFile } from 'node:fs/promises'
import { dirname, extname, relative } from 'node:path'
import type { DiagramSession, ExportOptions } from '../contracts.ts'
import { displayWikiReference, formatAnchor, parseWikiReference, resolveWikiFile } from '../vault/index.ts'
import type { buildVaultIndex } from '../vault/index.ts'
import { text, wrap, type Event } from './events.ts'
import { aggregateInlineText, inlineText, parseAlias, parseNote, type ParsedNote } from './note-analysis.ts'
import { selectBlock, selectSection } from './ranges.ts'

type VaultIndex = ReturnType<typeof buildVaultIndex>
type Reference = ReturnType<typeof parseWikiReference>
type Warn = (path: string | null, message: string) => void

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
    throw new Error("Failed to decode YAML frontmatter in '" + source + "': " + errorMessage(error), { cause: error })
  }
}

export const errorMessage = (value: unknown): string => value instanceof Error ? value.message : String(value)
export const markdownFile = (source: string): boolean => extname(source) === '.md'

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

function linkEvents(target: string, reference: Reference, files: readonly string[], image = false): Event[] {
  // An embed can be nested many levels deep. Its links still belong to the
  // outermost source note's location, not to the note that supplied the text.
  let url = encodeDestination(relative(dirname(files[0]), target).replaceAll('\\', '/'))
  if (reference.section) url += '#' + formatAnchor(reference.section)
  return wrap({ kind: image ? 'image' : 'link', url }, displayEvents(reference))
}

function withoutSize(reference: Reference): Reference {
  return reference.label && /^[0-9]+$/.test(reference.label)
    ? { ...reference, label: undefined }
    : reference
}

export function createTransformer(settings: ExportOptions, index: VaultIndex, warn: Warn, signal?: AbortSignal, diagrams?: DiagramSession) {
  const at = (files: readonly string[]) => files[files.length - 1]

  function lookup(file: string, source: string): string | undefined {
    const result = resolveWikiFile(index, source, file)
    return result.type === 'found' ? result.path : undefined
  }

  function warnMissing(kind: 'referenced' | 'embedded', reference: Reference, from: string) {
    warn(from, "Unable to find " + kind + " note\n\tReference: '" + (reference.file ?? from) + "'\n\tSource: '" + from + "'\n")
  }

  function link(reference: Reference, files: readonly string[], image = false): Event[] {
    const current = at(files)
    const target = reference.file === undefined ? current : lookup(reference.file, current)
    if (target === undefined) {
      warnMissing('referenced', reference, current)
      return wrap({ kind: 'emphasis' }, displayEvents(reference))
    }
    return linkEvents(diagrams?.assetPath(target) ?? target, reference, files, image)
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

  function embedDrawing(target: string, reference: Reference, files: readonly string[]): Event[] | undefined {
    const drawing = diagrams?.drawing(target)
    if (!drawing) return undefined
    const adjusted = { ...withoutSize(reference), section: undefined }
    if (drawing.kind === 'converted') {
      if (reference.section !== undefined) {
        warn(target, "Section reference on Excalidraw drawing '" + target + "' has no image equivalent; embedding the whole drawing\n")
      }
      return linkEvents(drawing.assetPath, adjusted, files, true)
    }
    if (drawing.kind === 'out-of-scope') {
      warn(target, "Excalidraw drawing '" + target + "' is outside the export scope; the embed degrades to a plain link\n")
    }
    return [
      ...linkEvents(target, adjusted, files),
      { type: 'softBreak' },
      ...wrap({ kind: 'emphasis' }, [text('Excalidraw drawing not rendered; the link points at the original vault file')]),
    ]
  }

  async function sameFile(reference: Reference, original: readonly Event[], files: readonly string[]): Promise<Event[]> {
    if (!reference.section) return link(reference, files)
    const current = at(files)
    if (settings.noRecursiveEmbeds || files.filter(file => file === current).length > 1) {
      return [text('→ '), ...link(reference, files)]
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
    return expand(selected ?? missingSection(reference.section, current, current, original), tree)
  }

  async function embed(reference: Reference, original: readonly Event[], files: readonly string[]): Promise<Event[]> {
    if (reference.file === undefined) return sameFile(reference, original, files)
    const current = at(files)
    const target = lookup(reference.file, current)
    if (target === undefined) {
      warnMissing('embedded', reference, current)
      return []
    }

    const tree = [...files, target]
    limit(tree)
    if (settings.noRecursiveEmbeds && files.includes(target)) return [text('→ '), ...link(reference, tree)]
    const drawing = embedDrawing(target, reference, tree)
    if (drawing) return drawing
    if (markdownFile(target)) {
      const embedded = await loadNote(target, signal)
      const chosen = reference.section === undefined
        ? embedded.events
        : (cut(embedded.events, reference.section) ?? missingSection(reference.section, target, current, embedded.events))
      return expand(chosen, tree)
    }
    return images.has(extname(target)) ? link(withoutSize(reference), tree, true) : link(reference, tree)
  }

  async function expand(events: readonly Event[], files: readonly string[]): Promise<Event[]> {
    const expanded: Event[] = []
    for (const event of events) {
      signal?.throwIfAborted()
      if (event.type !== 'wiki') {
        expanded.push(event)
        continue
      }
      const ref = parseWikiReference(event.text)
      const addition = event.embed ? await embed(ref, events, files) : link(ref, files)
      for (const segment of addition) expanded.push(segment)
    }
    return expanded
  }

  return { expand }
}
