
import type { Literal } from 'mdast'
import type { Code, Construct, Extension, State } from 'micromark-util-types'
import type { Extension as MdastExtension } from 'mdast-util-from-markdown'

interface Wiki extends Literal { type: 'obsidianWiki' }
interface VaultYaml extends Literal { type: 'vaultYaml' }

declare module 'mdast' {
  interface PhrasingContentMap { obsidianWiki: Wiki }
  interface BlockContentMap { vaultYaml: VaultYaml }
  interface RootContentMap { obsidianWiki: Wiki; vaultYaml: VaultYaml }
}
declare module 'micromark-util-types' {
  interface TokenTypeMap {
    obsidianWiki: 'obsidianWiki'
    obsidianLiteral: 'obsidianLiteral'
    vaultYaml: 'vaultYaml'
    vaultYamlClosing: 'vaultYamlClosing'
  }
}

const LF = (code: Code): boolean => code === -3 || code === -4 || code === -5
const blank = (code: Code): boolean => code === 32 || code === -1 || code === -2

/** Match a pair of delimiter runs inside a wiki label. A failed match
 * rolls back, so an unmatched dollar or backtick still belongs to the
 * alias's ordinary text, just as in the Markdown parser. */
function enclosed(marker: number): Construct {
  return {
    tokenize(effects, ok, nok) {
      let opening = 0
      let closing = 0
      function begin(code: Code): State | undefined {
        effects.enter('obsidianLiteral')
        return leading(code)
      }
      function leading(code: Code): State | undefined {
        if (code === marker) {
          opening += 1
          effects.consume(code)
          return leading
        }
        return content(code)
      }
      function content(code: Code): State | undefined {
        if (code === null || LF(code)) return nok(code)
        if (code === marker) {
          closing = 1
          effects.consume(code)
          return tail
        }
        effects.consume(code)
        return content
      }
      function tail(code: Code): State | undefined {
        if (code === marker) {
          closing += 1
          effects.consume(code)
          return tail
        }
        if (closing === opening) {
          effects.exit('obsidianLiteral')
          return ok(code)
        }
        return content(code)
      }
      return begin
    },
  }
}

const codeSpan = enclosed(96)
const mathSpan = enclosed(36)

const wikiEnd: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    function first(code: Code): State | undefined {
      if (code !== 93) return nok(code)
      effects.enter('obsidianLiteral')
      effects.consume(code)
      return afterFirst
    }
    function afterFirst(code: Code): State | undefined {
      if (code === 92) {
        effects.consume(code)
        return second
      }
      return second(code)
    }
    function second(code: Code): State | undefined {
      if (code !== 93) return nok(code)
      effects.consume(code)
      effects.exit('obsidianLiteral')
      return ok
    }
    return first
  },
}

// Let the Markdown parser decide which spans are inline syntax. A
// sequence of brackets in code or HTML shouldn't become a wiki link.
const wiki: Construct = {
  name: 'obsidianWiki',
  tokenize(effects, ok, nok) {
    let nonempty = false
    function opener(code: Code): State | undefined {
      if (code !== 91 && code !== 33 && code !== 92) return nok(code)
      effects.enter('obsidianWiki')
      effects.consume(code)
      return code === 91 ? second : bracket
    }
    function bracket(code: Code): State | undefined {
      if (code !== 91) return nok(code)
      effects.consume(code)
      return second
    }
    function second(code: Code): State | undefined {
      // Pulldown can emit an escaped first opening bracket as a separate
      // event, but an escaped second opening bracket does not start a wiki.
      if (code !== 91) return nok(code)
      effects.consume(code)
      return body
    }
    function body(code: Code): State | undefined {
      if (code === null || LF(code)) return nok(code)
      if (code === 93) return effects.attempt(wikiEnd, finish, nok)(code)
      if (code === 96 || code === 36) {
        return effects.attempt(code === 96 ? codeSpan : mathSpan, literal, ordinary)(code)
      }
      if (code === 92) {
        effects.consume(code)
        return escaped
      }
      return ordinary(code)
    }
    function literal(code: Code): State | undefined {
      nonempty = true
      return body(code)
    }
    function ordinary(code: Code): State | undefined {
      if (code === null) return nok(code)
      effects.consume(code)
      nonempty = true
      return body
    }
    function escaped(code: Code): State | undefined {
      if (code === null || LF(code)) return nok(code)
      if (code === 93) return effects.attempt(wikiEnd, finish, escapedBracket)(code)
      return ordinary(code)
    }
    function escapedBracket(code: Code): State | undefined {
      nonempty = true
      effects.consume(code)
      return afterEscapedBracket
    }
    function afterEscapedBracket(code: Code): State | undefined {
      // Pulldown emits an isolated ']' when the next inline construct
      // interrupts the text run. Without the paired close above, that
      // event ends the wiki candidate, even for unmatched emphasis runs.
      if (code === 42 || code === 95 || code === 96 || code === 36 || code === 91) return nok(code)
      if (code === 33) {
        effects.consume(code)
        return next => next === 91 ? nok(next) : body(next)
      }
      if (code === 60) {
        effects.consume(code)
        return next => next === 92 ? body(next) : nok(next)
      }
      if (code === 126) {
        effects.consume(code)
        return secondTilde
      }
      return body(code)
    }
    function secondTilde(code: Code): State | undefined {
      if (code !== 126) return nok(code)
      effects.consume(code)
      return thirdTilde
    }
    function thirdTilde(code: Code): State | undefined {
      // Runs longer than two are plain text, not strikethrough tokens.
      return code === 126 ? body(code) : nok(code)
    }
    function finish(code: Code): State | undefined {
      if (!nonempty) return nok(code)
      effects.exit('obsidianWiki')
      return ok(code)
    }
    return opener
  },
}

const yamlClose: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const { now } = this
    let delimiter = 0
    let matched = 0
    function begin(code: Code): State | undefined {
      if (code !== 45 && code !== 46) return nok(code)
      // Pulldown checks the original line, not the flow stream after
      // micromark has consumed blockquote and other container prefixes.
      if (now().column !== 1) return nok(code)
      delimiter = code
      effects.enter('vaultYamlClosing')
      return sequence(code)
    }
    function sequence(code: Code): State | undefined {
      if (matched === 3) return spaces(code)
      if (code !== delimiter) return nok(code)
      matched += 1
      effects.consume(code)
      return sequence
    }
    function spaces(code: Code): State | undefined {
      if (code === null || LF(code)) {
        effects.exit('vaultYamlClosing')
        return ok(code)
      }
      if (!blank(code)) return nok(code)
      effects.consume(code)
      return spaces
    }
    return begin
  },
}

/** The Rust grammar accepts a nonempty YAML block at any Markdown flow
 * boundary. Checking flow tokens (not searching through raw file lines)
 * leaves fenced code and HTML blocks opaque. */
const yamlBlock: Construct = {
  name: 'vaultYaml',
  concrete: true,
  tokenize(effects, ok, nok) {
    const events = this.events
    let opening = 0
    let firstLine = true
    let hasContent = false
    function consumeEnding(code: Code) {
      effects.enter('lineEnding')
      effects.consume(code)
      effects.exit('lineEnding')
    }
    function begin(code: Code): State | undefined {
      const preceding = events.at(-1)
      if (preceding?.[1].type === 'linePrefix' && preceding[1].start.offset !== preceding[1].end.offset) return nok(code)
      effects.enter('vaultYaml')
      return delimiter(code)
    }
    function delimiter(code: Code): State | undefined {
      if (opening === 3) return afterOpen(code)
      if (code !== 45) return nok(code)
      opening += 1
      effects.consume(code)
      return delimiter
    }
    function afterOpen(code: Code): State | undefined {
      if (code === null) return nok(code)
      if (LF(code)) {
        consumeEnding(code)
        return line
      }
      if (!blank(code)) return nok(code)
      effects.consume(code)
      return afterOpen
    }
    function line(code: Code): State | undefined {
      if (code === 45 || code === 46) return effects.attempt(yamlClose, end, body)(code)
      return body(code)
    }
    function body(code: Code): State | undefined {
      if (code === null) return nok(code)
      if (LF(code)) {
        if (firstLine && !hasContent) return nok(code)
        firstLine = false
        consumeEnding(code)
        return line
      }
      if (!blank(code)) hasContent = true
      effects.consume(code)
      return body
    }
    function end(code: Code): State | undefined {
      if (firstLine) return nok(code)
      effects.exit('vaultYaml')
      return ok(code)
    }
    return begin
  },
}

export const vaultSyntax: Extension = { text: { 33: wiki, 91: wiki, 92: wiki }, flow: { 45: yamlBlock } }

export const vaultAst: MdastExtension = {
  enter: {
    obsidianWiki(token) { this.enter({ type: 'obsidianWiki', value: '' }, token) },
    vaultYaml(token) {
      const source = this.sliceSerialize(token)
      const contentStart = source.search(/[\r\n]/)
      const contentEnd = source.lastIndexOf('\n')
      this.enter({
        type: 'vaultYaml',
        value: source.slice(contentStart, contentEnd + 1).replace(/^(?:\r\n|\r|\n)/, ''),
      }, token)
    },
  },
  exit: {
    obsidianWiki(token) { this.exit(token) },
    vaultYaml(token) { this.exit(token) },
  },
}
