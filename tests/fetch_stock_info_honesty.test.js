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
  path.join(ROOT, 'data', 'market-trends.json'),
  path.join(ROOT, 'data', 'cache', 'fundamentals.json'),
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

const NO_RETURNS = { ret5: null, ret20: null };
// With a budget of its own, so that a setting of the environment does not decide the result.
const returnsOf = (ticker, options) => mod.measuredReturns(ticker, { budgetMs: 60_000, spent: { ms: 0 }, ...options });

// 25 daily bars ending on 2026-12-18 in Seoul, as getCandles returns them from Yahoo.
const NOW_MS = Date.parse('2026-12-18T08:00:00Z');
function datedBars({ closes, volumes, lastDay = '2026-12-18', lastTrade = null }) {
  const last = Date.parse(`${lastDay}T00:00:00Z`) / 1000;
  const t = closes.map((_, i) => last - (closes.length - 1 - i) * 86_400);
  return { t, c: closes, v: volumes, gmtoffset: 9 * 3600, lastTradeTime: lastTrade ?? last + 6 * 3600, source: 'test' };
}

test('measuredReturns computes a pick\'s returns from bars that it asks to be fetched now', async () => {
  const closes = Array.from({ length: 25 }, (_, i) => 100 + i);
  const volumes = Array.from({ length: 25 }, (_, i) => 1000 + i * 10);
  const calls = [];
  const candles = async (ticker, opts) => {
    calls.push({ ticker, opts });
    return datedBars({ closes, volumes });
  };
  const returns = await returnsOf('005930.KS', { candles, now: () => NOW_MS });
  assert.deepEqual(calls, [{ ticker: '005930.KS', opts: { fresh: true } }]);
  assert.deepEqual(Object.keys(returns), ['ret5', 'ret20']);
  // The last close is 124: 119 five bars earlier and 104 twenty bars earlier.
  assert.ok(Math.abs(returns.ret5 - (5 / 119) * 100) < 1e-12);
  assert.ok(Math.abs(returns.ret20 - (20 / 104) * 100) < 1e-12);
});

test('measuredReturns gives unknown returns, never stored or invented ones, when bars are missing', async () => {
  let asked = 0;
  // No ticker: nothing is asked.
  assert.deepEqual(await returnsOf('', { candles: async () => { asked += 1; return null; } }), NO_RETURNS);
  assert.equal(asked, 0);
  // No provider answered.
  assert.deepEqual(await returnsOf('AAPL', { candles: async () => null }), NO_RETURNS);
  // Too few bars for the 20-day return.
  const short = datedBars({ closes: Array.from({ length: 20 }, (_, i) => 100 + i), volumes: Array(20).fill(1000) });
  assert.deepEqual(await returnsOf('AAPL', { candles: async () => short, now: () => NOW_MS }), NO_RETURNS);
  const closes = Array.from({ length: 25 }, (_, i) => 100 + i);
  const volumes = Array(25).fill(1000);
  const quiet = fn => { const original = console.warn; console.warn = () => {}; return fn().finally(() => { console.warn = original; }); };
  // Bars without dates, bars that stop ten days ago, and a stock whose last trade was last year.
  await quiet(async () => {
    assert.deepEqual(await returnsOf('AAPL', { candles: async () => ({ c: closes, v: volumes }), now: () => NOW_MS }), NO_RETURNS);
    assert.deepEqual(await returnsOf('AAPL', { candles: async () => datedBars({ closes, volumes, lastDay: '2026-12-08' }), now: () => NOW_MS }), NO_RETURNS);
    const suspended = datedBars({ closes, volumes, lastTrade: Date.parse('2025-03-21T06:30:00Z') / 1000 });
    assert.deepEqual(await returnsOf('001570.KS', { candles: async () => suspended, now: () => NOW_MS }), NO_RETURNS);
    // A missing close inside the window.
    const gap = datedBars({ closes: closes.map((close, i) => (i === 23 ? null : close)), volumes });
    assert.deepEqual(await returnsOf('005930.KS', { candles: async () => gap, now: () => NOW_MS }), NO_RETURNS);
  });
  // The reader fails.
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    assert.deepEqual(await returnsOf('AAPL', { candles: async () => { throw new Error('reader failed'); } }), NO_RETURNS);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /AAPL.*reader failed/);
});

test('measuredReturns stops asking once the run\'s time budget for bars is used up', async () => {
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
    const first = await mod.measuredReturns('A', { candles: slow, now: () => NOW_MS, budgetMs: 20, spent });
    assert.ok(Number.isFinite(first.ret5), 'the first request runs');
    assert.ok(spent.ms >= 20, `spent ${spent.ms} ms`);
    assert.deepEqual(await mod.measuredReturns('B', { candles: slow, now: () => NOW_MS, budgetMs: 20, spent }), NO_RETURNS);
  } finally {
    console.warn = original;
  }
  assert.equal(asked, 1);
  assert.match(warnings.at(-1), /B: not fetched, the 0 s budget for daily bars is used up/);
});

test('the pool score that ranks the fallback rotation is null for an entry with no metrics', () => {
  assert.equal(mod.poolScore('NASDAQ 100', 'No Such Company Zzz'), null);
  assert.equal(mod.poolScore('NO_SUCH_MARKET', 'Apple'), null);
});

test('Yahoo is asked for a share class with a dash, and for a Korean stock as it is', () => {
  assert.equal(mod.yahooSymbol('BRK.B'), 'BRK-B');
  assert.equal(mod.yahooSymbol('AAPL'), 'AAPL');
  assert.equal(mod.yahooSymbol('005930.KS'), '005930.KS');
  assert.equal(mod.yahooSymbol('247540.KQ'), '247540.KQ');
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

// --- The last close of the table as a price ----------------------------------------------------------------

test('a price belongs to the session that was the newest at its time', () => {
  // Daily bars: midnight UTC names the day, for KIS also that of a US stock; 09:30 in New York is Yahoo's.
  assert.equal(mod.newestSessionOf('2026-12-23T00:00:00.000Z', 'KR'), '2026-12-23');
  assert.equal(mod.newestSessionOf('2026-12-22T00:00:00.000Z', 'US'), '2026-12-22');
  assert.equal(mod.newestSessionOf('2026-12-22T14:30:00.000Z', 'US'), '2026-12-22');
  // Any other time: the session of that day once it has opened, an earlier one before.
  assert.equal(mod.newestSessionOf('2026-12-23T05:00:00.000Z', 'KR'), '2026-12-23', '14:00 in Seoul');
  assert.equal(mod.newestSessionOf('2026-12-22T23:30:00.000Z', 'KR'), '2026-12-22', '08:30 in Seoul on the 23rd');
  assert.equal(mod.newestSessionOf('2026-12-22T14:29:59.000Z', 'US'), '2026-12-21', 'a second before the opening');
  assert.equal(mod.newestSessionOf('2026-12-23T02:00:00.000Z', 'US'), '2026-12-22', '21:00 in New York');
  assert.equal(mod.newestSessionOf('2026-07-01T13:30:00.000Z', 'US'), '2026-07-01', 'summer time');
});

const KR_CLOSE = { close: 70000, day: '2026-12-23', country: 'KR' };
const US_CLOSE = { close: 258.65, day: '2026-12-22', country: 'US' };
const SETTLED_AT = Date.parse('2026-12-23T12:00:00.000Z');
const settle = (info, options) => {
  const fields = mod.settledPriceFields(info, { nowMs: SETTLED_AT, ...options });
  return fields && mod.currentPriceFields({ ...info, ...fields });
};
const found = (currentPrice, currentPriceAsOf) => ({ currentPrice, currentPriceAsOf, priceAsOf: currentPriceAsOf });

test('a pick without a price takes the last close of its bars, dated like a daily bar', () => {
  assert.deepEqual(settle({}, { lastClose: KR_CLOSE }), { currentPrice: 70000, priceAsOf: '2026-12-23T00:00:00.000Z' });
  assert.deepEqual(settle({ currentPrice: null, previousClose: 69000 }, { lastClose: US_CLOSE }), { currentPrice: 258.65, priceAsOf: '2026-12-22T14:30:00.000Z' });
  assert.deepEqual(settle({}, { lastClose: { ...US_CLOSE, day: '2026-07-01' } }), { currentPrice: 258.65, priceAsOf: '2026-07-01T13:30:00.000Z' });
  assert.equal(settle({}, {}), null, 'without any source the price stays unknown');
});

test('a price from an earlier session than the bars is replaced, and a newer one never is', () => {
  const korean = [
    ['2026-12-22T00:00:00.000Z', true, 'the daily bar of the day before'],
    ['2026-12-22T23:30:00.000Z', true, 'fetched before the opening'],
    ['2026-12-23T00:00:00.000Z', false, 'the official close of the same day'],
    ['2026-12-23T11:59:00.000Z', false, 'a quote of this run'],
    ['2026-12-24T00:00:00.000Z', false, 'a later bar'],
    [null, false, 'a price without a time cannot be compared'],
  ];
  for (const [asOf, replaced, label] of korean) {
    const expected = replaced ? { currentPrice: 70000, priceAsOf: '2026-12-23T00:00:00.000Z' } : null;
    assert.deepEqual(settle(found(69000, asOf), { lastClose: KR_CLOSE }), expected, label);
  }
  const american = [
    ['2026-12-21T14:30:00.000Z', true, 'Yahoo is a day behind'],
    ['2026-12-22T14:00:00.000Z', true, 'fetched half an hour before the opening'],
    ['2026-12-22T14:30:00.000Z', false, 'the bar of the same day'],
    ['2026-12-22T00:00:00.000Z', false, 'the same day from KIS'],
    ['2026-12-23T11:59:00.000Z', false, 'a quote of this morning is the close of the 22nd'],
  ];
  for (const [asOf, replaced, label] of american) {
    assert.equal(settle(found(255.56, asOf), { lastClose: US_CLOSE })?.currentPrice ?? null, replaced ? 258.65 : null, label);
  }
});

test('the last close comes before the price of an earlier run, unless that one is newer', () => {
  const carriedFrom = priceAsOf => settle({ currentPrice: null }, { lastClose: KR_CLOSE, previous: { currentPrice: 68000, priceAsOf } });
  const fromTable = { currentPrice: 70000, priceAsOf: '2026-12-23T00:00:00.000Z' };
  assert.deepEqual(carriedFrom('2026-12-22T00:00:00.000Z'), fromTable);
  assert.deepEqual(carriedFrom('2026-12-23T00:00:00.000Z'), fromTable, 'the same session, read earlier');
  // The table is behind: the earlier run saw a later session.
  assert.deepEqual(settle({}, { lastClose: { ...KR_CLOSE, day: '2026-12-22' }, previous: { currentPrice: 68000, priceAsOf: '2026-12-23T00:00:00.000Z' } }), { currentPrice: 68000, priceAsOf: '2026-12-23T00:00:00.000Z' });
  // A market without a table keeps the price with its own time, as before.
  assert.deepEqual(settle({}, { previous: { currentPrice: 68000, priceAsOf: '2026-12-20T00:00:00.000Z' } }), { currentPrice: 68000, priceAsOf: '2026-12-20T00:00:00.000Z' });
});

test('the price budget ends the waiting and says so once', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = message => warnings.push(message);
  try {
    const quick = mod.createPriceBudget(60_000);
    let done = false;
    await quick.wait(async () => { done = true; });
    assert.deepEqual([done, quick.spent()], [true, false]);
    assert.ok(quick.msLeft() > 50_000);
    await assert.rejects(quick.wait(async () => { throw new Error('a lookup failed'); }), /a lookup failed/);

    const budget = mod.createPriceBudget(20);
    let finish;
    await budget.wait(() => new Promise(resolve => { finish = resolve; })); // it hangs, and the run goes on
    while (!budget.spent()) await new Promise(resolve => setTimeout(resolve, 1));
    finish();
    assert.equal(budget.msLeft(), 0);
    let asked = false;
    await budget.wait(async () => { asked = true; });
    assert.equal(asked, false, 'nothing is started after the budget');
  } finally {
    console.warn = original;
  }
  assert.deepEqual(warnings, ['[PRICE] the budget of 0 s is used up; the lookups that are left are skipped']);
});
