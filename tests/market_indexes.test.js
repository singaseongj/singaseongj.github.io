// Offline tests for fetchMarketIndexes.js. No network: fetch is injected or the
// offline mode is used, and every output goes to a temp directory.
//
// The previous close tests replay Yahoo chart responses that were recorded from the
// live API. tests/fixtures/market_indexes/README.md says when each was recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  INDEX_DEFS,
  PREV_CLOSE_BASIS,
  buildIndexItem,
  buildLivePayload,
  closesAgree,
  collectIndexItems,
  exitCodeFor,
  formatSeoulIso,
  mergeWithCache,
  parseNaverRealtime,
  parseYahooChart,
  previousCloseFromBars,
  previousCloseFromChangePercent,
  previousCloseFromMeta,
  resolvePreviousClose,
  writeJsonAtomic,
  yahooChartUrl,
  yahooQuoteFromCharts,
} from '../fetchMarketIndexes.js';

const execFileP = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'fetchMarketIndexes.js');
const SAMPLE = path.join(REPO_ROOT, 'data', 'sample_market_data.json');
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'market_indexes');
const CHILD_TIMEOUT_MS = 120_000;

const KEYS = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];
const CONTRACT_FIELDS = ['key', 'label', 'symbol', 'price', 'prevClose', 'change', 'changePct', 'unit', 'asOf', 'stale', 'source'];
// Fixture file names (the Yahoo symbols without the caret), in contract order.
const FIXTURE_NAMES = ['KS11', 'KQ11', 'GSPC', 'NDX'];
const noDelay = async () => {};
const silent = () => {};

// Recorded captures. See tests/fixtures/market_indexes/README.md.
const CAPTURE_0753 = '2026-12-18T0753Z'; // all four indexes, range=1d and range=5d
const CAPTURE_0511 = '2026-12-18T0511Z'; // ^KQ11 only: its 12-17 daily bar has no close
const CAPTURE_0007 = '2026-12-20T0007Z'; // ^KQ11 only: its range=1d meta is a session behind

// Daily changes in the 07:53 UTC capture, worked out by hand from the recorded daily bars:
//   KOSPI       5150.48   against the 12-17 close  5153.66
//   KOSDAQ       746.92   against the 12-17 close   743.46
//   S&P 500     7196.60   against the 12-16 close  6974.08  (the last session was 12-17)
//   NASDAQ 100 27406.295  against the 12-16 close 26252.682 (the last session was 12-17)
const EXPECTED_0753 = [
  { key: 'KOSPI', price: 5150.48, prevClose: 5153.66, change: -3.18, changePct: -0.06, asOf: '2026-12-18T15:32:30+09:00' },
  { key: 'KOSDAQ', price: 746.92, prevClose: 743.46, change: 3.46, changePct: 0.47, asOf: '2026-12-18T15:32:20+09:00' },
  { key: 'S&P 500', price: 7196.6, prevClose: 6974.08, change: 222.52, changePct: 3.19, asOf: '2026-12-18T07:04:54+09:00' },
  { key: 'NASDAQ 100', price: 27406.295, prevClose: 26252.682, change: 1153.61, changePct: 4.39, asOf: '2026-12-18T07:15:59+09:00' },
];
// Close of the daily bar before the session, as the range=5d responses of that capture hold it.
const BAR_CLOSES_0753 = [5153.66015625, 743.4600219726562, 6974.080078125, 26252.6796875];

// A fresh copy of one recorded response, so a test may edit it.
function recorded(capture, name) {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, capture, `${name}.json`), 'utf8'));
}

// A copy of a recorded response with `edit(result)` applied to its chart result.
// Tests that use it say "edited" in their name.
function edited(capture, name, edit) {
  const json = recorded(capture, name);
  edit(json.chart.result[0]);
  return json;
}

// Fake fetch: `route(url)` returns a JSON body, or an Error to simulate a failed request.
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

// Route that answers Yahoo chart URLs from a recorded capture. `overrides` maps
// "<name>.<range>" (for example "KS11.1d") to another body, or to an Error for a
// failed request. Every other URL fails, Naver included.
function captureRoute(capture, overrides = {}) {
  return url => {
    const match = /\/v8\/finance\/chart\/%5E([A-Z0-9]+)\?range=(1d|5d)&interval=1d$/.exec(url);
    if (!match) return new Error(`no recorded response for ${url}`);
    const name = `${match[1]}.${match[2]}`;
    return Object.hasOwn(overrides, name) ? overrides[name] : recorded(capture, name);
  };
}

// Overrides for captureRoute that fail one range of every symbol.
function failRange(range) {
  return Object.fromEntries(FIXTURE_NAMES.map(name => [`${name}.${range}`, new Error(`range=${range} down (test)`)]));
}

// Collect items from a route and keep what was requested, warned and logged.
async function collect(route) {
  const { fetchImpl, calls } = fakeFetch(route);
  const warnings = [];
  const logs = [];
  const items = await collectIndexItems({
    fetchImpl, delay: noDelay, warn: line => warnings.push(line), log: line => logs.push(line),
  });
  return { items, calls, warnings, logs };
}

function naverBody({ nv, cv }) {
  return {
    result: {
      areas: [{ name: 'SERVICE_INDEX', datas: [{ cd: 'KOSDAQ', nv, cv, cr: 0, localTradedAt: '2026-12-10T15:30:00+09:00' }] }],
    },
  };
}

// A last good file that carries the previous-session marker.
const cachedKospi = {
  lastUpdated: '2026-12-09T15:40:00+09:00',
  prevCloseBasis: 'previous-session',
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

// ---------------------------------------------------------------------------
// Yahoo: quote fields
// ---------------------------------------------------------------------------

test('parseYahooChart reads price, asOf and currency from the meta, and no previous close', () => {
  const expected = { price: 5150.48, asOf: '2026-12-18T15:32:30+09:00', currency: 'KRW' };
  // Both ranges carry the same quote fields, so either response can supply the price.
  assert.deepEqual(parseYahooChart(recorded(CAPTURE_0753, 'KS11.1d')), expected);
  assert.deepEqual(parseYahooChart(recorded(CAPTURE_0753, 'KS11.5d')), expected);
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
    chart: { result: [{ meta: { regularMarketPrice: 100, currency: '  ', regularMarketTime: 'soon' } }] },
  });
  assert.deepEqual(quote, { price: 100, asOf: null, currency: null });
});

test('Yahoo chart URL encodes the caret and names the range, which has no default', () => {
  assert.equal(
    yahooChartUrl('^KS11', '1d'),
    'https://query1.finance.yahoo.com/v8/finance/chart/%5EKS11?range=1d&interval=1d',
  );
  assert.equal(
    yahooChartUrl('^KS11', '5d'),
    'https://query1.finance.yahoo.com/v8/finance/chart/%5EKS11?range=5d&interval=1d',
  );
  // chartPreviousClose means something else for every range, so an unknown one is refused.
  assert.throws(() => yahooChartUrl('^KS11'), RangeError);
  assert.throws(() => yahooChartUrl('^KS11', '1mo'), RangeError);
});

// ---------------------------------------------------------------------------
// Yahoo: previous close from the range=1d meta
// ---------------------------------------------------------------------------

test('previousCloseFromMeta reads chartPreviousClose from the recorded range=1d responses', () => {
  FIXTURE_NAMES.forEach((name, i) => {
    assert.equal(previousCloseFromMeta(recorded(CAPTURE_0753, `${name}.1d`)).value, EXPECTED_0753[i].prevClose, name);
  });
});

test('previousCloseFromMeta gives no answer for the recorded range=5d responses', () => {
  for (const name of FIXTURE_NAMES) {
    const answer = previousCloseFromMeta(recorded(CAPTURE_0753, `${name}.5d`));
    assert.equal(answer.value, null, name);
    assert.match(answer.note, /range is "5d", not "1d"/);
  }
});

test('previousCloseFromMeta on edited fixtures: range and chartPreviousClose rules', () => {
  const oneDay = edit => previousCloseFromMeta(edited(CAPTURE_0753, 'KS11.1d', edit)).value;
  // No range field: the request was for 1d and nothing says otherwise.
  assert.equal(oneDay(result => { delete result.meta.range; }), 5153.66);
  // A range field with any other value, null included, means the response is not a one-day chart.
  assert.equal(oneDay(result => { result.meta.range = '5d'; }), null);
  assert.equal(oneDay(result => { result.meta.range = null; }), null);
  // The field must be a positive finite number.
  for (const bad of [0, -5153.66, '5153.66', null, Number.NaN]) {
    assert.equal(oneDay(result => { result.meta.chartPreviousClose = bad; }), null, `chartPreviousClose ${bad}`);
  }
  assert.equal(oneDay(result => { delete result.meta.chartPreviousClose; }), null);
  // previousClose is not part of a daily-bar response and is not read in its place.
  assert.equal(oneDay(result => { delete result.meta.chartPreviousClose; result.meta.previousClose = 5153.66; }), null);
  for (const payload of [null, undefined, {}, { chart: { result: [] } }, { chart: { result: [{}] } }]) {
    assert.equal(previousCloseFromMeta(payload).value, null);
  }
});

// ---------------------------------------------------------------------------
// Yahoo: previous close from the range=5d daily bars
// ---------------------------------------------------------------------------

test('previousCloseFromBars takes the bar before the session in the recorded range=5d responses', () => {
  // Korea had traded on 12-18, so the previous bar is 12-17. The last US session was 12-17, so it is 12-16.
  const barDates = ['2026-12-17', '2026-12-17', '2026-12-16', '2026-12-16'];
  FIXTURE_NAMES.forEach((name, i) => {
    const answer = previousCloseFromBars(recorded(CAPTURE_0753, `${name}.5d`));
    assert.equal(answer.value, BAR_CLOSES_0753[i], name);
    assert.ok(answer.note.includes(`${barDates[i]} bar`), `${name}: ${answer.note}`);
  });
});

test('previousCloseFromBars gives no answer for the recorded response whose previous bar has no close', () => {
  const fiveDay = recorded(CAPTURE_0511, 'KQ11.5d');
  // The recorded bars are 12-14, 12-15, 12-16 (732.52), 12-17 (null) and 12-18.
  assert.deepEqual(fiveDay.chart.result[0].indicators.quote[0].close.map(c => c === null), [false, false, false, true, false]);
  const answer = previousCloseFromBars(fiveDay);
  // Falling back to the 12-16 close would report a two-day change as the daily change.
  assert.equal(answer.value, null);
  assert.match(answer.note, /2026-12-17 bar has no close/);
});

test('previousCloseFromBars on edited fixtures: bars on or after the session date are skipped', () => {
  const kospi = edit => previousCloseFromBars(edited(CAPTURE_0753, 'KS11.5d', edit)).value;
  // During market hours Yahoo can append a second bar for the running session, stamped with the quote time.
  assert.equal(kospi(result => {
    result.timestamp.push(result.meta.regularMarketTime);
    result.indicators.quote[0].close.push(result.meta.regularMarketPrice);
  }), 5153.66015625);
  // A bar dated after the session date (12-19 09:00 KST) is not the previous session either.
  assert.equal(kospi(result => {
    result.timestamp.push(result.timestamp.at(-1) + 86_400);
    result.indicators.quote[0].close.push(5200);
  }), 5153.66015625);
  // The quote still belongs to the 12-17 session while a bar for 12-18 is already listed.
  const sp500 = previousCloseFromBars(edited(CAPTURE_0753, 'GSPC.5d', result => {
    result.timestamp.push(result.timestamp.at(-1) + 86_400);
    result.indicators.quote[0].close.push(null);
  }));
  assert.equal(sp500.value, 6974.080078125);
  // Bar order does not matter: the latest bar before the session is found by its time.
  assert.equal(kospi(result => {
    result.timestamp.reverse();
    result.indicators.quote[0].close.reverse();
  }), 5153.66015625);
});

test('previousCloseFromBars on edited fixtures: no answer instead of an older bar or a guess', () => {
  const kospi = edit => previousCloseFromBars(edited(CAPTURE_0753, 'KS11.5d', edit));
  const previousBar = 3; // index of the 12-17 bar
  for (const bad of [null, 0, -5153.66, '5153.66', Number.NaN]) {
    const answer = kospi(result => { result.indicators.quote[0].close[previousBar] = bad; });
    assert.equal(answer.value, null, `close ${bad}`);
    assert.match(answer.note, /2026-12-17 bar has no close/);
  }
  // Without the exchange offset or the quote time the session date is unknown.
  assert.equal(kospi(result => { delete result.meta.gmtoffset; }).value, null);
  assert.equal(kospi(result => { delete result.meta.regularMarketTime; }).value, null);
  assert.equal(kospi(result => { result.meta.regularMarketTime = 'soon'; }).value, null);
  // Only the session's own bar is listed.
  assert.equal(kospi(result => {
    result.timestamp = result.timestamp.slice(-1);
    result.indicators.quote[0].close = result.indicators.quote[0].close.slice(-1);
  }).value, null);
  // Bars that cannot be read as daily bars.
  assert.equal(kospi(result => { result.indicators.quote[0].close.pop(); }).value, null, 'lengths differ');
  assert.equal(kospi(result => { result.timestamp[previousBar] = null; }).value, null, 'a bar without a time');
  assert.equal(kospi(result => { delete result.timestamp; }).value, null);
  assert.equal(kospi(result => { delete result.indicators; }).value, null);
  assert.equal(kospi(result => { result.meta.dataGranularity = '1wk'; }).value, null, 'weekly bars');
  for (const payload of [null, undefined, {}, { chart: { result: [] } }, { chart: { result: [{}] } }]) {
    assert.equal(previousCloseFromBars(payload).value, null);
  }
});

test('previousCloseFromBars on edited fixtures: the session date comes from the response that supplies the price', () => {
  const fiveDay = recorded(CAPTURE_0753, 'KS11.5d');
  // The range=1d response was built one session earlier (12-17 15:32 KST), so its price is the 12-17 one.
  const earlier = edited(CAPTURE_0753, 'KS11.1d', result => { result.meta.regularMarketTime -= 86_400; });
  const answer = previousCloseFromBars(fiveDay, earlier);
  assert.equal(answer.value, 5039.68994140625); // the 12-16 close, the session before 12-17
  assert.match(answer.note, /2026-12-16 bar/);
  // A price whose session is unknown cannot be paired with a bar.
  const undated = edited(CAPTURE_0753, 'KS11.1d', result => { delete result.meta.regularMarketTime; });
  assert.equal(previousCloseFromBars(fiveDay, undated).value, null);
});

// ---------------------------------------------------------------------------
// Yahoo: deciding between the two derivations
// ---------------------------------------------------------------------------

test('resolvePreviousClose uses agreeing values, a single value, and nothing when they differ', () => {
  // Agreement: the meta figure is used. The bar value is the same number as a 32-bit float.
  assert.deepEqual(resolvePreviousClose(5153.66, 5153.66015625), { prevClose: 5153.66, basis: 'meta+bars' });
  assert.deepEqual(resolvePreviousClose(743.46, 743.46), { prevClose: 743.46, basis: 'meta+bars' });
  assert.deepEqual(resolvePreviousClose(5153.66, null), { prevClose: 5153.66, basis: 'meta' });
  assert.deepEqual(resolvePreviousClose(null, 5153.66015625), { prevClose: 5153.66015625, basis: 'bars' });
  assert.deepEqual(resolvePreviousClose(null, null), { prevClose: null, basis: 'none' });
  // 5153.66 is the 12-17 close and 5039.69 the 12-16 close: one day apart, so no guess is made.
  assert.deepEqual(resolvePreviousClose(5153.66, 5039.68994140625), { prevClose: null, basis: 'conflict' });
  // Values that are not positive finite numbers count as no answer.
  assert.deepEqual(resolvePreviousClose(0, Number.NaN), { prevClose: null, basis: 'none' });
  assert.deepEqual(resolvePreviousClose(-1, 5153.66), { prevClose: 5153.66, basis: 'bars' });
  assert.deepEqual(resolvePreviousClose('5153.66', undefined), { prevClose: null, basis: 'none' });
});

test('resolvePreviousClose treats a difference of up to 0.01 % as agreement', () => {
  assert.equal(resolvePreviousClose(10_000, 10_001).basis, 'meta+bars'); // 0.0100 %
  assert.equal(resolvePreviousClose(10_001, 10_000).basis, 'meta+bars');
  assert.equal(resolvePreviousClose(10_000, 10_002).basis, 'conflict'); // 0.0200 %
  assert.equal(resolvePreviousClose(10_002, 10_000).basis, 'conflict');
});

test('resolvePreviousClose with the daily change: two agreeing derivations win, one alone is used, none agreeing gives null', () => {
  // 12-20 capture of ^KQ11: the meta is the 12-16 close, the bars and the daily change give the 12-17 close.
  assert.deepEqual(resolvePreviousClose(732.52, 743.4600219726562, 743.4628975265017), { prevClose: 743.4600219726562, basis: 'bars+pct' });
  // The meta and the daily change agree and the bars do not: the meta value is used.
  assert.deepEqual(resolvePreviousClose(743.46, 732.52001953125, 743.4628975265017), { prevClose: 743.46, basis: 'meta+pct' });
  // The meta and the bars agree: they are used whatever the daily change says.
  assert.deepEqual(resolvePreviousClose(5153.66, 5153.66015625, 5153.675), { prevClose: 5153.66, basis: 'meta+bars' });
  assert.deepEqual(resolvePreviousClose(5153.66, 5153.66015625, 5039.69), { prevClose: 5153.66, basis: 'meta+bars' });
  // A single other derivation that disagrees blocks the value.
  assert.deepEqual(resolvePreviousClose(732.52, null, 743.4628975265017), { prevClose: null, basis: 'conflict' });
  assert.deepEqual(resolvePreviousClose(null, 732.52001953125, 743.4628975265017), { prevClose: null, basis: 'conflict' });
  // No two of three agree.
  assert.deepEqual(resolvePreviousClose(732.52, 743.4600219726562, 707.88), { prevClose: null, basis: 'conflict' });
  // One answer only.
  assert.deepEqual(resolvePreviousClose(null, null, 743.4628975265017), { prevClose: 743.4628975265017, basis: 'pct' });
  assert.deepEqual(resolvePreviousClose(743.46, null, null), { prevClose: 743.46, basis: 'meta' });
  assert.deepEqual(resolvePreviousClose(null, null, Number.NaN), { prevClose: null, basis: 'none' });
  assert.equal(closesAgree(10_000, 10_001), true);
  assert.equal(closesAgree(10_000, 10_002), false);
});

test('previousCloseFromChangePercent derives the close behind Yahoo\'s daily change, within 0.0005 % of the recorded close', () => {
  FIXTURE_NAMES.forEach((name, i) => {
    for (const range of ['1d', '5d']) {
      const { value } = previousCloseFromChangePercent(recorded(CAPTURE_0753, `${name}.${range}`));
      const expected = EXPECTED_0753[i].prevClose;
      assert.ok(Math.abs(value - expected) / expected <= 5e-6, `${name}.${range}: ${value} against ${expected}`);
      assert.ok(closesAgree(value, expected), `${name}.${range}`);
    }
  });
  const kosdaq = previousCloseFromChangePercent(recorded(CAPTURE_0007, 'KQ11.1d'));
  assert.ok(Math.abs(kosdaq.value - 743.46) < 0.005, String(kosdaq.value));
});

test('previousCloseFromChangePercent on edited fixtures: no answer without a price or a percentage, or for a change of -100 % or less', () => {
  const without = field => edited(CAPTURE_0753, 'KS11.1d', result => { delete result.meta[field]; });
  assert.equal(previousCloseFromChangePercent(without('regularMarketChangePercent')).value, null);
  assert.equal(previousCloseFromChangePercent(without('regularMarketPrice')).value, null);
  assert.equal(previousCloseFromChangePercent(edited(CAPTURE_0753, 'KS11.1d', r => { r.meta.regularMarketChangePercent = '0.5'; })).value, null);
  assert.equal(previousCloseFromChangePercent(edited(CAPTURE_0753, 'KS11.1d', r => { r.meta.regularMarketChangePercent = -100; })).value, null);
  assert.equal(previousCloseFromChangePercent(edited(CAPTURE_0753, 'KS11.1d', r => { r.meta.regularMarketChangePercent = -150; })).value, null);
  assert.equal(previousCloseFromChangePercent(null).value, null);
  // A change of 0 % means the price is the previous close.
  assert.equal(previousCloseFromChangePercent(edited(CAPTURE_0753, 'KS11.1d', r => { r.meta.regularMarketChangePercent = 0; })).value, 5150.48);
});

// ---------------------------------------------------------------------------
// Yahoo: one quote from both responses
// ---------------------------------------------------------------------------

test('yahooQuoteFromCharts on the 07:53 UTC capture: both derivations agree for all four indexes', () => {
  FIXTURE_NAMES.forEach((name, i) => {
    const quote = yahooQuoteFromCharts(recorded(CAPTURE_0753, `${name}.1d`), recorded(CAPTURE_0753, `${name}.5d`));
    assert.equal(quote.price, EXPECTED_0753[i].price, name);
    assert.equal(quote.prevClose, EXPECTED_0753[i].prevClose, name);
    assert.equal(quote.asOf, EXPECTED_0753[i].asOf, name);
    assert.equal(quote.basis, 'meta+bars', name);
    assert.equal(quote.fromMeta.value, EXPECTED_0753[i].prevClose, name);
    assert.equal(quote.fromBars.value, BAR_CLOSES_0753[i], name);
  });
});

test('yahooQuoteFromCharts on the 05:11 UTC capture: the bars give no answer and the range=1d meta, confirmed by the daily change, is used', () => {
  const quote = yahooQuoteFromCharts(recorded(CAPTURE_0511, 'KQ11.1d'), recorded(CAPTURE_0511, 'KQ11.5d'));
  assert.equal(quote.price, 749.17);
  assert.equal(quote.prevClose, 743.46); // the 12-17 close
  assert.equal(quote.basis, 'meta+pct');
  assert.equal(quote.fromBars.value, null);
  const item = buildIndexItem('KOSDAQ', '^KQ11', { ...quote, source: 'yahoo' });
  assert.equal(item.change, 5.71);
  assert.equal(item.changePct, 0.77);
  // Yahoo's own figure for the daily change in the same response.
  assert.equal(recorded(CAPTURE_0511, 'KQ11.1d').chart.result[0].meta.regularMarketChangePercent, 0.768);
});

test('a range=5d response alone never yields its chartPreviousClose as the previous close', () => {
  FIXTURE_NAMES.forEach((name, i) => {
    const fiveDay = recorded(CAPTURE_0753, `${name}.5d`);
    const beforeWindow = fiveDay.chart.result[0].meta.chartPreviousClose;
    assert.notEqual(beforeWindow, EXPECTED_0753[i].prevClose, `${name}: the fixture must show the difference`);

    // The range=1d request failed, so the range=5d response is all there is.
    const alone = yahooQuoteFromCharts(null, fiveDay);
    assert.equal(alone.basis, 'bars+pct', name);
    assert.equal(alone.prevClose, BAR_CLOSES_0753[i], name);
    assert.notEqual(alone.prevClose, beforeWindow, name);

    // A five-day chart that arrives in answer to the range=1d request is not trusted either.
    const misplaced = yahooQuoteFromCharts(fiveDay, fiveDay);
    assert.equal(misplaced.fromMeta.value, null, name);
    assert.equal(misplaced.prevClose, BAR_CLOSES_0753[i], name);
  });

  // ^KS11: against the range=5d chartPreviousClose (5064.32, the 12-11 close) the
  // change reads +1.70 %. The daily change is -0.06 %.
  const fiveDay = recorded(CAPTURE_0753, 'KS11.5d');
  const meta = fiveDay.chart.result[0].meta;
  const wrong = buildIndexItem('KOSPI', '^KS11', { price: meta.regularMarketPrice, prevClose: meta.chartPreviousClose, source: 'yahoo' });
  assert.equal(wrong.changePct, 1.7);
  const right = buildIndexItem('KOSPI', '^KS11', { ...yahooQuoteFromCharts(null, fiveDay), source: 'yahoo' });
  assert.equal(right.changePct, -0.06);
});

test('yahooQuoteFromCharts takes the price from the range=5d meta only when the range=1d response has none', () => {
  const fiveDay = recorded(CAPTURE_0753, 'KS11.5d');
  assert.equal(yahooQuoteFromCharts(null, null), null);
  assert.equal(yahooQuoteFromCharts({ chart: { result: null } }, { chart: { result: [] } }), null);
  // Edited: the range=1d response has no price, so its chartPreviousClose is not used either.
  const noPrice = edited(CAPTURE_0753, 'KS11.1d', result => { delete result.meta.regularMarketPrice; });
  const quote = yahooQuoteFromCharts(noPrice, fiveDay);
  assert.equal(quote.price, 5150.48);
  assert.equal(quote.fromMeta.value, null);
  assert.equal(quote.basis, 'bars+pct');
  // Edited: the two responses name different prices. The range=1d one is published.
  const moved = edited(CAPTURE_0753, 'KS11.5d', result => { result.meta.regularMarketPrice = 1; });
  assert.equal(yahooQuoteFromCharts(recorded(CAPTURE_0753, 'KS11.1d'), moved).price, 5150.48);
});

// ---------------------------------------------------------------------------
// Live run with recorded responses
// ---------------------------------------------------------------------------

test('the 07:53 UTC capture gives the daily change of all four indexes', async () => {
  const { items, calls, warnings, logs } = await collect(captureRoute(CAPTURE_0753));

  assert.deepEqual(
    items.map(({ key, price, prevClose, change, changePct, asOf }) => ({ key, price, prevClose, change, changePct, asOf })),
    EXPECTED_0753,
  );
  assert.deepEqual(items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  for (const item of items) {
    assert.deepEqual(Object.keys(item), CONTRACT_FIELDS);
    assert.equal(item.source, 'yahoo');
    assert.equal(item.stale, false);
  }

  // Each change matches the figure Yahoo reports itself (three decimals) in the same responses.
  FIXTURE_NAMES.forEach((name, i) => {
    const yahooPct = recorded(CAPTURE_0753, `${name}.1d`).chart.result[0].meta.regularMarketChangePercent;
    assert.ok(Math.abs(items[i].changePct - yahooPct) <= 0.0051, `${name}: ${items[i].changePct} against ${yahooPct}`);
  });

  // Every symbol is requested once per range, and nothing else is requested.
  const expectedCalls = INDEX_DEFS.flatMap(def => [yahooChartUrl(def.symbol, '1d'), yahooChartUrl(def.symbol, '5d')]);
  assert.deepEqual([...calls].sort(), [...expectedCalls].sort());
  assert.deepEqual(warnings, []);

  // One log line per symbol states the basis of its previous close.
  assert.equal(logs.length, 4);
  KEYS.forEach((key, i) => {
    const line = logs.find(l => l.startsWith(`${key}: `));
    assert.ok(line, `no basis line for ${key}`);
    assert.ok(line.includes(`prevClose ${EXPECTED_0753[i].prevClose}, basis: Yahoo 1d meta, confirmed by the 5d bars`), line);
  });
});

test('with only the range=5d responses the previous close comes from the daily bars', async () => {
  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, failRange('1d')));
  assert.deepEqual(items.map(it => it.prevClose), BAR_CLOSES_0753);
  assert.deepEqual(items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  assert.deepEqual(items.map(it => it.price), EXPECTED_0753.map(e => e.price));
  assert.deepEqual(items.map(it => it.source), ['yahoo', 'yahoo', 'yahoo', 'yahoo']);
  assert.equal(warnings.length, 4);
  for (const key of KEYS) {
    assert.ok(warnings.some(w => w.startsWith(`${key}: Yahoo range=1d failed`)), `no warning for ${key}`);
    assert.match(logs.find(l => l.startsWith(`${key}: `)), /basis: Yahoo 5d bars, confirmed by Yahoo's daily change/);
  }
});

test('with only the range=1d responses the previous close comes from the meta', async () => {
  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, failRange('5d')));
  assert.deepEqual(items.map(it => it.prevClose), EXPECTED_0753.map(e => e.prevClose));
  assert.deepEqual(items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  assert.equal(warnings.length, 4);
  for (const key of KEYS) {
    assert.ok(warnings.some(w => w.startsWith(`${key}: Yahoo range=5d failed`)), `no warning for ${key}`);
    assert.match(logs.find(l => l.startsWith(`${key}: `)), /basis: Yahoo 1d meta, confirmed by Yahoo's daily change/);
  }
});

test('edited fixture: when the meta and the bars disagree and there is no daily change, the change is null and a warning names both values', async () => {
  // The range=1d response of ^KS11 is given the close from before the five-day window,
  // and Yahoo's daily change is taken out of it, so nothing can settle the disagreement.
  const disagreeing = edited(CAPTURE_0753, 'KS11.1d', result => {
    result.meta.chartPreviousClose = 5064.32;
    delete result.meta.regularMarketChangePercent;
  });
  const { items, calls, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { 'KS11.1d': disagreeing }));

  const [kospi, ...others] = items;
  assert.deepEqual(kospi, {
    key: 'KOSPI', label: 'KOSPI', symbol: '^KS11', price: 5150.48, prevClose: null, change: null, changePct: null,
    unit: 'pt', asOf: '2026-12-18T15:32:30+09:00', stale: false, source: 'yahoo',
  });
  assert.deepEqual(others.map(it => it.changePct), [0.47, 3.19, 4.39]);

  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].startsWith('KOSPI: '), warnings[0]);
  assert.ok(warnings[0].includes('5064.32'), warnings[0]);
  assert.ok(warnings[0].includes('5153.66015625'), warnings[0]);
  assert.match(logs.find(l => l.startsWith('KOSPI: ')), /prevClose null, basis: none/);
  // Naver is the fallback for a missing price only. It is not asked for a previous close.
  assert.equal(calls.filter(u => u.includes('naver')).length, 0);
});

test('the 12-20 capture: the range=1d meta of KOSDAQ is a session behind, and the bars with the daily change outvote it', async () => {
  const oneDay = recorded(CAPTURE_0007, 'KQ11.1d');
  const fiveDay = recorded(CAPTURE_0007, 'KQ11.5d');
  // The recorded figures: the meta holds the 12-16 close, the bars hold the 12-17 close.
  assert.equal(oneDay.chart.result[0].meta.chartPreviousClose, 732.52);
  assert.equal(previousCloseFromBars(fiveDay, oneDay).value, 743.4600219726562);
  // With the meta and the bars alone nothing could be decided, and the page showed no change.
  assert.equal(resolvePreviousClose(732.52, 743.4600219726562).basis, 'conflict');

  const kospi = captureRoute(CAPTURE_0753);
  const { items, warnings, logs } = await collect(url => {
    if (url.includes('%5EKQ11')) return url.includes('range=1d') ? oneDay : fiveDay;
    return kospi(url);
  });
  const kosdaq = items[1];
  assert.equal(kosdaq.price, 746.92);
  assert.equal(kosdaq.prevClose, 743.4600219726562);
  assert.equal(kosdaq.change, 3.46);
  assert.equal(kosdaq.changePct, 0.47);
  assert.equal(kosdaq.changePct, Math.round(oneDay.chart.result[0].meta.regularMarketChangePercent * 100) / 100);
  assert.equal(kosdaq.source, 'yahoo');

  assert.deepEqual(warnings, ['KOSDAQ: prevClose 743.4600219726562 was used, outvoting Yahoo 1d meta 732.52']);
  assert.match(logs.find(l => l.startsWith('KOSDAQ: ')), /basis: Yahoo 5d bars, confirmed by Yahoo's daily change/);
});

test('the 12-20 capture without the range=5d response: the stale meta is not used, because the daily change disagrees', async () => {
  const { items, warnings, logs } = await collect(url => {
    if (url.includes('%5EKQ11') && url.includes('range=1d')) return recorded(CAPTURE_0007, 'KQ11.1d');
    return new Error('down (test)');
  });
  const kosdaq = items[1];
  assert.equal(kosdaq.price, 746.92);
  // Against the meta alone the change would read +1.97 %. It is left out instead.
  assert.equal(kosdaq.prevClose, null);
  assert.equal(kosdaq.changePct, null);
  const disagreement = warnings.find(w => w.startsWith('KOSDAQ: the previous close derivations disagree'));
  assert.ok(disagreement, warnings.join('\n'));
  assert.ok(disagreement.includes('732.52'), disagreement);
  assert.match(logs.find(l => l.startsWith('KOSDAQ: ')), /prevClose null, basis: none/);
});

test('edited fixture: when all three derivations disagree the change is null', async () => {
  // The meta is set to the 12-11 close and the daily change to +1 %, so no two agree.
  const disagreeing = edited(CAPTURE_0753, 'KS11.1d', result => {
    result.meta.chartPreviousClose = 5064.32;
    result.meta.regularMarketChangePercent = 1;
  });
  const { items, warnings } = await collect(captureRoute(CAPTURE_0753, { 'KS11.1d': disagreeing }));
  assert.equal(items[0].prevClose, null);
  assert.equal(items[0].changePct, null);
  assert.deepEqual(items.slice(1).map(it => it.changePct), [0.47, 3.19, 4.39]);
  assert.equal(warnings.length, 1);
  for (const value of ['5064.32', '5153.66015625', '5099.4851']) assert.ok(warnings[0].includes(value), warnings[0]);
});

test('edited fixture: an agreeing meta and bars are used when the daily change disagrees, with a warning', async () => {
  const offPct = edited(CAPTURE_0753, 'KS11.1d', result => { result.meta.regularMarketChangePercent = 1; });
  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { 'KS11.1d': offPct }));
  assert.equal(items[0].prevClose, 5153.66);
  assert.equal(items[0].changePct, -0.06);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^KOSPI: prevClose 5153\.66 was used, outvoting daily change 5099\.4851/);
  assert.match(logs.find(l => l.startsWith('KOSPI: ')), /basis: Yahoo 1d meta, confirmed by the 5d bars/);
});

test('live run: Yahoo wins for KOSPI, Naver is used only for KOSDAQ when Yahoo fails, US symbols never call Naver', async () => {
  const yahoo = captureRoute(CAPTURE_0753);
  const { items, calls, warnings, logs } = await collect(url => {
    if (url.includes('%5EKS11')) return yahoo(url);
    if (url.includes('%5EKQ11')) return new Error('yahoo down for KOSDAQ');
    if (url.includes('SERVICE_INDEX%3AKOSDAQ')) return naverBody({ nv: 80000, cv: 500 });
    if (url.includes('%5EGSPC') || url.includes('%5ENDX')) return new Error('yahoo down for US');
    throw new Error(`unexpected URL ${url}`);
  });

  assert.equal(items[0].source, 'yahoo');
  assert.equal(items[0].price, 5150.48);
  assert.equal(items[1].source, 'naver');
  assert.equal(items[1].price, 800);
  assert.equal(items[1].prevClose, 795);
  assert.equal(items[1].changePct, 0.63);
  assert.equal(items[2].source, 'none');
  assert.equal(items[3].source, 'none');

  assert.equal(calls.filter(u => u.includes('polling.finance.naver.com')).length, 1, 'Naver called once, for KOSDAQ only');
  assert.equal(calls.filter(u => u.includes('%5EKS11')).length, 2, 'one request per range, no retry when the first attempt succeeds');
  assert.equal(calls.filter(u => u.includes('%5EKQ11')).length, 4, 'both ranges are tried twice before Naver');
  // Both ranges are reported for each of the three symbols Yahoo failed for.
  assert.equal(warnings.filter(w => /Yahoo range=(1d|5d) failed/.test(w)).length, 6);

  assert.equal(logs.length, 4);
  assert.match(logs.find(l => l.startsWith('KOSDAQ: ')), /prevClose 795, basis: Naver price minus Naver change/);
  assert.match(logs.find(l => l.startsWith('S&P 500: ')), /prevClose null, basis: none \(no live value\)/);
});

test('a request is retried once after a short backoff before the source is given up', async () => {
  const yahoo = captureRoute(CAPTURE_0753);
  const attempts = { '1d': 0, '5d': 0 };
  const delays = [];
  const { fetchImpl } = fakeFetch(url => {
    if (url.includes('%5EKS11')) {
      const range = url.includes('range=1d') ? '1d' : '5d';
      attempts[range] += 1;
      if (range === '1d' && attempts[range] === 1) return new Error('transient');
    }
    return yahoo(url);
  });
  const items = await collectIndexItems({
    fetchImpl,
    delay: async ms => delays.push(ms),
    warn: silent,
    log: silent,
  });
  assert.deepEqual(attempts, { '1d': 2, '5d': 1 });
  assert.equal(items[0].source, 'yahoo');
  assert.equal(items[0].prevClose, 5153.66);
  assert.deepEqual(delays, [500]);
});

test('the item list has the four contract keys in order, even when every source fails', async () => {
  const { items, logs } = await collect(alwaysFail);
  assert.deepEqual(items.map(it => it.key), KEYS);
  assert.deepEqual(items.map(it => it.label), KEYS);
  assert.deepEqual(items.map(it => it.symbol), ['^KS11', '^KQ11', '^GSPC', '^NDX']);
  for (const item of items) assert.deepEqual(Object.keys(item), CONTRACT_FIELDS);
  assert.equal(logs.length, 4);

  const payload = await buildLivePayload({
    fetchImpl: fakeFetch(alwaysFail).fetchImpl, delay: noDelay, warn: silent, log: silent, now: new Date('2026-12-10T06:40:00Z'),
  });
  assert.deepEqual(Object.keys(payload), ['lastUpdated', 'prevCloseBasis', 'items']);
  assert.equal(payload.lastUpdated, '2026-12-10T15:40:00+09:00');
  assert.equal(exitCodeFor(payload.items), 1);
});

// ---------------------------------------------------------------------------
// Naver
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Contract items
// ---------------------------------------------------------------------------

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
  // The extra fields of a Yahoo quote (basis, fromMeta, fromBars) do not reach the item.
  const quote = yahooQuoteFromCharts(recorded(CAPTURE_0753, 'KS11.1d'), recorded(CAPTURE_0753, 'KS11.5d'));
  assert.deepEqual(Object.keys(buildIndexItem('KOSPI', '^KS11', { ...quote, source: 'yahoo' })), CONTRACT_FIELDS);
});

// ---------------------------------------------------------------------------
// Last good values
// ---------------------------------------------------------------------------

test('a failed symbol falls back to its last good cache value with stale true and source cache', () => {
  const fresh = [
    buildIndexItem('KOSPI', '^KS11', null),
    buildIndexItem('KOSDAQ', '^KQ11', null),
  ];
  const warnings = [];
  const [kospi, kosdaq] = mergeWithCache(fresh, cachedKospi, { warn: line => warnings.push(line) });
  assert.equal(kospi.price, 2500);
  assert.equal(kospi.prevClose, 2480); // reused, because the cache file carries the marker
  assert.equal(kospi.change, 20);
  assert.equal(kospi.changePct, 0.81);
  assert.equal(kospi.asOf, '2026-12-09T15:30:00+09:00'); // original asOf kept
  assert.equal(kospi.stale, true);
  assert.equal(kospi.source, 'cache');
  // no cached value for KOSDAQ, so it stays empty
  assert.equal(kosdaq.price, null);
  assert.equal(kosdaq.stale, false);
  assert.equal(kosdaq.source, 'none');
  assert.deepEqual(warnings, []);
});

test('a cache file without the previous-session marker gives its price but not its previous close', () => {
  // The file published at 2026-12-17T21:38:45+09:00, before the marker existed. Its
  // prevClose values are closes from before a five-day window: for KOSPI 5351.09
  // (the 12-10 close) where the previous session close was 5039.69.
  const published = {
    lastUpdated: '2026-12-17T21:38:45+09:00',
    items: [
      {
        key: 'KOSPI', label: 'KOSPI', symbol: '^KS11', price: 5153.66, prevClose: 5351.09, change: -197.43, changePct: -3.69,
        unit: 'pt', asOf: '2026-12-17T20:05:40+09:00', stale: false, source: 'yahoo',
      },
      {
        key: 'KOSDAQ', label: 'KOSDAQ', symbol: '^KQ11', price: 743.46, prevClose: 733.78, change: 9.68, changePct: 1.32,
        unit: 'pt', asOf: '2026-12-17T20:05:40+09:00', stale: false, source: 'yahoo',
      },
    ],
  };
  const fresh = [buildIndexItem('KOSPI', '^KS11', null), buildIndexItem('KOSDAQ', '^KQ11', null)];
  const warnings = [];
  const merged = mergeWithCache(fresh, published, { warn: line => warnings.push(line) });

  assert.deepEqual(merged[0], {
    key: 'KOSPI', label: 'KOSPI', symbol: '^KS11', price: 5153.66, prevClose: null, change: null, changePct: null,
    unit: 'pt', asOf: '2026-12-17T20:05:40+09:00', stale: true, source: 'cache',
  });
  assert.deepEqual(merged[1], {
    key: 'KOSDAQ', label: 'KOSDAQ', symbol: '^KQ11', price: 743.46, prevClose: null, change: null, changePct: null,
    unit: 'pt', asOf: '2026-12-17T20:05:40+09:00', stale: true, source: 'cache',
  });
  assert.equal(warnings.length, 2);
  assert.ok(warnings[0].startsWith('KOSPI: ') && warnings[0].includes('5351.09'), warnings[0]);

  // Any other marker value is treated the same way, and the third argument is optional.
  for (const basis of ['five-day-window', true, null]) {
    const [kospi] = mergeWithCache(fresh, { ...published, prevCloseBasis: basis });
    assert.equal(kospi.price, 5153.66);
    assert.equal(kospi.prevClose, null);
    assert.equal(kospi.changePct, null);
  }
  // The same file with the marker: the previous close is reused.
  const [marked] = mergeWithCache(fresh, { ...published, prevCloseBasis: PREV_CLOSE_BASIS });
  assert.equal(marked.prevClose, 5351.09);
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
  const sampleOnly = { ...cachedKospi, items: [{ ...cachedKospi.items[0], source: 'sample' }] };
  assert.equal(mergeWithCache(fresh, sampleOnly)[0].source, 'none');

  const sampleFlag = { ...cachedKospi, sample: true };
  assert.equal(mergeWithCache(fresh, sampleFlag)[0].source, 'none');

  const emptyCache = { ...cachedKospi, items: [{ ...cachedKospi.items[0], price: null, source: 'none' }] };
  assert.equal(mergeWithCache(fresh, emptyCache)[0].source, 'none');
});

test('a live value wins over the cache and keeps stale false', () => {
  const live = buildIndexItem('KOSPI', '^KS11', { price: 2600, prevClose: 2580, asOf: null, source: 'yahoo' });
  const [merged] = mergeWithCache([live], cachedKospi);
  assert.equal(merged.price, 2600);
  assert.equal(merged.stale, false);
  assert.equal(merged.source, 'yahoo');
});

// ---------------------------------------------------------------------------
// The written file
// ---------------------------------------------------------------------------

test('the live payload carries the previous-session marker and fills failed symbols from a marked cache only', async () => {
  // Yahoo answers for the two Korean indexes. Both US indexes fail and have no Naver fallback.
  const yahoo = captureRoute(CAPTURE_0753);
  const route = url => (url.includes('%5EKS11') || url.includes('%5EKQ11') ? yahoo(url) : new Error('down (test)'));
  const lastGood = {
    lastUpdated: '2026-12-17T21:38:45+09:00',
    items: [
      buildIndexItem('S&P 500', '^GSPC', { price: 6974.08, prevClose: 7258.07, asOf: '2026-12-17T06:36:38+09:00', source: 'yahoo' }),
      buildIndexItem('NASDAQ 100', '^NDX', { price: 26252.682, prevClose: 26852.44, asOf: '2026-12-17T07:15:59+09:00', source: 'yahoo' }),
    ],
  };
  const build = cached => buildLivePayload({
    cached, fetchImpl: fakeFetch(route).fetchImpl, delay: noDelay, warn: silent, log: silent, now: new Date('2026-12-18T07:53:00Z'),
  });

  const unmarked = await build(lastGood);
  assert.deepEqual(Object.keys(unmarked), ['lastUpdated', 'prevCloseBasis', 'items']);
  assert.equal(unmarked.prevCloseBasis, 'previous-session');
  assert.equal(PREV_CLOSE_BASIS, 'previous-session');
  assert.equal(unmarked.lastUpdated, '2026-12-18T16:53:00+09:00');
  assert.deepEqual(unmarked.items.map(it => it.source), ['yahoo', 'yahoo', 'cache', 'cache']);
  assert.deepEqual(unmarked.items.map(it => it.stale), [false, false, true, true]);
  assert.deepEqual(unmarked.items.map(it => it.price), [5150.48, 746.92, 6974.08, 26252.682]);
  assert.deepEqual(unmarked.items.map(it => it.changePct), [-0.06, 0.47, null, null]);
  assert.deepEqual(unmarked.items.map(it => it.prevClose), [5153.66, 743.46, null, null]);

  // The file this run writes is the cache of the next run: its values may be reused.
  const live = await buildLivePayload({
    fetchImpl: fakeFetch(captureRoute(CAPTURE_0753)).fetchImpl, delay: noDelay, warn: silent, log: silent,
  });
  const next = await build(JSON.parse(JSON.stringify(live)));
  assert.deepEqual(next.items.map(it => it.source), ['yahoo', 'yahoo', 'cache', 'cache']);
  assert.deepEqual(next.items.map(it => it.prevClose), EXPECTED_0753.map(e => e.prevClose));
  assert.deepEqual(next.items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  assert.deepEqual(next.items.map(it => it.asOf), EXPECTED_0753.map(e => e.asOf));
});

// Run the real page build (src/build.js) in a temporary project that holds only the
// build inputs and one data/market-indexes.json. Nothing in the repository is written.
async function buildWithIndexesFile(t, writeIndexes) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'market-indexes-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(path.join(REPO_ROOT, 'src'), path.join(root, 'src'), { recursive: true });
  await cp(path.join(REPO_ROOT, 'tools'), path.join(root, 'tools'), { recursive: true });
  await copyFile(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
  await writeFile(path.join(root, 'src', 'template.html'), '<!doctype html><html><body><p>{{CURRENT_DATE}}</p></body></html>\n');
  await mkdir(path.join(root, 'data'), { recursive: true });
  await writeFile(path.join(root, 'data', 'tags.json'), JSON.stringify({
    generatedAt: '2026-12-18T00:00:00Z',
    keywords: [{ term: 'rates', term_ko: '금리', score: 5 }],
  }));
  await writeIndexes(path.join(root, 'data', 'market-indexes.json'));
  const env = { ...process.env };
  delete env.OFFLINE;
  return spawnSync(process.execPath, [path.join('src', 'build.js')], {
    cwd: root, env, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS,
  });
}

test('the written live payload passes the build check of data/market-indexes.json', async t => {
  const payload = await buildLivePayload({
    fetchImpl: fakeFetch(captureRoute(CAPTURE_0753)).fetchImpl, delay: noDelay, warn: silent, log: silent,
  });
  const run = await buildWithIndexesFile(t, async file => {
    await writeJsonAtomic(file, payload);
    const written = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(written.prevCloseBasis, 'previous-session');
    assert.deepEqual(written.items.map(it => Object.keys(it)), KEYS.map(() => CONTRACT_FIELDS));
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\[build\] data\/market-indexes\.json: ok - 4 items/);
  assert.doesNotMatch(run.stderr, /market-indexes\.json/);
});

test('the build check rejects an unknown item field, so the marker is a top-level field', async t => {
  const payload = await buildLivePayload({
    fetchImpl: fakeFetch(captureRoute(CAPTURE_0753)).fetchImpl, delay: noDelay, warn: silent, log: silent,
  });
  payload.items[0] = { ...payload.items[0], prevCloseBasis: PREV_CLOSE_BASIS };
  const run = await buildWithIndexesFile(t, file => writeJsonAtomic(file, payload));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /data\/market-indexes\.json: invalid - items\[0\]\.prevCloseBasis is not a contract field/);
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
    timeout: CHILD_TIMEOUT_MS,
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

test('offline mode refuses to write when MARKET_INDEXES_OUT is not set', async t => {
  // The script runs from a temporary copy. Its default output path is then inside the
  // temp directory, so a broken refusal could not overwrite the repository's data file.
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'market-indexes-refuse-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await copyFile(SCRIPT, path.join(dir, 'fetchMarketIndexes.js'));
  await copyFile(path.join(REPO_ROOT, 'package.json'), path.join(dir, 'package.json'));
  await mkdir(path.join(dir, 'data'));
  await copyFile(SAMPLE, path.join(dir, 'data', 'sample_market_data.json'));

  const env = { ...process.env };
  delete env.MARKET_INDEXES_OUT;
  delete env.MARKET_INDEXES_SAMPLE;
  const run = spawnSync(process.execPath, [path.join(dir, 'fetchMarketIndexes.js'), '--offline'], {
    env, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /Refusing --offline: MARKET_INDEXES_OUT is not set/);
  assert.deepEqual(await readdir(path.join(dir, 'data')), ['sample_market_data.json'], 'no output file was written');
});

test('importing the module has no side effects (no output file is written)', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'market-indexes-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'market-indexes.json');
  const { stdout, stderr } = await execFileP(process.execPath, ['--input-type=module', '-e', 'await import(process.env.MOD)'], {
    env: { ...process.env, MOD: pathToFileURL(SCRIPT).href, MARKET_INDEXES_OUT: out },
    timeout: CHILD_TIMEOUT_MS,
  });
  assert.deepEqual(await readdir(dir), []);
  assert.equal(stdout, '', 'importing prints nothing');
  assert.equal(stderr, '', 'importing reports nothing');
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
