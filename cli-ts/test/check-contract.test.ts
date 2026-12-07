import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep, toNamespacedPath } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as checker from '../src/check/index.ts';

const defaults = {ignoreFile: '.export-ignore', hidden: false, noGit: true};
const fixture = (name: string) => fileURLToPath(new URL(`../../tests/testdata/input/${name}`, import.meta.url));

async function createVault(t: TestContext, entries: Record<string, string | Uint8Array>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-ts-linkcheck-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  for (const [relative, body] of Object.entries(entries)) {
    const pieces = relative.split('/');
    const dir = join(root, ...pieces.slice(0, -1));
    await mkdir(dir, {recursive: true});
    await writeFile(join(dir, pieces.at(-1)!), body);
  }
  return root;
}

test('existing Rust CLI fixtures preserve link counts, source offsets and escaped pipe spellings', async () => {
  const main = await checker.checkVault({source: fixture('main-samples'), ...defaults});
  assert.equal(main.filesChecked, 19);
  assert.equal(main.totalLinks, 45);
  assert.equal(main.broken, 6);
  assert.ok(main.reports.some(report => (
    report.source === 'embeds.md' && report.line === 7 && report.kind === 'wiki-embed'
    && report.raw === 'non-existing note' && report.status.type === 'missing-file'
  )));

  const table = await checker.checkVault({source: fixture('escaped-pipe-refs'), ...defaults});
  assert.equal(table.totalLinks, 3);
  assert.equal(table.broken, 0);

  const anchors = await checker.checkVault({source: fixture('chinese-anchor'), ...defaults});
  assert.equal(anchors.broken, 0);
  assert.ok(anchors.reports.some(report => report.source === 'note.md' && report.line === 5 && report.status.type === 'ok'));
});

test('checking only one subdirectory keeps the whole vault as the resolution boundary', async t => {
  const root = await createVault(t, {
    'docs/source.md': [
      '# Section',
      '',
      '[good](../Target.md#dup-1) [[../target#Dup]]',
      '[wrong-case](../target.md) [external](https://example.test)',
      '[out](../../outside.md) [[../../outside]]',
      '[block](../Target.md#^valid) ![[../Target#^missing]]',
      '[encoded](../spaced%20file.md#x) [bare](#section)',
      '`[[skip]]`',
      '',
      '```md',
      '[[also skipped]]',
      '```',
      '',
    ].join('\n'),
    'Target.md': '# Dup\n\n# Dup\n\nA paragraph ^valid\n',
    'spaced file.md': '# X\n',
  });
  const summary = await checker.checkVault({source: root, startAt: join(root, 'docs'), ...defaults});
  assert.equal(summary.filesChecked, 1);
  assert.equal(summary.totalLinks, 10);
  assert.equal(summary.broken, 4);
  assert.equal(summary.skipped, 1);
  assert.deepEqual(summary.reports.map(({line,kind,status}) => [line,kind,status.type]), [
    [3, 'wiki-link', 'ok'], [3, 'markdown-link', 'ok'],
    [4, 'markdown-link', 'missing-file'], [4, 'markdown-link', 'external-skipped'],
    [5, 'wiki-link', 'out-of-bounds'], [5, 'markdown-link', 'out-of-bounds'],
    [6, 'wiki-embed', 'missing-block'], [6, 'markdown-link', 'ok'],
    [7, 'markdown-link', 'ok'], [7, 'markdown-link', 'ok'],
  ]);
  assert.ok(summary.reports.every(({source}) => source === 'docs/source.md'));
});

test('wikilink alias headings resolve section references by their visible text', async () => {
  const summary = await checker.checkVault({source: fixture('heading-wikilink'), ...defaults});
  assert.deepEqual(summary.reports.filter(report => report.status.type !== 'ok'), []);
  for (const raw of [
    'target#Code alias `arg`', 'target#Math alias x',
    'target#Leading arg', 'target#Math space x', 'target#draft',
    'target#Pad ` arg `|Padded code', 'target#Math space $ x $|Padded math',
    'target#Pipe `a\\|b`\\|Read pipe',
    'target#Math alias $x$\\|Read math', '#Code alias arg', 'target.md#code-alias-arg',
  ]) {
    assert.equal(summary.reports.find(report => report.raw === raw)?.status.type, 'ok', raw);
  }
});

test('hand-written Markdown fragments can still use the legacy wikilink heading slug', async t => {
  const source = await createVault(t, {
    'mid.md': '',
    'target.md': '## [[mid|Pad ` arg `]]\n',
    'note.md': '[Legacy](target.md#pad--arg-)\n',
  });
  const summary = await checker.checkVault({source, ...defaults});
  assert.equal(summary.reports.find(report => report.raw === 'target.md#pad--arg-')?.status.type, 'ok');
});

test('invalid UTF-8 yields one unreadable-file report but does not end the check', async t => {
  const root = await createVault(t, {
    'bad.md': Uint8Array.of(0xff),
    'good.md': '\n[[good]]\n',
  });
  const summary = await checker.checkVault({source: root, ...defaults});
  assert.equal(summary.filesChecked, 2);
  assert.equal(summary.broken, 1);
  assert.deepEqual(summary.reports[0], {
    source: 'bad.md', line: 0, raw: '', kind: 'wiki-link',
    status: {type: 'file-unreadable', message: 'stream did not contain valid UTF-8'},
  });
  assert.equal(summary.reports[1]?.status.type, 'ok');
});

test('missing or escaped start paths fail the whole command before the summary', async t => {
  const top = await createVault(t, {'vault/note.md': '# Test\n', 'other/note.md': ''});
  const source = join(top, 'vault');
  await assert.rejects(checker.checkVault({source, startAt: join(source, 'absent'), ...defaults}), /No such file or directory/iu);
  await assert.rejects(checker.checkVault({source, startAt: join(top, 'other'), ...defaults}), /not (?:located )?(?:under|inside)/iu);
});
test('start-at spellings keep Rust Path component semantics before canonicalization', async () => {
  const spelling = relative(process.cwd(), fixture('chinese-anchor'));
  const source = '.' + sep + spelling;
  const startAt = join(spelling, 'note.md');
  await assert.rejects(checker.checkVault({source, startAt, ...defaults}),
    new Error(`start-at path '${startAt}' is not under the export root '${source}'`));
});

test('an invalid target note reports its canonical path in the frontmatter error', async () => {
  const source = fixture('mixed-health');
  const report = (await checker.checkVault({source, ...defaults, hidden: true})).reports
    .find(entry => entry.source === 'bad-frontmatter.md');
  const path = toNamespacedPath(await realpath(join(source, 'bad-frontmatter.md')));
  assert.deepEqual(report?.status, {type: 'file-unreadable', message: `Failed to decode YAML frontmatter in '${path}'`});
});
