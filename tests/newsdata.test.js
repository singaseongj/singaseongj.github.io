import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNewsDataClient, newsDataUrl, newsDataKeywordQuery, normalizeNewsDataArticle,
} from '../src/news/helpers/newsdata.js';

const START = Date.parse('2026-12-17T10:00:00Z');
const article = { title: 'Company results', url: 'https://example.com/news', published_at: '2026-12-16T09:00:00Z' };
const success = (results = [article], next_page = null) => new Response(JSON.stringify({
  status: 'success', results, next_page,
}), { status: 200, headers: { 'Content-Type': 'application/json' } });
const fail = (status, code, headers = {}) => new Response(JSON.stringify({
  status: 'error', results: { code },
}), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stocks-newsdata-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = {
    apiKey: 'test-key',
    quotaFile: path.join(dir, 'quota.json'),
    cacheDir: path.join(dir, 'pages'),
    now: () => START,
    sleep: async () => {},
    onWarning: () => {},
    ...options,
  };
  return {
    client: createNewsDataClient(base),
    recreate: extra => createNewsDataClient({ ...base, ...extra }),
    ledgerPath: base.quotaFile,
    ledger: () => JSON.parse(fs.readFileSync(base.quotaFile, 'utf8')),
  };
}

test('Free v2 URL clamps page size and date window and omits paid filters', () => {
  const url = newsDataUrl({
    qInTitle: 'x'.repeat(130), q: 'ignored', size: 25,
    windowDays: 7, languages: ['ko', 'en'], now: START,
  });
  assert.equal(url.pathname, '/api/2/news');
  assert.equal(url.searchParams.get('size'), '10');
  assert.equal(url.searchParams.get('q_in_title').length, 100);
  assert.equal(url.searchParams.get('language'), 'en,ko');
  assert.equal(url.searchParams.get('from_date'), '2026-12-10');
  for (const forbidden of ['q', 'qInTitle', 'timeframe', 'to_date', 'content', 'apikey']) {
    assert.equal(url.searchParams.has(forbidden), false);
  }
  assert.equal(newsDataUrl({ q: 'x'.repeat(101), now: START }), null);
  assert.equal(newsDataUrl({ q: 'NVDA', windowDays: 90, now: START }).searchParams.get('from_date'), '2026-11-18');
});

test('keyword search keeps whole unique quoted terms within 100 characters', () => {
  const query = newsDataKeywordQuery(['Nvidia', 'a'.repeat(95), 'AI chips', 'Nvidia', '"GPU"']);
  assert.equal(query, '"Nvidia" OR "AI chips" OR "GPU"');
  assert.ok(query.length <= 100);
});

test('v2 article mapping uses the free description and rejects invalid dates', () => {
  const normalized = normalizeNewsDataArticle({
    ...article, meta_description: '<p>Revenue &amp; growth</p>',
    content: 'ONLY AVAILABLE IN PAID PLANS',
    source: { name: 'Example Times' }, keyword: ['AI', 'AI'], category: ['business'],
  });
  assert.deepEqual(normalized, {
    title: article.title, url: article.url, publishedAt: '2026-12-16T09:00:00.000Z',
    source: 'Example Times', summary: 'Revenue & growth', body: 'Revenue & growth',
    tickers: [], keywords: ['AI'], tags: ['business'],
  });
  assert.equal(normalizeNewsDataArticle({ ...article, published_at: 'invalid' }), null);
});

test('v2 pagination uses next_page, keeps credentials out of URL, and caches successful pages', async t => {
  const calls = [];
  const f = fixture(t, { fetchImpl: async (url, opts) => {
    const parsed = new URL(url);
    calls.push(parsed);
    assert.equal(opts.headers['X-ACCESS-KEY'], 'test-key');
    assert.equal(parsed.searchParams.has('apikey'), false);
    return parsed.searchParams.has('page') ? success([article], 'same') : success([article], 'same');
  } });
  const args = { qInTitle: 'Nvidia', pageLimit: 3 };
  assert.equal((await f.client(args)).length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get('page'), 'same');
  assert.equal(calls[0].searchParams.get('q_in_title'), calls[1].searchParams.get('q_in_title'));
  assert.equal((await f.client(args)).length, 2);
  assert.equal(calls.length, 2);
  assert.equal(f.ledger().attempts.length, 2);
});

test('429 stops paging, preserves earlier results, and persists cooldown across clients', async t => {
  let calls = 0;
  const f = fixture(t, { fetchImpl: async () => ++calls === 1 ?
    success([article], 'next') : fail(429, 'RateLimitExceeded', { 'Retry-After': '900' }) });
  assert.deepEqual(await f.client({ q: 'Tesla', pageLimit: 2 }), [article]);
  const sibling = f.recreate();
  await assert.rejects(sibling({ q: 'Ford' }), /HTTP 429/);
  assert.equal(calls, 2);
  assert.equal(f.ledger().blockedUntil, START + 15 * 60_000);
});

test('account credit exhaustion persists longer and is not retried', async t => {
  let calls = 0;
  const f = fixture(t, { fetchImpl: async () => { calls++; return fail(429, 'ApiLimitExceeded'); } });
  await assert.rejects(f.client({ q: 'Tesla' }), /ApiLimitExceeded/);
  await assert.rejects(f.recreate()({ q: 'Ford' }), /Cooldown/);
  assert.equal(calls, 1);
  assert.equal(f.ledger().blockedUntil, START + 24 * 60 * 60_000);
});

test('422 is not retried or cached as a successful result', async t => {
  let calls = 0;
  const f = fixture(t, { fetchImpl: async () => ++calls === 1 ? fail(422, 'InvalidParameter') : success() });
  await assert.rejects(f.client({ q: 'Tesla' }), /HTTP 422/);
  assert.equal(calls, 1);
  assert.equal((await f.client({ q: 'Tesla' })).length, 1);
  assert.equal(calls, 2);
});

test('401 disables this client; 5xx gets one bounded retry', async t => {
  let calls = 0;
  const f = fixture(t, { fetchImpl: async () => { calls++; return fail(401, 'InvalidKey'); } });
  await assert.rejects(f.client({ q: 'Tesla' }), /HTTP 401/);
  await assert.rejects(f.client({ q: 'Ford' }), /HTTP 401/);
  assert.equal(calls, 1);
  calls = 0;
  const retry = f.recreate({ fetchImpl: async () => ++calls === 1 ? fail(503, 'Unavailable') : success() });
  assert.equal((await retry({ q: 'Tesla' })).length, 1);
  assert.equal(calls, 2);
});

test('local rolling 15-minute budget is shared across clients and expires', async t => {
  let time = START;
  let calls = 0;
  const f = fixture(t, { now: () => time, fetchImpl: async () => { calls++; return success(); } });
  for (let i = 0; i < 27; i++) await f.client({ q: 'Company ' + i, pageLimit: 1 });
  await assert.rejects(f.recreate()({ q: 'New company' }), /LocalFreePlanBudget/);
  assert.equal(calls, 27);
  time += 15 * 60_000;
  await f.recreate()({ q: 'New company' });
  assert.equal(calls, 28);
});

test('rolling 24-hour budget prevents more than 180 network attempts', async t => {
  let time = START;
  const f = fixture(t, { now: () => time, fetchImpl: async () => success() });
  for (let i = 0; i < 180; i++) {
    time = START + Math.floor(i / 27) * 15 * 60_000;
    await f.client({ q: 'Company ' + i, pageLimit: 1 });
  }
  await assert.rejects(f.client({ q: 'Limit' }), /LocalFreePlanBudget/);
  time = START + 24 * 60 * 60_000;
  assert.equal((await f.client({ q: 'Limit' })).length, 1);
});

test('a stale cached page survives a failed refresh without caching the error', async t => {
  let calls = 0;
  const f = fixture(t, { fetchImpl: async () => ++calls === 1 ? success() : fail(429, 'RateLimitExceeded') });
  const query = { q: 'Tesla', pageLimit: 1 };
  assert.deepEqual(await f.client(query), [article]);
  // Expire the cache on disk without having to wait 20 minutes.
  // The quota ledger is not affected by the JSON page expiry.
  const dir = path.dirname(f.ledgerPath);
  const pages = path.join(dir, 'pages');
  for (const name of fs.readdirSync(pages)) fs.utimesSync(path.join(pages, name), 0, 0);
  assert.deepEqual(await f.client(query), [article]);
  assert.equal(calls, 2);
});

test('a missing API key performs no network calls', async t => {
  const f = fixture(t, { apiKey: '', fetchImpl: async () => { throw new Error('unexpected call'); } });
  assert.deepEqual(await f.client({ q: 'Tesla' }), []);
});
