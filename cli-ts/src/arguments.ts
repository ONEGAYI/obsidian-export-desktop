import type { CheckOptions, DiagramRenderer, ExportOptions, ToolName } from './contracts.ts'
import { usage } from './usage.ts'

export type Progress = 'none' | 'json'
export interface UpdateOptions {
  asset: 'cli' | 'desktop'
  download: boolean
  output?: string
  proxy?: string
}

export type Invocation =
  | { kind: 'print'; code: 0 | 2; text: string }
  | { kind: 'export'; options: ExportOptions; progress: Progress; warning?: string }
  | { kind: 'check'; options: CheckOptions; progress: Progress }
  | { kind: 'update'; options: UpdateOptions; progress: Progress }

const quote = (text: string) => String.fromCharCode(96) + text + String.fromCharCode(96)
const versionFlags = ['-v', '--version']
const renderers = ['dot', 'mermaid', 'wavedrom', 'tikz', 'excalidraw'] as const
const tools = ['dot', 'mmdc', 'wavedrom', 'latex', 'dvisvgm', 'excalidraw-export'] as const
type Rule = 'flag' | 'value' | 'list' | readonly string[] | ((raw: string) => string)
type Rules = Readonly<Record<string, Rule>>
type Kind = keyof typeof usage

const common = { help: 'flag', version: 'flag', progress: ['none', 'json'] } as const
const walk = { 'start-at': 'value', 'ignore-file': 'value', hidden: 'flag', 'no-git': 'flag' } as const
const rules: Record<Kind, Rules> = {
  export: {
    ...common, ...walk, frontmatter: ['always', 'never', 'auto'],
    'only-tags': 'list', 'skip-tags': 'list', 'no-recursive-embeds': 'flag',
    'preserve-mtime': 'flag', 'missing-section': ['embed-full', 'skip', 'fail'],
    comments: ['keep', 'convert', 'strip'], 'fail-fast': 'flag', 'hard-linebreaks': 'flag',
    'render-diagrams': 'value', 'diagram-format': ['svg', 'png'], 'diagram-bin': 'list',
  },
  check: { ...common, ...walk },
  update: {
    ...common, download: 'flag', output: 'value', asset: ['cli', 'desktop'],
    proxy: normalizeProxy,
  },
}

const PROXY_ERROR = 'expected host:port or http://host:port (HTTP proxy, port 1-65535)'

export function normalizeProxy(input: string): string {
  const trimmed = input.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
  const value = trimmed.startsWith('http://') ? trimmed.slice(7) : trimmed
  const match = /^([a-z\d.-]+):(\+?\d+)$/i.exec(value)
  if (!match || /^\d+$/.test(match[1]) || Number(match[2]) < 1 || Number(match[2]) > 65535) {
    throw new Error(PROXY_ERROR)
  }
  return 'http://' + value
}

function usageText(kind: Kind, updates: boolean): string {
  const preamble = kind === 'check' ? 'obsidian-export check [OPTIONS] SOURCE'
    : kind === 'update' ? 'obsidian-export update [OPTIONS]'
      : 'obsidian-export [OPTIONS] SOURCE DESTINATION\n       obsidian-export check [OPTIONS] SOURCE'
        + (updates ? '\n       obsidian-export update [OPTIONS]' : '')
  return 'Usage: ' + preamble + '\n\n' + usage[kind]
}

function parseFlags(argv: readonly string[], kind: Kind) {
  const fields = new Map<string, string | boolean | string[]>()
  const free: string[] = []
  const arity = kind === 'export' ? 2 : kind === 'check' ? 1 : 0
  function accept(name: string, flag: string, value: string | undefined, consume: () => string | undefined) {
    const rule: Rule | undefined = Object.hasOwn(rules[kind], name) ? rules[kind][name] : undefined
    if (!rule) throw new Error('unrecognized option ' + quote(flag))
    if (rule === 'flag') {
      if (value !== undefined) throw new Error('option ' + quote(flag) + ' does not accept an argument')
      fields.set(name, true)
      return
    }
    const input = value ?? consume()
    if (input === undefined) throw new Error('missing argument to option ' + quote(flag))
    if (rule === 'list') {
      const existing = fields.get(name)
      if (Array.isArray(existing)) existing.push(input)
      else fields.set(name, [input])
    } else if (rule === 'value') {
      fields.set(name, input)
    } else {
      try {
        if (typeof rule === 'function') fields.set(name, rule(input))
        else if (rule.includes(input)) fields.set(name, input)
        else throw new Error('must be one of: ' + rule.join(', '))
      } catch (error) {
        throw new Error('invalid argument to option ' + quote(flag) + ': ' + (error as Error).message)
      }
    }
  }
  let stopped = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!stopped && arg === '--') {
      stopped = true
    } else if (!stopped && arg.startsWith('--')) {
      const equal = arg.indexOf('=')
      const flag = equal < 0 ? arg : arg.slice(0, equal)
      accept(flag.slice(2), flag, equal < 0 ? undefined : arg.slice(equal + 1), () => argv[++i])
    } else if (!stopped && arg !== '-' && arg.startsWith('-')) {
      for (const letter of arg.slice(1)) {
        accept(letter === 'h' ? 'help' : letter === 'v' ? 'version' : letter, '-' + letter, undefined,
          () => argv[++i])
      }
    } else {
      if (free.length >= arity) throw new Error('unexpected free argument ' + quote(arg))
      free.push(arg)
    }
  }
  if (free.length !== arity && !fields.has('help') && !fields.has('version')) {
    throw new Error('missing required free argument')
  }
  return {
    free,
    str: (name: string) => {
      const value = fields.get(name)
      return typeof value === 'string' ? value : undefined
    },
    flag: (name: string) => fields.get(name) === true,
    list: (name: string) => {
      const value = fields.get(name)
      return Array.isArray(value) ? value : []
    },
  }
}

/** The legacy keyword is recognized only in first position, never a positional alias. */
export function invocationKind(argv: readonly string[], updates: boolean): Kind {
  return argv[0] === 'check' ? 'check' : argv[0] === 'update' && updates ? 'update' : 'export'
}

export function parseCommand(argv: readonly string[], mode: { version: string; updates: boolean }): Invocation {
  const version = { kind: 'print', code: 0, text: 'obsidian-export ' + mode.version } as const
  const bad = (error: unknown, suffix = ''): Invocation => ({
    kind: 'print', code: 2, text: 'Error: ' + (error as Error).message + suffix,
  })
  const kind = invocationKind(argv, mode.updates)
  const args = kind === 'export' ? argv : argv.slice(1)
  if (versionFlags.includes(args[0])) return version
  let values
  try { values = parseFlags(args, kind) }
  catch (error) { return bad(error, '\n\n' + usage[kind]) }

  const { free, str, flag, list } = values
  if (flag('help')) return { kind: 'print', code: 0, text: usageText(kind, mode.updates) }
  if (flag('version')) return version
  const progress = str('progress') === 'json' ? 'json' : 'none'
  if (kind === 'update') {
    return { kind, progress, options: {
      asset: str('asset') === 'desktop' ? 'desktop' : 'cli',
      download: flag('download'), output: str('output'), proxy: str('proxy'),
    } }
  }
  const commonOptions = {
    source: free[0], startAt: str('start-at'), ignoreFile: str('ignore-file') ?? '.export-ignore',
    hidden: flag('hidden'), noGit: flag('no-git'),
  }
  if (kind === 'check') return { kind, progress, options: commonOptions }

  const selected: DiagramRenderer[] = []
  const bins = new Map<ToolName, string>()
  try {
    const csv = str('render-diagrams')
    if (csv !== undefined) {
      for (const raw of csv.split(',')) {
        const name = raw.trim()
        if (!name) continue
        const renderer = renderers.find(value => value === name)
        if (!renderer) throw new Error("unknown diagram renderer '" + name + "' (must be one of: "
          + renderers.join(', ') + ')')
        if (!selected.includes(renderer)) selected.push(renderer)
      }
      if (!selected.length) throw new Error('--render-diagrams requires at least one of: ' + renderers.join(', '))
    }
    for (const entry of list('diagram-bin')) {
      const i = entry.indexOf('=')
      if (i < 0) throw new Error("--diagram-bin expects TOOL=PATH, got '" + entry + "'")
      const name = entry.slice(0, i).trim()
      const tool = tools.find(value => value === name)
      if (!tool) throw new Error("unknown diagram tool '" + name + "' (must be one of: "
        + tools.join(', ') + ')')
      bins.set(tool, entry.slice(i + 1).trim())
    }
  } catch (error) { return bad(error) }

  const diagramFormat = str('diagram-format') === 'png' ? 'png' : 'svg'
  const warning = !selected.length && (bins.size || diagramFormat !== 'svg')
    ? 'Warning: --diagram-format and --diagram-bin have no effect without --render-diagrams' : undefined
  return { kind, progress, warning, options: {
    ...commonOptions, destination: free[1],
    frontmatter: (str('frontmatter') ?? 'auto') as ExportOptions['frontmatter'],
    skipTags: list('skip-tags'), onlyTags: list('only-tags'),
    noRecursiveEmbeds: flag('no-recursive-embeds'), preserveMtime: flag('preserve-mtime'),
    missingSection: (str('missing-section') ?? 'skip') as ExportOptions['missingSection'],
    comments: (str('comments') ?? 'keep') as ExportOptions['comments'],
    failFast: flag('fail-fast'), hardLinebreaks: flag('hard-linebreaks'),
    renderers: selected, diagramFormat, diagramBins: bins,
  } }
}
