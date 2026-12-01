import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import * as vault from '../src/vault/index.ts';

test('wiki reference parts preserve the source alias and handle degenerate spellings', () => {
  for (const [raw, expected] of [
    ['Note# Heading \\| Label ', {file: 'Note', section: 'Heading', label: ' Label '}],
    ['#Heading\\|Alias', {section: 'Heading', label: 'Alias'}],
    ['Note.1', {file: 'Note.1'}],
    ['Note|', {file: 'Note'}],
    ['#', {label: '#'}],
    ['a#b\nc', {label: 'a#b\nc'}],
    ['a\\|b\\|c', {file: 'a', label: 'b\\|c'}],
  ] as const) assert.deepEqual(vault.parseWikiReference(raw), expected);
  assert.equal(vault.displayWikiReference({file: 'Note', section: 'Heading'}), 'Note > Heading');
  assert.equal(vault.displayWikiReference({section: 'Heading', label: ' Label '}), ' Label ');
});

test('the suffix index uses NFC, case, path depth and deterministic ties', () => {
  const root = join(process.cwd(), 'vault');
  const shallow = join(root, 'Note.1.md');
  const deeper = join(root, 'nested', 'NOTE.1.md');
  const nfc = join(root, 'Re\u0301sume\u0301.MD');
  const a = join(root, 'a', 'Same.md');
  const b = join(root, 'b', 'same.md');
  const index = vault.buildVaultIndex([deeper, shallow, b, a, nfc]);
  assert.equal(index.lookup('NOTE.1'), shallow);
  assert.equal(index.lookup('nested\\note.1'), deeper);
  assert.equal(index.lookup('résumé'), nfc);
  assert.equal(index.lookup('same'), a);
  assert.equal(index.lookup('ote.1'), undefined);
});

test('explicit relative wikilinks resolve from the containing note', () => {
  const root = join(process.cwd(), 'vault');
  const source = join(root, 'docs', 'source.md');
  const other = join(root, 'Other.md');
  const index = vault.buildVaultIndex([source, other]);
  assert.deepEqual(vault.resolveWikiFile(index, source, '../Other', root), {type: 'found', path: other});
  assert.deepEqual(vault.resolveWikiFile(index, source, '../absent', root), {type: 'missing'});
  assert.deepEqual(vault.resolveWikiFile(index, source, '../../elsewhere', root), {type: 'out-of-bounds'});
  assert.deepEqual(vault.resolveWikiFile(index, source, '../../elsewhere'), {type: 'missing'});
});

test('Rust heading fragments preserve Unicode letters and underscores', () => {
  assert.equal(vault.formatAnchor('  Élan___  中文：数学+图形 - 2  '), 'élan___--中文数学图形---2');
  assert.equal(vault.formatAnchor('e\u0301 \u2014 a\u00a0b'), 'e\u0301--ab');
});
