
import type { Event, Tag } from './events.ts'

const inlineMarker: Partial<Record<Tag['kind'], string>> = { emphasis: '*', strong: '**', strike: '~~' }
const firstSpecial = '#\\_*<>\x60|[]'

function linkDestination(url: string, title = ''): string {
  let parentheses = 0
  for (const char of url) {
    if (char === '(') parentheses += 1
    else if (char === ')') parentheses -= 1
    else if (char === ' ') {
      parentheses += 1
      break
    }
    if (parentheses > 3) break
  }
  const encoded = parentheses !== 0 ? '<' + url + '>' : url
  return encoded + (title ? ' "' + title.replace(/["\\]/g, '\\$&') + '"' : '')
}

function codeSpan(value: string): string {
  if (/^ *$/.test(value)) return '\x60' + value + '\x60'
  const longest = Math.max(0, ...Array.from(value.matchAll(/\x60+/g), run => run[0].length))
  const fence = '\x60'.repeat(longest + 1)
  const pad = value.startsWith('\x60') || value.endsWith('\x60') ||
    (value.startsWith(' ') && value.endsWith(' ')) ? ' ' : ''
  return fence + pad + value + pad + fence
}

/** Render the product's canonical Markdown (see the Rust golden corpus).
 * A queued separator is written only once another event needs it. Keeping
 * container padding independent of the queue lets an embed splice a sequence
 * of block events into the middle of a host paragraph without dropping
 * the quote, list, or footnote context. */
export function renderMarkdown(events: readonly Event[]): string {
  let output = ''
  let separators = 0
  const padding: string[] = []
  const ordinals: (number | undefined)[] = []
  let paragraphStart = false
  let afterCodeLine = false
  let code: 'indent' | 'fence' | undefined
  let heading = false
  let table: Tag['alignments'] | undefined
  const cellHeaders: string[] = []
  let cellContent: string | undefined
  const resets: { label: string; destination: string }[] = []
  const linkParts: (string | undefined)[] = []

  function newline() { output += '\n' + padding.join('') }
  function schedule(count: number) { separators = Math.max(separators, count) }
  function takeSeparator() {
    const hasSeparator = separators !== 0
    while (separators > 0) {
      separators -= 1
      newline()
    }
    return hasSeparator
  }
  function paddedText(value: string) { output += value.split('\n').join('\n' + padding.join('')) }

  function open(tag: Tag) {
    if (tag.kind === 'list') {
      ordinals.push(tag.ordinal)
      if (ordinals.length > 1) schedule(1)
    }
    const separated = takeSeparator()
    const marker = inlineMarker[tag.kind]
    if (marker) { output += marker; return }
    switch (tag.kind) {
      case 'paragraph': paragraphStart = true; break
      case 'heading': heading = true; output += '#'.repeat(tag.depth ?? 1) + ' '; break
      case 'quote':
        separators = 1
        if (!separated) newline()
        output += tag.alert ? ' > [!' + tag.alert + ']' : ' > '
        padding.push(' > ')
        break
      case 'item': {
        paragraphStart = true
        if (ordinals.length === 0) break
        const ordinal = ordinals.at(-1)
        const marker = ordinal === undefined ? '* ' : ordinal + '. '
        padding.push(' '.repeat(marker.length))
        output += marker
        break
      }
      case 'codeBlock':
        if (tag.info === undefined) {
          code = 'indent'
          padding.push('    ')
          if (separated) output += '    '
          else newline()
        } else {
          code = 'fence'
          if (!separated) newline()
          output += '\x60\x60\x60\x60' + tag.info
          newline()
        }
        break
      case 'table': table = tag.alignments ?? []; break
      case 'cell': cellContent = ''; output += '|'; break
      case 'footnote': padding.push('    '); output += '[^' + tag.id + ']: '; break
      case 'link':
      case 'image': {
        const kind = tag.linkKind ?? 'inline'
        linkParts.push(kind === 'shortcut' || kind === 'collapsed' ? '' : undefined)
        output += tag.kind === 'image' ? '![' : kind === 'angle' ? '<' : '['
        break
      }
      default: break
    }
  }

  function close(tag: Tag, codeNeedsNewline: boolean) {
    const marker = inlineMarker[tag.kind]
    if (marker) { output += marker; return }
    switch (tag.kind) {
      case 'heading': heading = false; schedule(2); break
      case 'paragraph': schedule(2); break
      case 'quote': padding.pop(); schedule(2); break
      case 'item': padding.pop(); schedule(1); break
      case 'list': ordinals.pop(); if (!ordinals.length) schedule(2); break
      case 'footnote': padding.pop(); break
      case 'codeBlock':
        if (codeNeedsNewline) newline()
        if (code === 'indent') padding.pop()
        else if (code === 'fence') output += '\x60\x60\x60\x60'
        code = undefined
        schedule(2)
        break
      case 'htmlBlock': schedule(1); break
      case 'cell':
        cellHeaders.push(cellContent ?? '')
        cellContent = undefined
        break
      case 'tableHead':
      case 'tableRow':
        output += '|'
        schedule(1)
        if (tag.kind === 'tableHead') {
          newline()
          for (const [index, align] of (table ?? []).entries()) {
            const width = Math.max(Array.from(cellHeaders[index] ?? '').length,
              align === 'center' ? 3 : align ? 2 : 1)
            const left = align === 'left' || align === 'center'
            const right = align === 'right' || align === 'center'
            output += '|' + (left ? ':' : '') + '-'.repeat(width - Number(left) - Number(right)) + (right ? ':' : '')
          }
          output += '|'
        }
        cellHeaders.length = 0
        break
      case 'table':
        table = undefined
        cellHeaders.length = 0
        schedule(2)
        break
      case 'link':
      case 'image': {
        const part = linkParts.pop()
        if (tag.linkKind === 'angle') output += '>'
        else {
          const destination = linkDestination(tag.url ?? '', tag.title)
          if (tag.linkKind === 'reference') {
            output += '][' + tag.id + ']'
            resets.push({ label: tag.id ?? '', destination })
          } else if (tag.linkKind === 'collapsed' || tag.linkKind === 'shortcut') {
            output += tag.linkKind === 'collapsed' ? '][]' : ']'
            resets.push({ label: part ?? '', destination })
          } else output += '](' + destination + ')'
        }
        break
      }
      default: break
    }
  }

  function recordLabel(value: string) {
    if (cellContent !== undefined) cellContent += value
    const i = linkParts.length - 1
    if (i >= 0 && linkParts[i] !== undefined) linkParts[i] += value
  }

  for (const [index, event] of events.entries()) {
    const lineStarts = paragraphStart
    const codeNeedsNewline = afterCodeLine
    paragraphStart = false
    afterCodeLine = false
    switch (event.type) {
      case 'start': open(event.tag); break
      case 'end': close(event.tag, codeNeedsNewline); break
      case 'text': {
        recordLabel(event.value)
        takeSeparator()
        let value = event.value
        if (lineStarts && (value.startsWith('\t') || value.startsWith(' '))) {
          output += value[0] === '\t' ? '&#9;' : '&#32;'
          value = value.slice(1)
        }
        if (!code && value) {
          const next = events[index + 1]
          const nextIsLink = next?.type === 'footnoteRef' || next?.type === 'start' &&
            ['link', 'image', 'footnote'].includes(next.tag.kind)
          let escaped = ''
          for (let i = 0; i < value.length; i += 1) {
            const char = value[i]
            if ((i === 0 && firstSpecial.includes(char)) ||
                (i === value.length - 1 && ((nextIsLink && char === '!') || (heading && char === '#'))) ||
                (table && char === '|')) escaped += '\\'
            escaped += char
          }
          value = escaped
        }
        paddedText(value)
        afterCodeLine = !value.endsWith('\n')
        break
      }
      case 'html': paddedText(event.value); break
      case 'inlineHtml': takeSeparator(); paddedText(event.value); break
      case 'code':
        recordLabel('\x60' + event.value + '\x60')
        output += codeSpan(cellContent !== undefined ? event.value.replace(/\|/g, '\\|') : event.value)
        break
      case 'math': output += '$' + event.value + '$'; break
      case 'displayMath': output += '$$' + event.value + '$$'; break
      case 'hardBreak': output += '  '; newline(); break
      case 'softBreak': newline(); break
      case 'rule': takeSeparator(); output += '---'; schedule(2); break
      case 'footnoteRef': output += '[^' + event.value + ']'; break
      case 'task': output += event.checked ? '[x] ' : '[ ] '; break
      case 'wiki':
        takeSeparator()
        output += (event.embed ? '![[' : '[[') + event.text + ']]'
        break
    }
  }

  if (resets.length) {
    output += '\n'
    const written = new Set<string>()
    for (const reset of resets) {
      const line = '[' + reset.label + ']: ' + reset.destination
      if (!written.has(line)) {
        output += '\n' + line
        written.add(line)
      }
    }
  }
  return output + '\n'
}
