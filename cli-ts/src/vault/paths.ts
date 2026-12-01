import { parse, sep } from 'node:path';

const windowsPath = sep === '\\';
const separators = windowsPath ? /[/\\]+/u : /\/+/u;

function components(path: string) {
  const root = parse(path).root;
  let prefix = root;
  if (windowsPath) {
    prefix = prefix.replaceAll('/', '\\').replace(/^([a-z]):/iu, (_, drive: string) => drive.toUpperCase() + ':');
  }
  const pieces = path.slice(root.length).split(separators);
  const parts = pieces.filter((part, i) => part !== '' && (part !== '.' || (root === '' && i === 0)));
  return {root, prefix, parts};
}

/** Keep the supplied root spelling; only child separators are generated. */
export function appendPath(parent: string, name: string): string {
  if (parent.length === 0) return name;
  if (parent.endsWith('/') || (windowsPath && parent.endsWith('\\'))) return parent + name;
  if (windowsPath && /^[a-z]:$/iu.test(parent)) return parent + name;
  return parent + sep + name;
}

/** Prefix removal compares native path components, not string prefixes. */
export function pathUnder(root: string, candidate: string): string[] | undefined {
  const a = components(root);
  const b = components(candidate);
  if (a.prefix !== b.prefix || a.parts.some((part, i) => part !== b.parts[i])) return;
  return b.parts.slice(a.parts.length);
}

/** Pop a consumed component only if it is an ordinary path name. */
export function normalizeLexically(path: string): string {
  const {root, parts} = components(path);
  const stack: string[] = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..' && stack.length !== 0 && stack.at(-1) !== '..') stack.pop();
    else stack.push(part);
  }
  return root + stack.join(sep);
}

export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  // Rust compares strings/OsStr in byte order; avoid locale/UTF-16 sort ties.
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function pathDepth(path: string): number {
  const {root, parts} = components(path);
  return (root === '' ? 0 : 1) + parts.length;
}

export function comparePaths(a: string, b: string): number {
  const left = components(a);
  const right = components(b);
  const prefix = compareUtf8(left.prefix, right.prefix);
  if (prefix !== 0) return prefix;
  for (let i = 0; i < Math.min(left.parts.length, right.parts.length); i++) {
    const difference = compareUtf8(left.parts[i]!, right.parts[i]!);
    if (difference !== 0) return difference;
  }
  return left.parts.length - right.parts.length;
}
