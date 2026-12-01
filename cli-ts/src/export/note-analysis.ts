
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import type { Blockquote, Definition, Nodes } from 'mdast'
import type { NoteAnalysis } from '../contracts.ts'
import { displayWikiReference, parseWikiReference } from '../vault/references.ts'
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
const alertPattern = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\r?\n|$)/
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
  const tree = fromMarkdown(body, markdownOptions)
  const definitions = new Map<string, Definition>()
  let rawFrontmatter = ''
  const markdownLinks: { destination: string; image: boolean; offset: number }[] = []
  const sourceOf = (node: Nodes) => body.slice(nodeOffset(node), nodeOffset(node, 'end'))
  function collectDefinitions(node: Nodes) {
    if (isDefinition(node) && !definitions.has(node.identifier)) definitions.set(node.identifier, node)
    for (const child of childNodes(node)) collectDefinitions(child)
  }
  collectDefinitions(tree)

  function quote(node: Blockquote): Event[] {
    const first = node.children[0]
    if (!first || first.type !== 'paragraph') return wrap({ kind: 'quote' }, emitAll(node.children))
    const source = sourceOf(first)
    const alert = alertPattern.exec(source)
    if (!alert) return wrap({ kind: 'quote' }, emitAll(node.children))
    const tag: Tag = { kind: 'quote', alert: alert[1] as Tag['alert'] }
    // For a recognized GFM alert the marker line belongs to the container,
    // not to its first paragraph. The AST retains it as ordinary inline text.
    const initial: Event[] = []
    const cut = nodeOffset(first) + alert[0].length + (source[alert[0].length] === '\r' ? 2 : 1)
    for (const child of first.children) {
      if (nodeOffset(child, 'end') <= cut) continue
      if (child.type === 'text' && nodeOffset(child) < cut) {
        const tail = child.value.match(/^[^\n]*(?:\n|$)([\s\S]*)$/)?.[1] ?? ''
        initial.push(...emittedText(tail))
      } else {
        initial.push(...emit(child))
      }
    }
    const remaining = emitAll(node.children.slice(1))
    return wrap(tag, initial.length ? [...wrap({ kind: 'paragraph' }, initial), ...remaining] : remaining)
  }

  function emitAll(nodes: readonly Nodes[]): Event[] {
    return nodes.flatMap(emit)
  }

  function emit(node: Nodes): Event[] {
    const raw = sourceOf(node)
    switch (node.type) {
      case 'root': return emitAll(node.children)
      case 'paragraph': return wrap({ kind: 'paragraph' }, emitAll(node.children))
      case 'heading': return wrap({ kind: 'heading', depth: node.depth }, emitAll(node.children))
      case 'blockquote': return quote(node)
      case 'list': {
        const tight = !node.spread && !node.children.some(item => item.spread)
        const items = node.children.flatMap(item => {
          const parts: Event[] = []
          if (item.checked !== null && item.checked !== undefined) parts.push({ type: 'task', checked: item.checked })
          for (const child of item.children) {
            const events = (child.type === 'paragraph' && tight)
              ? emitAll(child.children)
              : emit(child)
            parts.push(...events)
          }
          return wrap({ kind: 'item' }, parts)
        })
        return wrap({ kind: 'list', ...(node.ordered ? { ordinal: node.start ?? 1 } : {}) }, items)
      }
      case 'emphasis': return wrap({ kind: 'emphasis' }, emitAll(node.children))
      case 'strong': return wrap({ kind: 'strong' }, emitAll(node.children))
      case 'delete': return wrap({ kind: 'strike' }, emitAll(node.children))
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
        // The parent determines whether HTML represents a Markdown block
        // or inline content; a line-start token is a block in this parser.
        const prefix = body.slice(body.lastIndexOf('\n', nodeOffset(node) - 1) + 1, nodeOffset(node))
        const block = /^[ \t>]*$/.test(prefix) && !/^\s*<!--(?:[^-]|-(?!->))*-->\S/m.test(raw)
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
            cells.push(...wrap({ kind: 'cell' }, emitAll(cell.children)))
          }
          while (cells.filter(x => x.type === 'start' && x.tag.kind === 'cell').length < (node.align?.length ?? 0)) {
            cells.push(...wrap({ kind: 'cell' }, []))
          }
          rows.push(...wrap({ kind: index ? 'tableRow' : 'tableHead' }, cells))
        }
        return wrap({ kind: 'table', alignments: node.align ?? [] }, rows)
      }
      case 'footnoteDefinition':
        return wrap({ kind: 'footnote', id: node.label ?? node.identifier }, emitAll(node.children))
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
        if (node.type === 'link' && !raw.startsWith('<') && !raw.startsWith('[')) return emitAll(node.children)
        const definition = 'identifier' in node ? definitions.get(node.identifier) : undefined
        const url = 'url' in node ? node.url : definition?.url ?? ''
        const title = 'title' in node ? node.title ?? '' : definition?.title ?? ''
        markdownLinks.push({ destination: url, image, offset: nodeOffset(node) })
        const tag: Tag = {
          kind: image ? 'image' : 'link',
          url,
          title,
          linkKind: 'referenceType' in node ? (node.referenceType === 'full' ? 'reference' : node.referenceType) : (!image && raw.startsWith('<') ? 'angle' : 'inline'),
        }
        if ('label' in node) tag.id = node.label ?? node.identifier
        const label = rawAltText(raw)
        const children = 'children' in node ? emitAll(node.children) : label === undefined ? emittedText(node.alt ?? '') : parseAlias(label, false)
        return wrap(tag, children)
      }
      case 'obsidianWiki': {
        const embed = raw.startsWith('!')
        const lead = /^!?(?:\\?\[){2}/.exec(raw)?.[0].length ?? (embed ? 3 : 2)
        return [{ type: 'wiki', text: raw.slice(lead, -2), embed, offset: nodeOffset(node) + lead }]
      }
      default: return emitAll(childNodes(node))
    }
  }

  const events = emit(tree)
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

const displayFromWiki = (raw: string) => displayWikiReference(parseWikiReference(raw))

export function inlineText(events: readonly Event[], wikiDisplay = displayFromWiki): string {
  let content = ''
  for (const event of events) {
    if (event.type === 'text' || event.type === 'code' || event.type === 'math') content += event.value
    else if (event.type === 'softBreak' || event.type === 'hardBreak') content += ' '
    else if (event.type === 'wiki') content += wikiDisplay(event.text)
  }
  return content
}

export function analyzeNote(raw: string): NoteAnalysis {
  const { events, markdownLinks } = parseNote(raw)
  const wikirefs = []
  const headings = []
  let headingStart = -1
  for (const [index, event] of events.entries()) {
    if (event.type === 'wiki') wikirefs.push({ text: event.text, embed: event.embed, offset: event.offset })
    if (event.type === 'start' && event.tag.kind === 'heading') headingStart = index
    if (event.type === 'end' && event.tag.kind === 'heading' && headingStart >= 0) {
      headings.push(inlineText(events.slice(headingStart + 1, index)))
      headingStart = -1
    }
  }
  return { wikirefs, markdownLinks, headings, blocks: blockIds(events) }
}

export function aggregateInlineText(raw: string): string {
  return inlineText(parseMarkdown('# ' + raw).events, wiki => '[[' + wiki + ']]')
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
