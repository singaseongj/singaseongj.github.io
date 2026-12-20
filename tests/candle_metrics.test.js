// Tests for src/data/candleMetrics.js and for the candle reader that uses it.
//
// The faults they guard against: a data provider returns a bar without a close
// (Yahoo sends null for a bar that is not final, or for a session it misses).
// Read as a number that is 0, the return against the previous bar becomes exactly
// -100 %; in December 2026, 116 Korean stocks were scored from such figures.
// Dropped instead, the bars after it move up one place, and a "5-day" return
// compares against six sessions back. A series of a suspended stock can still
// arrive with weeks of bars, and Yahoo can list the running session twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  alignSeries,
  computeCandleMetrics,
  hasPricedBar,
  isPositivePrice,
  measureSeries,
  nearestPricedBarIndex,
  sanitizeReturn,
} from '../src/data/candleMetrics.js';

// The candle reader chooses its providers from these variables when it is loaded, which
// happens inside the tests below. The publish job runs the tests with the real keys set.
// They are removed here so the tests take the same path everywhere and no key can reach
// the stand-in fetch.
for (const name of ['FINNHUB_API_KEY', 'TWELVEDATA_API_KEY', 'FMP_KEY', 'POLYGON_API_KEY', 'CANDLES_PROVIDER_ORDER_US', 'CANDLES_PROVIDER_ORDER_KR', 'CACHE_TTL_MS']) {
  delete process.env[name];
}

// 25 rising closes (100, 101, ... 124) with volumes that grow by 10 a day.
const CLOSES = Array.from({ length: 25 }, (_, i) => 100 + i);
const VOLUMES = Array.from({ length: 25 }, (_, i) => 1000 + i * 10);

// The formulas as tools/buildPoolsTrendy.js had them, with no check of the input.
function metricsWithoutChecks(c, v) {
  const n = c.length;
  const ret5 = (c[n - 1] - c[n - 6]) / c[n - 6] * 100;
  const ret20 = (c[n - 1] - c[n - 21]) / c[n - 21] * 100;
  const rets = [];
  for (let i = n - 20; i < n; i += 1) rets.push((c[i] - c[i - 1]) / c[i - 1]);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const avg = (arr, s, e) => arr.slice(s, e).reduce((a, b) => a + b, 0) / (e - s);
  const v5 = avg(v, n - 5, n);
  const v20avg = avg(v, n - 20, n);
  return { ret5, ret20, vol20: Math.sqrt(variance), turnover: v5 / v20avg, adv20: v20avg, close: c[n - 1] };
}

const NO_METRICS = { ret5: null, ret20: null, vol20: null, turnover: null, adv20: null, close: null };

test('isPositivePrice accepts only finite numbers above zero', () => {
  for (const value of [0.01, 1, 179000, 27406.295]) assert.equal(isPositivePrice(value), true);
  for (const value of [0, -1, NaN, Infinity, null, undefined, '', '100', {}, []]) assert.equal(isPositivePrice(value), false);
});

test('alignSeries keeps every bar in its place, with null for a missing close', () => {
  const aligned = alignSeries({
    c: [100, null, 102, 0, 104, NaN, -5, undefined, '', 109, '110.5'],
    v: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, '20'],
  });
  assert.deepEqual(aligned.c, [100, null, 102, null, 104, null, null, null, null, 109, 110.5]);
  assert.deepEqual(aligned.v, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.equal(aligned.t, null);
});

test('alignSeries gives null for a volume that is not a finite number of at least 0', () => {
  const aligned = alignSeries({ c: [100, 101, 102, 103], v: [null, NaN, -3] });
  assert.deepEqual(aligned.c, [100, 101, 102, 103]);
  assert.deepEqual(aligned.v, [null, null, null, null]);
});

test('alignSeries returns empty arrays for missing or malformed input, and hasPricedBar needs one real close', () => {
  for (const input of [undefined, null, {}, { c: 'x', v: 5 }]) {
    const aligned = alignSeries(input);
    assert.deepEqual([aligned.c, aligned.v, aligned.t], [[], [], null]);
    assert.equal(hasPricedBar(aligned), false);
  }
  assert.equal(hasPricedBar(alignSeries({ c: [null, 0], v: [1, 2] })), false);
  assert.equal(hasPricedBar(alignSeries({ c: [null, 5], v: [1, 2] })), true);
});

// Daily bar times at 09:00 in Seoul (00:00 UTC), with Yahoo's offset for Seoul.
const KST = 9 * 3600;
const DAY = 86_400;
const dayStart = isoDate => Date.parse(`${isoDate}T00:00:00Z`) / 1000;

test('alignSeries puts dated bars in order and keeps only the later bar of a day', () => {
  // Yahoo listing the running session twice: the last two bars fall on 12-18 in Seoul.
  const t = [dayStart('2026-12-16'), dayStart('2026-12-17'), dayStart('2026-12-18'), dayStart('2026-12-18') + 6 * 3600];
  const aligned = alignSeries({ t, c: [100, 101, 102, 102], v: [10, 11, 31170, 32422], gmtoffset: KST, lastTradeTime: t[3] });
  assert.deepEqual(aligned.c, [100, 101, 102]);
  assert.deepEqual(aligned.v, [10, 11, 32422]);
  assert.deepEqual(aligned.t, [t[0], t[1], t[3]]);
  assert.equal(aligned.gmtoffset, KST);
  assert.equal(aligned.lastTradeTime, t[3]);
  // Out of order bars are sorted; times that cannot be read leave the series undated.
  assert.deepEqual(alignSeries({ t: [t[1], t[0]], c: [101, 100], v: [1, 2] }).c, [100, 101]);
  assert.equal(alignSeries({ t: [t[0], null], c: [100, 101], v: [1, 2] }).t, null);
});

test('computeCandleMetrics gives the same figures as the unchecked formulas on a clean series', () => {
  const expected = metricsWithoutChecks(CLOSES, VOLUMES);
  const actual = computeCandleMetrics(CLOSES, VOLUMES);
  for (const key of Object.keys(expected)) {
    assert.ok(Math.abs(actual[key] - expected[key]) < 1e-12, `${key}: ${actual[key]} against ${expected[key]}`);
  }
  // Worked by hand: the last close is 124, five bars earlier 119, twenty bars earlier 104.
  assert.ok(Math.abs(actual.ret5 - (5 / 119) * 100) < 1e-12);
  assert.ok(Math.abs(actual.ret20 - (20 / 104) * 100) < 1e-12);
  assert.equal(actual.close, 124);
});

test('a missing last close gives no figure, where the unchecked formulas gave exactly -100 %', () => {
  const closes = [...CLOSES.slice(0, 24), null];
  const unchecked = metricsWithoutChecks(closes, VOLUMES);
  assert.equal(unchecked.ret5, -100);
  assert.equal(unchecked.ret20, -100);
  // One -100 % day among twenty gives a daily volatility near 0.22, the value seen in the published file.
  assert.ok(unchecked.vol20 > 0.21 && unchecked.vol20 < 0.23, `vol20 ${unchecked.vol20}`);

  assert.deepEqual(computeCandleMetrics(closes, VOLUMES), NO_METRICS);
});

test('a missing close inside the window gives no figure, where dropping the bar stretched the window', () => {
  // The close of the session before the last one is missing.
  const closes = [...CLOSES];
  closes[23] = null;
  const aligned = alignSeries({ c: closes, v: VOLUMES });
  assert.deepEqual(computeCandleMetrics(aligned.c, aligned.v), NO_METRICS);
  // Dropping the bar gave a "5-day" return over six sessions: 124 against 118 instead of 119.
  const dropped = closes.filter(close => close !== null);
  const stretched = computeCandleMetrics(dropped, VOLUMES.slice(0, 24));
  assert.ok(Math.abs(stretched.ret5 - (6 / 118) * 100) < 1e-12);
});

// 25 daily bars ending on the given day, each a calendar day apart, in Seoul time.
function datedSeries(lastIsoDate, extra = {}) {
  const last = dayStart(lastIsoDate);
  const t = Array.from({ length: 25 }, (_, i) => last - (24 - i) * DAY);
  return alignSeries({ t, c: CLOSES, v: VOLUMES, gmtoffset: KST, lastTradeTime: last + 6 * 3600, ...extra });
}
const NOW = Date.parse('2026-12-18T08:00:00Z'); // 17:00 in Seoul, after the close

test('measureSeries gives the figures of current dated bars', () => {
  const measured = measureSeries(datedSeries('2026-12-18'), { now: NOW });
  assert.equal(measured.unknownReason, null);
  assert.deepEqual({ ...measured, unknownReason: undefined }, { ...computeCandleMetrics(CLOSES, VOLUMES), unknownReason: undefined });
});

test('measureSeries gives nothing for undated bars, old bars, an old last trade or bars without trading', () => {
  assert.equal(measureSeries(alignSeries({ c: CLOSES, v: VOLUMES }), { now: NOW }).unknownReason, 'the bars have no dates');
  const old = measureSeries(datedSeries('2026-12-08'), { now: NOW });
  assert.equal(old.ret5, null);
  assert.equal(old.unknownReason, 'the last bar is from 2026-12-08');
  // Placeholder bars of a suspended stock run up to today, but the last trade is long ago.
  const suspended = measureSeries(datedSeries('2026-12-18', { lastTradeTime: Date.parse('2025-03-21T06:30:00Z') / 1000 }), { now: NOW });
  assert.equal(suspended.ret20, null);
  assert.equal(suspended.unknownReason, 'the last trade was on 2025-03-21');
  const idle = datedSeries('2026-12-18', { v: [...VOLUMES.slice(0, 20), 0, 0, 0, 0, 0] });
  assert.equal(measureSeries(idle, { now: NOW }).unknownReason, 'no trading in the last 5 bars');
  assert.equal(measureSeries(null, { now: NOW }).unknownReason, 'no bars');
});

test('measureSeries leaves out today\'s bar while it has no close, but not an older one', () => {
  // Before the open the running session can be listed without a close.
  const today = datedSeries('2026-12-18', { c: [...CLOSES.slice(0, 24), null] });
  const before = measureSeries(today, { now: Date.parse('2026-12-17T23:30:00Z') }); // 08:30 in Seoul
  assert.equal(before.unknownReason, null);
  assert.equal(before.close, 123);
  assert.ok(Math.abs(before.ret5 - (5 / 118) * 100) < 1e-12);
  // A day later the same bar is a missing close, and nothing is computed.
  assert.equal(measureSeries(today, { now: Date.parse('2026-12-18T23:30:00Z') }).ret5, null);
});

test('fewer than 21 bars, or a bad close among the last 21, gives no figure', () => {
  assert.deepEqual(computeCandleMetrics(CLOSES.slice(0, 20), VOLUMES.slice(0, 20)), NO_METRICS);
  assert.deepEqual(computeCandleMetrics([], []), NO_METRICS);
  assert.deepEqual(computeCandleMetrics(null, null), NO_METRICS);
  for (const bad of [null, 0, NaN, -1, '110']) {
    const closes = [...CLOSES];
    closes[10] = bad; // inside the last 21 of 25
    assert.deepEqual(computeCandleMetrics(closes, VOLUMES), NO_METRICS, `bad close ${bad}`);
  }
  // A bad close before the last 21 bars is not used and does not matter.
  const older = [...CLOSES];
  older[2] = null;
  assert.equal(computeCandleMetrics(older, VOLUMES).close, 124);
});

test('missing or zero volumes leave turnover and adv20 empty and keep the price figures', () => {
  for (const volumes of [undefined, [], VOLUMES.slice(0, 10), Array(25).fill(0), [...VOLUMES.slice(0, 24), null]]) {
    const metrics = computeCandleMetrics(CLOSES, volumes);
    assert.equal(metrics.turnover, null);
    assert.equal(metrics.adv20, null);
    assert.equal(metrics.close, 124);
    assert.ok(Number.isFinite(metrics.ret5) && Number.isFinite(metrics.ret20) && Number.isFinite(metrics.vol20));
  }
});

test('sanitizeReturn treats a loss of 100 % or more as unknown', () => {
  assert.equal(sanitizeReturn(-100), null);
  assert.equal(sanitizeReturn(-100.0001), null);
  assert.equal(sanitizeReturn(-250), null);
  assert.equal(sanitizeReturn(-99.99), -99.99);
  assert.equal(sanitizeReturn(0), 0);
  assert.equal(sanitizeReturn(16.64), 16.64);
  for (const value of [null, undefined, NaN, Infinity, '5']) assert.equal(sanitizeReturn(value), null);
});

test('nearestPricedBarIndex skips a bar without a close even when it is the nearest', () => {
  const day = 86400;
  const timestamps = [1 * day, 2 * day, 3 * day, 4 * day];
  // The newest bar has no close yet: the answer is the bar before it.
  assert.equal(nearestPricedBarIndex(timestamps, [48000, 48200, 48400, null], 4 * day), 2);
  assert.equal(nearestPricedBarIndex(timestamps, [48000, null, 0, null], 4 * day), 0);
  assert.equal(nearestPricedBarIndex(timestamps, [48000, 48200, 48400, 48600], 2.4 * day), 1);
  assert.equal(nearestPricedBarIndex(timestamps, [null, null, null, null], 4 * day), -1);
  assert.equal(nearestPricedBarIndex([], [], 4 * day), -1);
  assert.equal(nearestPricedBarIndex(null, null, 4 * day), -1);
});

test('getCandles keeps a missing close in its place, also for a series read from the cache', async t => {
  // A cached Yahoo series whose newest bar has no close, as it was stored in December 2026.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'candles-'));
  const cacheDir = path.join(dir, 'data', 'cache', 'candles', 'yahoo');
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(path.join(cacheDir, '005930.KS.json'), JSON.stringify({ c: [...CLOSES.slice(0, 24), null], v: VOLUMES }));
  writeFileSync(path.join(cacheDir, '000660.KS.json'), JSON.stringify({ c: [null, null], v: [1, 2] }));

  const originalCwd = process.cwd();
  const originalFetch = globalThis.fetch;
  process.chdir(dir);
  // No network: a provider that has no cached file fails, and the reader moves on to the next one.
  globalThis.fetch = async () => {
    throw new Error('network is off in this test');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  const { getCandles } = await import('../src/data/candles.js');
  const candles = await getCandles('005930.KS');
  assert.equal(candles.source, 'yahoo');
  assert.equal(candles.c.length, 25);
  assert.equal(candles.v.length, 25);
  assert.equal(candles.c.at(-1), null);
  assert.ok(candles.c.slice(0, 24).every(isPositivePrice));
  // The last close is missing, so nothing is computed from this series.
  assert.deepEqual(computeCandleMetrics(candles.c, candles.v), NO_METRICS);

  // A cached series with no real close at all is not an answer.
  assert.equal(await getCandles('000660.KS'), null);
});

test('a Yahoo series is requested for two months and arrives with its bar times, offset and last trade', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'candles-yahoo-'));
  const originalCwd = process.cwd();
  const originalFetch = globalThis.fetch;
  process.chdir(dir);
  const requested = [];
  // 42 daily bars, the newest without a close.
  const closes = [...Array.from({ length: 41 }, (_, i) => 200 + i), null];
  const volumes = Array.from({ length: 42 }, (_, i) => 5000 + i);
  const times = Array.from({ length: 42 }, (_, i) => dayStart('2026-11-07') + i * DAY + 14.5 * 3600);
  globalThis.fetch = async url => {
    requested.push(String(url));
    const meta = { gmtoffset: -18000, regularMarketTime: times[41] + 3600 };
    const body = { chart: { result: [{ meta, timestamp: times, indicators: { quote: [{ close: closes, volume: volumes }] } }] } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  const { getCandles } = await import('../src/data/candles.js');
  // A US symbol with no provider key set in the environment goes to Yahoo first.
  const candles = await getCandles('ZZTEST');
  assert.equal(candles.source, 'yahoo');
  assert.equal(requested.length, 1);
  assert.match(requested[0], /\/v8\/finance\/chart\/ZZTEST\?range=2mo&interval=1d$/);
  assert.equal(candles.c.length, 42);
  assert.equal(candles.c.at(-1), null);
  assert.deepEqual(candles.t, times);
  assert.equal(candles.gmtoffset, -18000);
  assert.equal(candles.lastTradeTime, times[41] + 3600);

  // On the day of that bar (New York time) it is the session that has not closed yet.
  const sameDay = measureSeries(candles, { now: (times[41] + 4 * 3600) * 1000 });
  assert.equal(sameDay.unknownReason, null);
  assert.ok(Math.abs(sameDay.ret5 - (5 / 235) * 100) < 1e-12);
  assert.ok(Math.abs(sameDay.ret20 - (20 / 220) * 100) < 1e-12);
});

test('a fresh read asks the provider even when a stored series exists, and stores the answer with its fetch time', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'candles-fresh-'));
  const cacheFile = path.join(dir, 'data', 'cache', 'candles', 'yahoo', 'ZZFRESH.json');
  mkdirSync(path.dirname(cacheFile), { recursive: true });
  // A stored series from an earlier run: lower prices than the provider has now.
  writeFileSync(cacheFile, JSON.stringify({ c: CLOSES, v: VOLUMES }));

  const originalCwd = process.cwd();
  const originalFetch = globalThis.fetch;
  process.chdir(dir);
  let requests = 0;
  let providerUp = true;
  const newCloses = CLOSES.map(close => close + 50);
  globalThis.fetch = async () => {
    requests += 1;
    if (!providerUp) throw new Error('provider is down in this test');
    const body = { chart: { result: [{ indicators: { quote: [{ close: newCloses, volume: VOLUMES }] } }] } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  const { getCandles } = await import('../src/data/candles.js');

  // Without fresh, the stored series is returned and nothing is requested.
  const stored = await getCandles('ZZFRESH');
  assert.equal(requests, 0);
  assert.equal(stored.c.at(-1), 124);

  const fresh = await getCandles('ZZFRESH', { fresh: true });
  assert.equal(requests, 1);
  assert.equal(fresh.source, 'yahoo');
  assert.equal(fresh.c.at(-1), 174);
  const { readFileSync } = await import('node:fs');
  const written = JSON.parse(readFileSync(cacheFile, 'utf8'));
  assert.equal(written.c.at(-1), 174);
  assert.ok(Number.isFinite(Date.parse(written.fetchedAt)), 'the stored series carries its fetch time');

  // With the provider down a fresh read gives nothing. It does not fall back to the stored series.
  providerUp = false;
  assert.equal(await getCandles('ZZFRESH', { fresh: true }), null);
});

test('an answer without any close is not stored over a good series, and one answer resets the error count', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'candles-store-'));
  const cacheFile = path.join(dir, 'data', 'cache', 'candles', 'yahoo', 'ZZKEEP.json');
  mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, JSON.stringify({ c: CLOSES, v: VOLUMES }));
  const originalCwd = process.cwd();
  const originalFetch = globalThis.fetch;
  process.chdir(dir);
  let answer = 'empty';
  globalThis.fetch = async () => {
    if (answer === 'fail') throw new Error('provider is down in this test');
    const close = answer === 'empty' ? CLOSES.map(() => null) : CLOSES;
    const body = { chart: { result: [{ indicators: { quote: [{ close, volume: VOLUMES }] } }] } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  const { getCandles, providerState } = await import('../src/data/candles.js');
  const { readFileSync } = await import('node:fs');
  assert.equal(await getCandles('ZZKEEP', { fresh: true }), null);
  assert.deepEqual(JSON.parse(readFileSync(cacheFile, 'utf8')).c, CLOSES, 'the stored series is kept');

  answer = 'fail';
  providerState.yahoo.errors = 0;
  providerState.yahoo.coolUntil = 0;
  assert.equal(await getCandles('ZZKEEP', { fresh: true }), null);
  assert.ok(providerState.yahoo.errors > 0);
  answer = 'good';
  assert.equal((await getCandles('ZZKEEP', { fresh: true })).c.at(-1), 124);
  assert.equal(providerState.yahoo.errors, 0, 'an answer resets the count of failures in a row');
});
