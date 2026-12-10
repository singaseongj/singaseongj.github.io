// Unit tests for the page build (src/build.js) and keyword snapshot (src/keywordCloud.js).
// Run with: node --test tests/build.test.js
// These tests never write stocks.html or the repository's keyword.json.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { formatBuildDate, renderTemplate } from '../src/build.js';
import { buildKeywordSnapshot, writeKeywordSnapshot } from '../src/keywordCloud.js';

const TEMPLATE = fileURLToPath(new URL('../src/template.html', import.meta.url));
const DATE = '2026년 12월 10일';

test('renderTemplate replaces every {{CURRENT_DATE}} with the date', () => {
  const out = renderTemplate('<p>{{CURRENT_DATE}}</p><p>{{CURRENT_DATE}}</p>', { date: DATE });
  assert.equal(out, `<p>${DATE}</p><p>${DATE}</p>`);
});

test('renderTemplate inserts the date literally, without "$" pattern expansion', () => {
  assert.equal(renderTemplate('{{CURRENT_DATE}}', { date: '$& $1' }), '$& $1');
});

test('renderTemplate throws for an unknown placeholder and names it', () => {
  assert.throws(
    () => renderTemplate('{{CURRENT_DATE}} {{UNKNOWN_THING}}', { date: DATE }),
    /\{\{UNKNOWN_THING\}\}/
  );
});

test('renderTemplate throws for an unclosed "{{"', () => {
  assert.throws(() => renderTemplate('{{CURRENT_DATE}} {{ broken', { date: DATE }), /unclosed|unrendered/);
});

test('renderTemplate throws when {{CURRENT_DATE}} is missing', () => {
  assert.throws(() => renderTemplate('<p>no date here</p>', { date: DATE }), /missing the \{\{CURRENT_DATE\}\}/);
});

test('renderTemplate rejects an empty or non-string date', () => {
  assert.throws(() => renderTemplate('{{CURRENT_DATE}}', { date: '' }), TypeError);
  assert.throws(() => renderTemplate('{{CURRENT_DATE}}', {}), TypeError);
});

test('renderTemplate on the real src/template.html leaves no "{{" behind', async () => {
  const template = await readFile(TEMPLATE, 'utf8');
  const out = renderTemplate(template, { date: DATE });
  assert.equal(out.includes('{{'), false);
  assert.ok(out.includes(DATE), 'rendered page should contain the date');
});

test('formatBuildDate uses the Korean long date format in Seoul time', () => {
  // 2026-12-09 16:00 UTC is already 2026-12-10 01:00 in Seoul.
  assert.equal(formatBuildDate(new Date('2026-12-09T16:00:00Z')), '2026년 12월 10일');
});

test('buildKeywordSnapshot tolerates null tags and malformed entries', () => {
  assert.throws(() => buildKeywordSnapshot(null), /No Korean keywords/);
  const snapshot = buildKeywordSnapshot({
    keywords: [null, 'text', 42, { term: 'rates', term_ko: '금리' }],
    discovered_keywords: 'not-an-array',
  });
  assert.deepEqual(snapshot.keywords.map(entry => entry.term_ko), ['금리']);
});

test('buildKeywordSnapshot does not mutate its input', () => {
  const tags = {
    keywords: [{ term: 'semiconductor', term_ko: '반도체', score: 8, search: { ko: 'https://example.com/news' } }],
    translations: { rates: '금리' },
    discovered_keywords: [{ term: 'rates' }],
  };
  const before = JSON.stringify(tags);
  buildKeywordSnapshot(tags);
  assert.equal(JSON.stringify(tags), before);
});

test('buildKeywordSnapshot falls back to the default search URL for non-http links', () => {
  const snapshot = buildKeywordSnapshot({
    keywords: [{ term: 'energy', term_ko: '에너지', search: { ko: 'javascript:alert(1)' } }],
  });
  assert.match(snapshot.keywords[0].search.ko, /^https:\/\/www\.google\.com\/search\?/);
});

test('writeKeywordSnapshot writes keyword.json under the given root and leaves no temp file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stocks-build-test-'));
  try {
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'tags.json'), JSON.stringify({
      generatedAt: '2026-12-10T00:00:00Z',
      keywords: [{ term: 'rates', term_ko: '금리' }],
    }));
    const snapshot = await writeKeywordSnapshot(root);
    const written = JSON.parse(await readFile(path.join(root, 'keyword.json'), 'utf8'));
    assert.deepEqual(written, snapshot);
    assert.equal(written.generatedAt, '2026-12-10T00:00:00Z');
    await assert.rejects(access(path.join(root, 'keyword.json.tmp')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeKeywordSnapshot reports unreadable tags.json with a clear message', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stocks-build-test-'));
  try {
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'tags.json'), '{ not json');
    await assert.rejects(writeKeywordSnapshot(root), /Cannot read .*tags\.json/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
