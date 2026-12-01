import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import ignore from 'ignore';
import { compileGlobsetAlternate, hasGlobsetAlternate } from './glob-alternation.ts';
import { windowsHiddenProbe } from './windows-hidden.ts';
import type { WalkOptions } from '../contracts.ts';
import { appendPath, comparePaths } from './paths.ts';

type Verdict = 'ignore' | 'include' | undefined;

interface DirectoryRules {
  path: string;
  parent?: DirectoryRules;
  custom?: Rules;
  git?: Rules;
  gitRoot: boolean;
  excludes?: Rules;
}

// "ignore" is pinned. Its public .test() recursively applies ignored-parent
// results, but the Rust walk already prunes parents after matching *all*
// scopes. A higher-priority whitelist can keep a directory without ignoring
// all its children in a lower-priority rule set. Use its direct rule match
// only; the vault-walk precedence fixture guards this adapter.
interface DirectMatcher {
  _rules: {
    test(path: string, mode: 'regex'): {ignored: boolean; unignored: boolean};
  };
}

type Rules = (path: string, isDirectory: boolean) => Verdict;
const decoder = new TextDecoder('utf-8', {fatal: true});
const bytes = (text: string) => Buffer.from(text).toString('latin1');

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return decoder.decode(await readFile(path));
  } catch {
    // The walker deliberately continues when optional ignore files can't
    // be opened or decoded, unlike a failure to read the directory itself.
  }
}

function slash(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
}

function simpleRules(rules: string): Rules {
  const matcher = ignore({ignorecase: false}).add(bytes(rules)) as unknown as DirectMatcher;
  return (candidate, isDirectory) => {
    const result = matcher._rules.test(bytes(isDirectory ? candidate + '/' : candidate), 'regex');
    return result.ignored ? 'ignore' : result.unignored ? 'include' : undefined;
  };
}

async function readRules(path: string): Promise<Rules | undefined> {
  const rules = await readOptional(path);
  if (!rules) return;
  if (!rules.includes('{')) return simpleRules(rules);

  const groups: Rules[] = [];
  let simple: string[] = [];
  for (const line of rules.split(/\r?\n/u)) {
    if (!hasGlobsetAlternate(line)) {
      simple.push(line);
    } else {
      if (simple.length) groups.push(simpleRules(simple.join('\n')));
      simple = [];
      const alternate = compileGlobsetAlternate(line);
      if (alternate) groups.push(alternate);
    }
  }
  if (simple.length) groups.push(simpleRules(simple.join('\n')));
  groups.reverse();
  return (candidate, isDirectory) => {
    for (const group of groups) {
      const verdict = group(candidate, isDirectory);
      if (verdict !== undefined) return verdict;
    }
  };
}

function optionalPath(dir: string, path: string): string {
  return isAbsolute(path) ? path : join(dir, path);
}

async function gitInfo(dotGit: string): Promise<[root: boolean, excludes?: Rules]> {
  const entry = await stat(dotGit).catch(() => undefined);
  if (!entry) return [false];
  if (!entry.isFile()) return [true, await readRules(join(dotGit, 'info', 'exclude'))];

  // Linked worktrees store the common repository directory out of tree.
  const gitDir = (await readOptional(dotGit))?.split(/\r?\n/u)[0]?.match(/^gitdir: (.+)$/u)?.[1];
  if (!gitDir) return [true];
  const common = (await readOptional(join(gitDir, 'commondir')))?.split(/\r?\n/u)[0];
  if (!common) return [true];
  return [true, await readRules(join(common.startsWith('.') ? join(gitDir, common) : common, 'info', 'exclude'))];
}

async function globalGitRules(): Promise<Rules | undefined> {
  const home = homedir();
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config');
  const candidates = [join(home, '.gitconfig'), join(config, 'git', 'config')];
  for (const path of candidates) {
    const text = await readOptional(path);
    const match = text?.match(/^[\t ]*excludesfile[\t ]*=[\t ]*"?[\t ]*(\S+?)[\t ]*"?[\t ]*$/imu);
    if (match) return readRules(match[1]!.replaceAll('~', home));
  }
  return readRules(join(config, 'git', 'ignore'));
}

async function rulesAt(
  path: string,
  parent: DirectoryRules | undefined,
  options: WalkOptions,
): Promise<DirectoryRules> {
  const [custom, git, [gitRoot, excludes]] = await Promise.all([
    options.ignoreFile ? readRules(optionalPath(path, options.ignoreFile)) : undefined,
    options.noGit ? undefined : readRules(join(path, '.gitignore')),
    options.noGit ? [false, undefined] as const : gitInfo(join(path, '.git')),
  ]);
  return {path, parent, custom, git, excludes, gitRoot};
}

function verdictFor(
  path: string,
  isDirectory: boolean,
  rules: DirectoryRules | undefined,
  global: Rules | undefined,
  pathSpelling: string,
): Verdict {
  let git: Verdict;
  let excludes: Verdict;
  let gitRoot = false;
  for (let scope = rules; scope !== undefined; scope = scope.parent) {
    const rel = slash(relative(scope.path, path));
    const custom = scope.custom?.(rel, isDirectory);
    if (custom !== undefined) return custom;

    // Always consult custom ignores above a nested repository, but not
    // Git rules belonging to the containing repository.
    if (!gitRoot) {
      git ??= scope.git?.(rel, isDirectory);
      excludes ??= scope.excludes?.(rel, isDirectory);
      gitRoot = scope.gitRoot;
    }
  }
  if (gitRoot) {
    const globalCandidate = slash(pathSpelling).replace(/^\.\//u, '').replace(/^\//u, '');
    return git ?? excludes ?? global?.(globalCandidate, isDirectory);
  }
}

function walkFailureDetail(error: unknown): string {
  const seen = new Set<unknown>();
  let detail = '';
  while (!seen.has(error)) {
    seen.add(error);
    const message = error instanceof Error ? error.message : String(error);
    if (message && message !== detail && !detail.endsWith(': ' + message)) {
      detail += (detail ? ': ' : '') + message;
    }
    if (!(error instanceof Error) || error.cause === undefined) break;
    error = error.cause;
  }
  return detail;
}

export async function walkVault(source: string, options: WalkOptions): Promise<string[]> {
  try {
    if (!(await stat(source)).isDirectory()) return [source];
    const rulesRoot = await realpath(source);
    const ancestors: string[] = [];
    for (let current = rulesRoot; dirname(current) !== current; ) {
      current = dirname(current);
      ancestors.push(current);
    }
    let rules: DirectoryRules | undefined;
    const global = options.noGit ? undefined : await globalGitRules();
    for (const path of ancestors.reverse()) rules = await rulesAt(path, rules, options);

    const results: string[] = [];
    let hiddenProbe: ReturnType<typeof windowsHiddenProbe> | undefined;
    async function walk(dir: string, scopeDir: string, parent: DirectoryRules | undefined): Promise<void> {
      const current = await rulesAt(scopeDir, parent, options);
      const entries = await readdir(dir, {withFileTypes: true});
      const candidates: {fsPath: string; scopePath: string; isDirectory: boolean; explicitInclude: boolean}[] = [];
      for (const entry of entries) {
        const fsPath = appendPath(dir, entry.name);
        const scopePath = join(scopeDir, entry.name);
        const isDirectory = entry.isDirectory();
        const verdict = verdictFor(scopePath, isDirectory, current, global, fsPath);
        if (verdict === 'ignore' || (verdict === undefined && !options.hidden && entry.name.startsWith('.'))) continue;
        candidates.push({fsPath, scopePath, isDirectory, explicitInclude: verdict === 'include'});
      }
      let hAttributes: ReadonlySet<string> | undefined;
      if (process.platform === 'win32' && !options.hidden) {
        const paths = candidates.filter(entry => !entry.explicitInclude).map(entry => entry.scopePath);
        if (paths.length !== 0) {
          hiddenProbe ??= windowsHiddenProbe();
          hAttributes = await hiddenProbe.hidden(paths);
        }
      }
      for (const {fsPath, scopePath, isDirectory, explicitInclude} of candidates) {
        if (!explicitInclude && hAttributes?.has(scopePath)) continue;
        // A non-root directory symlink is an entry but is not walked.
        if (isDirectory) await walk(fsPath, scopePath, current);
        else results.push(fsPath);
      }
    }
    try {
      await walk(source, rulesRoot, rules);
      return results.sort(comparePaths);
    } finally {
      await hiddenProbe?.close();
    }
  } catch (cause) {
    const detail = walkFailureDetail(cause);
    throw new Error(`Encountered an error while trying to walk '${source}'` + (detail ? ': ' + detail : ''), {cause});
  }
}
