
import { end, start, text, wrap, type Event, type Tag } from './events.ts'

const sectionContainers = new Set<Tag['kind']>(['quote', 'list', 'item', 'footnote'])
const inline = new Set<Tag['kind']>(['emphasis', 'strong', 'strike', 'link', 'image'])
const trailingMarker = / \^([A-Za-z0-9-]+)$/
const standaloneMarker = /^\^([A-Za-z0-9-]+)$/
export const normalizeHeading = (value: string) => value.normalize('NFC').toLowerCase()
export const normalizeSectionHeading = (value: string) => normalizeHeading(value.trim())

/** Cut raw note events before expanding child references, including the
 * heading itself. A heading nested inside a child embed does not participate
 * in this match or truncate the selected section later. */
export function selectSection(events: readonly Event[], query: string, headingText: (events: readonly Event[]) => string): Event[] | undefined {
  const wanted = normalizeSectionHeading(query)
  const containers: Tag[] = []
  let heading = -1
  let level = 0
  let cutoff = 0
  let selected: Event[] | undefined
  for (const [index, event] of events.entries()) {
    if (event.type === 'start' && event.tag.kind === 'heading') {
      heading = index
      level = event.tag.depth ?? 1
      if (selected && level <= cutoff) {
        return [...selected, ...containers.slice().reverse().map(end)]
      }
    }
    if (selected) selected.push(event)
    if (event.type === 'start' && sectionContainers.has(event.tag.kind)) containers.push(event.tag)
    else if (event.type === 'end' && sectionContainers.has(event.tag.kind)) containers.pop()
    else if (event.type === 'end' && event.tag.kind === 'heading' && heading >= 0 && !selected &&
      normalizeSectionHeading(headingText(events.slice(heading + 1, index))) === wanted) {
      cutoff = level
      selected = [...containers.map(start), ...events.slice(heading, index + 1)]
    }
  }
  return selected
}

type Span = { from: number; to: number; tag: Tag }
type Open = Omit<Span, 'to'>
type Marker = { id: string; offset: number; ancestors: readonly Open[] }
interface Blocks {
  top: Span[]
  ends: Map<number, number>
  trailing: Map<string, Marker>
  standalone: Map<string, number>
}

function scan(events: readonly Event[]): Blocks {
  const open: Open[] = []
  const top: Span[] = []
  const ends = new Map<number, number>()
  const trailing = new Map<string, Marker>()
  const standalone = new Map<string, number>()
  for (const [offset, event] of events.entries()) {
    if (event.type === 'start' && !inline.has(event.tag.kind)) {
      open.push({ from: offset, tag: event.tag })
    } else if (event.type === 'end' && !inline.has(event.tag.kind)) {
      const opening = open.pop()
      if (opening) {
        ends.set(opening.from, offset)
        if (open.length === 0) top.push({ ...opening, to: offset })
      }
    } else if (event.type === 'text' && !open.some(layer => layer.tag.kind === 'codeBlock')) {
      const tail = trailingMarker.exec(event.value)
      if (tail) {
        if (!trailing.has(tail[1])) trailing.set(tail[1], { id: tail[1], offset, ancestors: open.slice() })
      } else if (open.length === 1) {
        const marker = standaloneMarker.exec(event.value)
        if (marker && !standalone.has(marker[1])) standalone.set(marker[1], offset)
      }
    }
  }
  return { top, ends, trailing, standalone }
}

function topAt(above: readonly Span[], offset: number): Span | undefined {
  return above.find(span => span.from <= offset && offset <= span.to)
}

function lastMatch<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (test(items[i])) return i
  }
  return -1
}

function topBefore(above: readonly Span[], offset: number | undefined): Span | undefined {
  return offset === undefined ? undefined : above[lastMatch(above, span => span.to < offset)]
}

function markedSpan(blocks: Blocks, id: string): { span: Span; marker?: Marker; wrapIn?: readonly Tag[] } | undefined {
  const marker = blocks.trailing.get(id)
  if (!marker) {
    const span = topBefore(blocks.top, blocks.standalone.get(id))
    return span ? { span } : undefined
  }

  const itemAt = lastMatch(marker.ancestors, container => container.tag.kind === 'item')
  if (itemAt >= 0) {
    const item = marker.ancestors[itemAt]
    const last = blocks.ends.get(item.from)
    if (last === undefined) return undefined
    const parent = marker.ancestors[itemAt - 1]
    const list = parent?.tag.kind === 'list' ? parent.tag : { kind: 'list' as const }
    const prefix = marker.ancestors.slice(0, itemAt)
    const quote = prefix[lastMatch(prefix, container => container.tag.kind === 'quote')]
    return { span: { ...item, to: last }, marker, wrapIn: quote ? [quote.tag, list] : [list] }
  }

  const quote = marker.ancestors[lastMatch(marker.ancestors, container => container.tag.kind === 'quote')]
  if (quote) {
    const last = blocks.ends.get(quote.from)
    return last === undefined ? undefined : { span: { ...quote, to: last }, marker }
  }
  const span = topAt(blocks.top, marker.offset)
  return span ? { span, marker } : undefined
}

export function blockIds(events: readonly Event[]): ReadonlySet<string> {
  const blocks = scan(events)
  const ids = new Set<string>()
  for (const id of [...blocks.trailing.keys(), ...blocks.standalone.keys()]) {
    if (markedSpan(blocks, id)) ids.add(id)
  }
  return ids
}

export function selectBlock(events: readonly Event[], id: string): Event[] | undefined {
  const match = markedSpan(scan(events), id)
  if (!match) return undefined
  const { span, marker, wrapIn } = match
  let selected = events.slice(span.from, span.to + 1).map((event, index) =>
    event.type === 'text' && span.from + index === marker?.offset
      ? text(event.value.replace(trailingMarker, ''))
      : event)
  for (const tag of wrapIn?.slice().reverse() ?? []) selected = wrap(tag, selected)
  return selected
}
