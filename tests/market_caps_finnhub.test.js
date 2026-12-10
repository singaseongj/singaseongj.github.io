// Offline tests for the Finnhub market-cap fallback in fetchStockInfo.js. No network: fetch is injected, the clock and
// the pacing sleep are fake, and every cache file lives in a temporary directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(pathToFileURL(path.join(ROOT, 'fetchStockInfo.js')).href);

const KEY = 'test-finnhub-key-7f3a9c';
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-12-10T00:00:00.000Z');

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, body: null, json: async () => body };
}

// A fetch that records each call and answers with handler(url, init, callIndex).
function fakeFetch(handler = () => response(200, { marketCapitalization: 1000, currency: 'USD' })) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length - 1);
  };
  return { fn, calls };
}

// A clock that moves only when the injected sleep is called.
function fakeClock(start = START) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; },
  };
}

function collector() {
  const lines = [];
  return { lines, log: (msg) => lines.push(String(msg)) };
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'market-caps-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const cacheFile = (dir) => path.join(dir, 'data', 'cache', 'market-caps.json');

async function writeCacheFile(file, entries) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, entries }));
}

const symbolOf = (url) => decodeURIComponent(new URL(url).searchParams.get('symbol'));

// --- fetchFinnhubMarketCap: one request -------------------------------------------------------

test('a USD profile converts marketCapitalization from millions to dollars', async () => {
  const { fn, calls } = fakeFetch(() => response(200, { marketCapitalization: 2500.5, currency: 'USD' }));
  assert.equal(await mod.fetchFinnhubMarketCap('AAPL', { apiKey: KEY, fetch: fn }), 2500.5e6);
  assert.equal(calls.length, 1);
});

test('the request goes to profile2 with the symbol encoded, and the key only in the header', async () => {
  const { fn, calls } = fakeFetch(() => response(200, { marketCapitalization: 1, currency: 'USD' }));
  await mod.fetchFinnhubMarketCap('BRK-B', { apiKey: KEY, fetch: fn });
  assert.equal(calls[0].url, 'https://finnhub.io/api/v1/stock/profile2?symbol=BRK-B');
  assert.equal(calls[0].init.headers['X-Finnhub-Token'], KEY);
  assert.ok(calls[0].init.signal instanceof AbortSignal, 'a timeout signal is attached');
  assert.ok(!calls[0].url.includes(KEY), 'the key is not in the URL');
});

test('non-OK statuses, 404 and 429 included, return null', async () => {
  for (const status of [400, 401, 403, 404, 429, 500, 503]) {
    const { fn } = fakeFetch(() => response(status, { marketCapitalization: 1000, currency: 'USD' }));
    assert.equal(await mod.fetchFinnhubMarketCap('AAPL', { apiKey: KEY, fetch: fn }), null, `status ${status}`);
  }
});

test('a network error returns null', async () => {
  const { fn } = fakeFetch(() => { throw new TypeError('fetch failed'); });
  assert.equal(await mod.fetchFinnhubMarketCap('AAPL', { apiKey: KEY, fetch: fn }), null);
});

test('a missing, zero, negative or non-finite value returns null', async () => {
  const bodies = [
    {},
    { currency: 'USD' },
    { marketCapitalization: null, currency: 'USD' },
    { marketCapitalization: 0, currency: 'USD' },
    { marketCapitalization: -12.5, currency: 'USD' },
    { marketCapitalization: 'abc', currency: 'USD' },
    { marketCapitalization: 'Infinity', currency: 'USD' },
  ];
  for (const body of bodies) {
    const { fn } = fakeFetch(() => response(200, body));
    assert.equal(await mod.fetchFinnhubMarketCap('AAPL', { apiKey: KEY, fetch: fn }), null, JSON.stringify(body));
  }
});

test('a non-USD listing is not converted, and a missing currency counts only for a plain US symbol', async () => {
  const eur = fakeFetch(() => response(200, { marketCapitalization: 100, currency: 'EUR' }));
  assert.equal(await mod.fetchFinnhubMarketCap('SAP', { apiKey: KEY, fetch: eur.fn }), null);
  const noCurrencyUs = fakeFetch(() => response(200, { marketCapitalization: 100 }));
  assert.equal(await mod.fetchFinnhubMarketCap('MSFT', { apiKey: KEY, fetch: noCurrencyUs.fn }), 100e6);
  const noCurrencyKr = fakeFetch(() => response(200, { marketCapitalization: 100 }));
  assert.equal(await mod.fetchFinnhubMarketCap('005930.KS', { apiKey: KEY, fetch: noCurrencyKr.fn }), null);
});

test('with no key fetchFinnhubMarketCap makes no request', async () => {
  const { fn, calls } = fakeFetch();
  assert.equal(await mod.fetchFinnhubMarketCap('AAPL', { apiKey: '', fetch: fn }), null);
  assert.equal(calls.length, 0);
});

test('marketCapRequestBudget reads MARKET_CAP_MAX_REQUESTS and gives 300 when it is missing or invalid', () => {
  assert.equal(mod.marketCapRequestBudget({}), 300);
  assert.equal(mod.marketCapRequestBudget({ MARKET_CAP_MAX_REQUESTS: '' }), 300);
  assert.equal(mod.marketCapRequestBudget({ MARKET_CAP_MAX_REQUESTS: 'abc' }), 300);
  assert.equal(mod.marketCapRequestBudget({ MARKET_CAP_MAX_REQUESTS: '-4' }), 300);
  assert.equal(mod.marketCapRequestBudget({ MARKET_CAP_MAX_REQUESTS: '12' }), 12);
  assert.equal(mod.marketCapRequestBudget({ MARKET_CAP_MAX_REQUESTS: '0' }), 0);
});

// --- lookupFinnhubMarketCaps: cache, pacing, budget, key ---------------------------------------

test('a fresh cache entry is used without any request', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  await writeCacheFile(file, { AAPL: { marketCap: 3e12, fetchedAt: new Date(START - DAY).toISOString() } });
  const clock = fakeClock();
  const { fn, calls } = fakeFetch();
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL'], {
    apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: () => {}
  });
  assert.equal(caps.get('AAPL'), 3e12);
  assert.equal(calls.length, 0);
}));

test('a cache entry older than 7 days is refetched and replaced', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  await writeCacheFile(file, { AAPL: { marketCap: 1e12, fetchedAt: new Date(START - 8 * DAY).toISOString() } });
  const clock = fakeClock();
  const { fn, calls } = fakeFetch(() => response(200, { marketCapitalization: 3_000_000, currency: 'USD' }));
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL'], {
    apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: () => {}
  });
  assert.equal(calls.length, 1);
  assert.equal(caps.get('AAPL'), 3e12);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.entries.AAPL.marketCap, 3e12);
  assert.equal(saved.entries.AAPL.fetchedAt, new Date(START).toISOString());
}));

test('a cache entry with a zero cap is not used, and its symbol is fetched', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  await writeCacheFile(file, { AAPL: { marketCap: 0, fetchedAt: new Date(START).toISOString() } });
  const clock = fakeClock();
  const { fn, calls } = fakeFetch(() => response(200, { marketCapitalization: 3_000_000, currency: 'USD' }));
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL'], {
    apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: () => {}
  });
  assert.equal(calls.length, 1);
  assert.equal(caps.get('AAPL'), 3e12);
}));

test('a missing, zero or non-finite value is not cached either, and writes no cache file', () => withTempDir(async (dir) => {
  const badBodies = [{}, { marketCapitalization: 0, currency: 'USD' }, { marketCapitalization: 'abc', currency: 'USD' }];
  for (const body of badBodies) {
    const file = path.join(dir, `bad-${badBodies.indexOf(body)}`, 'market-caps.json');
    const clock = fakeClock();
    const { fn } = fakeFetch(() => response(200, body));
    const caps = await mod.lookupFinnhubMarketCaps(['NOPE'], {
      apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: () => {}
    });
    assert.equal(caps.size, 0, JSON.stringify(body));
    assert.equal(existsSync(file), false, JSON.stringify(body));
  }
}));

test('a failed lookup is not cached, and no cache file is written for it', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  const clock = fakeClock();
  const { fn, calls } = fakeFetch(() => response(404, {}));
  const caps = await mod.lookupFinnhubMarketCaps(['NOPE'], {
    apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: () => {}
  });
  assert.equal(calls.length, 1);
  assert.equal(caps.size, 0);
  assert.equal(existsSync(file), false);
}));

test('a successful lookup writes the cache atomically, keeps its shape, and leaves no temp file', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  const clock = fakeClock();
  const { fn } = fakeFetch(() => response(200, { marketCapitalization: 1000, currency: 'USD' }));
  await mod.lookupFinnhubMarketCaps(['AAPL'], {
    apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: () => {}
  });
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['entries', 'version']);
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved.entries.AAPL).sort(), ['fetchedAt', 'marketCap']);
  assert.equal(saved.entries.AAPL.marketCap, 1e9);
  assert.deepEqual(await readdir(path.dirname(file)), ['market-caps.json']);
}));

test('a missing, unreadable or other-version cache file starts empty', () => withTempDir(async (dir) => {
  const missing = await mod.readMarketCapCache(path.join(dir, 'nope.json'));
  assert.deepEqual(missing, { version: 1, entries: {} });
  const corrupt = path.join(dir, 'corrupt.json');
  await writeFile(corrupt, 'not json {');
  assert.deepEqual(await mod.readMarketCapCache(corrupt), { version: 1, entries: {} });
  const other = path.join(dir, 'other.json');
  await writeFile(other, JSON.stringify({ version: 2, entries: { AAPL: { marketCap: 1, fetchedAt: new Date().toISOString() } } }));
  assert.deepEqual(await mod.readMarketCapCache(other), { version: 1, entries: {} });
}));

test('the request budget stops the run and logs how many symbols were skipped', () => withTempDir(async (dir) => {
  const clock = fakeClock();
  const { fn, calls } = fakeFetch(() => response(200, { marketCapitalization: 1000, currency: 'USD' }));
  const out = collector();
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META'], {
    apiKey: KEY, fetch: fn, cachePath: cacheFile(dir), now: clock.now, sleep: clock.sleep,
    maxRequests: 2, log: out.log
  });
  assert.equal(calls.length, 2);
  assert.deepEqual([...caps.keys()], ['AAPL', 'MSFT']);
  assert.ok(out.lines.some(l => l.includes('request budget of 2 reached; skipped 3 symbol(s)')), out.lines.join('\n'));
}));

test('a budget of zero makes no request and skips every symbol', () => withTempDir(async (dir) => {
  const clock = fakeClock();
  const { fn, calls } = fakeFetch();
  const out = collector();
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL', 'MSFT'], {
    apiKey: KEY, fetch: fn, cachePath: cacheFile(dir), now: clock.now, sleep: clock.sleep, maxRequests: 0, log: out.log
  });
  assert.equal(calls.length, 0);
  assert.equal(caps.size, 0);
  assert.ok(out.lines.some(l => l.includes('skipped 2 symbol(s)')));
}));

test('a cache hit does not count against the request budget', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  await writeCacheFile(file, { AAPL: { marketCap: 3e12, fetchedAt: new Date(START).toISOString() } });
  const clock = fakeClock();
  const { fn, calls } = fakeFetch(() => response(200, { marketCapitalization: 1000, currency: 'USD' }));
  const out = collector();
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL', 'MSFT'], {
    apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, maxRequests: 1, log: out.log
  });
  assert.equal(calls.length, 1);
  assert.equal(symbolOf(calls[0].url), 'MSFT');
  assert.equal(caps.get('AAPL'), 3e12);
  assert.equal(out.lines.some(l => l.includes('budget')), false);
}));

test('requests start at least 1100 ms apart', () => withTempDir(async (dir) => {
  const clock = fakeClock();
  const starts = [];
  const { fn } = fakeFetch(() => {
    starts.push(clock.now());
    return response(200, { marketCapitalization: 1000, currency: 'USD' });
  });
  await mod.lookupFinnhubMarketCaps(['AAPL', 'MSFT', 'NVDA', 'AMZN'], {
    apiKey: KEY, fetch: fn, cachePath: cacheFile(dir), now: clock.now, sleep: clock.sleep, maxRequests: 10, log: () => {}
  });
  assert.equal(starts.length, 4);
  for (let i = 1; i < starts.length; i++) {
    assert.ok(starts[i] - starts[i - 1] >= 1100, `gap ${i}: ${starts[i] - starts[i - 1]} ms`);
  }
}));

test('a 429 stops the run: the rest are not requested, not cached, and the skip count is logged', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  const clock = fakeClock();
  const { fn, calls } = fakeFetch((url, init, n) => (n === 0
    ? response(200, { marketCapitalization: 1000, currency: 'USD' })
    : response(429, {})));
  const out = collector();
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL', 'MSFT', 'NVDA'], {
    apiKey: KEY, fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: out.log
  });
  assert.equal(calls.length, 2);
  assert.deepEqual([...caps.keys()], ['AAPL']);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.entries), ['AAPL']);
  assert.ok(out.lines.some(l => l.includes('stopped early and skipped 1 symbol(s)')), out.lines.join('\n'));
}));

test('with no key the lookup makes no request, uses fresh cache entries only, and logs one line', () => withTempDir(async (dir) => {
  const file = cacheFile(dir);
  await writeCacheFile(file, { MSFT: { marketCap: 3e12, fetchedAt: new Date(START).toISOString() } });
  const clock = fakeClock();
  const { fn, calls } = fakeFetch();
  const out = collector();
  const caps = await mod.lookupFinnhubMarketCaps(['AAPL', 'MSFT'], {
    apiKey: '', fetch: fn, cachePath: file, now: clock.now, sleep: clock.sleep, log: out.log
  });
  assert.equal(calls.length, 0);
  assert.deepEqual([...caps.keys()], ['MSFT']);
  assert.deepEqual(out.lines, ['[market-caps] FINNHUB_API_KEY not set; skipping cap lookup']);
}));

test('with FINNHUB_API_KEY unset, the environment is read and no request is made', () => withTempDir(async (dir) => {
  const saved = process.env.FINNHUB_API_KEY;
  delete process.env.FINNHUB_API_KEY;
  try {
    const clock = fakeClock();
    const { fn, calls } = fakeFetch();
    const out = collector();
    const caps = await mod.lookupFinnhubMarketCaps(['AAPL'], {
      fetch: fn, cachePath: cacheFile(dir), now: clock.now, sleep: clock.sleep, log: out.log
    });
    assert.equal(calls.length, 0);
    assert.equal(caps.size, 0);
    assert.deepEqual(out.lines, ['[market-caps] FINNHUB_API_KEY not set; skipping cap lookup']);
  } finally {
    if (saved !== undefined) process.env.FINNHUB_API_KEY = saved;
  }
}));

test('the key never appears in a log line or in a recorded URL', () => withTempDir(async (dir) => {
  const clock = fakeClock();
  const { fn, calls } = fakeFetch((url, init, n) => {
    if (n === 1) return response(404, {});
    if (n === 2) throw new TypeError('socket hang up');
    return response(200, { marketCapitalization: 1000, currency: 'USD' });
  });
  const out = collector();
  await mod.lookupFinnhubMarketCaps(['AAPL', 'MSFT', 'NVDA', 'AMZN'], {
    apiKey: KEY, fetch: fn, cachePath: cacheFile(dir), now: clock.now, sleep: clock.sleep, log: out.log
  });
  assert.equal(calls.length, 4);
  for (const call of calls) assert.ok(!call.url.includes(KEY));
  for (const line of out.lines) assert.ok(!line.includes(KEY), line);
}));

// --- recordFinnhubMarketCaps: the integration with the recording path --------------------------

test('Finnhub fills only US mega-index keys that have no recorded cap, through recordRealMarketCaps', () => withTempDir(async (dir) => {
  const metricsA = { marketCap: 2.9e12 };   // Yahoo already recorded a cap: not looked up
  const metricsB = {};                      // no cap: Finnhub answers
  const metricsC = {};                      // no cap: Finnhub answers 404, so the cap stays absent
  const byName = { 'Apple Inc.': metricsA, Microsoft: metricsB, Amazon: metricsC };
  const lookup = (market, name) => byName[name] ?? null;
  const entries = [
    { market: 'NASDAQ 100', name: 'Apple Inc.', ticker: 'AAPL' },
    { market: 'NASDAQ 100', name: 'Microsoft', ticker: 'MSFT' },
    { market: 'NASDAQ 100', name: 'Amazon', ticker: 'AMZN' },
    { market: 'NASDAQ 100', name: 'No Metrics Co', ticker: 'NOPE' }, // no metrics object: not looked up
    { market: 'KOSPI', name: '삼성전자', ticker: '005930.KS' },      // KRX: never sent to Finnhub
  ];
  const clock = fakeClock();
  const { fn, calls } = fakeFetch((url) => (symbolOf(url) === 'MSFT'
    ? response(200, { marketCapitalization: 3_200_000, currency: 'USD' })
    : response(404, {})));
  const recorded = await mod.recordFinnhubMarketCaps(entries, {
    lookupMetrics: lookup, apiKey: KEY, fetch: fn, cachePath: cacheFile(dir), now: clock.now, sleep: clock.sleep, log: () => {}
  });
  assert.equal(recorded, 1);
  assert.equal(metricsB.marketCap, 3.2e12);
  assert.equal(metricsA.marketCap, 2.9e12);
  assert.equal(metricsC.marketCap, undefined);
  assert.deepEqual(calls.map(c => symbolOf(c.url)), ['MSFT', 'AMZN']);
}));

test('a zero or missing Finnhub value never writes a cap onto the metrics entry', () => withTempDir(async (dir) => {
  const metrics = {};
  const lookup = () => metrics;
  const entries = [{ market: 'S&P 500', name: 'Apple Inc.', ticker: 'AAPL' }];
  const clock = fakeClock();
  const { fn } = fakeFetch(() => response(200, { marketCapitalization: 0, currency: 'USD' }));
  const recorded = await mod.recordFinnhubMarketCaps(entries, {
    lookupMetrics: lookup, apiKey: KEY, fetch: fn, cachePath: cacheFile(dir), now: clock.now, sleep: clock.sleep, log: () => {}
  });
  assert.equal(recorded, 0);
  assert.equal(Object.hasOwn(metrics, 'marketCap'), false);
  assert.equal(mod.realMarketCap(metrics), null);
}));
