// Rust's ignore 0.4 parses brace alternates through globset, even though Git
// and node-ignore treat them as literal. This adapter only handles rules
// containing that syntax; ordinary rules stay on node-ignore.
export function hasGlobsetAlternate(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') i++;
    else if (pattern[i] === '[') {
      const end = classEnd(pattern, i);
      if (end < 0) return false;
      i = end;
    } else if (pattern[i] === '{') return true;
  }
  return false;
}

function classEnd(pattern: string, start: number): number {
  let cursor = start + 1;
  if (pattern[cursor] === '!' || pattern[cursor] === '^') cursor++;
  if (pattern[cursor] === ']') cursor++;
  return pattern.indexOf(']', cursor);
}

function literal(value: string): string {
  return Buffer.from(value).toString('latin1').replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
}

function fragment(pattern: string): string {
  const regex: string[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = String.fromCodePoint(pattern.codePointAt(i)!);
    if (ch === '\\') {
      if (++i === pattern.length) throw new Error('dangling escape');
      const escaped = String.fromCodePoint(pattern.codePointAt(i)!);
      regex.push(literal(escaped));
      i += escaped.length - 1;
    } else if (ch === '{') {
      let start = i + 1;
      const parts: string[] = [];
      let closed = false;
      for (let j = start; j < pattern.length; j++) {
        const next = pattern[j];
        if (next === '\\') j++;
        else if (next === '[') {
          j = classEnd(pattern, j);
          if (j < 0) throw new Error('unclosed class');
        } else if (next === '{') throw new Error('nested alternates');
        else if (next === ',' || next === '}') {
          if (j !== start) parts.push(fragment(pattern.slice(start, j)));
          if (next === '}') {
            i = j;
            closed = true;
            break;
          }
          start = j + 1;
        }
      }
      if (!closed) throw new Error('unclosed alternates');
      if (parts.length) regex.push(`(?:${parts.join('|')})`);
    } else if (ch === '[') {
      const end = classEnd(pattern, i);
      if (end < 0) throw new Error('unclosed class');
      let values = pattern.slice(i + 1, end);
      const negate = values.startsWith('!') || values.startsWith('^');
      if (negate) values = values.slice(1);
      regex.push('[' + (negate ? '^' : '') + literal(values) + ']');
      i = end;
    } else if (ch === '?') regex.push('[^/]');
    else if (ch === '*') {
      if (pattern[i + 1] !== '*') {
        regex.push('[^/]*');
        continue;
      }
      const next = pattern[i + 2];
      const prev = pattern[i - 1];
      if (i === 0 && (next === '/' || next === undefined)) {
        regex.push('(?:/?|.*/)');
        i += next === '/' ? 2 : 1;
      } else if (prev === '/' && (next === '/' || next === undefined)) {
        regex.pop();
        regex.push(next === '/' ? '(?:/|/.*/)' : '/.*');
        i += next === '/' ? 2 : 1;
      } else {
        regex.push('[^/]*');
        i += 1;
      }
    } else {
      regex.push(literal(ch));
      i += ch.length - 1;
    }
  }
  return regex.join('');
}

export function compileGlobsetAlternate(line: string): ((path: string, directory: boolean) => 'ignore' | 'include' | undefined) | undefined {
  if (line.startsWith('#')) return;
  line = line.endsWith('\\ ') ? line : line.replace(/\p{White_Space}+$/u, '');
  if (line === '') return;
  const negative = line.startsWith('!');
  if (negative) line = line.slice(1);
  const anchored = line.startsWith('/');
  if (anchored) line = line.slice(1);
  const directoryOnly = line.endsWith('/');
  if (directoryOnly) line = line.slice(0, -1).replace(/\\$/u, '');
  const prefix = anchored || line.includes('/') ? '' : '(?:.*/)?';
  if (line.endsWith('/**')) line += '/*';
  try {
    const compiled = new RegExp('^' + prefix + fragment(line) + '(?![\\s\\S])');
    return (path, directory) => {
      if ((!directoryOnly || directory) && compiled.test(Buffer.from(path).toString('latin1'))) {
        return negative ? 'include' : 'ignore';
      }
    };
  } catch {
    // Invalid lines are ignored independently by the Rust walker, too.
  }
}
