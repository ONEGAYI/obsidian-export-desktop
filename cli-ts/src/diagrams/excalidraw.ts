/** Drawing detection and Excalidraw's legacy/Markdown scene formats. */

const alphabet = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/')

// LZ-String reads each Base64 character from its most-significant bit down,
// but assembles successive bits least-significant first within a code.
class Base64Bits {
  #index = 1
  #mask = 32
  #value: number

  readonly chars: Uint8Array

  constructor(chars: Uint8Array) {
    this.chars = chars
    this.#value = alphabet.indexOf(chars[0] ?? 0)
    if (this.#value < 0) throw new Error('compressed data is empty')
  }

  read(width: number): number {
    let code = 0
    for (let bit = 0; bit < width; bit++) {
      if (this.#value & this.#mask) code += 2 ** bit
      this.#mask >>>= 1
      if (this.#mask !== 0) continue
      const byte = this.chars[this.#index]
      if (byte === undefined) throw new Error('compressed stream ended unexpectedly')
      this.#value = alphabet.indexOf(byte)
      if (this.#value < 0) {
        throw new Error(`invalid base64 character 0x${byte.toString(16)} at index ${this.#index}`)
      }
      this.#index++
      this.#mask = 32
    }
    return code
  }
}

function validUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xdc00 && unit <= 0xdfff) return false
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = text.charCodeAt(++i)
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false
    }
  }
  return true
}

/** Decode LZ-String compressToBase64, including Excalidraw's wrapped lines. */
export function decompressFromBase64(input: string): string {
  const bits = new Base64Bits(Buffer.from(input.replace(/[\r\n]/gu, '').replace(/=+$/u, '')))
  const header = bits.read(2)
  if (header === 2) return ''
  if (header === 3) throw new Error('invalid 2-bit stream header 3')

  let previous = String.fromCharCode(bits.read(header === 0 ? 8 : 16))
  const dictionary = ['', '', '', previous]
  const segments = [previous]
  let enlargeIn = 4
  let width = 3
  const add = (entry: string) => {
    dictionary.push(entry)
    if (--enlargeIn === 0) {
      enlargeIn = 2 ** width
      width++
    }
  }

  for (;;) {
    const code = bits.read(width)
    let current: string | undefined
    switch (code) {
      case 0:
      case 1:
        current = String.fromCharCode(bits.read(code === 0 ? 8 : 16))
        add(current)
        break
      case 2: {
        const text = segments.join('')
        if (!validUtf16(text)) throw new Error('decompressed data is not valid text: invalid utf-16: lone surrogate found')
        return text
      }
      default:
        current = code === dictionary.length ? previous + previous[0] : dictionary[code]
    }
    if (!current) throw new Error(`invalid dictionary reference ${code}`)
    segments.push(current)
    add(previous + current[0])
    previous = current
  }
}

const compressed = /```compressed-json\r?\n(.*?)\r?\n```/s
const drawingJson = /## Drawing[^`]*```json\r?\n(.*?)\r?\n```/s

/** Prefer compressed JSON, then a Drawing section, then a bare scene. */
export function extractScene(text: string): string {
  const payload = compressed.exec(text)?.[1]
  const drawing = payload !== undefined ? decompressFromBase64(payload) : drawingJson.exec(text)?.[1]
  const scene = drawing ?? text.replace(/^\uFEFF*\p{White_Space}*/u, '')
  if (drawing === undefined && !scene.startsWith('{')) throw new Error('no drawing section found')

  let parsed: unknown
  try {
    parsed = JSON.parse(scene)
  } catch (error) {
    throw new Error(`scene is not valid JSON: ${(error as Error).message}`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || !('elements' in parsed) || !Array.isArray(parsed.elements)) {
    throw new Error('extracted data is not an Excalidraw scene')
  }
  return scene
}

export function isExcalidrawPath(path: string): boolean {
  return path.endsWith('.excalidraw') || path.endsWith('.excalidraw.md')
}

/** A plain .md file is a drawing only when its opening frontmatter has the key. */
export function markdownHasExcalidrawFrontmatter(text: string): boolean {
  let end = text.indexOf('\n')
  const first = end < 0 ? text : text.slice(0, end)
  if (first.replace(/^\uFEFF*/u, '').replace(/\p{White_Space}*$/u, '') !== '---') return false
  while (end >= 0) {
    const start = end + 1
    end = text.indexOf('\n', start)
    const line = end < 0 ? text.slice(start) : text.slice(start, end)
    if (line.replace(/\p{White_Space}*$/u, '') === '---') return false
    if (line.replace(/^\p{White_Space}*/u, '').startsWith('excalidraw-plugin:')) return true
  }
  return false
}
