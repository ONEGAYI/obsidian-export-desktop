
import { isCollection, isMap, isPair, isScalar, isSeq, LineCounter, parseDocument } from 'yaml'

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

/** Decode only YAML mappings, retaining typed keys alongside typed values.
 * Map token locations back to the CLI's YAML diagnostic contract rather
 * than forwarding yaml's package-specific multi-line source snippet. */
export function readFrontmatter(raw: string): ReadonlyMap<unknown, unknown> {
  const lines = new LineCounter()
  const document = parseDocument(raw, { lineCounter: lines, prettyErrors: false })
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
  if (!isMap(document.contents)) {
    const node = document.contents
    let kind = 'unit'
    if (isSeq(node)) kind = 'sequence'
    else if (isScalar(node) && node.value !== null) {
      const value = node.value
      kind = typeof value === 'string' ? 'string ' + JSON.stringify(value)
        : typeof value === 'number' ? (Number.isInteger(value) ? 'integer \x60' : 'floating point \x60') + value + '\x60'
          : typeof value === 'boolean' ? 'boolean \x60' + value + '\x60' : typeof value
    }
    throw new FrontmatterSyntaxError({
      problem: 'invalid type: ' + kind + ', expected a YAML mapping',
      at: mark(node?.range?.[0] ?? 0),
    })
  }
  return document.toJS({ mapAsMap: true }) as ReadonlyMap<unknown, unknown>
}
