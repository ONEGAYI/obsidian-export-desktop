
import { fromMarkdown, type Extension as MdastExtension } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import type { Code, Construct, State } from 'micromark-util-types'
import type { Blockquote, Definition, Literal, Nodes } from 'mdast'
import { parse as parseYaml } from 'yaml'
import type { NoteAnalysis } from '../contracts.ts'
import { displayWikiReference, parseWikiReference } from '../vault/references.ts'
import { text, wrap, type Event, type Tag } from './events.ts'
import { blockIds } from './ranges.ts'

interface Wiki extends Literal {
  type: 'obsidianWiki'
}

declare module 'mdast' {
  interface PhrasingContentMap {
    obsidianWiki: Wiki
  }
  interface RootContentMap {
    obsidianWiki: Wiki
  }
}
declare module 'micromark-util-types' {
  interface TokenTypeMap {
    obsidianWiki: 'obsidianWiki'
  }
}

// Let the Markdown parser decide which spans are inline syntax. In
// particular, a sequence of brackets in code, math or an HTML block is
// not an Obsidian reference just because it looks like one.
const wikiConstruct: Construct = {
  name: 'obsidianWiki',
  tokenize(effects, ok, nok) {
    let content = false
    let backticks = 0
    let literalRun = 0
    function opener(code: Code): State | undefined {
      if (code !== 91 && code !== 33) return nok(code)
      effects.enter('obsidianWiki')
      effects.consume(code)
      return code === 33 ? bracket : secondBracket
    }
    function bracket(code: Code): State | undefined {
      if (code !== 91) return nok(code)
      effects.consume(code)
      return secondBracket
    }
    function secondBracket(code: Code): State | undefined {
      if (code !== 91) return nok(code)
      effects.consume(code)
      return body
    }
    function body(code: Code): State | undefined {
      if (code === null || code === -3 || code === -4 || code === -5) return nok(code)
      if (code === 96) {
        literalRun += 1
        content = true
        effects.consume(code)
        return body
      }
      if (literalRun) {
        if (backticks === 0) backticks = literalRun
        else if (backticks === literalRun) backticks = 0
        literalRun = 0
      }
      if (code === 93 && backticks === 0) {
        if (!content) return nok(code)
        effects.consume(code)
        return close
      }
      if (code === 92 && backticks === 0) {
        effects.consume(code)
        content = true
        return escaped
      }
      content = true
      effects.consume(code)
      return body
    }
    function escaped(code: Code): State | undefined {
      if (code === null || code === -3 || code === -4 || code === -5) return nok(code)
      effects.consume(code)
      return body
    }
    function close(code: Code): State | undefined {
      if (code !== 93) return nok(code)
      effects.consume(code)
      effects.exit('obsidianWiki')
      return ok
    }
    return opener
  },
}

const wikiMdast: MdastExtension = {
  enter: { obsidianWiki(token) { this.enter({ type: 'obsidianWiki', value: '' }, token) } },
  exit: { obsidianWiki(token) { this.exit(token) } },
}

const markdownOptions = {
  extensions: [gfm(), math(), { text: { 33: wikiConstruct, 91: wikiConstruct } }],
  mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown(), wikiMdast],
}

export interface ParsedNote {
  frontmatter: ReadonlyMap<unknown, unknown>
  events: Event[]
  markdownLinks: NoteAnalysis['markdownLinks']
}

function splitFrontmatter(raw: string, decode = true): { body: string; offset: number; frontmatter: ReadonlyMap<unknown, unknown> } {
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(raw)
  if (!match || match.index !== 0 || !match[1] || /^[ \t]*(?:\r?\n|$)/.test(match[1])) return { body: raw, offset: 0, frontmatter: new Map() }
  const decoded: unknown = decode ? parseYaml(match[1], { mapAsMap: true }) : new Map()
  if (!(decoded instanceof Map)) throw new Error('invalid type: expected a YAML mapping')
  return { body: raw.slice(match[0].length), offset: match[0].length, frontmatter: decoded }
}

const nodeOffset = (node: Nodes, edge: 'start' | 'end' = 'start') => node.position?.[edge].offset ?? 0
const alertPattern = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\r?\n|$)/
const isDefinition = (node: Nodes): node is Definition => node.type === 'definition'
const codeFence = /^(\x60{3,}|~{3,})([^\r\n]*)/

function childNodes(node: Nodes): readonly Nodes[] {
  return 'children' in node ? node.children : []
}

function emittedText(content: string): Event[] {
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

/** Turn the Markdown tree into the small event stream consumed by both the
 * transform pass and the serializer. Keep original offsets on references
 * before rewriting aliases or normalizing whitespace. */
function parseMarkdown(body: string, sourceOffset = 0): {
  events: Event[]
  markdownLinks: NoteAnalysis['markdownLinks']
} {
  const tree = fromMarkdown(body, markdownOptions)
  const definitions = new Map<string, Definition>()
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
      case 'text': return emittedText(node.value)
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
      case 'link':
      case 'image':
      case 'linkReference':
      case 'imageReference': {
        const image = node.type === 'image' || node.type === 'imageReference'
        const definition = 'identifier' in node ? definitions.get(node.identifier) : undefined
        const url = 'url' in node ? node.url : definition?.url ?? ''
        const title = 'title' in node ? node.title ?? '' : definition?.title ?? ''
        markdownLinks.push({ destination: url, image, offset: sourceOffset + nodeOffset(node) })
        const tag: Tag = {
          kind: image ? 'image' : 'link',
          url,
          title,
          linkKind: 'referenceType' in node ? (node.referenceType === 'full' ? 'reference' : node.referenceType) : (!image && raw.startsWith('<') ? 'angle' : 'inline'),
        }
        if ('label' in node) tag.id = node.label ?? node.identifier
        const children = 'children' in node ? emitAll(node.children) : emittedText(node.alt ?? '')
        return wrap(tag, children)
      }
      case 'obsidianWiki': {
        const embed = raw.startsWith('!')
        const lead = embed ? 3 : 2
        return [{ type: 'wiki', text: raw.slice(lead, -2), embed, offset: sourceOffset + nodeOffset(node) + lead }]
      }
      default: return emitAll(childNodes(node))
    }
  }

  return { events: emit(tree), markdownLinks }
}

export function parseNote(raw: string): ParsedNote {
  const { body, offset, frontmatter } = splitFrontmatter(raw)
  return { frontmatter, ...parseMarkdown(body, offset) }
}

/** Diagram preflight needs the body grammar, not frontmatter validation.
 * Notes whose YAML is invalid still report their own parse failures later. */
export function parseNoteEvents(raw: string): Event[] {
  const { body, offset } = splitFrontmatter(raw, false)
  return parseMarkdown(body, offset).events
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
export function parseAlias(alias: string): Event[] {
  const left = '\u2063'
  const right = '\u2064'
  return parseMarkdown(left + alias.replace(/\\\|/g, '|') + right).events.flatMap(event => {
    if ((event.type === 'start' || event.type === 'end') && event.tag.kind === 'paragraph') return []
    if (event.type !== 'text') return event
    const value = event.value.replace(/^\u2063|\u2064$/g, '')
    return value ? [{ ...event, value }] : []
  })
}
