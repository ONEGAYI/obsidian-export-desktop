import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, toNamespacedPath } from 'node:path';
import type { CheckOptions, CheckSummary, LinkCheckReport, LinkCheckStatus, NoteAnalysis } from '../contracts.ts';
import { aggregateInlineText, analyzeNote } from '../export/note-analysis.ts';
import { normalizeHeading, normalizeSectionHeading } from '../export/ranges.ts';
import { buildVaultIndex, formatAnchor, parseWikiReference, resolveWikiFile, walkVault } from '../vault/index.ts';
import type { VaultIndex } from '../vault/index.ts';
import { appendPath, normalizeLexically, pathUnder } from '../vault/paths.ts';

type NoteResult =
  | { type: 'note'; note: NoteAnalysis; lines: LineIndex; sections: ReadonlySet<string>;
      headings: ReadonlySet<string>; anchors: ReadonlySet<string> }
  | { type: 'unreadable'; message: string; readError: boolean };

const ok: LinkCheckStatus = { type: 'ok' };
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

class LineIndex {
  readonly starts = [0];

  constructor(text: string) {
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) this.starts.push(at + 1);
  }

  lineOf(offset: number): number {
    let left = 0;
    let right = this.starts.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (this.starts[mid]! <= offset) left = mid + 1;
      else right = mid;
    }
    return Math.max(left, 1);
  }
}

function markdown(path: string): boolean {
  return extname(path).toLowerCase() === '.md';
}

function displayPath(path: string): string {
  return path.replaceAll('\\', '/');
}

function displayRel(root: string, path: string): string {
  return pathUnder(root, path)?.join('/') ?? displayPath(path);
}

function anchorSet(headings: readonly string[]): ReadonlySet<string> {
  const used = new Set<string>();
  for (const heading of headings) {
    const base = formatAnchor(heading);
    let anchor = base;
    for (let n = 1; used.has(anchor); n += 1) anchor = `${base}-${n}`;
    used.add(anchor);
  }
  return used;
}

function fsError(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const windows = process.platform === 'win32';
    if (error.code === 'ENOENT') return windows
      ? 'The system cannot find the file specified. (os error 2)'
      : 'No such file or directory (os error 2)';
    if (error.code === 'EACCES' || error.code === 'EPERM') return windows
      ? 'Access is denied. (os error 5)'
      : 'Permission denied (os error 13)';
    if (error.code === 'EISDIR') return windows
      ? 'Access is denied. (os error 5)'
      : 'Is a directory (os error 21)';
  }
  return error instanceof Error ? error.message : String(error);
}

class Notes {
  private readonly cache = new Map<string, Promise<NoteResult>>();
  private readonly signal?: AbortSignal;

  constructor(signal?: AbortSignal) {
    this.signal = signal;
  }

  get(file: string): Promise<NoteResult> {
    let result = this.cache.get(file);
    if (!result) {
      result = this.read(file);
      this.cache.set(file, result);
    }
    return result;
  }

  private async read(file: string): Promise<NoteResult> {
    let bytes: Buffer;
    try {
      bytes = await readFile(file, {signal: this.signal});
    } catch (error) {
      this.signal?.throwIfAborted();
      return {type: 'unreadable', message: fsError(error), readError: true};
    }
    let raw: string;
    try {
      raw = decoder.decode(bytes);
    } catch {
      return {type: 'unreadable', message: 'stream did not contain valid UTF-8', readError: true};
    }
    let note: NoteAnalysis;
    try {
      note = analyzeNote(raw);
    } catch {
      return {type: 'unreadable', message: `Failed to decode YAML frontmatter in '${toNamespacedPath(file)}'`, readError: false};
    }
    return {
      type: 'note', note, lines: new LineIndex(raw),
      sections: new Set(note.headings.map(normalizeSectionHeading)),
      headings: new Set([...note.headings, ...note.markdownHeadings].map(normalizeHeading)),
      // Keep hand-written Markdown links to existing source-vault slugs.
      anchors: new Set([...anchorSet(note.headings), ...anchorSet(note.markdownHeadings)]),
    };
  }
}

function targetUnreadable(target: string, note: Extract<NoteResult, {type: 'unreadable'}>): LinkCheckStatus {
  return {type: 'file-unreadable', message: note.readError ? `failed to read from '${toNamespacedPath(target)}'` : note.message};
}

async function wikiStatus(text: string, source: string, root: string, index: VaultIndex, notes: Notes): Promise<LinkCheckStatus> {
  const {file, section} = parseWikiReference(text);
  let target = source;
  if (file !== undefined) {
    const result = resolveWikiFile(index, source, file, root);
    if (result.type === 'out-of-bounds') return {type: 'out-of-bounds', target: file};
    if (result.type === 'missing') return {type: 'missing-file', target: file};
    target = result.path;
  }
  if (section === undefined) return ok;

  const parsed = await notes.get(target);
  if (parsed.type === 'unreadable') return targetUnreadable(target, parsed);
  const relative = displayRel(root, target);
  if (section.startsWith('^')) {
    const block = section.slice(1);
    return parsed.note.blocks.has(block) ? ok : {type: 'missing-block', target: relative, block};
  }
  return parsed.sections.has(normalizeSectionHeading(aggregateInlineText(section)))
    ? ok
    : {type: 'missing-section', target: relative, section};
}

function hex(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const lower = byte | 32;
  if (lower >= 97 && lower <= 102) return lower - 87;
  return -1;
}

/** Decode valid percent triplets independently; keep malformed triplets literal. */
function percentDecode(value: string): string {
  if (!value.includes('%')) return value;
  const input = Buffer.from(value);
  const output = Buffer.allocUnsafe(input.length);
  let length = 0;
  for (let i = 0; i < input.length; i += 1) {
    const current = input[i]!;
    if (current === 37 && i + 2 < input.length) {
      const a = hex(input[i + 1]!);
      const b = hex(input[i + 2]!);
      if (a >= 0 && b >= 0) {
        output[length++] = a * 16 + b;
        i += 2;
        continue;
      }
    }
    output[length++] = current;
  }
  return output.toString('utf-8', 0, length);
}

async function markdownStatus(
  raw: string, source: string, root: string, known: ReadonlySet<string>, notes: Notes,
): Promise<LinkCheckStatus> {
  const dest = displayPath(percentDecode(raw));
  if (/^[a-z][a-z0-9+.-]+:/iu.test(dest)) return {type: 'external-skipped', url: dest};

  const hash = dest.indexOf('#');
  const pathPart = hash === -1 ? dest : dest.slice(0, hash);
  const fragment = hash === -1 ? '' : dest.slice(hash + 1);
  let target = source;
  if (pathPart !== '') {
    if (isAbsolute(pathPart) || pathPart.startsWith('/')) return {type: 'out-of-bounds', target: pathPart};
    target = normalizeLexically(appendPath(dirname(source), pathPart));
    const relative = pathUnder(root, target);
    if (relative === undefined) return {type: 'out-of-bounds', target: pathPart};
    if (!known.has(relative.join('/'))) return {type: 'missing-file', target: pathPart};
  }
  if (!fragment || !markdown(target)) return ok;

  const parsed = await notes.get(target);
  if (parsed.type === 'unreadable') return targetUnreadable(target, parsed);
  const relative = displayRel(root, target);
  if (fragment.startsWith('^')) {
    const block = fragment.slice(1);
    return parsed.note.blocks.has(block) ? ok : {type: 'missing-block', target: relative, block};
  }
  return parsed.headings.has(normalizeHeading(fragment)) || parsed.anchors.has(formatAnchor(fragment))
    ? ok
    : {type: 'missing-section', target: relative, section: fragment};
}

async function checkFile(
  file: string, root: string, index: VaultIndex, known: ReadonlySet<string>, notes: Notes,
): Promise<LinkCheckReport[]> {
  const source = displayRel(root, file);
  const parsed = await notes.get(file);
  if (parsed.type === 'unreadable') {
    return [{
      source,
      line: 0,
      raw: '',
      kind: 'wiki-link',
      status: {type: 'file-unreadable', message: parsed.message},
    }];
  }

  const reports: LinkCheckReport[] = [];
  for (const {text, embed, offset} of parsed.note.wikirefs) {
    reports.push({
      source,
      line: parsed.lines.lineOf(offset),
      raw: text,
      kind: embed ? 'wiki-embed' : 'wiki-link',
      status: await wikiStatus(text, file, root, index, notes),
    });
  }
  for (const {destination, image, offset} of parsed.note.markdownLinks) {
    reports.push({
      source,
      line: parsed.lines.lineOf(offset),
      raw: destination,
      kind: image ? 'markdown-image' : 'markdown-link',
      status: await markdownStatus(destination, file, root, known, notes),
    });
  }
  // Stable sort keeps wiki reports first on the same line, matching Rust.
  return reports.sort((a, b) => a.line - b.line);
}

async function requirePath(path: string) {
  const result = await stat(path).catch(() => undefined);
  if (!result) throw new Error(`No such file or directory: ${path}`);
  return result;
}

async function canonicalize(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (cause) {
    throw new Error(`failed to resolve the canonical path of '${path}': ${fsError(cause)}`, {cause});
  }
}

export async function checkVault(options: CheckOptions, signal?: AbortSignal): Promise<CheckSummary> {
  signal?.throwIfAborted();
  const source = options.source;
  const start = options.startAt ?? source;
  const isFile = (await requirePath(source)).isFile();
  const inherited = pathUnder(source, start);
  if (inherited?.length !== 0) {
    await requirePath(start);
    if (inherited === undefined) throw new Error(`start-at path '${start}' is not under the export root '${source}'`);
  }

  const root = await canonicalize(source);
  const contents = await walkVault(root, options);
  signal?.throwIfAborted();

  const boundary = isFile ? dirname(root) : root;
  const checkedStart = isFile || inherited?.length === 0 ? root : await canonicalize(start);
  const files = isFile
    ? [root]
    : contents.filter(file => pathUnder(checkedStart, file) !== undefined && markdown(file));

  const index = buildVaultIndex(contents);
  const known = new Set(contents.map(file => displayRel(boundary, file)));
  const notes = new Notes(signal);
  const reports: LinkCheckReport[] = [];
  for (const file of files) {
    signal?.throwIfAborted();
    for (const report of await checkFile(file, boundary, index, known, notes)) reports.push(report);
  }

  let broken = 0;
  let skipped = 0;
  for (const {status} of reports) {
    if (status.type === 'external-skipped') skipped += 1;
    else if (status.type !== 'ok') broken += 1;
  }
  return {filesChecked: files.length, reports, totalLinks: reports.length, broken, skipped};
}
