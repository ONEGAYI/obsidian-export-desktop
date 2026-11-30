export type TagKind = 'paragraph' | 'heading' | 'quote' | 'list' | 'item' | 'emphasis' |
  'strong' | 'strike' | 'link' | 'image' | 'codeBlock' | 'htmlBlock' | 'table' | 'tableHead' |
  'tableRow' | 'cell' | 'footnote'

export interface Tag {
  kind: TagKind
  depth?: number
  alert?: 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION'
  ordinal?: number
  info?: string
  alignments?: readonly ('left' | 'right' | 'center' | null)[]
  url?: string
  title?: string
  label?: string
  id?: string
  linkKind?: 'angle' | 'collapsed' | 'shortcut' | 'reference' | 'inline'
}

export type Event =
  | { type: 'start' | 'end'; tag: Tag }
  | { type: 'text' | 'code' | 'html' | 'inlineHtml' | 'math' | 'displayMath' | 'footnoteRef'; value: string }
  | { type: 'softBreak' | 'hardBreak' | 'rule' }
  | { type: 'task'; checked: boolean }
  | { type: 'wiki'; text: string; embed: boolean; offset: number }

export const start = (tag: Tag): Event => ({ type: 'start', tag })
export const end = (tag: Tag): Event => ({ type: 'end', tag })
export const text = (value: string): Event => ({ type: 'text', value })
export const wrap = (tag: Tag, events: readonly Event[]): Event[] => [start(tag), ...events, end(tag)]
