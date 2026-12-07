import { dirname, isAbsolute } from 'node:path';
import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { mathFromMarkdown } from 'mdast-util-math';
import { math } from 'micromark-extension-math';
import { appendPath, compareUtf8, normalizeLexically, pathDepth, pathUnder } from './paths.ts';

export interface WikiReference {
  file?: string;
  section?: string;
  label?: string;
}

const wikiReference = /^(?<file>(?:[^#|\\]|\\[^|]|\\(?![\s\S]))+)??(?:#(?<section>[^\n]*?))??(?:\\?\|(?<label>[^\n]*?))??(?![\s\S])/u;

function trimRust(text: string): string {
  return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
}

// A table escapes both a literal pipe and the alias separator. Ignore
// separators inside Markdown code/math spans even if their pipe is escaped.
function splitSectionAlias(raw: string): [section: string, label?: string] {
  const spans: [start: number, end: number][] = [];
  function collect(node: Nodes) {
    const {start, end} = node.position ?? {};
    if ((node.type === 'inlineCode' || node.type === 'inlineMath') &&
      start?.offset !== undefined && end?.offset !== undefined) {
      spans.push([start.offset, end.offset]);
    } else if ('children' in node) {
      for (const child of node.children) collect(child);
    }
  }
  const prefix = '# ';
  collect(fromMarkdown(prefix + raw, {extensions: [math()], mdastExtensions: [mathFromMarkdown()]}));
  for (const pipe of raw.matchAll(/\|/gu)) {
    const at = pipe.index!;
    const offset = at + prefix.length;
    if (spans.some(([start, end]) => offset >= start && offset < end)) continue;
    return [raw.slice(0, at).replace(/\\$/u, ''), raw.slice(at + 1)];
  }
  return [raw];
}

export function parseWikiReference(text: string): WikiReference {
  const fields = wikiReference.exec(text)?.groups;
  if (!fields) return {label: text};
  const file = fields.file && trimRust(fields.file);
  let rawSection: string | undefined = fields.section;
  let label: string | undefined = fields.label;
  if (label !== undefined && rawSection && /[\x60$]/u.test(rawSection)) {
    [rawSection, label] = splitSectionAlias(text.slice((fields.file?.length ?? 0) + 1));
  }
  const section = rawSection && trimRust(rawSection);
  if (!file && !section && !label) return {label: text};
  return {...file && {file}, ...section && {section}, ...label && {label}};
}

export function displayWikiReference(ref: WikiReference): string {
  if (ref.label !== undefined) return ref.label;
  if (ref.file !== undefined && ref.section !== undefined) return `${ref.file} > ${ref.section}`;
  return ref.file ?? ref.section ?? '';
}

// Connector punctuation, decimal digits and combining marks are not filtered.
// Space/hyphen produce '-', and alphabetic codepoints survive any category.
const filtered = /[\p{No}\p{Pe}\p{Pf}\p{Pi}\p{Ps}\p{Po}\p{Pd}\p{S}\p{Cc}\p{Co}\p{Cf}\p{Cn}\p{Z}]+/gu;

export function formatAnchor(heading: string): string {
  return trimRust(heading).toLowerCase().replace(filtered, chunk => {
    let slug = '';
    for (const ch of chunk) {
      if (ch === ' ' || ch === '-') slug += '-';
      else if (/\p{Alphabetic}/u.test(ch)) slug += ch;
    }
    return slug;
  }).replace(/\p{White_Space}/gu, '-');
}

export interface VaultIndex {
  lookup(file: string): string | undefined;
}

type Candidate = {file: string; depth: number; lowered: string};

function compareCandidates(a: Candidate, b: Candidate) {
  return a.depth - b.depth || compareUtf8(a.lowered, b.lowered);
}

function normalizeSpelling(path: string) {
  return path.normalize('NFC').replaceAll('\\', '/');
}

export function buildVaultIndex(files: ReadonlyArray<string>): VaultIndex {
  const suffixes = new Map<string, Candidate>();
  for (const file of files) {
    const normal = normalizeSpelling(file);
    const lower = normal.toLowerCase();
    const candidate = {file, depth: pathDepth(file), lowered: file.toLowerCase()};
    const variants = new Set([normal, lower]);
    if (normal.endsWith('.md')) variants.add(normal.slice(0, -3));
    if (lower.endsWith('.md')) variants.add(lower.slice(0, -3));

    for (const variant of variants) {
      for (let start = 0; ; ) {
        const key = variant.slice(start);
        const existing = suffixes.get(key);
        if (!existing || compareCandidates(candidate, existing) < 0) {
          suffixes.set(key, candidate);
        }
        const next = variant.indexOf('/', start);
        if (next < 0) break;
        start = next + 1;
      }
    }
  }
  return {
    lookup(file) {
      const normal = normalizeSpelling(file);
      const lower = normal.toLowerCase();
      let best: Candidate | undefined;
      for (const spelling of [normal, `${normal}.md`, lower, `${lower}.md`]) {
        const matched = suffixes.get(spelling);
        if (matched && (!best || compareCandidates(matched, best) < 0)) best = matched;
      }
      return best?.file;
    },
  };
}

export type WikiFileResolution =
  | {type: 'found'; path: string}
  | {type: 'missing'}
  | {type: 'out-of-bounds'};

export function resolveWikiFile(
  index: VaultIndex,
  source: string,
  file: string,
  boundary?: string,
): WikiFileResolution {
  const matched = index.lookup(file);
  if (matched !== undefined) return {type: 'found', path: matched};
  const absolute = isAbsolute(file);
  if (boundary !== undefined && (absolute || file.startsWith('/') || file.startsWith('\\'))) {
    return {type: 'out-of-bounds'};
  }
  if (!file.split(/[/\\]/u).some(part => part === '.' || part === '..')) return {type: 'missing'};
  const resolved = normalizeLexically(absolute ? file : appendPath(dirname(source), file));
  if (boundary !== undefined && pathUnder(boundary, resolved) === undefined) return {type: 'out-of-bounds'};
  const match = index.lookup(resolved);
  return match === undefined ? {type: 'missing'} : {type: 'found', path: match};
}
