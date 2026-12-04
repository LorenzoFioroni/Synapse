import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalize, searchItems } from '../../frontend/js/librarySearch.js';

// The library search on the device (offline use), following backend/library/search.py.
const ctx = {
  basicKeys: ['title', 'authors', 'abstract'],
  allKeys: ['title', 'authors', 'abstract', 'journal', 'doi', 'citation_key', 'year'],
  typeLabels: { journalArticle: 'Journal Article', book: 'Book', bookSection: 'Book Section' },
  folderPaths: { 1: ['Physics'], 2: ['Physics', 'Transport'], 3: ['Maths'] },
  now: new Date('2026-12-04T12:00:00Z'),
};
const items = [
  { id: 'a', title: 'Bañuls on tensor networks', authors: 'Bañuls, Mari Carmen', year: 2020, journal: 'Physical Review A', item_type: 'journalArticle',
    tags: ['quantum', 'open systems'], folder_ids: [2], date_added: '2026-11-30T10:00:00', attachments: [{ id: 1, name: 'PDF' }], doi: '10.1103/x' },
  { id: 'b', title: 'A review of transport', authors: 'Smith, Jane', year: 2015, journal: 'Reviews of Modern Physics', item_type: 'journalArticle',
    tags: [], folder_ids: [], date_added: '2025-01-10T10:00:00', citation_key: 'smith2015' },
  { id: 'c', title: 'Algebra', authors: 'Noether, Emmy', year: '1921', item_type: 'book', tags: ['maths'], folder_ids: [3], date_added: '2026-10-01' },
];
const ids = (q, mode = 'basic') => searchItems(items, q, mode, ctx).map((x) => x.id);

test('terms ignore case and accents, and all must match', () => {
  assert.equal(normalize('  Bañuls  ON '), 'banuls on');
  assert.deepEqual(ids('banuls'), ['a']);
  assert.deepEqual(ids('banuls tensor'), ['a']);
  assert.deepEqual(ids('banuls algebra'), []);
  assert.deepEqual(ids('"tensor networks"'), ['a']);
  assert.deepEqual(ids('-review'), ['a', 'c']);
});

test('basic mode leaves out the journal; all fields mode searches it, tags and attachment names', () => {
  assert.deepEqual(ids('modern'), []);
  assert.deepEqual(ids('modern', 'all'), ['b']);
  assert.deepEqual(ids('open systems', 'all'), ['a']);
});

test('filters', () => {
  assert.deepEqual(ids('tag:quantum'), ['a']);
  assert.deepEqual(ids('tag:"open systems"'), ['a']);
  assert.deepEqual(ids('tag:none'), ['b']);
  assert.deepEqual(ids('folder:Transport'), ['a']);
  assert.deepEqual(ids('folder:Physics/Transport'), ['a']);
  assert.deepEqual(ids('folder:none'), ['b']);
  assert.deepEqual(ids('type:book'), ['c']);
  assert.deepEqual(ids('year:2015-2020'), ['a', 'b']);
  assert.deepEqual(ids('year:>2016'), ['a']);
  assert.deepEqual(ids('year:-1950'), ['c']);
  assert.deepEqual(ids('added:2026-11'), ['a']);
  assert.deepEqual(ids('added:14d'), ['a']);
  assert.deepEqual(ids('has:pdf'), ['a']);
  assert.deepEqual(ids('has:doi'), ['a']);
  assert.deepEqual(ids('is:review'), ['b']);
  assert.deepEqual(ids('author:noether'), ['c']);
  assert.deepEqual(ids('key:smith2015'), ['b']);
  assert.deepEqual(ids('-tag:quantum year:<2020'), ['b', 'c']);
});

test('an unknown prefix is plain text', () => {
  assert.deepEqual(ids('arXiv:2205.03415'), []);
  assert.deepEqual(ids(''), ['a', 'b', 'c']);
});
