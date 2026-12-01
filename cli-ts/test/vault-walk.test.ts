import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as vault from '../src/vault/index.ts';

const defaults = {ignoreFile: '.export-ignore', hidden: false, noGit: false};

async function fixture(t: TestContext, files: [string, string][]) {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-ts-vault-walk-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  for (const [path, contents] of files) {
    const components = path.split('/');
    const parent = join(root, ...components.slice(0, -1));
    await mkdir(parent, {recursive: true});
    await writeFile(join(parent, components.at(-1)!), contents);
  }
  return root;
}

function relativeFiles(root: string, files: string[]) {
  return files.map(file => relative(root, file).replaceAll('\\', '/'));
}

test('walk applies ancestor ignore rules, nearest override and repository-only Git filtering', async t => {
  const top = await fixture(t, [
    ['.export-ignore', '**/parent-ignore.md\n'],
    ['.gitignore', 'git-ignored.md\n'],
    ['.git/info/exclude', 'exclude-ignored.md\n'],
    ['notes/.export-ignore', '!keep-dir/\n!.white.md\n'],
    ['notes/.gitignore', 'keep-dir/\n*.tmp\n'],
    ['notes/.white.md', 'unhidden'],
    ['notes/.hidden.md', 'hidden'],
    ['notes/keep-dir/child.md', 'kept by nearest matching layer'],
    ['notes/parent-ignore.md', 'ignored'],
    ['notes/exclude-ignored.md', 'ignored'],
    ['notes/git-ignored.md', 'ignored'],
    ['notes/unwanted.tmp', 'ignored'],
    ['notes/plain.md', 'kept'],
  ]);
  const root = join(top, 'notes');
  const actual = relativeFiles(root, await vault.walkVault(root, defaults));
  assert.deepEqual(actual, ['.white.md', 'keep-dir/child.md', 'plain.md']);
  const noGit = relativeFiles(root, await vault.walkVault(root, {...defaults, noGit: true}));
  assert.deepEqual(noGit, ['.white.md', 'exclude-ignored.md', 'git-ignored.md', 'keep-dir/child.md', 'plain.md', 'unwanted.tmp']);
});

test('walk hides dot files by default, does not apply Git patterns outside Git, and uses native component ordering', async t => {
  const root = await fixture(t, [
    ['.gitignore', 'a.txt\n'],
    ['.ignore', 'a.txt\n'],
    ['.hidden.md', 'hidden'],
    ['a.txt', 'outside Git'],
    ['a/z.md', 'earlier than a.txt despite its slash'],
    ['image.png', 'attachments belong to the index'],
  ]);
  assert.deepEqual(relativeFiles(root, await vault.walkVault(root, defaults)), ['a/z.md', 'a.txt', 'image.png']);
  assert.deepEqual(relativeFiles(root, await vault.walkVault(root, {...defaults, hidden: true})), [
    '.gitignore', '.hidden.md', '.ignore', 'a/z.md', 'a.txt', 'image.png',
  ]);
  const file = join(root, '.hidden.md');
  assert.deepEqual(await vault.walkVault(file, defaults), [file]);
});

test('walk does not apply a rule matching the explicitly supplied root itself to its children', async t => {
  const top = await fixture(t, [
    ['.export-ignore', '/vault/\n'],
    ['vault/visible.md', 'path traversed even when root name matches'],
  ]);
  const root = join(top, 'vault');
  assert.deepEqual(relativeFiles(root, await vault.walkVault(root, defaults)), ['visible.md']);
});
test('Windows native hidden attributes apply to files and directories, below explicit unignore rules', {skip: process.platform !== 'win32'}, async t => {
  const root = await fixture(t, [
    ['.export-ignore', '!retained.md\n'],
    ['visible.md', 'visible'],
    ['隐藏说明.md', 'attribute, not dot prefix'],
    ['retained.md', 'attribute overridden by whitelist'],
    ['invisible-dir/child.md', 'not visited'],
  ]);
  const attrib = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'attrib.exe');
  for (const name of ['隐藏说明.md', 'retained.md', 'invisible-dir']) {
    execFileSync(attrib, ['+H', join(root, name)], {windowsHide: true});
  }
  assert.deepEqual(relativeFiles(root, await vault.walkVault(root, defaults)), ['retained.md', 'visible.md']);
  assert.deepEqual(relativeFiles(root, await vault.walkVault(root, {...defaults, hidden: true})), [
    '.export-ignore', 'invisible-dir/child.md', 'retained.md', 'visible.md', '隐藏说明.md',
  ]);
});
test('custom ignores keep the Rust globset alternation and byte wildcard syntax', async t => {
  const root = await fixture(t, [
    ['.export-ignore', '{red,green}.md\nunicode?.md\n/café.md\nimages/{one,two}/**\n!images/{two}/keep.md\n'],
    ['red.md', 'ignored'],
    ['green.md', 'ignored'],
    ['blue.md', 'kept'],
    ['unicodeé.md', 'UTF-8 character uses two bytes, not matched by a single question mark'],
    ['unicodex.md', 'ignored'],
    ['café.md', 'ignored'],
    ['images/one/drop.md', 'ignored'],
    ['images/two/keep.md', 'whitelisted'],
    ['images/three/note.md', 'kept'],
  ]);
  assert.deepEqual(relativeFiles(root, await vault.walkVault(root, defaults)), [
    'blue.md', 'images/three/note.md', 'images/two/keep.md', 'unicodeé.md',
  ]);
});
