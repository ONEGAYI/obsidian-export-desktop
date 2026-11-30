
import { end, start, text, type Event, type Tag } from './events.ts'

type Mode = 'keep' | 'strip' | 'convert'
type TextEvent = Extract<Event, { value: string }>
type Point = { event: number; offset: number }
const immune = new Set<Tag['kind']>(['codeBlock', 'link', 'image', 'table'])
const block = new Set<Tag['kind']>(['paragraph', 'heading', 'quote', 'htmlBlock', 'list', 'item', 'footnote', 'tableHead', 'tableRow'])
const formatOrder = ['emphasis', 'strong', 'strike'] as const
const inline = new Set<Tag['kind']>(formatOrder)
const inlinePunctuation: Partial<Record<Tag['kind'], string>> = { emphasis: '*', strong: '**', strike: '~~' }
type InlineKind = typeof formatOrder[number]
type FormatCounts = Map<InlineKind, number>

function sameEnd(a: Tag, b: Tag): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'heading') return a.depth === b.depth
  if (a.kind === 'list') return (a.ordinal === undefined) === (b.ordinal === undefined)
  if (a.kind === 'quote') return a.alert === b.alert
  return true
}

function endMatches(event: Event | undefined, tag: Tag): boolean {
  return event?.type === 'end' && sameEnd(event.tag, tag)
}

function containerKey(tag: Tag): string {
  return tag.kind + ':' + (tag.depth ?? tag.alert ?? (tag.kind === 'list' ? tag.ordinal !== undefined : ''))
}

function findClosing(events: readonly Event[], from: Point): Point | undefined {
  let protectedDepth = 0
  for (let i = from.event; i < events.length; i += 1) {
    const event = events[i]
    if (event.type === 'start' && immune.has(event.tag.kind)) protectedDepth += 1
    if (event.type === 'end' && immune.has(event.tag.kind)) protectedDepth = Math.max(0, protectedDepth - 1)
    if (event.type === 'text' && protectedDepth === 0) {
      const offset = event.value.indexOf('%%', i === from.event ? from.offset : 0)
      if (offset >= 0) return { event: i, offset }
    }
  }
}

function isBlockComment(events: readonly Event[]): boolean {
  let protectedDepth = 0
  for (const event of events) {
    if (event.type === 'start' || event.type === 'end') {
      const kind = event.tag.kind
      if (kind === 'codeBlock' || kind === 'table') return true
      if (immune.has(kind)) protectedDepth = Math.max(0, protectedDepth + (event.type === 'start' ? 1 : -1))
      else if (protectedDepth === 0 && block.has(kind)) return true
    } else if (event.type === 'html' || event.type === 'displayMath' || event.type === 'rule') return true
  }
  return false
}

function commentText(events: readonly Event[], opening: Point, close: Point): string {
  let body = ''
  for (let i = opening.event; i <= close.event; i += 1) {
    const event = events[i]
    switch (event.type) {
      case 'text':
        body += event.value.slice(i === opening.event ? opening.offset : 0, i === close.event ? close.offset : undefined)
        break
      case 'code': body += '\x60' + event.value + '\x60'; break
      case 'math': body += '$' + event.value + '$'; break
      case 'displayMath': body += '$$' + event.value + '$$'; break
      case 'html':
      case 'inlineHtml': body += event.value; break
      case 'softBreak':
      case 'hardBreak': body += '\n'; break
      case 'rule': body += '\n---\n'; break
      case 'footnoteRef': body += '[^' + event.value + ']'; break
      case 'task': body += event.checked ? '[x] ' : '[ ] '; break
      case 'wiki': body += (event.embed ? '![[' : '[[') + event.text + ']]'; break
      case 'start':
      case 'end': {
        const kind = event.tag.kind
        if (inlinePunctuation[kind]) body += inlinePunctuation[kind]
        else if (kind === 'image' || kind === 'link') body += event.type === 'start' ? '[' : ']'
        else if (event.type === 'start') {
          if (kind === 'heading') body += '#'.repeat(event.tag.depth ?? 1) + ' '
          else if (kind === 'quote') body += '> '
          else if (kind === 'item') body += '\n- '
          else if (kind === 'codeBlock') body += '\n\x60\x60\x60' + (event.tag.info ?? '') + '\n'
          else if (kind === 'cell') body += ' '
        } else if (kind === 'paragraph') body += '\n\n'
        else if (kind === 'codeBlock') body += '\n\x60\x60\x60\n'
        else if (kind !== 'htmlBlock' && block.has(kind)) body += '\n'
        break
      }
    }
  }
  body = body.trim()
  while (body.includes('--')) body = body.replaceAll('--', '- -')
  if (body.startsWith('>') || body.startsWith('->')) body = ' ' + body
  if (body.endsWith('-')) body += ' '
  return body
}

function scanRegion(events: readonly Event[], before: readonly Tag[]) {
  const layers = before.map(tag => ({ tag, inside: false }))
  const crossed = new Map<string, number>()
  const formats: FormatCounts = new Map()
  let protectedDepth = 0
  for (const event of events) {
    if (event.type !== 'start' && event.type !== 'end') continue
    const kind = event.tag.kind
    if (immune.has(kind)) {
      protectedDepth = Math.max(0, protectedDepth + (event.type === 'start' ? 1 : -1))
      continue
    }
    if (protectedDepth !== 0) continue
    if (inline.has(kind)) {
      const f = kind as InlineKind
      formats.set(f, (formats.get(f) ?? 0) + (event.type === 'start' ? 1 : -1))
    }
    if (event.type === 'start' && block.has(kind)) layers.push({ tag: event.tag, inside: true })
    else if (event.type === 'end') {
      const layer = layers.pop()
      if (layer && !layer.inside) {
        const key = containerKey(layer.tag)
        crossed.set(key, (crossed.get(key) ?? 0) + 1)
      }
    }
  }
  return { closing: layers.map(layer => layer.tag), crossed, formats }
}

function closeInlineFormats(counts: FormatCounts, output: Event[]) {
  if (Array.from(counts.values()).some(count => count < 0)) {
    const last = output.at(-1)
    if (last?.type === 'text') {
      const trimmed = last.value.trimEnd()
      if (trimmed) output[output.length - 1] = text(trimmed)
      else output.pop()
    }
  }
  for (const kind of formatOrder) {
    for (let i = counts.get(kind) ?? 0; i < 0; i += 1) output.push(end({ kind }))
  }
}

function openInlineFormats(counts: FormatCounts, output: Event[]) {
  for (const kind of formatOrder) {
    for (let i = counts.get(kind) ?? 0; i > 0; i -= 1) output.push(start({ kind }))
  }
}

/** Count the emitted items of the most recently ended list, ignoring
 * nested lists, so a comment which splits an ordered list can resume it. */
function precedingItems(events: readonly Event[]): number | undefined {
  const open: { list: boolean; at: number }[] = []
  let listStart: number | undefined
  for (const [at, event] of events.entries()) {
    if (event.type === 'start') open.push({ list: event.tag.kind === 'list', at })
    if (event.type === 'end') {
      const popped = open.pop()
      if (popped?.list) listStart = popped.at
    }
  }
  if (listStart === undefined) return undefined
  let items = 0
  let depth = 0
  for (const event of events.slice(listStart + 1)) {
    if (event.type === 'start') {
      if (depth === 0 && event.tag.kind === 'item') items += 1
      depth += 1
    } else if (event.type === 'end') depth = Math.max(0, depth - 1)
  }
  return items
}

function reopen(output: Event[], stack: Tag[], from: number, splitList: boolean) {
  const first = stack[from]
  if (splitList && first?.kind === 'list' && first.ordinal !== undefined) {
    const emitted = precedingItems(output)
    if (emitted !== undefined) stack[from] = { ...first, ordinal: first.ordinal + emitted }
  }
  for (let i = from; i < stack.length; i += 1) output.push(start(stack[i]))
}

function appendUnchangedText(output: Event[], value: string) {
  const last = output.at(-1)
  const trimmed = last?.type === 'start' && block.has(last.tag.kind) ? value.replace(/^[ \t]+/, '') : value
  if (trimmed) output.push(text(trimmed))
}

/** Rewrite the parsed event stream, preserving source constructs immune to
 * comments and repairing containers when a comment crosses a block boundary. */
export function rewriteComments(events: readonly Event[], mode: Mode): readonly Event[] {
  if (mode === 'keep') return events

  const output: Event[] = []
  let stack: Tag[] = []
  let protectedDepth = 0
  let offset = 0
  let index = 0

  function replace(opening: Point, close: Point): number {
    const region = events.slice(opening.event, close.event + 1)
    const fullBlock = isBlockComment(region)
    const rest = (events[close.event] as TextEvent).value.slice(close.offset + 2)
    const body = mode === 'convert' ? commentText(events, opening, close) : ''
    const { closing, crossed, formats } = scanRegion(region, stack)

    if (!fullBlock) {
      closeInlineFormats(formats, output)
      if (mode === 'strip' && !rest.trim()) {
        let next = close.event + 1
        for (let tag = stack.at(-1); tag; tag = stack.at(-1)) {
          const preceding = output.at(-1)
          if (preceding?.type !== 'start' || preceding.tag !== tag || !endMatches(events[next], tag)) break
          output.pop()
          stack.pop()
          next += 1
        }
        for (const kind of formatOrder) {
          for (let i = formats.get(kind) ?? 0; i > 0 && endMatches(events[next], { kind }); i -= 1) {
            next += 1
            formats.set(kind, (formats.get(kind) ?? 0) - 1)
          }
        }
        openInlineFormats(formats, output)
        return next
      }
      if (mode === 'convert') output.push({ type: 'inlineHtml', value: body ? '<!-- ' + body + ' -->' : '<!---->' })
      openInlineFormats(formats, output)
      return close.event
    }

    // Drop empty starts, then close only the containers the comment actually passed out of.
    for (let tag = stack.at(-1); tag; tag = stack.at(-1)) {
      const previous = output.at(-1)
      const key = containerKey(tag)
      const remaining = crossed.get(key) ?? 0
      if (previous?.type !== 'start' || previous.tag !== tag || remaining === 0) break
      output.pop()
      stack.pop()
      crossed.set(key, remaining - 1)
    }

    closeInlineFormats(formats, output)
    let held = stack.length
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const tag = stack[i]
      const key = containerKey(tag)
      const remaining = crossed.get(key) ?? 0
      if (remaining === 0) break
      output.push(end(tag))
      crossed.set(key, remaining - 1)
      held = i
    }

    const splitList = mode === 'convert' && held > 0 && stack[held - 1]?.kind === 'list'
    if (splitList) {
      held -= 1
      output.push(end(stack[held]))
    }
    if (mode === 'convert') output.push(...[
      start({ kind: 'htmlBlock' }),
      { type: 'html', value: body ? '<!--\n' + body + '\n-->\n' : '<!---->\n' } as const,
      end({ kind: 'htmlBlock' }),
    ])

    if (rest.trim()) {
      reopen(output, closing, Math.min(held, closing.length), splitList)
      openInlineFormats(formats, output)
      stack = closing
      return close.event
    }

    let next = close.event + 1
    while (closing.length > held && endMatches(events[next], closing[closing.length - 1])) {
      closing.pop()
      next += 1
    }
    const reopened = closing.length > held
    reopen(output, closing, Math.min(held, closing.length), splitList)
    if (reopened) {
      openInlineFormats(formats, output)
      if (events[next]?.type === 'softBreak' || events[next]?.type === 'hardBreak') next += 1
    }
    stack = closing
    return next
  }

  while (index < events.length) {
    const event = events[index]
    if (event.type === 'text' && protectedDepth === 0) {
      const opening = event.value.indexOf('%%', offset)
      if (opening === -1) {
        appendUnchangedText(output, event.value.slice(offset))
        index += 1
        offset = 0
      } else {
        if (opening > offset) output.push(text(event.value.slice(offset, opening)))
        const inside = { event: index, offset: opening + 2 }
        const close = findClosing(events, inside)
        if (close === undefined) {
          output.push(text(event.value.slice(opening)), ...events.slice(index + 1))
          return output
        }
        index = replace(inside, close)
        offset = index === close.event ? close.offset + 2 : 0
      }
      continue
    }
    if (event.type === 'start' || event.type === 'end') {
      const entering = event.type === 'start'
      if (immune.has(event.tag.kind)) protectedDepth = Math.max(0, protectedDepth + (entering ? 1 : -1))
      else if (protectedDepth === 0 && block.has(event.tag.kind)) {
        if (entering) stack.push(event.tag)
        else stack.pop()
      }
    }
    output.push(event)
    index += 1
  }
  return output
}
