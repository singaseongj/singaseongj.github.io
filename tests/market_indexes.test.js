// Offline tests for fetchMarketIndexes.js. No network: fetch is injected or the
// offline mode is used, and every output goes to a temp directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  INDEX_DEFS,
  buildIndexItem,
  buildLivePayload,
  collectIndexItems,
  exitCodeFor,
  formatSeoulIso,
  mergeWithCache,
  parseNaverRealtime,
  parseYahooChart,
  writeJsonAtomic,
  yahooChartUrl,
} from '../fetchMarketIndexes.js';

const execFileP = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'fetchMarketIndexes.js');
const SAMPLE = path.join(REPO_ROOT, 'data', 'sample_market_data.json');

const KEYS = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];
const CONTRACT_FIELDS = ['key', 'label', 'symbol', 'price', 'prevClose', 'change', 'changePct', 'unit', 'asOf', 'stale', 'source'];
// 2026-12-10T15:30:00+09:00 expressed as epoch seconds
const EPOCH_1530_KST = Date.UTC(2026, 11, 10, 6, 30, 0) / 1000;
const noDelay = async () => {};
const silent = () => {};

// Fake fetch: `route(url)` returns a JSON body, or throws to simulate a failed request.
function fakeFetch(route) {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(String(url));
    const body = route(String(url));
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, calls };
}

const alwaysFail = () => new Error('network down (test)');

function yahooBody({ price, prev, time = EPOCH_1530_KST, currency = 'KRW' }) {
  return {
    chart: {
      result: [{ meta: { currency, symbol: '^KS11', regularMarketPrice: price, chartPreviousClose: prev, regularMarketTime: time } }],
      error: null,
    },
  };
}

function naverBody({ nv, cv }) {
  return {
    result: {
      areas: [{ name: 'SERVICE_INDEX', datas: [{ cd: 'KOSDAQ', nv, cv, cr: 0, localTradedAt: '2026-12-10T15:30:00+09:00' }] }],
    },
  };
}

const cachedKospi = {
  lastUpdated: '2026-12-09T15:40:00+09:00',
  items: [
    {
      key: 'KOSPI', label: 'KOSPI', symbol: '^KS11', price: 2500, prevClose: 2480, change: 20, changePct: 0.81,
      unit: 'pt', asOf: '2026-12-09T15:30:00+09:00', stale: false, source: 'yahoo',
    },
  ],
};

test('formatSeoulIso renders Seoul wall-clock time, including midnight, and rejects invalid dates', () => {
  assert.equal(formatSeoulIso(new Date('2026-12-10T06:30:00Z')), '2026-12-10T15:30:00+09:00');
  // 15:00 UTC is 00:00 KST the next day; must not render as 24:00.
  assert.equal(formatSeoulIso(new Date('2026-12-09T15:00:00Z')), '2026-12-10T00:00:00+09:00');
  assert.equal(formatSeoulIso(new Date('not a date')), null);
  assert.equal(formatSeoulIso(null), null);
});

test('parseYahooChart reads price, previous close, asOf and currency from a chart fixture', () => {
  const quote = parseYahooChart({
    chart: {
      result: [{
        meta: {
          currency: 'KRW',
          symbol: '^KS11',
          regularMarketPrice: 2600.5,
          chartPreviousClose: 2580.25,
          previousClose: 1, // decoy: chartPreviousClose must win
          regularMarketTime: EPOCH_1530_KST,
        },
      }],
      error: null,
    },
  });
  assert.deepEqual(quote, { price: 2600.5, prevClose: 2580.25, asOf: '2026-12-10T15:30:00+09:00', currency: 'KRW' });
});

test('parseYahooChart falls back to previousClose when chartPreviousClose is absent', () => {
  const quote = parseYahooChart({ chart: { result: [{ meta: { regularMarketPrice: 10, previousClose: 9.5 } }] } });
  assert.deepEqual(quote, { price: 10, prevClose: 9.5, asOf: null, currency: null });
});

test('parseYahooChart returns null for malformed or price-less payloads', () => {
  const malformed = [
    null,
    undefined,
    'not json',
    {},
    { chart: null },
    { chart: { result: null, error: { code: 'Not Found' } } },
    { chart: { result: [] } },
    { chart: { result: [{}] } },
    { chart: { result: [{ meta: { regularMarketPrice: '2600' } }] } },
    { chart: { result: [{ meta: { regularMarketPrice: -5 } }] } },
    { chart: { result: [{ meta: { regularMarketPrice: 0 } }] } },
    { chart: { result: [{ meta: { regularMarketPrice: Number.NaN } }] } },
  ];
  for (const payload of malformed) {
    assert.equal(parseYahooChart(payload), null, `expected null for ${String(JSON.stringify(payload))}`);
  }
});

test('parseYahooChart keeps a valid price and nulls only the non-finite fields', () => {
  const quote = parseYahooChart({
    chart: { result: [{ meta: { regularMarketPrice: 100, chartPreviousClose: 'abc', regularMarketTime: 'soon' } }] },
  });
  assert.deepEqual(quote, { price: 100, prevClose: null, asOf: null, currency: null });
});

test('parseNaverRealtime divides nv and cv by 100 and derives prevClose = (nv - cv) / 100', () => {
  // nv 260050 -> 2600.5 ; cv -1200 -> -12 ; prevClose = (260050 + 1200) / 100 = 2612.5
  const quote = parseNaverRealtime({
    result: { areas: [{ datas: [{ nv: 260050, cv: -1200, cr: -0.46, localTradedAt: '2026-12-10T15:30:00+09:00' }] }] },
  });
  assert.deepEqual(quote, { price: 2600.5, prevClose: 2612.5, asOf: '2026-12-10T15:30:00+09:00', currency: null });

  const up = parseNaverRealtime({ result: { areas: [{ datas: [{ nv: 240000, cv: 1000 }] }] } });
  assert.equal(up.price, 2400);
  assert.equal(up.prevClose, 2390);
  assert.equal(up.asOf, null);
});

test('parseNaverRealtime returns null for malformed payloads and keeps price when cv is missing', () => {
  for (const payload of [
    null,
    {},
    { result: { areas: [] } },
    { result: { areas: [{ datas: [] }] } },
    { result: { areas: [{ datas: [{ nv: 'x', cv: 1 }] }] } },
    { result: { areas: [{ datas: [{ nv: 0, cv: 1 }] }] } },
  ]) {
    assert.equal(parseNaverRealtime(payload), null);
  }
  assert.deepEqual(parseNaverRealtime({ result: { areas: [{ datas: [{ nv: 240000 }] }] } }), {
    price: 2400, prevClose: null, asOf: null, currency: null,
  });
});

test('changePct is rounded to 2 decimals, half away from zero, with the sign kept', () => {
  const up = buildIndexItem('KOSPI', '^KS11', { price: 2400, prevClose: 2390, source: 'yahoo' });
  assert.equal(up.change, 10);
  assert.equal(up.changePct, 0.42); // 10 / 2390 * 100 = 0.4184...

  const down = buildIndexItem('KOSPI', '^KS11', { price: 2390, prevClose: 2400, source: 'yahoo' });
  assert.equal(down.change, -10);
  assert.equal(down.changePct, -0.42);

  const half = buildIndexItem('KOSPI', '^KS11', { price: 799, prevClose: 800, source: 'yahoo' });
  assert.equal(half.change, -1);
  assert.equal(half.changePct, -0.13); // -0.125 rounds away from zero

  const flat = buildIndexItem('KOSPI', '^KS11', { price: 2400, prevClose: 2400, source: 'yahoo' });
  assert.equal(flat.change, 0);
  assert.equal(flat.changePct, 0);
});

test('buildIndexItem nulls everything it cannot justify and never invents a source', () => {
  const nanPrice = buildIndexItem('NASDAQ 100', '^NDX', { price: Number.NaN, prevClose: 1, source: 'yahoo' });
  assert.deepEqual(nanPrice, {
    key: 'NASDAQ 100', label: 'NASDAQ 100', symbol: '^NDX', price: null, prevClose: null, change: null,
    changePct: null, unit: 'pt', asOf: null, stale: false, source: 'none',
  });

  const noSource = buildIndexItem('KOSPI', '^KS11', { price: 2500, prevClose: 2490 });
  assert.equal(noSource.price, null);
  assert.equal(noSource.source, 'none');

  const zeroPrev = buildIndexItem('KOSPI', '^KS11', { price: 2500, prevClose: 0, source: 'yahoo' });
  assert.equal(zeroPrev.price, 2500);
  assert.equal(zeroPrev.prevClose, null);
  assert.equal(zeroPrev.change, null);
  assert.equal(zeroPrev.changePct, null);
});

test('every item carries exactly the contract fields', () => {
  const item = buildIndexItem('KOSPI', '^KS11', { price: 2500, prevClose: 2490, asOf: null, source: 'yahoo' });
  assert.deepEqual(Object.keys(item), CONTRACT_FIELDS);
});

test('a failed symbol falls back to its last good cache value with stale true and source cache', () => {
  const fresh = [
    buildIndexItem('KOSPI', '^KS11', null),
    buildIndexItem('KOSDAQ', '^KQ11', null),
  ];
  const [kospi, kosdaq] = mergeWithCache(fresh, cachedKospi);
  assert.equal(kospi.price, 2500);
  assert.equal(kospi.prevClose, 2480);
  assert.equal(kospi.change, 20);
  assert.equal(kospi.changePct, 0.81);
  assert.equal(kospi.asOf, '2026-12-09T15:30:00+09:00'); // original asOf kept
  assert.equal(kospi.stale, true);
  assert.equal(kospi.source, 'cache');
  // no cached value for KOSDAQ, so it stays empty
  assert.equal(kosdaq.price, null);
  assert.equal(kosdaq.stale, false);
  assert.equal(kosdaq.source, 'none');
});

test('with no cache, failed symbols are null with source none and asOf null', () => {
  const fresh = INDEX_DEFS.map(def => buildIndexItem(def.key, def.symbol, null));
  for (const payload of [null, undefined, { items: 'bad' }, { sample: true, items: [] }]) {
    const merged = mergeWithCache(fresh, payload);
    for (const item of merged) {
      assert.equal(item.price, null);
      assert.equal(item.prevClose, null);
      assert.equal(item.change, null);
      assert.equal(item.changePct, null);
      assert.equal(item.asOf, null);
      assert.equal(item.stale, false);
      assert.equal(item.source, 'none');
    }
  }
});

test('sample values and empty values in the cache are never reused as last good values', () => {
  const fresh = [buildIndexItem('KOSPI', '^KS11', null)];
  const sampleOnly = { items: [{ ...cachedKospi.items[0], source: 'sample' }] };
  assert.equal(mergeWithCache(fresh, sampleOnly)[0].source, 'none');

  const sampleFlag = { sample: true, items: cachedKospi.items };
  assert.equal(mergeWithCache(fresh, sampleFlag)[0].source, 'none');

  const emptyCache = { items: [{ ...cachedKospi.items[0], price: null, source: 'none' }] };
  assert.equal(mergeWithCache(fresh, emptyCache)[0].source, 'none');
});

test('a live value wins over the cache and keeps stale false', () => {
  const live = buildIndexItem('KOSPI', '^KS11', { price: 2600, prevClose: 2580, asOf: null, source: 'yahoo' });
  const [merged] = mergeWithCache([live], cachedKospi);
  assert.equal(merged.price, 2600);
  assert.equal(merged.stale, false);
  assert.equal(merged.source, 'yahoo');
});

test('the item list has the four contract keys in order, even when every source fails', async () => {
  const items = await collectIndexItems({ fetchImpl: fakeFetch(alwaysFail).fetchImpl, delay: noDelay, warn: silent });
  assert.deepEqual(items.map(it => it.key), KEYS);
  assert.deepEqual(items.map(it => it.label), KEYS);
  assert.deepEqual(items.map(it => it.symbol), ['^KS11', '^KQ11', '^GSPC', '^NDX']);
  for (const item of items) assert.deepEqual(Object.keys(item), CONTRACT_FIELDS);

  const payload = await buildLivePayload({
    fetchImpl: fakeFetch(alwaysFail).fetchImpl, delay: noDelay, warn: silent, now: new Date('2026-12-10T06:40:00Z'),
  });
  assert.deepEqual(Object.keys(payload), ['lastUpdated', 'items']);
  assert.equal(payload.lastUpdated, '2026-12-10T15:40:00+09:00');
  assert.equal(exitCodeFor(payload.items), 1);
});

test('live run: Yahoo wins for KOSPI, Naver is used only for KOSDAQ when Yahoo fails, US symbols never call Naver', async () => {
  const { fetchImpl, calls } = fakeFetch(url => {
    if (url.includes('%5EKS11')) return yahooBody({ price: 2600.5, prev: 2580.25 });
    if (url.includes('%5EKQ11')) return new Error('yahoo down for KOSDAQ');
    if (url.includes('SERVICE_INDEX%3AKOSDAQ')) return naverBody({ nv: 80000, cv: 500 });
    if (url.includes('%5EGSPC') || url.includes('%5ENDX')) return new Error('yahoo down for US');
    throw new Error(`unexpected URL ${url}`);
  });
  const items = await collectIndexItems({ fetchImpl, delay: noDelay, warn: silent });

  assert.equal(items[0].source, 'yahoo');
  assert.equal(items[0].price, 2600.5);
  assert.equal(items[1].source, 'naver');
  assert.equal(items[1].price, 800);
  assert.equal(items[1].prevClose, 795);
  assert.equal(items[2].source, 'none');
  assert.equal(items[3].source, 'none');

  assert.equal(calls.filter(u => u.includes('polling.finance.naver.com')).length, 1, 'Naver called once, for KOSDAQ only');
  assert.equal(calls.filter(u => u.includes('%5EKS11')).length, 1, 'no retry when the first attempt succeeds');
});

test('a request is retried once after a short backoff before the source is given up', async () => {
  let kospiAttempts = 0;
  const delays = [];
  const { fetchImpl } = fakeFetch(url => {
    if (url.includes('%5EKS11')) {
      kospiAttempts += 1;
      if (kospiAttempts === 1) return new Error('transient');
      return yahooBody({ price: 2600.5, prev: 2580.25 });
    }
    return yahooBody({ price: 1, prev: 1 });
  });
  const items = await collectIndexItems({
    fetchImpl,
    delay: async ms => delays.push(ms),
    warn: silent,
  });
  assert.equal(kospiAttempts, 2);
  assert.equal(items[0].source, 'yahoo');
  assert.deepEqual(delays, [500]);
});

test('Yahoo chart URL encodes the caret and asks for range=5d with 1d bars', () => {
  assert.equal(
    yahooChartUrl('^KS11'),
    'https://query1.finance.yahoo.com/v8/finance/chart/%5EKS11?range=5d&interval=1d',
  );
});

test('sample file matches the contract shape and its values agree with buildIndexItem', async () => {
  const raw = JSON.parse(await readFile(SAMPLE, 'utf8'));
  assert.equal(raw.sample, true);
  assert.deepEqual(raw.items.map(it => it.key), KEYS);
  for (const [i, def] of INDEX_DEFS.entries()) {
    const item = raw.items[i];
    assert.deepEqual(Object.keys(item), CONTRACT_FIELDS);
    assert.equal(item.symbol, def.symbol);
    assert.equal(item.source, 'sample');
    const rebuilt = buildIndexItem(def.key, def.symbol, {
      price: item.price, prevClose: item.prevClose, asOf: item.asOf, source: 'sample',
    });
    assert.deepEqual(item, rebuilt);
  }
});

test('offline mode writes source "sample" to MARKET_INDEXES_OUT with no network call', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'market-indexes-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'market-indexes.json');

  const { stdout } = await execFileP(process.execPath, [SCRIPT, '--offline'], {
    env: { ...process.env, MARKET_INDEXES_OUT: out },
    timeout: 120_000,
  });

  const payload = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(payload.sample, true);
  assert.match(payload.lastUpdated, /\+09:00$/);
  assert.deepEqual(payload.items.map(it => it.key), KEYS);
  for (const item of payload.items) {
    assert.equal(item.source, 'sample');
    assert.equal(item.stale, false);
    assert.equal(typeof item.price, 'number');
  }
  assert.match(stdout, /KOSPI \(\^KS11\)/);
  assert.deepEqual(await readdir(dir), ['market-indexes.json'], 'no temp file left behind');
});

test('importing the module has no side effects (no output file is written)', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'market-indexes-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'market-indexes.json');
  await execFileP(process.execPath, ['--input-type=module', '-e', 'await import(process.env.MOD)'], {
    env: { ...process.env, MOD: pathToFileURL(SCRIPT).href, MARKET_INDEXES_OUT: out },
    timeout: 120_000,
  });
  assert.deepEqual(await readdir(dir), []);
});

test('writeJsonAtomic writes the final file and leaves no temp file behind', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'market-indexes-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nested', 'market-indexes.json');
  const data = { lastUpdated: '2026-12-10T15:30:00+09:00', items: [] };
  await writeJsonAtomic(file, data);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), data);
  assert.deepEqual(await readdir(path.dirname(file)), ['market-indexes.json']);
});

test('exitCodeFor is 0 when any symbol has a value and 1 when none does', () => {
  const empty = INDEX_DEFS.map(def => buildIndexItem(def.key, def.symbol, null));
  assert.equal(exitCodeFor(empty), 1);
  const one = [...empty];
  one[2] = buildIndexItem('S&P 500', '^GSPC', { price: 5800, prevClose: 5790, source: 'yahoo' });
  assert.equal(exitCodeFor(one), 0);
});
