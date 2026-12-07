
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import type { Blockquote, Definition, Nodes, Paragraph } from 'mdast'
import type { NoteAnalysis } from '../contracts.ts'
import { displayWikiReference, formatAnchor, parseWikiReference, type WikiReference } from '../vault/references.ts'
import { text, wrap, type Event, type Tag } from './events.ts'
import { blockIds } from './ranges.ts'
import { readFrontmatter, type Frontmatter } from './frontmatter.ts'
import { vaultAst, vaultSyntax } from './syntax.ts'

const markdownOptions = {
  extensions: [gfm(), math(), vaultSyntax],
  mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown(), vaultAst],
}

export interface ParsedNote {
  frontmatter: Frontmatter | undefined
  events: Event[]
  markdownLinks: NoteAnalysis['markdownLinks']
}

const nodeOffset = (node: Nodes, edge: 'start' | 'end' = 'start') => node.position?.[edge].offset ?? 0
const alertPattern = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t\f\v]*(?:\r\n|\r|\n|$)/i
const isDefinition = (node: Nodes): node is Definition => node.type === 'definition'
const codeFence = /^(\x60{3,}|~{3,})([^\r\n]*)/

function childNodes(node: Nodes): readonly Nodes[] {
  return 'children' in node ? node.children : []
}

function plainText(content: string): Event[] {
  let at = 0
  const events: Event[] = []
  // pulldown-cmark gives literal brackets and image openers their own Text events.
  for (const match of content.matchAll(/!\[|\[|\]|\r?\n|\r/g)) {
    const index = match.index!
    if (index !== at) events.push(text(content.slice(at, index)))
    const value = match[0]
    events.push(value[0] === '\r' || value[0] === '\n' ? { type: 'softBreak' } : text(value))
    at = index + value.length
  }
  if (at < content.length) events.push(text(content.slice(at)))
  return events
}

function emittedText(content: string, source = content): Event[] {
  const events: Event[] = []
  let rawAt = 0
  let contentAt = 0
  for (const escape of source.matchAll(/\\([#\\_*<>\x60|])/g)) {
    // mdast merges adjacent escaped text runs, but the Rust event stream
    // has a boundary at an escape. Preserve that boundary for cmark
    // punctuation (e.g. a literal asterisk in A\*B).
    const rawIndex = escape.index!
    const before = source.slice(rawAt, rawIndex).replace(/\r\n/g, '\n')
    const char = escape[1]
    const predicted = contentAt + before.length
    const at = content[predicted] === char ? predicted : content.indexOf(char, contentAt)
    if (at < 0) continue
    events.push(...plainText(content.slice(contentAt, at)), text(char))
    rawAt = rawIndex + escape[0].length
    contentAt = at + 1
  }
  events.push(...plainText(content.slice(contentAt)))
  return events
}

function rawAltText(source: string): string | undefined {
  if (!source.startsWith('![')) return undefined
  let brackets = 1
  for (let i = 2; i < source.length; i += 1) {
    const char = source[i]
    if (char === '\\') { i += 1; continue }
    if (char === '\x60' || char === '$') {
      let openingEnd = i
      while (source[openingEnd] === char) openingEnd += 1
      const delimiter = source.slice(i, openingEnd)
      let closing = source.indexOf(delimiter, openingEnd)
      while (closing >= 0 && (source[closing - 1] === char || source[closing + delimiter.length] === char)) {
        closing = source.indexOf(delimiter, closing + delimiter.length)
      }
      if (closing >= 0) i = closing + delimiter.length - 1
      else i = openingEnd - 1
      continue
    }
    if (char === '[') brackets += 1
    if (char === ']' && --brackets === 0) return source.slice(2, i)
  }
}

/** Turn the Markdown tree into the small event stream consumed by both the
 * transform pass and the serializer. Keep original offsets on references
 * before rewriting aliases or normalizing whitespace. */
function parseMarkdown(body: string): {
  events: Event[]
  markdownLinks: NoteAnalysis['markdownLinks']
  rawFrontmatter: string
} {
  let tree = fromMarkdown(body, markdownOptions)
  const definitions = new Map<string, Definition>()
  const emptyTasks = new Map<number, boolean>()
  const headingAlerts = new Map<number, NonNullable<Tag['alert']>>()
  let rawFrontmatter = ''
  const markdownLinks: { destination: string; image: boolean; offset: number }[] = []
  const sourceOf = (node: Nodes) => body.slice(nodeOffset(node), nodeOffset(node, 'end'))
  type Mask = [offset: number, width: number]
  function leadingAlert(node: Blockquote, first: Nodes) {
    if (node.position?.start.line !== first.position?.start.line) return
    const match = alertPattern.exec(sourceOf(first))
    if (match) {
      return {
        kind: match[1].toUpperCase() as NonNullable<Tag['alert']>,
        width: match[1].length + 3,
        end: nodeOffset(first) + match[0].length,
      }
    }
  }

  function collectNodes(node: Nodes, masks?: Mask[]) {
    if (isDefinition(node) && !definitions.has(node.identifier)) definitions.set(node.identifier, node)
    if (masks && node.type === 'listItem' && node.checked == null) {
      const [first, next] = node.children
      if (first?.position && next?.position && next.position.start.line > first.position.end.line + 1) {
        const checked = emptyTaskMarker(first)
        if (checked !== undefined) {
          emptyTasks.set(nodeOffset(node), checked)
          masks.push([nodeOffset(first), 3])
        }
      }
    }
    if (masks && node.type === 'blockquote') {
      const first = node.children[0]
      if (first?.type === 'heading') {
        const alert = leadingAlert(node, first)
        if (alert) {
          headingAlerts.set(nodeOffset(node), alert.kind)
          masks.push([nodeOffset(first), alert.width])
        }
      }
    }
    for (const child of childNodes(node)) collectNodes(child, masks)
  }
  const masks: Mask[] = []
  collectNodes(tree, masks)
  if (masks.length) {
    // Pulldown treats a marker-only task as an empty list item and a
    // callout marker as a separate line, not part of a Setext heading.
    // Let the block parser place the body again. Equal-length whitespace
    // keeps source offsets intact; emission restores the masked markers.
    let start = 0
    const chunks = masks.sort(([a], [b]) => a - b).map(([offset, width]) => {
      const chunk = body.slice(start, offset) + ' '.repeat(width)
      start = offset + width
      return chunk
    })
    chunks.push(body.slice(start))
    tree = fromMarkdown(chunks.join(''), markdownOptions)
    definitions.clear()
    collectNodes(tree)
  }

  function quote(node: Blockquote): Event[] {
    const restored = headingAlerts.get(nodeOffset(node))
    if (restored) return wrap({ kind: 'quote', alert: restored }, emitAll(node))
    const first = node.children[0]
    if (!first || first.type !== 'paragraph') return wrap({ kind: 'quote' }, emitAll(node))
    const alert = leadingAlert(node, first)
    if (!alert) return wrap({ kind: 'quote' }, emitAll(node))
    const tag: Tag = { kind: 'quote', alert: alert.kind }
    // For a recognized GFM alert the marker line belongs to the container,
    // not to its first paragraph. The AST retains it as ordinary inline text.
    const initial: Event[] = []
    const cut = alert.end
    for (const child of first.children) {
      if (nodeOffset(child, 'end') <= cut) continue
      if (child.type === 'text' && nodeOffset(child) < cut) {
        const tail = child.value.replace(/^[^\r\n]*(?:\r\n|\r|\n|$)/, '')
        initial.push(...emittedText(tail))
      } else {
        initial.push(...emit(child, first.type))
      }
    }
    const remaining = emitAll(node, node.children.slice(1))
    return wrap(tag, initial.length ? [...wrap({ kind: 'paragraph' }, initial), ...remaining] : remaining)
  }

  function emitAll(parent: Nodes, nodes = childNodes(parent)): Event[] {
    return nodes.flatMap(node => emit(node, parent.type))
  }

  function emptyTaskMarker(first: Nodes | undefined): boolean | undefined {
    if (first?.type !== 'paragraph') return undefined
    const match = /^\[([xX \t\f\v])\][ \t\f\v]*$/.exec(sourceOf(first))
    // Unlike mdast's task extension, pulldown marks an empty checkbox
    // when whitespace (including a newline) follows the closing bracket.
    if (!match || !/[ \t\r\n\f\v]/.test(body.charAt(nodeOffset(first) + 3))) return undefined
    return match[1].toLowerCase() === 'x'
  }

  function listParagraph(node: Paragraph, tight: boolean, afterTask: boolean): Event[] {
    const first = node.children[0]
    // The GFM AST can consume only CR after a task marker. Do not emit
    // the LF half of that same line break as a new line of task text.
    const start = first ? nodeOffset(first) : 0
    const children = afterTask && first?.type === 'text' && first.value.startsWith('\n')
      && body.slice(start - 1, start + 1) === '\r\n'
      ? [...emittedText(first.value.slice(1), sourceOf(first).slice(1)), ...emitAll(node, node.children.slice(1))]
      : emitAll(node)
    return tight ? children : wrap({ kind: 'paragraph' }, children)
  }

  function emit(node: Nodes, parent: Nodes['type']): Event[] {
    const raw = sourceOf(node)
    switch (node.type) {
      case 'root': return emitAll(node)
      case 'paragraph': return wrap({ kind: 'paragraph' }, emitAll(node))
      case 'heading': return wrap({ kind: 'heading', depth: node.depth }, emitAll(node))
      case 'blockquote': return quote(node)
      case 'list': {
        const tight = !node.spread && !node.children.some(item => item.spread)
        const items = node.children.flatMap(item => {
          const parts: Event[] = []
          const emptyTask = item.checked == null ? emptyTaskMarker(item.children[0]) : undefined
          const checked = item.checked ?? emptyTasks.get(nodeOffset(item)) ?? emptyTask
          if (checked !== undefined) parts.push({ type: 'task', checked })
          for (const child of item.children.slice(emptyTask === undefined ? 0 : 1)) {
            const events = child.type === 'paragraph'
              ? listParagraph(child, tight, item.checked != null && child === item.children[0])
              : emit(child, item.type)
            parts.push(...events)
          }
          return wrap({ kind: 'item' }, parts)
        })
        return wrap({ kind: 'list', ...(node.ordered ? { ordinal: node.start ?? 1 } : {}) }, items)
      }
      case 'emphasis': return wrap({ kind: 'emphasis' }, emitAll(node))
      case 'strong': return wrap({ kind: 'strong' }, emitAll(node))
      case 'delete': return wrap({ kind: 'strike' }, emitAll(node))
      case 'thematicBreak': return [{ type: 'rule' }]
      case 'break': return [{ type: 'hardBreak' }]
      case 'text': return emittedText(node.value, raw)
      case 'inlineCode': return [{ type: 'code', value: node.value }]
      case 'inlineMath': return [{ type: raw.startsWith('$$') ? 'displayMath' : 'math', value: node.value }]
      case 'math': return wrap({ kind: 'paragraph' }, [{ type: 'displayMath', value: '\n' + node.value + '\n' }])
      case 'code': {
        const info = codeFence.exec(raw)?.[2].trim()
        const value = node.value ? node.value + '\n' : ''
        return wrap({ kind: 'codeBlock', ...(info !== undefined ? { info } : {}) }, value ? [text(value)] : [])
      }
      case 'html': {
        // The same mdast node type can be a block or part of a paragraph.
        // A line-leading inline tag is not a block; the parent already
        // encodes the parsed Markdown grammar.
        const block = parent === 'root' || parent === 'blockquote' || parent === 'listItem'
          || parent === 'footnoteDefinition'
        const endLine = nodeOffset(node, 'end')
        return block
          ? wrap({ kind: 'htmlBlock' }, [{ type: 'html', value: node.value + (body[endLine] === '\r' || body[endLine] === '\n' ? '\n' : '') }])
          : [{ type: 'inlineHtml', value: node.value }]
      }
      case 'table': {
        const rows: Event[] = []
        for (const [index, row] of node.children.entries()) {
          const cells: Event[] = []
          for (const cell of row.children.slice(0, node.align?.length ?? row.children.length)) {
            cells.push(...wrap({ kind: 'cell' }, emitAll(cell)))
          }
          while (cells.filter(x => x.type === 'start' && x.tag.kind === 'cell').length < (node.align?.length ?? 0)) {
            cells.push(...wrap({ kind: 'cell' }, []))
          }
          rows.push(...wrap({ kind: index ? 'tableRow' : 'tableHead' }, cells))
        }
        return wrap({ kind: 'table', alignments: node.align ?? [] }, rows)
      }
      case 'footnoteDefinition':
        return wrap({ kind: 'footnote', id: node.label ?? node.identifier }, emitAll(node))
      case 'footnoteReference':
        return [{ type: 'footnoteRef', value: node.label ?? node.identifier }]
      case 'definition': return []
      case 'vaultYaml': rawFrontmatter += node.value; return []
      case 'link':
      case 'image':
      case 'linkReference':
      case 'imageReference': {
        const image = node.type === 'image' || node.type === 'imageReference'
        // Pulldown's GFM mode does not promote bare URLs or email text.
        if (node.type === 'link' && !raw.startsWith('<') && !raw.startsWith('[')) return emitAll(node)
        const definition = 'identifier' in node ? definitions.get(node.identifier) : undefined
        const url = 'url' in node ? node.url : definition?.url ?? ''
        const title = 'title' in node ? node.title ?? '' : definition?.title ?? ''
        const angle = !image && raw.startsWith('<')
        const literal = raw.slice(1, -1)
        // mdast adds mailto: to angle email autolinks; Rust check
        // classifies the literal address, not the synthesized target.
        const destination = angle && url === 'mailto:' + literal ? literal : url
        markdownLinks.push({ destination, image, offset: nodeOffset(node) })
        const tag: Tag = {
          kind: image ? 'image' : 'link',
          url,
          title,
          linkKind: 'referenceType' in node ? (node.referenceType === 'full' ? 'reference' : node.referenceType) : (angle ? 'angle' : 'inline'),
        }
        if ('label' in node) tag.id = node.label ?? node.identifier
        const label = rawAltText(raw)
        const children = 'children' in node ? emitAll(node) : label === undefined ? emittedText(node.alt ?? '') : parseAlias(label, false)
        return wrap(tag, children)
      }
      case 'obsidianWiki': {
        const embed = raw.startsWith('!')
        const lead = raw.startsWith('[[') ? 2 : 3
        const tail = raw.endsWith(']\\]') ? 3 : 2
        return [{ type: 'wiki', text: raw.slice(lead, -tail), embed, offset: nodeOffset(node) + lead }]
      }
      default: return emitAll(node)
    }
  }

  const events = emitAll(tree)
  return { events, markdownLinks, rawFrontmatter }
}

export function parseNote(raw: string): ParsedNote {
  const { rawFrontmatter, events, markdownLinks } = parseMarkdown(raw)
  const frontmatter = rawFrontmatter ? readFrontmatter(rawFrontmatter) : undefined
  return { frontmatter, events, markdownLinks }
}

/** Diagram preflight needs the body grammar, not frontmatter validation. */
export function parseNoteEvents(raw: string): Event[] {
  return parseMarkdown(raw).events
}

export function referenceDisplayEvents(reference: WikiReference): Event[] {
  return reference.label ? parseAlias(reference.label) : [text(displayWikiReference(reference))]
}

type HeadingTextMode = 'section' | 'query' | 'markdown'

export function inlineText(events: readonly Event[], mode: HeadingTextMode = 'section'): string {
  let content = ''
  for (const event of events) {
    if (event.type === 'text' || event.type === 'code') content += event.value
    else if (event.type === 'math') content += mode === 'markdown' ? event.value : event.value.trim()
    else if (event.type === 'softBreak' || event.type === 'hardBreak') content += ' '
    else if (event.type === 'wiki') {
      if (mode === 'query') content += '[[' + event.text + ']]'
      else {
        const reference = parseWikiReference(event.text)
        content += mode === 'markdown'
          ? displayWikiReference(reference)
          : inlineText(referenceDisplayEvents(reference), 'query')
      }
    }
  }
  return content
}

export function analyzeNote(raw: string): NoteAnalysis {
  const { events, markdownLinks } = parseNote(raw)
  const wikirefs = []
  const headings = []
  const markdownHeadings = []
  let headingStart = -1
  for (const [index, event] of events.entries()) {
    if (event.type === 'wiki') wikirefs.push({ text: event.text, embed: event.embed, offset: event.offset })
    if (event.type === 'start' && event.tag.kind === 'heading') headingStart = index
    if (event.type === 'end' && event.tag.kind === 'heading' && headingStart >= 0) {
      const heading = events.slice(headingStart + 1, index)
      headings.push(inlineText(heading))
      markdownHeadings.push(inlineText(heading, 'markdown'))
      headingStart = -1
    }
  }
  return { wikirefs, markdownLinks, headings, markdownHeadings, blocks: blockIds(events) }
}

function sectionQueryEvents(raw: string): Event[] {
  return parseMarkdown('# ' + raw.replaceAll('\\|', '|')).events
}

export function aggregateInlineText(raw: string): string {
  return inlineText(sectionQueryEvents(raw), 'query')
}

export function formatSectionAnchor(raw: string): string {
  if (raw.startsWith('^') || !/[\x60$]/u.test(raw)) return formatAnchor(raw)
  const events = sectionQueryEvents(raw)
  // Resolve code/math padding without changing established fragments such
  // as the underscores in a formatted heading reference.
  return formatAnchor(events.some(event => event.type === 'code' || event.type === 'math')
    ? inlineText(events, 'query')
    : raw)
}

/** Inline alias context: no block markers or trailing ATX # are consumed. */
export function parseAlias(alias: string, wikilink = true): Event[] {
  const left = '\u2063'
  const right = '\u2064'
  const raw = wikilink ? alias.replace(/\\\|/g, '|') : alias
  return parseMarkdown(left + raw + right).events.flatMap(event => {
    if ((event.type === 'start' || event.type === 'end') && event.tag.kind === 'paragraph') return []
    if (event.type !== 'text') return event
    const value = event.value.replace(/^\u2063|\u2064$/g, '')
    return value ? [{ ...event, value }] : []
  })
}
