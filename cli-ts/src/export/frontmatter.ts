
import {
  Document, isAlias, isCollection, isMap, isNode, isPair, isScalar, isSeq,
  LineCounter, Pair, parseDocument, Scalar, YAMLMap, YAMLSeq, type Alias, type Node,
} from 'yaml'

type Mark = { line: number; column: number }
type SyntaxErrorDetail = { problem: string; at: Mark; context?: { description: string; at: Mark } }
const position = (mark: Mark) => 'line ' + mark.line + ' column ' + mark.column
const debugMark = (mark: Mark) => 'Mark { line: ' + mark.line + ', column: ' + mark.column + ' }'

class FrontmatterSyntaxError extends Error {
  readonly detail: SyntaxErrorDetail
  constructor(detail: SyntaxErrorDetail) {
    const context = detail.context
    super(detail.problem + ' at ' + position(detail.at) + (context ? ', ' + context.description + ' at ' + position(context.at) : ''))
    this.detail = detail
  }

  debug(): string {
    const { problem, at, context } = this.detail
    if (!context) return 'Error(' + JSON.stringify(problem) + ', line: ' + at.line + ', column: ' + at.column + ')'
    return 'Error { kind: PARSER, problem: ' + JSON.stringify(problem)
      + ', problem_mark: ' + debugMark(at)
      + ', context: ' + JSON.stringify(context.description)
      + ', context_mark: ' + debugMark(context.at) + ' }'
  }
}

export class FrontmatterDecodeError extends Error {
  readonly path: string
  readonly reason: unknown
  constructor(path: string, reason: unknown) {
    super("Failed to decode YAML frontmatter in '" + path + "': " + (reason instanceof Error ? reason.message : String(reason)), { cause: reason })
    this.path = path
    this.reason = reason
  }

  debug(): string {
    const original = this.reason
    const detail = original instanceof FrontmatterSyntaxError ? original.debug()
      : 'Error(' + JSON.stringify(original instanceof Error ? original.message : String(original)) + ')'
    return 'FrontMatterDecodeError { path: ' + JSON.stringify(this.path) + ', source: ' + detail + ' }'
  }
}

function findFlowStart(root: unknown, at: number, sequence: boolean): number | undefined {
  let nearest: number | undefined
  function visit(node: unknown) {
    if (isPair(node)) { visit(node.key); visit(node.value); return }
    if (!isCollection(node)) return
    const range = node.range
    if ((sequence ? isSeq(node) : isMap(node)) && node.flow && range &&
        range[0] < at && at <= range[2] && (nearest === undefined || nearest < range[0])) {
      nearest = range[0]
    }
    for (const item of node.items) visit(item)
  }
  visit(root)
  return nearest
}

type ScalarValue = bigint | boolean | number | string | null
const coreTag = 'tag:yaml.org,2002:'
const decimalWithLeadingZero = /^[+-]?0[0-9]+$/
const integerPattern = /^[+-]?(?:[0-9]+|0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+)$/
const floatPattern = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/
const localTag = (tag?: string) => tag?.startsWith('!') ? tag : undefined

function integer(value: string): bigint | undefined {
  if (decimalWithLeadingZero.test(value) || !integerPattern.test(value)) return undefined
  const magnitude = BigInt(value.replace(/^[+-]/, ''))
  const result = value.startsWith('-') ? -magnitude : magnitude
  // yaml_serde tries u128/i128 before falling back to the float resolver.
  return result >= -(1n << 127n) && result < (1n << 128n) ? result : undefined
}

function float(value: string): number | undefined {
  if (/^[+]?\.(?:inf|Inf|INF)$/.test(value)) return Infinity
  if (/^-\.(?:inf|Inf|INF)$/.test(value)) return -Infinity
  if (/^\.(?:nan|NaN|NAN)$/.test(value)) return NaN
  if (!floatPattern.test(value)) return undefined
  const result = Number(value)
  return Number.isFinite(result) ? result : undefined
}

function boolean(value: string): boolean | undefined {
  if (/^(?:true|True|TRUE)$/.test(value)) return true
  if (/^(?:false|False|FALSE)$/.test(value)) return false
  return undefined
}

const nullValue = (value: string) => /^(?:~|null|Null|NULL)$/.test(value)

/** Resolve scalar text before building JS values. The Rust oracle accepts
 * signed/binary integers, keeps zero-padded decimal text as strings, and
 * distinguishes a real number from an integer with the same magnitude. */
function implicitScalar(value: string): ScalarValue {
  if (value.trim() !== value) return value
  if (!value || nullValue(value)) return null
  if (decimalWithLeadingZero.test(value)) return value
  return boolean(value) ?? integer(value) ?? float(value) ?? value
}

function scalarValue(node: Scalar): ScalarValue | undefined {
  const value = node.source ?? String(node.value ?? '')
  if ((!node.tag || localTag(node.tag)) && node.type === Scalar.PLAIN) return implicitScalar(value)
  const unpadded = value.trim() === value
  switch (node.tag) {
    case coreTag + 'int': return unpadded ? integer(value) : undefined
    case coreTag + 'float': return unpadded ? float(value) : undefined
    case coreTag + 'bool': return unpadded ? boolean(value) : undefined
    case coreTag + 'null': return unpadded && nullValue(value) ? null : undefined
    default: return value
  }
}

// Compare decoded values, not their YAML spelling. Maps are unordered
// as values, but sequences and scalar types are significant.
function equalValues(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (isScalar(a) && isScalar(b)) {
    return a.tag === b.tag && (a.value === b.value || Number.isNaN(a.value) && Number.isNaN(b.value))
  }
  if (isSeq(a) && isSeq(b)) {
    return a.tag === b.tag && a.items.length === b.items.length
      && a.items.every((item, index) => equalValues(item, b.items[index]))
  }
  return isMap(a) && isMap(b) && a.tag === b.tag && a.items.length === b.items.length
    && a.items.every(pair => b.items.some(other =>
      equalValues(pair.key, other.key) && equalValues(pair.value, other.value)))
}

function floatText(value: number): string {
  if (Number.isNaN(value)) return '.nan'
  if (!Number.isFinite(value)) return value < 0 ? '-.inf' : '.inf'
  if (Object.is(value, -0)) return '-0.0'
  // Use the same decimal/scientific cutoffs as the Rust YAML serializer.
  const magnitude = Math.abs(value)
  if (magnitude !== 0 && (magnitude < 1e-5 || magnitude >= 1e16)) {
    return value.toExponential().replace('e+', 'e')
  }
  return Number.isInteger(value) ? String(value) + '.0' : String(value)
}

export interface Frontmatter {
  readonly empty: boolean
  /** null represents a present property of a non-filterable type. */
  readonly tags: readonly string[] | null
  yaml(): string
}

function stringValue(node: unknown): string | undefined {
  return isScalar(node) && !node.tag && typeof node.value === 'string' ? node.value : undefined
}

function tagsOf(map: YAMLMap): readonly string[] | null {
  const pair = map.items.find(pair => stringValue(pair.key) === 'tags')
  if (!pair) return []
  const value = pair.value
  const text = stringValue(value)
  if (text !== undefined) return text.split(',').map(tag => tag.trim()).filter(Boolean)
  return isSeq(value) && !value.tag ? value.items.flatMap(item => stringValue(item) ?? []) : null
}

/** Decode only YAML mappings, retaining typed keys alongside typed values.
 * Map token locations back to the CLI's YAML diagnostic contract rather
 * than forwarding yaml's package-specific multi-line source snippet. */
export function readFrontmatter(raw: string): Frontmatter {
  const lines = new LineCounter()
  const document = parseDocument(raw, {
    schema: 'failsafe', resolveKnownTags: false, uniqueKeys: false,
    lineCounter: lines, prettyErrors: false,
  })
  const problem = document.errors[0]
  function mark(offset: number): Mark {
    const { line, col } = lines.linePos(offset)
    const lineStart = offset - col + 1
    return { line, column: Array.from(raw.slice(lineStart, offset)).length + 1 }
  }
  if (problem) {
    const offset = problem.pos[0]
    const at = mark(offset)
    // An incomplete flow collection is reported at the token where a
    // closing delimiter (or a comma) was required. The collection's own
    // opening token gives the second, useful position in the diagnostic.
    if (problem.code === 'BAD_INDENT' && /^Flow (sequence|map) in block collection\b/.test(problem.message)) {
      const sequence = problem.message.startsWith('Flow sequence')
      const flow = findFlowStart(document.contents, offset, sequence)
      if (flow !== undefined) {
        throw new FrontmatterSyntaxError({
          problem: "did not find expected ',' or '" + (sequence ? ']' : '}') + "'",
          at,
          context: { description: 'while parsing a flow ' + (sequence ? 'sequence' : 'mapping'), at: mark(flow) },
        })
      }
    }
    throw new FrontmatterSyntaxError({ problem: problem.message, at })
  }
  const node = document.contents
  // Rust accepts an empty document or an implicit empty scalar as an
  // empty mapping, but not an explicit null or a quoted empty string.
  if (!node || isScalar(node) && node.type === Scalar.PLAIN && node.source === '') {
    return { empty: true, tags: [], yaml: () => '{}\n' }
  }
  if (!isMap(node)) {
    let kind = 'unit'
    if (isSeq(node)) kind = 'sequence'
    else if (isScalar(node)) {
      const value = scalarValue(node)
      if (value !== null && value !== undefined) {
        kind = typeof value === 'string' ? 'string ' + JSON.stringify(value)
          : (typeof value === 'bigint' ? 'integer' : typeof value === 'number' ? 'floating point' : 'boolean') + ' \x60' + value + '\x60'
      }
    }
    throw new FrontmatterSyntaxError({
      problem: 'invalid type: ' + kind + ', expected a YAML mapping',
      at: mark(node?.range?.[0] ?? 0),
    })
  }
  // Build a value-oriented document like the Rust mapping: no comments,
  // anchors, or flow layout, but local tags and exact scalar types survive.
  const output = new Document<YAMLMap>(undefined, {
    customTags: tags => tags.map(tag => {
      if (typeof tag === 'string' || tag.collection || tag.format) return tag
      if (tag.tag === coreTag + 'int') return { ...tag, identify: value => typeof value === 'bigint' }
      if (tag.tag === coreTag + 'float') return {
        ...tag, identify: value => typeof value === 'number', stringify: node => floatText(Number(node.value)),
      }
      return tag
    }),
  })
  const expanding = new Set<Alias>()
  let checkedAliases = false
  function copyNode(node: unknown): Node {
    if (isAlias(node)) {
      if (!checkedAliases) {
        // Retain yaml's existing bound on total alias expansion.
        document.toJS({ mapAsMap: true })
        checkedAliases = true
      }
      const target = node.resolve(document)
      if (expanding.has(node)) throw new Error('recursive YAML alias')
      if (!target) throw new Error('unresolved YAML alias: ' + node.source)
      expanding.add(node)
      const copy = copyNode(target)
      expanding.delete(node)
      return copy
    }

    let copy: Scalar | YAMLMap | YAMLSeq
    if (isMap(node)) {
      const map = new YAMLMap(output.schema)
      for (const pair of node.items) {
        const key = copyNode(pair.key)
        if (map.items.some(entry => equalValues(entry.key, key))) {
          throw new FrontmatterSyntaxError({
            problem: 'Map keys must be unique',
            at: mark((isNode(pair.key) ? pair.key.range?.[0] : node.range?.[0]) ?? 0),
          })
        }
        map.items.push(new Pair(key, copyNode(pair.value)))
      }
      copy = map
    } else if (isSeq(node)) {
      copy = new YAMLSeq(output.schema)
      copy.items = node.items.map(copyNode)
    } else if (isScalar(node)) {
      const value = scalarValue(node)
      if (value === undefined) {
        throw new FrontmatterSyntaxError({
          problem: 'invalid value for ' + node.tag + ': ' + JSON.stringify(node.source),
          at: mark(node.range?.[0] ?? 0),
        })
      }
      if (typeof value === 'bigint' && (value < -(1n << 63n) || value >= 1n << 64n)) {
        throw new FrontmatterSyntaxError({
          problem: 'integer out of range: ' + value,
          at: mark(node.range?.[0] ?? 0),
        })
      }
      copy = new Scalar(value)
      if (typeof value === 'string' && typeof implicitScalar(value) !== 'string') copy.type = Scalar.QUOTE_SINGLE
    } else {
      return new Scalar(null)
    }
    copy.tag = localTag(node.tag)
    return copy
  }

  const contents = copyNode(node) as YAMLMap
  contents.tag = undefined // The root is deserialized as a mapping, not as a tagged value.
  output.contents = contents
  return {
    empty: contents.items.length === 0,
    tags: tagsOf(contents),
    yaml: () => output.toString({ indentSeq: false, lineWidth: 0, singleQuote: true }),
  }
}
