// Honesty checks for fetchStockInfo.js. Importing it must run nothing and write nothing, and a value
// with no source must come out as null, never as an invented number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_URL = pathToFileURL(path.join(ROOT, 'fetchStockInfo.js')).href;
const GUARDED_FILES = [
  path.join(ROOT, 'recommendations.json'),
  path.join(ROOT, 'ticker-cache.json'),
];

function fingerprint(file) {
  if (!existsSync(file)) return 'missing';
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const mod = await import(MODULE_URL);

test('importing fetchStockInfo.js in a fresh process runs nothing and writes no file', () => {
  const before = GUARDED_FILES.map(fingerprint);
  // A child process that exits only after all of its async work has finished, so any producer run
  // started by the import would have written by now.
  const probe = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(MODULE_URL)});`],
    { cwd: ROOT, encoding: 'utf8', timeout: 120_000 }
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(GUARDED_FILES.map(fingerprint), before);
});

test('attractiveness score is null when metrics are missing, and the same on every call', () => {
  const score = metrics => mod.recalculateAttractivenessScoreByRegion('KOSPI', '005930', metrics, 'KOSPI:safe:삼성전자');
  for (const metrics of [null, undefined, {}]) {
    assert.equal(score(metrics), null);
    assert.equal(score(metrics), null);
  }
  assert.equal(mod.recalculateAttractivenessScoreByRegion('NASDAQ 100', 'AAPL', null, 'x'), null);
});

test('attractiveness score from real metrics is deterministic and stays in range', () => {
  const metrics = { ret5: 3, ret20: 4, vol20: 0.02, turnover: 0.8, adv20: 5e8, naverPopularity: 0.5 };
  const first = mod.recalculateAttractivenessScoreByRegion('KOSPI', '005930', metrics, 'seed-1');
  const second = mod.recalculateAttractivenessScoreByRegion('KOSPI', '005930', metrics, 'seed-1');
  assert.equal(first, second);
  assert.ok(first >= 80 && first <= 100, `expected 80-100, got ${first}`);
});

const SCORE_MARKETS = [['KOSPI', '005930'], ['KOSDAQ', '035720'], ['NASDAQ 100', 'AAPL'], ['S&P 500', 'MSFT']];

test('attractiveness score does not depend on the seed key: no name-based or random offset', () => {
  const metrics = { ret5: 3, ret20: 4, vol20: 0.02, turnover: 0.8, adv20: 5e8, naverPopularity: 0.5 };
  for (const [market, ticker] of SCORE_MARKETS) {
    const scores = new Set();
    for (let i = 0; i < 300; i += 1) {
      scores.add(mod.recalculateAttractivenessScoreByRegion(market, ticker, metrics, `${market}:safe:name-${i}`));
    }
    assert.equal(scores.size, 1, `${market}: expected one score for identical metrics, got ${[...scores].join(', ')}`);
  }
});

test('attractiveness score stays on the 80 to 100 scale for the worst and the best inputs', () => {
  const worst = {
    ret5: -100, ret20: -100, vol20: 1, turnover: 0, adv20: 0,
    naverPopularity: 0, naverAsvi: 0, naverCount: 0,
    rawNewsCount: 0, newsScore: 0, sentiment: -1, posHits: 0, negHits: 10, reputationScore: 0,
  };
  const best = {
    ret5: 100, ret20: 100, vol20: 0.001, turnover: 5, adv20: 1e13,
    naverPopularity: 1, naverAsvi: 1, naverCount: 20, naverSpike: 1, naverPersist: true,
    naverDataQuality: { confidence: 1 },
    rawNewsCount: 20, googleNewsCount: 20, newsCount: 20, newsScore: 1,
    sentiment: 1, posHits: 10, negHits: 0, reputationScore: 1,
  };
  for (const [market, ticker] of SCORE_MARKETS) {
    const low = mod.recalculateAttractivenessScoreByRegion(market, ticker, worst, 'x');
    const high = mod.recalculateAttractivenessScoreByRegion(market, ticker, best, 'x');
    for (const score of [low, high]) {
      assert.ok(Number.isInteger(score), `${market}: expected a whole number, got ${score}`);
      assert.ok(score >= 80 && score <= 100, `${market}: expected 80-100, got ${score}`);
    }
    assert.ok(high > low, `${market}: best inputs (${high}) must score above worst inputs (${low})`);
  }
});

test('a return of -100 % counts as unknown in the score, not as the worst possible return', () => {
  // -100 % is what a missing close used to produce. A real fall, however large, stays above -100 %.
  const base = { vol20: 0.02, turnover: 0.8, adv20: 5e8, naverPopularity: 0.5 };
  for (const [market, ticker] of SCORE_MARKETS) {
    const score = metrics => mod.recalculateAttractivenessScoreByRegion(market, ticker, metrics, 'x');
    const unknown = score({ ...base, ret5: null, ret20: null });
    assert.equal(score({ ...base, ret5: -100, ret20: -100 }), unknown, `${market}: -100 % must score like an unknown return`);
    assert.equal(score({ ...base, ret5: -180, ret20: -100.5 }), unknown, `${market}: a loss beyond -100 % must score like an unknown return`);
    assert.ok(score({ ...base, ret5: -60, ret20: -60 }) < unknown, `${market}: a real large loss must score below an unknown return`);
  }
});

const NO_PRICE_FIGURES = { ret5: null, ret20: null, vol20: null, turnover: null, adv20: null };

// 25 daily bars ending on 2026-12-18 in Seoul, as getCandles returns them from Yahoo.
const NOW_MS = Date.parse('2026-12-18T08:00:00Z');
function datedBars({ closes, volumes, lastDay = '2026-12-18', lastTrade = null }) {
  const last = Date.parse(`${lastDay}T00:00:00Z`) / 1000;
  const t = closes.map((_, i) => last - (closes.length - 1 - i) * 86_400);
  return { t, c: closes, v: volumes, gmtoffset: 9 * 3600, lastTradeTime: lastTrade ?? last + 6 * 3600, source: 'test' };
}

test('measuredPriceMetrics computes a pick\'s figures from bars that it asks to be fetched now', async () => {
  const closes = Array.from({ length: 25 }, (_, i) => 100 + i);
  const volumes = Array.from({ length: 25 }, (_, i) => 1000 + i * 10);
  const calls = [];
  const candles = async (ticker, opts) => {
    calls.push({ ticker, opts });
    return datedBars({ closes, volumes });
  };
  const figures = await mod.measuredPriceMetrics('005930.KS', { candles, now: () => NOW_MS });
  assert.deepEqual(calls, [{ ticker: '005930.KS', opts: { fresh: true } }]);
  assert.deepEqual(Object.keys(figures), ['ret5', 'ret20', 'vol20', 'turnover', 'adv20']);
  // The last close is 124: 119 five bars earlier and 104 twenty bars earlier.
  assert.ok(Math.abs(figures.ret5 - (5 / 119) * 100) < 1e-12);
  assert.ok(Math.abs(figures.ret20 - (20 / 104) * 100) < 1e-12);
  assert.ok(figures.vol20 > 0 && figures.turnover > 0 && figures.adv20 > 0);
});

test('measuredPriceMetrics gives unknown figures, never stored or invented ones, when bars are missing', async () => {
  let asked = 0;
  // No ticker: nothing is asked.
  assert.deepEqual(await mod.measuredPriceMetrics('', { candles: async () => { asked += 1; return null; } }), NO_PRICE_FIGURES);
  assert.equal(asked, 0);
  // No provider answered.
  assert.deepEqual(await mod.measuredPriceMetrics('AAPL', { candles: async () => null }), NO_PRICE_FIGURES);
  // Too few bars for the 20-day figures.
  const short = datedBars({ closes: Array.from({ length: 20 }, (_, i) => 100 + i), volumes: Array(20).fill(1000) });
  assert.deepEqual(await mod.measuredPriceMetrics('AAPL', { candles: async () => short, now: () => NOW_MS }), NO_PRICE_FIGURES);
  const closes = Array.from({ length: 25 }, (_, i) => 100 + i);
  const volumes = Array(25).fill(1000);
  const quiet = fn => { const original = console.warn; console.warn = () => {}; return fn().finally(() => { console.warn = original; }); };
  // Bars without dates, bars that stop ten days ago, and a stock whose last trade was last year.
  await quiet(async () => {
    assert.deepEqual(await mod.measuredPriceMetrics('AAPL', { candles: async () => ({ c: closes, v: volumes }), now: () => NOW_MS }), NO_PRICE_FIGURES);
    assert.deepEqual(await mod.measuredPriceMetrics('AAPL', { candles: async () => datedBars({ closes, volumes, lastDay: '2026-12-08' }), now: () => NOW_MS }), NO_PRICE_FIGURES);
    const suspended = datedBars({ closes, volumes, lastTrade: Date.parse('2025-03-21T06:30:00Z') / 1000 });
    assert.deepEqual(await mod.measuredPriceMetrics('001570.KS', { candles: async () => suspended, now: () => NOW_MS }), NO_PRICE_FIGURES);
    // A missing close inside the window.
    const gap = datedBars({ closes: closes.map((close, i) => (i === 23 ? null : close)), volumes });
    assert.deepEqual(await mod.measuredPriceMetrics('005930.KS', { candles: async () => gap, now: () => NOW_MS }), NO_PRICE_FIGURES);
  });
  // The reader fails.
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    assert.deepEqual(await mod.measuredPriceMetrics('AAPL', { candles: async () => { throw new Error('reader failed'); } }), NO_PRICE_FIGURES);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /AAPL.*reader failed/);
});

test('measuredPriceMetrics stops asking once the run\'s time budget for bars is used up', async () => {
  const closes = Array.from({ length: 25 }, (_, i) => 100 + i);
  let asked = 0;
  const slow = async () => {
    asked += 1;
    await new Promise(resolve => setTimeout(resolve, 30));
    return datedBars({ closes, volumes: Array(25).fill(1000) });
  };
  const original = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const spent = { ms: 0 };
    const first = await mod.measuredPriceMetrics('A', { candles: slow, now: () => NOW_MS, budgetMs: 20, spent });
    assert.ok(Number.isFinite(first.ret5), 'the first request runs');
    assert.ok(spent.ms >= 20, `spent ${spent.ms} ms`);
    assert.deepEqual(await mod.measuredPriceMetrics('B', { candles: slow, now: () => NOW_MS, budgetMs: 20, spent }), NO_PRICE_FIGURES);
  } finally {
    console.warn = original;
  }
  assert.equal(asked, 1);
  assert.match(warnings.at(-1), /B: not fetched, the 0 s budget for daily bars is used up/);
});

test('hasMeasuredPrices: a pick without a single measured price figure gets no score', () => {
  assert.equal(mod.hasMeasuredPrices(NO_PRICE_FIGURES), false);
  assert.equal(mod.hasMeasuredPrices(null), false);
  assert.equal(mod.hasMeasuredPrices({ ...NO_PRICE_FIGURES, ret5: -2.5 }), true);
  assert.equal(mod.hasMeasuredPrices({ ...NO_PRICE_FIGURES, adv20: 0 }), true);
});

test('selection score is null for an entry with no metrics', () => {
  assert.equal(mod.metricScoreForSelection('NASDAQ 100', 'No Such Company Zzz', 'safe'), null);
  assert.equal(mod.metricScoreForSelection('NO_SUCH_MARKET', 'Apple', 'aggressive'), null);
});

test('market-cap lookup returns null when no real cap exists, for example Apple with no metrics', () => {
  assert.equal(mod.marketCapForName('NO_SUCH_MARKET', 'Apple'), null);
  assert.equal(mod.marketCapForName('NASDAQ 100', 'No Such Company Zzz'), null);
});

test('market cap is used only when a real marketCap is recorded', () => {
  assert.equal(mod.realMarketCap({ marketCap: 2.5e12 }), 2.5e12);
  assert.equal(mod.realMarketCap({ marketCap: 0 }), null);
  assert.equal(mod.realMarketCap({}), null);
  assert.equal(mod.realMarketCap(null), null);
});

test('a quote with only previousClose leaves currentPrice null and keeps previousClose', () => {
  const now = new Date('2026-12-09T20:00:00.000Z');
  const info = mod.priceInfoFromQuote(
    { symbol: 'AAPL', regularMarketPrice: 0, regularMarketPreviousClose: 190.5 },
    now
  );
  assert.equal(info.currentPrice, null);
  assert.equal(info.previousClose, 190.5);
  assert.deepEqual(mod.currentPriceFields(info), { currentPrice: null, priceAsOf: null });
});

test('a live quote sets currentPrice with the time it was read', () => {
  const now = new Date('2026-12-09T20:00:00.000Z');
  const info = mod.priceInfoFromQuote(
    { symbol: 'AAPL', regularMarketPrice: 191, regularMarketPreviousClose: 190.5 },
    now
  );
  assert.deepEqual(mod.currentPriceFields(info), { currentPrice: 191, priceAsOf: now.toISOString() });
  assert.equal(info.previousClose, 190.5);
});

const RUN_AT_MS = Date.parse('2026-12-09T20:00:00.000Z'); // fixed clock: the test must not depend on the date it runs

test('carry-forward keeps the previous currentPrice and its original priceAsOf when this run found no price', () => {
  const previousAsOf = '2026-12-01T20:00:00.000Z';
  const carried = mod.lastGoodPriceFields({ currency: 'USD', currentPrice: null }, { currentPrice: 100, priceAsOf: previousAsOf }, RUN_AT_MS);
  assert.notEqual(carried, null);
  const fields = mod.currentPriceFields({ currentPrice: null, currentPriceAsOf: null, ...carried });
  assert.deepEqual(fields, { currentPrice: 100, priceAsOf: previousAsOf });
});

test('a price found in this run is never replaced by the carried one', () => {
  const live = { currentPrice: 105, currentPriceAsOf: '2026-12-09T20:00:00.000Z' };
  assert.equal(mod.lastGoodPriceFields(live, { currentPrice: 100, priceAsOf: '2026-12-01T20:00:00.000Z' }), null);
});

test('with no previous value the carry-forward is null for both currentPrice and priceAsOf', () => {
  const previousValues = [null, undefined, {}, { currentPrice: 100 }, { currentPrice: 100, priceAsOf: 'not a date' }];
  for (const previous of previousValues) {
    const carried = mod.lastGoodPriceFields({ currentPrice: null }, previous);
    assert.equal(carried, null);
    assert.deepEqual(
      mod.currentPriceFields({ currentPrice: null, currentPriceAsOf: null, ...carried }),
      { currentPrice: null, priceAsOf: null }
    );
  }
});

test('a real marketCap from a quote lands on the metrics entry that realMarketCap reads', () => {
  const metrics = { ret5: 1 };
  const lookup = (market, name) => (market === 'NASDAQ 100' && name === 'Apple Inc.' ? metrics : null);
  const entries = [{ market: 'NASDAQ 100', name: 'Apple Inc.', ticker: 'AAPL' }];
  assert.equal(mod.recordRealMarketCaps(entries, [{ symbol: 'AAPL', marketCap: 2.9e12 }], lookup), 1);
  assert.equal(mod.realMarketCap(metrics), 2.9e12);
  // A share class written BRK.B in the index data matches the BRK-B symbol a quote returns.
  const share = {};
  const shareEntries = [{ market: 'S&P 500', name: 'Berkshire Hathaway (B)', ticker: 'BRK.B' }];
  assert.equal(mod.recordRealMarketCaps(shareEntries, [{ symbol: 'BRK-B', marketCap: 9e11 }], () => share), 1);
  assert.equal(mod.realMarketCap(share), 9e11);
});

test('a missing, zero or non-finite marketCap is never recorded and never replaces a real one', () => {
  const entries = [{ market: 'NASDAQ 100', name: 'Apple Inc.', ticker: 'AAPL' }];
  for (const cap of [0, undefined, null, NaN, -5]) {
    const metrics = { marketCap: 1e12 };
    assert.equal(mod.recordRealMarketCaps(entries, [{ symbol: 'AAPL', marketCap: cap }], () => metrics), 0);
    assert.equal(metrics.marketCap, 1e12);
  }
  const bare = {};
  assert.equal(mod.recordRealMarketCaps(entries, [{ symbol: 'AAPL', marketCap: 0 }], () => bare), 0);
  assert.equal(mod.realMarketCap(bare), null);
});

test('with no real cap recorded the cap read is null, and a KRW listing cap is never recorded', () => {
  assert.equal(mod.realMarketCap({}), null);
  const metrics = {};
  const entries = [{ market: 'KOSPI', name: '삼성전자', ticker: '005930.KS' }];
  assert.equal(mod.recordRealMarketCaps(entries, [{ symbol: '005930.KS', marketCap: 4e14 }], () => metrics), 0);
  assert.equal(mod.realMarketCap(metrics), null);
});

test('a recorded cap is read back through the bundled pool metrics entry for that name', () => {
  // AMD is a bundled NASDAQ 100 metrics entry. The value is set on the in-memory entry of this test process only;
  // pools-metrics.json is never written.
  assert.equal(mod.recordRealMarketCaps([{ market: 'NASDAQ 100', name: 'AMD', ticker: 'AMD' }], [{ symbol: 'AMD', marketCap: 2e11 }]), 1);
  assert.equal(mod.marketCapForName('NASDAQ 100', 'AMD'), 2e11);
});

test('the direct-run check matches a symlink to the module and the extensionless path', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fetch-stock-entry-'));
  try {
    const link = path.join(dir, 'producer-link.js');
    symlinkSync(path.join(ROOT, 'fetchStockInfo.js'), link);
    assert.equal(mod.isDirectRunEntry(link, MODULE_URL), true);
    assert.equal(mod.isDirectRunEntry(path.join(ROOT, 'fetchStockInfo'), MODULE_URL), true);
    assert.equal(mod.isDirectRunEntry(path.join(ROOT, 'fetchStockInfo.js'), MODULE_URL), true);
    assert.equal(mod.isDirectRunEntry(path.join(ROOT, 'src', 'data', 'quotes.js'), MODULE_URL), false);
    assert.equal(mod.isDirectRunEntry(undefined, MODULE_URL), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a carried price expires after 14 days, measured from the run time', () => {
  const fresh = mod.lastGoodPriceFields({ currentPrice: null }, { currentPrice: 100, priceAsOf: new Date(RUN_AT_MS - 13 * 86400000).toISOString() }, RUN_AT_MS);
  assert.notEqual(fresh, null);
  const expired = mod.lastGoodPriceFields({ currentPrice: null }, { currentPrice: 100, priceAsOf: new Date(RUN_AT_MS - 15 * 86400000).toISOString() }, RUN_AT_MS);
  assert.equal(expired, null);
});
