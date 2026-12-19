// Tests for src/data/candleMetrics.js and for the candle reader that uses it.
//
// The fault they guard against: a data provider returns a bar without a close
// (Yahoo sends null for a bar that is not final). Read as a number that is 0, and
// the return against the previous bar becomes exactly -100 %. In December 2026,
// 116 Korean stocks were scored from such figures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanSeries,
  computeCandleMetrics,
  isPositivePrice,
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

test('cleanSeries drops bars without a real close and keeps closes and volumes aligned', () => {
  const cleaned = cleanSeries({
    c: [100, null, 102, 0, 104, NaN, -5, undefined, '', 109, '110.5'],
    v: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, '20'],
  });
  assert.deepEqual(cleaned.c, [100, 102, 104, 109, 110.5]);
  assert.deepEqual(cleaned.v, [10, 12, 14, 19, 20]);
});

test('cleanSeries keeps a bar whose volume is unusable, with volume 0', () => {
  const cleaned = cleanSeries({ c: [100, 101, 102, 103], v: [null, NaN, -3] });
  assert.deepEqual(cleaned.c, [100, 101, 102, 103]);
  assert.deepEqual(cleaned.v, [0, 0, 0, 0]);
});

test('cleanSeries returns empty arrays for missing or malformed input', () => {
  for (const input of [undefined, null, {}, { c: 'x', v: 5 }, { c: [null, 0], v: [1, 2] }]) {
    assert.deepEqual(cleanSeries(input), { c: [], v: [] });
  }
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

test('after cleanSeries the figures come from the bars that do have a close', () => {
  const cleaned = cleanSeries({ c: [...CLOSES.slice(0, 24), null], v: VOLUMES });
  assert.equal(cleaned.c.length, 24);
  const metrics = computeCandleMetrics(cleaned.c, cleaned.v);
  // The last real close is 123: 118 five bars earlier and 103 twenty bars earlier.
  assert.ok(Math.abs(metrics.ret5 - (5 / 118) * 100) < 1e-12);
  assert.ok(Math.abs(metrics.ret20 - (20 / 103) * 100) < 1e-12);
  assert.equal(metrics.close, 123);
  assert.ok(metrics.vol20 < 0.01, `vol20 ${metrics.vol20}`);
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

test('getCandles never returns a bar without a close, also for a series read from the cache', async t => {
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
  assert.equal(candles.c.length, 24);
  assert.equal(candles.v.length, 24);
  assert.ok(candles.c.every(isPositivePrice));
  assert.equal(candles.c.at(-1), 123);

  // A cached series with no real close at all is not an answer.
  assert.equal(await getCandles('000660.KS'), null);
});

test('a Yahoo series is requested for two months, and its bar without a close is dropped', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'candles-yahoo-'));
  const originalCwd = process.cwd();
  const originalFetch = globalThis.fetch;
  process.chdir(dir);
  const requested = [];
  // 42 daily bars, the newest without a close.
  const closes = [...Array.from({ length: 41 }, (_, i) => 200 + i), null];
  const volumes = Array.from({ length: 42 }, (_, i) => 5000 + i);
  globalThis.fetch = async url => {
    requested.push(String(url));
    const body = { chart: { result: [{ indicators: { quote: [{ close: closes, volume: volumes }] } }] } };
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
  assert.equal(candles.c.length, 41);
  assert.equal(candles.c.at(-1), 240);

  const metrics = computeCandleMetrics(candles.c, candles.v);
  assert.ok(Math.abs(metrics.ret5 - (5 / 235) * 100) < 1e-12);
  assert.ok(Math.abs(metrics.ret20 - (20 / 220) * 100) < 1e-12);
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
