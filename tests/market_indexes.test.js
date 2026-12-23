// Offline tests for fetchMarketIndexes.js. No network: fetch is injected or the
// offline mode is used, and every output goes to a temp directory.
//
// The tests replay Yahoo and Naver chart responses that were recorded from the live
// APIs. tests/fixtures/market_indexes/README.md says when each was recorded.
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
  naverQuoteFromCloses,
  newestQuote,
  parseYahooChart,
  previousCloseFromBars,
  previousCloseFromChangePercent,
  previousCloseFromCloses,
  previousCloseFromMeta,
  resolvePreviousClose,
  withStoredPreviousClose,
  writeJsonAtomic,
  yahooChartUrl,
  yahooQuoteFromCharts,
} from '../fetchMarketIndexes.js';
import {
  KOREA,
  NEW_YORK,
  NO_FIGURES,
  exchangeDate,
  exchangeTime,
  indexClosesUrl,
  indexFigures,
  latestClose,
  parseIndexCloses,
  startedSessions,
} from '../src/data/indexCloses.js';

const execFileP = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'fetchMarketIndexes.js');
const SAMPLE = path.join(REPO_ROOT, 'data', 'sample_market_data.json');
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'market_indexes');
const CHILD_TIMEOUT_MS = 120_000;

const KEYS = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];
const CONTRACT_FIELDS = [
  'key', 'label', 'symbol', 'price', 'prevClose', 'change', 'changePct', 'unit', 'asOf', 'stale', 'source',
  'ret20', 'ret60', 'high52', 'high52Date', 'fromHigh',
];
// Fixture file names (the Yahoo symbols without the caret), in contract order.
const FIXTURE_NAMES = ['KS11', 'KQ11', 'GSPC', 'NDX'];
const noDelay = async () => {};
const silent = () => {};

// Recorded captures. See tests/fixtures/market_indexes/README.md.
const CAPTURE_0753 = '2026-12-18T0753Z'; // all four indexes, range=1d and range=5d
const CAPTURE_0511 = '2026-12-18T0511Z'; // ^KQ11 only: its 12-17 daily bar has no close
const CAPTURE_0007 = '2026-12-20T0007Z'; // ^KQ11 only: its range=1d meta is a session behind
const CAPTURE_1136 = '2026-12-23T1136Z'; // all four indexes from Yahoo, and the daily closes of Naver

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

// Naver's daily closes as they were recorded on 2026-12-23, up to and including one date.
// Naver's file names are its index codes without the dot.
const NAVER_NAMES = { KOSPI: 'KOSPI', KOSDAQ: 'KOSDAQ', '.INX': 'INX', '.NDX': 'NDX' };
function naverBars(name, until = '20261231') {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, CAPTURE_1136, `${name}.day.json`), 'utf8')).filter(bar => bar.localDate <= until);
}
const naverCloses = (name, until) => parseIndexCloses(naverBars(name, until));

// Time in Korea or New York as a Date, for `now`.
const at = (date, time, hours) => new Date(exchangeTime(date, time, hours));

// What the run of 2026-12-23 13:53 KST got from Yahoo for the S&P 500, edited from the 11:36 UTC
// capture after the log of that run: a server one session behind, which gives the 12-21 close
// (7349.16) with the time and the previous close of that session.
function sp500Behind(range) {
  return edited(CAPTURE_1136, `GSPC.${range}`, result => {
    result.meta.regularMarketPrice = 7349.16;
    result.meta.regularMarketTime = Date.parse('2026-12-21T16:00:00-05:00') / 1000;
    result.meta.regularMarketChangePercent = 0.655;
    if (range === '5d') {
      result.timestamp.pop();
      result.indicators.quote[0].close.pop();
    }
  });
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

// Last session that was over at the time of a capture, by Naver file name. The lists of the
// 12-23 capture are used as they were recorded.
const LAST_SESSION = {
  [CAPTURE_0753]: { KOSPI: '20261218', KOSDAQ: '20261218', INX: '20261217', NDX: '20261217' },
  [CAPTURE_1136]: {},
};
const CAPTURE_TIME = { [CAPTURE_0753]: new Date('2026-12-18T07:53:00Z'), [CAPTURE_1136]: new Date('2026-12-23T11:36:00Z') };

// Route that answers Yahoo and Naver chart URLs from a recorded capture. `overrides` maps
// "<name>.<range>" (for example "KS11.1d") or "<name>.day" (for example "KOSPI.day") to
// another body, or to an Error for a failed request. Every other URL fails.
function captureRoute(capture, overrides = {}) {
  return url => {
    const yahoo = /\/v8\/finance\/chart\/%5E([A-Z0-9]+)\?range=(1d|5d)&interval=1d$/.exec(url);
    const naver = /^https:\/\/api\.stock\.naver\.com\/chart\/(?:domestic|foreign)\/index\/([.A-Z]+)\/day\?/.exec(url);
    if (!yahoo && !naver) return new Error(`no recorded response for ${url}`);
    const name = yahoo ? `${yahoo[1]}.${yahoo[2]}` : `${NAVER_NAMES[naver[1]]}.day`;
    if (Object.hasOwn(overrides, name)) return overrides[name];
    return yahoo ? recorded(capture, name) : naverBars(NAVER_NAMES[naver[1]], LAST_SESSION[capture][NAVER_NAMES[naver[1]]]);
  };
}

// Overrides for captureRoute that fail one range of every symbol.
function failRange(range) {
  return Object.fromEntries(FIXTURE_NAMES.map(name => [`${name}.${range}`, new Error(`range=${range} down (test)`)]));
}
// Overrides for captureRoute that fail Naver. What is left is what Yahoo alone can settle.
const NO_NAVER = Object.fromEntries(Object.values(NAVER_NAMES).map(name => [`${name}.day`, new Error('naver down (test)')]));
const NAVER_FAILED = /: Naver daily closes failed \(naver down \(test\)\)$/;

// Collect items from a route and keep what was requested, warned and logged. The warnings
// of NO_NAVER are counted apart, so a test sees only those of the case it is about.
async function collect(route, { now = CAPTURE_TIME[CAPTURE_0753], cached = null } = {}) {
  const { fetchImpl, calls } = fakeFetch(route);
  const warnings = [];
  const logs = [];
  const items = await collectIndexItems({
    cached, fetchImpl, delay: noDelay, warn: line => warnings.push(line), log: line => logs.push(line), now,
  });
  const naverFailures = warnings.filter(line => NAVER_FAILED.test(line)).length;
  return { items, calls, warnings: warnings.filter(line => !NAVER_FAILED.test(line)), naverFailures, logs };
}

// The payload of a whole run, with the previous output file as `cached`.
async function publish(route, { now, cached = null }) {
  const warnings = [];
  const payload = await buildLivePayload({
    cached, fetchImpl: fakeFetch(route).fetchImpl, delay: noDelay, warn: line => warnings.push(line), log: silent, now,
  });
  return { payload, items: payload.items, warnings };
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
// Deciding between the derivations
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
  assert.equal(closesAgree(10_000, 10_001), true);
  assert.equal(closesAgree(10_000, 10_002), false);
});

test('resolvePreviousClose with the daily change: two agreeing derivations win, one alone is used, none agreeing gives null', () => {
  // 12-20 capture of ^KQ11: the meta is the 12-16 close, the bars and the daily change give the 12-17 close.
  assert.deepEqual(resolvePreviousClose(732.52, 743.4600219726562, 743.4628975265017), { prevClose: 743.4600219726562, basis: 'bars+pct' });
  // The meta and the daily change agree and the bars do not: the meta value is used.
  assert.deepEqual(resolvePreviousClose(743.46, 732.52001953125, 743.4628975265017), { prevClose: 743.46, basis: 'meta+pct' });
  // The meta and the bars agree: they are used whatever the daily change says.
  assert.deepEqual(resolvePreviousClose(5153.66, 5153.66015625, 5153.675), { prevClose: 5153.66, basis: 'meta+bars+pct' });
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
});

test('resolvePreviousClose with Naver: it settles what Yahoo leaves open, and its figure is the one that is used', () => {
  // 12-23 capture of ^KQ11: the meta is the 12-18 close, the bars have none, and the daily change gives the 12-22 close.
  assert.deepEqual(resolvePreviousClose(746.92, null, 744.2736966943727), { prevClose: null, basis: 'conflict' });
  assert.deepEqual(resolvePreviousClose(746.92, null, 744.2736966943727, 744.27), { prevClose: 744.27, basis: 'naver+pct' });
  // All four agree. Naver has the close with its decimals: the bar is a 32-bit float and the daily change is rounded.
  assert.deepEqual(resolvePreviousClose(27897.9, 27897.919921875, 27897.9032, 27897.916), { prevClose: 27897.916, basis: 'naver+meta+bars+pct' });
  // Naver alone, and Naver outvoted.
  assert.deepEqual(resolvePreviousClose(null, null, null, 744.27), { prevClose: 744.27, basis: 'naver' });
  assert.deepEqual(resolvePreviousClose(744.27, null, 744.2737, 759.19), { prevClose: 744.27, basis: 'meta+pct' });
  // Naver is one more answer, not the judge: one against one, and two against two, settle nothing.
  assert.deepEqual(resolvePreviousClose(null, null, 744.2737, 759.19), { prevClose: null, basis: 'conflict' });
  assert.deepEqual(resolvePreviousClose(746.92, 746.9199829101562, 744.2737, 744.27), { prevClose: null, basis: 'conflict' });
  // Two against one and one is a decision.
  assert.deepEqual(resolvePreviousClose(746.92, 759.1900024414062, 744.2737, 744.27), { prevClose: 744.27, basis: 'naver+pct' });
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

test('yahooQuoteFromCharts on the 07:53 UTC capture: the three Yahoo derivations agree for all four indexes', () => {
  FIXTURE_NAMES.forEach((name, i) => {
    const quote = yahooQuoteFromCharts(recorded(CAPTURE_0753, `${name}.1d`), recorded(CAPTURE_0753, `${name}.5d`));
    assert.equal(quote.price, EXPECTED_0753[i].price, name);
    assert.equal(quote.prevClose, EXPECTED_0753[i].prevClose, name);
    assert.equal(quote.asOf, EXPECTED_0753[i].asOf, name);
    assert.equal(quote.basis, 'meta+bars+pct', name);
    assert.equal(quote.fromMeta.value, EXPECTED_0753[i].prevClose, name);
    assert.equal(quote.fromBars.value, BAR_CLOSES_0753[i], name);
    assert.equal(quote.source, 'yahoo', name);
    // The session is the date at the exchange: the US quotes were taken on 12-18 in Seoul and 12-17 in New York.
    assert.equal(quote.session, i < 2 ? '2026-12-18' : '2026-12-17', name);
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

test('yahooQuoteFromCharts takes the price of the range=1d response when the two are equally recent, and of the range=5d one when the other has none', () => {
  const fiveDay = recorded(CAPTURE_0753, 'KS11.5d');
  assert.equal(yahooQuoteFromCharts(null, null), null);
  assert.equal(yahooQuoteFromCharts({ chart: { result: null } }, { chart: { result: [] } }), null);
  // Edited: the range=1d response has no price, so its chartPreviousClose is not used either.
  const noPrice = edited(CAPTURE_0753, 'KS11.1d', result => { delete result.meta.regularMarketPrice; });
  const quote = yahooQuoteFromCharts(noPrice, fiveDay);
  assert.equal(quote.price, 5150.48);
  assert.equal(quote.fromMeta.value, null);
  assert.equal(quote.basis, 'bars+pct');
  // Edited: the two responses name different prices at the same time. The range=1d one is published.
  const moved = edited(CAPTURE_0753, 'KS11.5d', result => { result.meta.regularMarketPrice = 1; });
  assert.equal(yahooQuoteFromCharts(recorded(CAPTURE_0753, 'KS11.1d'), moved).price, 5150.48);
});

test('yahooQuoteFromCharts on edited fixtures: the later of the two responses gives the price', () => {
  // The range=1d response comes from a server that is one session behind: the 12-21 close of the
  // S&P 500, with the 12-18 close as its previous close. The range=5d response has the 12-22 close.
  const behind = sp500Behind('1d');
  const fiveDay = recorded(CAPTURE_1136, 'GSPC.5d');
  const quote = yahooQuoteFromCharts(behind, fiveDay);
  assert.equal(quote.price, 7318.07);
  assert.equal(quote.session, '2026-12-22');
  assert.equal(quote.asOf, '2026-12-23T06:36:55+09:00');
  // The previous close in the range=1d meta belongs to the older session, so it is not counted.
  assert.equal(quote.fromMeta.value, null);
  assert.match(quote.fromMeta.note, /earlier session/);
  assert.equal(quote.basis, 'bars+pct');
  assert.equal(quote.prevClose, 7349.16015625);

  // The other way round, the range=1d response is the later one.
  const other = yahooQuoteFromCharts(recorded(CAPTURE_1136, 'GSPC.1d'), sp500Behind('5d'));
  assert.equal(other.price, 7318.07);
  assert.equal(other.session, '2026-12-22');

  // Two moments of one session: the later price, and the range=1d meta still counts, because it is about that session.
  const earlier = edited(CAPTURE_1136, 'KS11.1d', result => {
    result.meta.regularMarketTime -= 7 * 3600;
    result.meta.regularMarketPrice = 5209.17;
  });
  const sameSession = yahooQuoteFromCharts(earlier, recorded(CAPTURE_1136, 'KS11.5d'));
  assert.equal(sameSession.price, 5223.44);
  assert.equal(sameSession.fromMeta.value, 5173.41);
  assert.equal(sameSession.basis, 'meta+pct');

  // A response without a time is older than any that has one.
  const undated = edited(CAPTURE_1136, 'KS11.1d', result => { delete result.meta.regularMarketTime; });
  assert.equal(yahooQuoteFromCharts(undated, recorded(CAPTURE_1136, 'KS11.5d')).asOf, '2026-12-23T20:05:40+09:00');
});

// ---------------------------------------------------------------------------
// Naver: sessions and daily closes (src/data/indexCloses.js)
// ---------------------------------------------------------------------------

test('exchangeDate and exchangeTime follow the clock of the exchange, in winter and in summer time', () => {
  // The last seconds of a New York session are the next day in Seoul.
  assert.equal(exchangeDate(Date.parse('2026-12-23T06:36:55+09:00'), NEW_YORK), '2026-12-22');
  assert.equal(exchangeDate(Date.parse('2026-12-23T06:36:55+09:00'), KOREA), '2026-12-23');
  assert.equal(exchangeDate(Date.parse('2026-12-23T00:30:00Z'), KOREA), '2026-12-23');
  assert.equal(exchangeDate(Date.parse(null), KOREA), null);

  const iso = (date, time, hours) => new Date(exchangeTime(date, time, hours)).toISOString();
  assert.equal(iso('2026-12-22', '16:00', NEW_YORK), '2026-12-22T21:00:00.000Z'); // UTC-5
  assert.equal(iso('2026-07-01', '16:00', NEW_YORK), '2026-07-01T20:00:00.000Z'); // UTC-4
  assert.equal(iso('2026-03-06', '09:30', NEW_YORK), '2026-03-06T14:30:00.000Z'); // the Friday before summer time
  assert.equal(iso('2026-03-09', '09:30', NEW_YORK), '2026-03-09T13:30:00.000Z'); // the Monday after
  assert.equal(iso('2026-12-23', '15:30', KOREA), '2026-12-23T06:30:00.000Z');
  assert.equal(iso('2026-12-23', '00:00', KOREA), '2026-12-22T15:00:00.000Z');
});

test('the Naver URL names the index and covers more than a year up to today', () => {
  assert.equal(
    indexClosesUrl('foreign/index/.INX', Date.parse('2026-12-23T11:36:00Z')),
    'https://api.stock.naver.com/chart/foreign/index/.INX/day?startDateTime=202511180000&endDateTime=202612242359',
  );
});

test('parseIndexCloses reads the recorded lists, one bar per session', () => {
  const sp500 = naverCloses('INX');
  assert.equal(sp500.length, 275);
  assert.deepEqual(sp500[0], { date: '2025-11-18', close: 6617.32 });
  assert.deepEqual(sp500.slice(-2), [{ date: '2026-12-21', close: 7349.16 }, { date: '2026-12-22', close: 7318.07 }]);
});

test('parseIndexCloses keeps the place of a bar without a close, and gives nothing for a list it cannot date', () => {
  const bar = (localDate, closePrice, accumulatedTradingVolume = 5) => ({ localDate, closePrice, accumulatedTradingVolume });
  assert.deepEqual(
    parseIndexCloses([bar('20261222', 5173.41), bar('20261218', 0), bar('20261221', null), bar('20261217', '5,153.66')]),
    [
      { date: '2026-12-17', close: null }, { date: '2026-12-18', close: null },
      { date: '2026-12-21', close: null }, { date: '2026-12-22', close: 5173.41 },
    ],
  );
  // A bar without any trading is a holiday, not a session. The last bar of a date counts.
  assert.deepEqual(
    parseIndexCloses([bar('20261224', 5200), bar('20261225', 5200, 0), bar('20261224', 5201)]),
    [{ date: '2026-12-24', close: 5201 }],
  );
  for (const bad of [null, undefined, {}, 'x', { code: 'StockConflict' }, [null], [{}], [bar('20261222', 1), bar('2026-12-23', 2)]]) {
    assert.deepEqual(parseIndexCloses(bad), [], JSON.stringify(bad));
  }
  assert.deepEqual(parseIndexCloses([]), []);
});

test('startedSessions leaves out a bar of today before the opening and any bar of a later day', () => {
  // Hypothetical: a list that already has a bar for 12-23 before 09:00 in Seoul, with the close of the day before.
  const closes = [...naverCloses('KOSPI', '20261222'), { date: '2026-12-23', close: 5173.41 }];
  const lastAt = (time, date = '2026-12-23') => startedSessions(closes, KOREA, at(date, time, KOREA).getTime()).at(-1).date;
  assert.equal(lastAt('08:59'), '2026-12-22');
  assert.equal(lastAt('09:00'), '2026-12-23');
  assert.equal(lastAt('23:59', '2026-12-22'), '2026-12-22');

  // 00:30 on 12-23 in Seoul is 10:30 on 12-22 in New York: that session runs.
  const sp500 = naverCloses('INX');
  assert.equal(startedSessions(sp500, NEW_YORK, Date.parse('2026-12-23T00:30:00+09:00')).at(-1).date, '2026-12-22');
  assert.equal(startedSessions(sp500, NEW_YORK, Date.parse('2026-12-22T23:29:00+09:00')).at(-1).date, '2026-12-21');
});

test('latestClose is stamped with the end of a finished session, and with now while it runs', () => {
  const closes = naverCloses('KOSPI');
  const iso = now => new Date(latestClose(closes, KOREA, now.getTime()).asOf).toISOString();
  assert.equal(iso(at('2026-12-23', '13:53', KOREA)), '2026-12-23T04:53:00.000Z');
  assert.equal(iso(at('2026-12-23', '20:36', KOREA)), '2026-12-23T06:30:00.000Z');
  assert.equal(iso(at('2026-12-26', '10:00', KOREA)), '2026-12-23T06:30:00.000Z');
  assert.equal(latestClose([], KOREA, 0), null);
  assert.equal(latestClose([{ date: '2026-12-22', close: 5173.41 }, { date: '2026-12-23', close: null }], KOREA, 0), null);
});

test('previousCloseFromCloses takes the close before the session of the price', () => {
  const kosdaq = naverCloses('KOSDAQ');
  assert.deepEqual(previousCloseFromCloses(kosdaq, '2026-12-23'), { value: 744.27, note: 'close of 2026-12-22', date: '2026-12-22' });
  // The list goes on after the session of a price that is a session old.
  assert.equal(previousCloseFromCloses(kosdaq, '2026-12-22').value, 759.19);
  // Monday's previous session is Friday, and the session after a holiday looks back over it (Chuseok: 09-24 and 09-25).
  assert.equal(previousCloseFromCloses(kosdaq, '2026-12-21').date, '2026-12-18');
  assert.equal(previousCloseFromCloses(kosdaq, '2026-09-28').date, '2026-09-23');

  for (const [closes, session, why] of [
    [[], '2026-12-23', /no closes/],
    [kosdaq, null, /session of the price is unknown/],
    [kosdaq, '2025-11-18', /no bar before/],
    [[{ date: '2026-12-22', close: null }, { date: '2026-12-23', close: 1 }], '2026-12-23', /2026-12-22 bar has no close/],
  ]) {
    const answer = previousCloseFromCloses(closes, session);
    assert.equal(answer.value, null);
    assert.match(answer.note, why);
  }
});

test('previousCloseFromCloses: a list that ends before the session counts only when another answer agrees', () => {
  // The 12-23 session runs and Naver has no bar for it. The last bar is the previous session, or it is one session behind.
  const upToDate = naverCloses('KOSDAQ', '20261222');
  const behind = naverCloses('KOSDAQ', '20261221');
  assert.equal(previousCloseFromCloses(upToDate, '2026-12-23', [746.92, null, 744.2737]).value, 744.27);
  const alone = previousCloseFromCloses(upToDate, '2026-12-23');
  assert.equal(alone.value, null);
  assert.match(alone.note, /ends on 2026-12-22 \(744\.27\), before the 2026-12-23 session, and no other answer confirms it/);
  // Counted, the list that is behind would turn a settled previous close into a disagreement.
  assert.equal(previousCloseFromCloses(behind, '2026-12-23', [null, null, 744.2737]).value, null);
});

// ---------------------------------------------------------------------------
// Live run with recorded responses
// ---------------------------------------------------------------------------

test('the 07:53 UTC capture gives the daily change of all four indexes', async () => {
  const { items, calls, warnings, logs, naverFailures } = await collect(captureRoute(CAPTURE_0753));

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

  // Every symbol is requested once per Yahoo range and once from Naver, and nothing else is requested.
  const expectedCalls = INDEX_DEFS.flatMap(def => [
    yahooChartUrl(def.symbol, '1d'), yahooChartUrl(def.symbol, '5d'), indexClosesUrl(def.naver, CAPTURE_TIME[CAPTURE_0753].getTime()),
  ]);
  assert.deepEqual([...calls].sort(), [...expectedCalls].sort());
  assert.deepEqual(warnings, []);
  assert.equal(naverFailures, 0);

  // One log line per symbol states the basis of its previous close.
  assert.equal(logs.length, 4);
  KEYS.forEach((key, i) => {
    const line = logs.find(l => l.startsWith(`${key}: `));
    assert.ok(line, `no basis line for ${key}`);
    assert.ok(line.includes(`prevClose ${EXPECTED_0753[i].prevClose}, basis: Naver closes + Yahoo 1d meta + Yahoo 5d bars + Yahoo's daily change (`), line);
  });
});

test('without Naver the 07:53 UTC capture gives the same daily changes, and no figures', async () => {
  const { items, warnings, logs, naverFailures } = await collect(captureRoute(CAPTURE_0753, NO_NAVER));
  assert.deepEqual(
    items.map(({ key, price, prevClose, change, changePct, asOf }) => ({ key, price, prevClose, change, changePct, asOf })),
    EXPECTED_0753,
  );
  assert.equal(naverFailures, 4);
  assert.deepEqual(warnings, []);
  for (const item of items) {
    assert.deepEqual({ ...item, ...NO_FIGURES }, item, item.key);
    assert.match(logs.find(l => l.startsWith(`${item.key}: `)), /basis: Yahoo 1d meta \+ Yahoo 5d bars \+ Yahoo's daily change \(/);
  }
});

test('with only the range=5d responses the previous close comes from the daily bars', async () => {
  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { ...failRange('1d'), ...NO_NAVER }));
  assert.deepEqual(items.map(it => it.prevClose), BAR_CLOSES_0753);
  assert.deepEqual(items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  assert.deepEqual(items.map(it => it.price), EXPECTED_0753.map(e => e.price));
  assert.deepEqual(items.map(it => it.source), ['yahoo', 'yahoo', 'yahoo', 'yahoo']);
  assert.equal(warnings.length, 4);
  for (const key of KEYS) {
    assert.ok(warnings.some(w => w.startsWith(`${key}: Yahoo range=1d failed`)), `no warning for ${key}`);
    assert.match(logs.find(l => l.startsWith(`${key}: `)), /basis: Yahoo 5d bars \+ Yahoo's daily change \(/);
  }
});

test('with only the range=1d responses the previous close comes from the meta', async () => {
  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { ...failRange('5d'), ...NO_NAVER }));
  assert.deepEqual(items.map(it => it.prevClose), EXPECTED_0753.map(e => e.prevClose));
  assert.deepEqual(items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  assert.equal(warnings.length, 4);
  for (const key of KEYS) {
    assert.ok(warnings.some(w => w.startsWith(`${key}: Yahoo range=5d failed`)), `no warning for ${key}`);
    assert.match(logs.find(l => l.startsWith(`${key}: `)), /basis: Yahoo 1d meta \+ Yahoo's daily change \(/);
  }
});

test('edited fixture: when the meta and the bars disagree and nothing else has an answer, the change is null and a warning names both values', async () => {
  // The range=1d response of ^KS11 is given the close from before the five-day window,
  // and Yahoo's daily change is taken out of it, so nothing can settle the disagreement.
  const disagreeing = edited(CAPTURE_0753, 'KS11.1d', result => {
    result.meta.chartPreviousClose = 5064.32;
    delete result.meta.regularMarketChangePercent;
  });
  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { 'KS11.1d': disagreeing, ...NO_NAVER }));

  const [kospi, ...others] = items;
  assert.deepEqual(kospi, {
    key: 'KOSPI', label: 'KOSPI', symbol: '^KS11', price: 5150.48, prevClose: null, change: null, changePct: null,
    unit: 'pt', asOf: '2026-12-18T15:32:30+09:00', stale: false, source: 'yahoo', ...NO_FIGURES,
  });
  assert.deepEqual(others.map(it => it.changePct), [0.47, 3.19, 4.39]);

  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].startsWith('KOSPI: '), warnings[0]);
  assert.ok(warnings[0].includes('5064.32'), warnings[0]);
  assert.ok(warnings[0].includes('5153.66015625'), warnings[0]);
  assert.match(logs.find(l => l.startsWith('KOSPI: ')), /prevClose null, basis: none, no two agree/);

  // With Naver's closes the bars are confirmed, and the meta is outvoted.
  const settled = await collect(captureRoute(CAPTURE_0753, { 'KS11.1d': disagreeing }));
  assert.equal(settled.items[0].prevClose, 5153.66);
  assert.equal(settled.items[0].changePct, -0.06);
  assert.deepEqual(settled.warnings, ['KOSPI: prevClose 5153.66 was used, outvoting Yahoo 1d meta 5064.32']);
});

test('the 12-20 capture: the range=1d meta of KOSDAQ is a session behind, and the bars with the daily change outvote it', async () => {
  const oneDay = recorded(CAPTURE_0007, 'KQ11.1d');
  const fiveDay = recorded(CAPTURE_0007, 'KQ11.5d');
  // The recorded figures: the meta holds the 12-16 close, the bars hold the 12-17 close.
  assert.equal(oneDay.chart.result[0].meta.chartPreviousClose, 732.52);
  assert.equal(previousCloseFromBars(fiveDay, oneDay).value, 743.4600219726562);
  // With the meta and the bars alone nothing could be decided, and the page showed no change.
  assert.equal(resolvePreviousClose(732.52, 743.4600219726562).basis, 'conflict');

  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { 'KQ11.1d': oneDay, 'KQ11.5d': fiveDay, ...NO_NAVER }));
  const kosdaq = items[1];
  assert.equal(kosdaq.price, 746.92);
  assert.equal(kosdaq.prevClose, 743.4600219726562);
  assert.equal(kosdaq.change, 3.46);
  assert.equal(kosdaq.changePct, 0.47);
  assert.equal(kosdaq.changePct, Math.round(oneDay.chart.result[0].meta.regularMarketChangePercent * 100) / 100);
  assert.equal(kosdaq.source, 'yahoo');

  assert.deepEqual(warnings, ['KOSDAQ: prevClose 743.4600219726562 was used, outvoting Yahoo 1d meta 732.52']);
  assert.match(logs.find(l => l.startsWith('KOSDAQ: ')), /basis: Yahoo 5d bars \+ Yahoo's daily change/);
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
  const { items, warnings } = await collect(captureRoute(CAPTURE_0753, { 'KS11.1d': disagreeing, ...NO_NAVER }));
  assert.equal(items[0].prevClose, null);
  assert.equal(items[0].changePct, null);
  assert.deepEqual(items.slice(1).map(it => it.changePct), [0.47, 3.19, 4.39]);
  assert.equal(warnings.length, 1);
  for (const value of ['5064.32', '5153.66015625', '5099.4851']) assert.ok(warnings[0].includes(value), warnings[0]);
});

test('edited fixture: an agreeing meta and bars are used when the daily change disagrees, with a warning', async () => {
  const offPct = edited(CAPTURE_0753, 'KS11.1d', result => { result.meta.regularMarketChangePercent = 1; });
  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { 'KS11.1d': offPct, ...NO_NAVER }));
  assert.equal(items[0].prevClose, 5153.66);
  assert.equal(items[0].changePct, -0.06);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^KOSPI: prevClose 5153\.66 was used, outvoting Yahoo's daily change 5099\.4851/);
  assert.match(logs.find(l => l.startsWith('KOSPI: ')), /basis: Yahoo 1d meta \+ Yahoo 5d bars \(/);
});

test('when Yahoo fails, the last close of Naver is the price, with the change against the close before it', async () => {
  const { items, calls, warnings, logs } = await collect(captureRoute(CAPTURE_0753, { ...failRange('1d'), ...failRange('5d') }));

  // The same closes and changes as in EXPECTED_0753. asOf is the end of the session: 15:30 in Seoul,
  // and 16:00 on 12-17 in New York, which is 06:00 on 12-18 in Seoul.
  assert.deepEqual(items.map(it => it.price), EXPECTED_0753.map(e => e.price));
  assert.deepEqual(items.map(it => it.prevClose), EXPECTED_0753.map(e => e.prevClose));
  assert.deepEqual(items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  assert.deepEqual(items.map(it => it.asOf), [
    '2026-12-18T15:30:00+09:00', '2026-12-18T15:30:00+09:00', '2026-12-18T06:00:00+09:00', '2026-12-18T06:00:00+09:00',
  ]);
  assert.deepEqual(items.map(it => it.source), ['naver', 'naver', 'naver', 'naver']);
  assert.deepEqual(items.map(it => it.stale), [false, false, false, false]);
  for (const item of items) assert.equal(typeof item.high52, 'number', item.key);

  assert.equal(calls.filter(u => u.includes('%5EKQ11')).length, 4, 'both ranges are tried twice');
  assert.equal(calls.filter(u => u.includes('naver')).length, 4, 'one request per index, no retry when the first attempt succeeds');
  assert.equal(warnings.length, 8, 'both ranges are reported for each symbol');
  assert.ok(warnings.every(w => /Yahoo range=(1d|5d) failed/.test(w)), warnings.join('\n'));
  assert.equal(logs.length, 4);
  assert.match(logs.find(l => l.startsWith('KOSDAQ: ')), /prevClose 743\.46, basis: Naver closes \(Naver closes 743\.46\)$/);
});

test('Yahoo gives the price where it answers, and Naver only where it does not', async () => {
  const { items } = await collect(captureRoute(CAPTURE_0753, {
    'KQ11.1d': new Error('down (test)'), 'KQ11.5d': new Error('down (test)'),
    'GSPC.1d': new Error('down (test)'), 'GSPC.5d': new Error('down (test)'), 'INX.day': new Error('down (test)'),
  }));
  assert.deepEqual(items.map(it => it.source), ['yahoo', 'naver', 'none', 'yahoo']);
  assert.deepEqual(items.map(it => it.price), [5150.48, 746.92, null, 27406.295]);
});

// ---------------------------------------------------------------------------
// The errors of 2026-12-23, and a run before, during and after a session
// ---------------------------------------------------------------------------

// The file that the run of 12:43 KST on 2026-12-23 published (commit e32aec9556).
const PUBLISHED_1243 = {
  lastUpdated: '2026-12-23T12:43:39+09:00',
  prevCloseBasis: 'previous-session',
  items: [
    { key: 'KOSPI', label: 'KOSPI', symbol: '^KS11', price: 5201.51, prevClose: 5173.41, change: 28.1, changePct: 0.54, unit: 'pt', asOf: '2026-12-23T12:23:30+09:00', stale: false, source: 'yahoo' },
    { key: 'KOSDAQ', label: 'KOSDAQ', symbol: '^KQ11', price: 735.51, prevClose: 744.27, change: -8.76, changePct: -1.18, unit: 'pt', asOf: '2026-12-23T12:23:30+09:00', stale: false, source: 'yahoo' },
    { key: 'S&P 500', label: 'S&P 500', symbol: '^GSPC', price: 7318.07, prevClose: 7349.16015625, change: -31.09, changePct: -0.42, unit: 'pt', asOf: '2026-12-23T06:36:55+09:00', stale: false, source: 'yahoo' },
    { key: 'NASDAQ 100', label: 'NASDAQ 100', symbol: '^NDX', price: 27528.256, prevClose: 27897.916, change: -369.66, changePct: -1.33, unit: 'pt', asOf: '2026-12-23T07:15:59+09:00', stale: false, source: 'yahoo' },
  ],
};
const RUN_1353 = at('2026-12-23', '13:53', KOREA);

// What Yahoo gave that run, edited from the 11:36 UTC capture after its log: KOSDAQ at 739.1, and
// the S&P 500 from a server one session behind.
function route1353(overrides = {}) {
  const kosdaq = range => edited(CAPTURE_1136, `KQ11.${range}`, result => {
    result.meta.regularMarketPrice = 739.1;
    result.meta.regularMarketTime = Date.parse('2026-12-23T13:33:10+09:00') / 1000;
    result.meta.regularMarketChangePercent = -0.695;
  });
  return captureRoute(CAPTURE_1136, {
    'KQ11.1d': kosdaq('1d'), 'KQ11.5d': kosdaq('5d'), 'GSPC.1d': sp500Behind('1d'), 'GSPC.5d': sp500Behind('5d'), ...overrides,
  });
}

test('the 12-23 capture: Yahoo alone leaves the KOSDAQ change open, and Naver settles it', async () => {
  // The recorded figures: the meta holds the 12-18 close, two sessions back, the 12-22 bar has no close,
  // and the daily change implies the 12-22 close.
  const quote = yahooQuoteFromCharts(recorded(CAPTURE_1136, 'KQ11.1d'), recorded(CAPTURE_1136, 'KQ11.5d'));
  assert.equal(quote.fromMeta.value, 746.92);
  assert.match(quote.fromBars.note, /2026-12-22 bar has no close/);
  assert.ok(Math.abs(quote.fromPct.value - 744.27) < 0.005, String(quote.fromPct.value));
  assert.equal(quote.basis, 'conflict');

  const now = CAPTURE_TIME[CAPTURE_1136];
  const without = await collect(captureRoute(CAPTURE_1136, NO_NAVER), { now });
  assert.equal(without.items[1].changePct, null);

  const { items, warnings, logs } = await collect(captureRoute(CAPTURE_1136), { now });
  assert.deepEqual(items.map(it => it.price), [5223.44, 740.53, 7318.07, 27528.256]);
  assert.deepEqual(items.map(it => it.prevClose), [5173.41, 744.27, 7349.16, 27897.916]);
  assert.deepEqual(items.map(it => it.changePct), [0.97, -0.5, -0.42, -1.33]);
  assert.deepEqual(items.map(it => it.source), ['yahoo', 'yahoo', 'yahoo', 'yahoo']);
  assert.deepEqual(warnings.sort(), [
    'KOSDAQ: prevClose 744.27 was used, outvoting Yahoo 1d meta 746.92',
    'S&P 500: prevClose 7349.16 was used, outvoting Yahoo 1d meta 7301.33',
  ]);
  assert.match(logs.find(l => l.startsWith('KOSDAQ: ')), /prevClose 744\.27, basis: Naver closes \+ Yahoo's daily change \(/);
});

test('edited fixtures, the run of 12-23 13:53: Naver keeps the S&P 500 on its last session and gives KOSDAQ its change', async () => {
  const { items, warnings } = await publish(route1353(), { now: RUN_1353, cached: PUBLISHED_1243 });
  const [, kosdaq, sp500] = items;
  assert.equal(kosdaq.price, 739.1);
  assert.equal(kosdaq.prevClose, 744.27);
  assert.equal(kosdaq.changePct, -0.69);

  // Not 7349.16 (+0.66 %), the close of 12-21 that this run published. The value is confirmed by
  // Naver, so it is live, and it keeps the later time that the run before had seen.
  assert.equal(sp500.price, 7318.07);
  assert.equal(sp500.prevClose, 7349.16);
  assert.equal(sp500.changePct, -0.42);
  assert.equal(sp500.asOf, '2026-12-23T06:36:55+09:00');
  assert.equal(sp500.stale, false);
  assert.equal(sp500.source, 'naver');
  assert.ok(warnings.some(w => w.startsWith("S&P 500: Yahoo's value 7349.16 (2026-12-22T06:00:00+09:00) is from the 2026-12-21 session, and Naver has 2026-12-22")), warnings.join('\n'));
});

test('edited fixtures, the same run without Naver: the stored S&P 500 is kept as the previous value, and KOSDAQ keeps its settled previous close', async () => {
  const { items, warnings } = await publish(route1353(NO_NAVER), { now: RUN_1353, cached: PUBLISHED_1243 });
  const [, kosdaq, sp500, nasdaq] = items;
  assert.deepEqual(sp500, { ...PUBLISHED_1243.items[2], stale: true, source: 'cache', ...NO_FIGURES });
  assert.ok(warnings.includes(
    'S&P 500: the newest value found, 7349.16 of 2026-12-22T06:00:00+09:00, is older than the stored 7318.07 of 2026-12-23T06:36:55+09:00, which is kept'
  ), warnings.join('\n'));

  assert.equal(kosdaq.price, 739.1);
  assert.equal(kosdaq.prevClose, 744.27);
  assert.equal(kosdaq.changePct, -0.69);
  assert.equal(kosdaq.stale, false);
  // The same close again is not an older value.
  assert.equal(nasdaq.stale, false);
  assert.equal(nasdaq.source, 'yahoo');
});

test('withStoredPreviousClose needs the same session, and an answer other than the range=1d meta that repeats the stored close', () => {
  const open = yahooQuoteFromCharts(recorded(CAPTURE_1136, 'KQ11.1d'), recorded(CAPTURE_1136, 'KQ11.5d'));
  const stored = PUBLISHED_1243.items[1];
  assert.equal(withStoredPreviousClose(open, stored, KOREA).prevClose, 744.27);
  assert.equal(withStoredPreviousClose(open, stored, KOREA).basis, 'stored');
  // From the session before, a stored close that only the lagging meta repeats, one that nothing repeats, and none at all.
  for (const other of [
    { ...stored, asOf: '2026-12-22T20:05:40+09:00' },
    { ...stored, prevClose: 746.92 },
    { ...stored, prevClose: 759.19 },
    { ...stored, prevClose: null },
    { ...stored, asOf: null },
    null,
  ]) {
    assert.equal(withStoredPreviousClose(open, other, KOREA), open, JSON.stringify(other));
  }
  // A run without any answer keeps the close, and a settled one is not touched.
  const silentQuote = { ...open, basis: 'none', fromMeta: { value: null }, fromPct: { value: null } };
  assert.equal(withStoredPreviousClose(silentQuote, stored, KOREA).prevClose, 744.27);
  const settled = { ...open, prevClose: 744.2737, basis: 'pct' };
  assert.equal(withStoredPreviousClose(settled, stored, KOREA), settled);
});

test('edited fixtures, the same run: a stored file without the previous-session marker does not settle a previous close', async () => {
  const { prevCloseBasis, ...unmarked } = PUBLISHED_1243;
  const { items } = await publish(route1353(NO_NAVER), { now: RUN_1353, cached: unmarked });
  assert.equal(prevCloseBasis, PREV_CLOSE_BASIS);
  assert.equal(items[1].price, 739.1);
  assert.equal(items[1].prevClose, null);
  assert.equal(items[1].changePct, null);
});

test('edited fixtures, a run around the Korean session: the last close before the opening, the running value from the opening on, the close afterwards', async () => {
  // Yahoo is 20 minutes late, so it still has the 12-22 close in the first minutes of 12-23.
  const yahooAt = (price, time, pct) => Object.fromEntries(['1d', '5d'].map(range => [`KS11.${range}`, edited(CAPTURE_1136, `KS11.${range}`, result => {
    result.meta.regularMarketPrice = price;
    result.meta.regularMarketTime = Date.parse(time) / 1000;
    result.meta.regularMarketChangePercent = pct;
  })]));
  const dayBefore = yahooAt(5173.41, '2026-12-22T20:05:40+09:00', -2.21);
  // Naver's list with a bar for 12-23 that holds the value of the moment.
  const running = closePrice => ({ 'KOSPI.day': [...naverBars('KOSPI', '20261222'), { localDate: '20261223', closePrice, accumulatedTradingVolume: 9 }] });
  const kospi = async (time, overrides) => {
    const { items, warnings } = await collect(captureRoute(CAPTURE_1136, overrides), { now: at('2026-12-23', time, KOREA) });
    const { price, prevClose, changePct, asOf, source } = items[0];
    return { price, prevClose, changePct, asOf, source, warned: warnings.some(w => w.startsWith("KOSPI: Yahoo's value")) };
  };

  // 08:30, with a bar for today that is not a session yet.
  assert.deepEqual(await kospi('08:30', { ...dayBefore, ...running(5173.41) }), {
    price: 5173.41, prevClose: 5290.34, changePct: -2.21, asOf: '2026-12-22T20:05:40+09:00', source: 'yahoo', warned: false,
  });
  // 09:10: Naver has the running session and Yahoo does not.
  assert.deepEqual(await kospi('09:10', { ...dayBefore, ...running(5199.02) }), {
    price: 5199.02, prevClose: 5173.41, changePct: 0.5, asOf: '2026-12-23T09:10:00+09:00', source: 'naver', warned: true,
  });
  // 13:53: both have it. Yahoo's quote says when it was taken, so it is used.
  const midday = yahooAt(5209.17, '2026-12-23T13:33:10+09:00', 0.691);
  assert.deepEqual(await kospi('13:53', { ...midday, ...running(5211.4) }), {
    price: 5209.17, prevClose: 5173.41, changePct: 0.69, asOf: '2026-12-23T13:33:10+09:00', source: 'yahoo', warned: false,
  });
  // 16:00: the session is over, but Yahoo may still be on its way to the close.
  assert.equal((await kospi('16:00', midday)).source, 'yahoo');
  // 19:40: a Yahoo value of 13:33 is not the close.
  assert.deepEqual(await kospi('19:40', midday), {
    price: 5223.44, prevClose: 5173.41, changePct: 0.97, asOf: '2026-12-23T15:30:00+09:00', source: 'naver', warned: true,
  });
  assert.equal((await kospi('20:36', {})).source, 'yahoo');
});

test('a run around the New York session, seen from Seoul', async () => {
  const sp500 = async (now, overrides) => {
    const { items } = await collect(captureRoute(CAPTURE_1136, overrides), { now: new Date(now) });
    const { price, prevClose, changePct, asOf, source } = items[2];
    return { price, prevClose, changePct, asOf, source };
  };
  const close = { price: 7318.07, prevClose: 7349.16, changePct: -0.42 };
  // 07:54 on 12-23 in Seoul is 17:54 on 12-22 in New York. Naver has no bar for that session yet: its last
  // close is confirmed as the previous one by Yahoo.
  assert.deepEqual(await sp500('2026-12-23T07:54:00+09:00', { 'INX.day': naverBars('INX', '20261221') }), {
    ...close, asOf: '2026-12-23T06:36:55+09:00', source: 'yahoo',
  });
  // Without Yahoo, the bar of 12-22 is the running session at 03:00 in Seoul (13:00 in New York) and the finished one at 07:54.
  const noYahoo = { ...failRange('1d'), ...failRange('5d') };
  assert.deepEqual(await sp500('2026-12-23T03:00:00+09:00', noYahoo), { ...close, asOf: '2026-12-23T03:00:00+09:00', source: 'naver' });
  assert.deepEqual(await sp500('2026-12-23T07:54:00+09:00', noYahoo), { ...close, asOf: '2026-12-23T06:00:00+09:00', source: 'naver' });
  // Christmas: no session on 12-25, and the last one stays the last one.
  assert.deepEqual(await sp500('2026-12-26T03:00:00+09:00', noYahoo), { ...close, asOf: '2026-12-23T06:00:00+09:00', source: 'naver' });
});

test('newestQuote: Yahoo in the same session, the later session otherwise', () => {
  const now = at('2026-12-23', '13:53', KOREA).getTime();
  const yahoo = { price: 5209.17, session: '2026-12-23' };
  const naver = { price: 5211.4, session: '2026-12-23' };
  const pick = (a, b) => newestQuote(a, b, KOREA, now).quote;
  assert.equal(pick(yahoo, naver), yahoo);
  assert.equal(pick(yahoo, { ...naver, session: '2026-12-22' }), yahoo);
  const behind = { ...yahoo, session: '2026-12-22' };
  assert.equal(pick(behind, naver), naver);
  // A quote that nothing dates could be from any session.
  assert.equal(pick({ ...yahoo, session: null }, naver), naver);
  assert.equal(pick(yahoo, null), yahoo);
  assert.equal(pick(null, naver), naver);
  assert.equal(pick(null, null), null);
});

test("Naver's price, with an edited fixture: a Yahoo bar of the previous session confirms its change or blocks it", () => {
  const closes = naverCloses('KOSPI', '20261221');
  const now = at('2026-12-21', '20:00', KOREA).getTime();
  const fiveDay = recorded(CAPTURE_1136, 'KS11.5d'); // its 12-18 bar has the close 5150.47998046875
  const confirmed = naverQuoteFromCloses(closes, KOREA, now, fiveDay);
  assert.equal(confirmed.price, 5290.34);
  assert.equal(confirmed.prevClose, 5150.48);
  assert.equal(confirmed.basis, 'naver+bars');
  assert.equal(naverQuoteFromCloses(closes, KOREA, now).basis, 'naver');
  // Edited: Yahoo has another close for 12-18, so one of the two lists is wrong.
  const other = edited(CAPTURE_1136, 'KS11.5d', result => { result.indicators.quote[0].close[1] = 5100; });
  assert.equal(naverQuoteFromCloses(closes, KOREA, now, other).prevClose, null);
  assert.equal(naverQuoteFromCloses([], KOREA, now, fiveDay), null);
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
    changePct: null, unit: 'pt', asOf: null, stale: false, source: 'none', ...NO_FIGURES,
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
  // The extra fields of a quote (session, basis, fromMeta, ...) do not reach the item.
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
    unit: 'pt', asOf: '2026-12-17T20:05:40+09:00', stale: true, source: 'cache', ...NO_FIGURES,
  });
  assert.deepEqual(merged[1], {
    key: 'KOSDAQ', label: 'KOSDAQ', symbol: '^KQ11', price: 743.46, prevClose: null, change: null, changePct: null,
    unit: 'pt', asOf: '2026-12-17T20:05:40+09:00', stale: true, source: 'cache', ...NO_FIGURES,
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

test('a live value that is older than the stored one does not replace it', () => {
  const now = RUN_1353.getTime();
  const stored = PUBLISHED_1243.items[2]; // 7318.07 at 06:36:55 KST on 12-23, the 12-22 session
  const merge = (price, asOf, cached = PUBLISHED_1243) => {
    const warnings = [];
    const live = buildIndexItem('S&P 500', '^GSPC', { price, prevClose: 7301.33, asOf, source: 'yahoo' });
    const [item] = mergeWithCache([live], cached, { warn: line => warnings.push(line), now });
    return { live, item, warnings };
  };
  const kept = { ...stored, stale: true, source: 'cache', ...NO_FIGURES };

  // An earlier session, whatever the clocks say about the date in Seoul.
  const behind = merge(7349.16, '2026-12-22T06:00:00+09:00');
  assert.deepEqual(behind.item, kept);
  assert.equal(behind.warnings.length, 1);
  // An earlier moment of the same session, with another value.
  assert.deepEqual(merge(7300.5, '2026-12-23T02:00:00+09:00').item, kept);

  // The close of that session again, stamped earlier: the value is current and keeps the later time.
  const again = merge(7318.07, '2026-12-23T06:00:00+09:00');
  assert.deepEqual(again.item, { ...again.live, asOf: stored.asOf });
  assert.deepEqual(again.warnings, []);
  // A later value, and one whose time is unknown, are used as they are.
  for (const asOf of ['2026-12-23T23:45:00+09:00', stored.asOf, null]) {
    const { live, item } = merge(7400, asOf);
    assert.equal(item, live, String(asOf));
  }
  // A stored time in the future is an error. It must not hold the index back for good.
  const future = { ...PUBLISHED_1243, items: [{ ...stored, asOf: '2027-01-05T06:00:00+09:00' }] };
  const { live, item } = merge(7349.16, '2026-12-22T06:00:00+09:00', future);
  assert.equal(item, live);
});

test('edited fixtures: a kept value stays until a newer one is found', async () => {
  const yahooDown = { ...failRange('1d'), ...failRange('5d') };
  const first = await publish(route1353(NO_NAVER), { now: RUN_1353, cached: PUBLISHED_1243 });
  const second = await publish(captureRoute(CAPTURE_1136, { ...yahooDown, ...NO_NAVER }), {
    now: at('2026-12-23', '19:40', KOREA), cached: JSON.parse(JSON.stringify(first.payload)),
  });
  assert.deepEqual(second.items.map(it => it.source), ['cache', 'cache', 'cache', 'cache']);
  assert.equal(second.items[2].price, 7318.07);
  assert.equal(second.items[2].asOf, '2026-12-23T06:36:55+09:00');
  const third = await publish(captureRoute(CAPTURE_1136), {
    now: CAPTURE_TIME[CAPTURE_1136], cached: JSON.parse(JSON.stringify(second.payload)),
  });
  assert.deepEqual(third.items.map(it => it.stale), [false, false, false, false]);
  assert.deepEqual(third.items.map(it => it.price), [5223.44, 740.53, 7318.07, 27528.256]);
});

// ---------------------------------------------------------------------------
// Figures from a year of daily closes
// ---------------------------------------------------------------------------

test('the 12-23 capture: change over 20 and 60 sessions, and distance from the high of the year', async () => {
  const { items } = await collect(captureRoute(CAPTURE_1136), { now: CAPTURE_TIME[CAPTURE_1136] });
  // Worked out by hand from the recorded closes:
  //   KOSPI       5223.44   against  4697.51  (11-25) and  6889.74  (09-28), high  9114.55  on 06-22
  //   KOSDAQ       740.53   against   650.64  (11-25) and   846.58  (09-28), high  1226.18  on 04-27
  //   S&P 500     7318.07   against  7237.17  (11-23) and  7683.69  (09-28), high  7818.93  on 10-06
  //   NASDAQ 100 27528.256  against 26746.096 (11-23) and 30276.81  (09-28), high 31224.685 on 10-06
  assert.deepEqual(items.map(({ ret20, ret60, high52, high52Date, fromHigh }) => ({ ret20, ret60, high52, high52Date, fromHigh })), [
    { ret20: 11.2, ret60: -24.19, high52: 9114.55, high52Date: '2026-06-22', fromHigh: -42.69 },
    { ret20: 13.82, ret60: -12.53, high52: 1226.18, high52Date: '2026-04-27', fromHigh: -39.61 },
    { ret20: 1.12, ret60: -4.76, high52: 7818.93, high52Date: '2026-10-06', fromHigh: -6.41 },
    { ret20: 2.92, ret60: -9.08, high52: 31224.685, high52Date: '2026-10-06', fromHigh: -11.84 },
  ]);
});

test('indexFigures counts from the session of the price, whether or not the list has a bar for it', () => {
  const closes = naverCloses('KOSPI');
  const quote = { session: '2026-12-23', price: 5223.44, prevClose: 5173.41 };
  const full = indexFigures(closes, quote);
  // The same list before Naver has a bar for the running session.
  assert.deepEqual(indexFigures(closes.slice(0, -1), quote), full);
  // The running session has another value: only the price side of the figures moves.
  const running = indexFigures(closes, { ...quote, price: 5209.17 });
  assert.ok(Math.abs(running.ret20 - (5209.17 / 4697.51 - 1) * 100) < 1e-9);
  assert.equal(running.high52, 9114.55);
  // A price of the session before, although the list goes on.
  const before = indexFigures(closes, { session: '2026-12-22', price: 5173.41, prevClose: 5290.34 });
  assert.ok(Math.abs(before.ret20 - (5173.41 / closes.find(c => c.date === '2026-11-24').close - 1) * 100) < 1e-9);
});

test('indexFigures at a new high: the price itself is the high, and nothing is above it', () => {
  const figures = indexFigures(naverCloses('INX'), { session: '2026-12-23', price: 7900, prevClose: 7318.07 });
  assert.equal(figures.high52, 7900);
  assert.equal(figures.high52Date, '2026-12-23');
  assert.equal(figures.fromHigh, 0);
});

test('indexFigures looks back one year: a higher close of an earlier date does not count', () => {
  const closes = naverCloses('KOSPI').map(bar => (bar.date === '2025-12-23' ? { ...bar, close: 99_999 } : bar));
  const quote = { session: '2026-12-23', price: 5223.44, prevClose: 5173.41 };
  assert.equal(closes.find(bar => bar.close === 99_999).date, '2025-12-23');
  assert.equal(indexFigures(closes, quote).high52, 9114.55);
  assert.equal(indexFigures(closes, { session: '2026-12-22', price: 5173.41, prevClose: 5290.34 }).high52, 99_999);
});

test('indexFigures gives null for what the closes do not settle', () => {
  const closes = naverCloses('KOSPI');
  const quote = { session: '2026-12-23', price: 5223.44, prevClose: 5173.41 };
  const without = date => closes.map(bar => (bar.date === date ? { ...bar, close: null } : bar));

  // A list that is a session behind, one that misses the previous session, an unknown previous close, an unknown session, no list.
  for (const [list, about] of [
    [closes.filter(bar => bar.date <= '2026-12-21'), quote],
    [closes.filter(bar => bar.date !== '2026-12-22'), quote],
    [without('2026-12-22'), quote],
    [closes, { ...quote, prevClose: null }],
    [closes, { ...quote, session: null }],
    [[], quote],
  ]) {
    assert.deepEqual(indexFigures(list, about), NO_FIGURES);
  }

  // One bar without a close: only the figures that need it are unknown.
  const no20 = indexFigures(without('2026-11-25'), quote);
  assert.equal(no20.ret20, null);
  assert.ok(Math.abs(no20.ret60 - (5223.44 / 6889.74 - 1) * 100) < 1e-9);
  // The missing close could be the high of the year.
  assert.deepEqual([no20.high52, no20.high52Date, no20.fromHigh], [null, null, null]);

  // A list of 50 sessions reaches back 20, but not 60 and not a year.
  const short = indexFigures(closes.slice(-50), quote);
  assert.equal(typeof short.ret20, 'number');
  assert.deepEqual({ ...short, ret20: null }, NO_FIGURES);
});

test('figures are written with 2 decimals and stay with a value that is kept', async () => {
  const now = CAPTURE_TIME[CAPTURE_1136];
  const { payload } = await publish(captureRoute(CAPTURE_1136), { now });
  const cached = JSON.parse(JSON.stringify(payload));
  const { items } = await publish(alwaysFail, { now: new Date(now.getTime() + 6 * 3_600_000), cached });
  assert.deepEqual(items, cached.items.map(item => ({ ...item, stale: true, source: 'cache' })));
  assert.equal(items[0].fromHigh, -42.69);

  const item = buildIndexItem('KOSPI', '^KS11', { price: 1, source: 'yahoo', ret20: 1.005, ret60: -0.125, high52: 1.2345, high52Date: '2026-01-02', fromHigh: -0.001 });
  assert.deepEqual([item.ret20, item.ret60, item.high52, item.high52Date, item.fromHigh], [1.01, -0.13, 1.2345, '2026-01-02', 0]);
  const odd = buildIndexItem('KOSPI', '^KS11', { price: 1, source: 'cache', ret20: '5', ret60: Number.NaN, high52: 0, high52Date: '2026-01-02', fromHigh: -3 });
  assert.deepEqual({ ...odd, ...NO_FIGURES }, odd);
});

// ---------------------------------------------------------------------------
// The written file
// ---------------------------------------------------------------------------

test('the live payload carries the previous-session marker and fills failed symbols from a marked cache only', async () => {
  // Yahoo answers for the two Korean indexes only, and Naver does not answer.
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
    fetchImpl: fakeFetch(captureRoute(CAPTURE_0753)).fetchImpl, delay: noDelay, warn: silent, log: silent, now: new Date('2026-12-18T07:53:00Z'),
  });
  const next = await build(JSON.parse(JSON.stringify(live)));
  assert.deepEqual(next.items.map(it => it.source), ['yahoo', 'yahoo', 'cache', 'cache']);
  assert.deepEqual(next.items.map(it => it.prevClose), EXPECTED_0753.map(e => e.prevClose));
  assert.deepEqual(next.items.map(it => it.changePct), [-0.06, 0.47, 3.19, 4.39]);
  assert.deepEqual(next.items.map(it => it.asOf), EXPECTED_0753.map(e => e.asOf));
  // The figures of the two US indexes come from the file too. The Korean ones need Naver.
  assert.deepEqual(next.items.map(it => it.high52), [null, null, live.items[2].high52, live.items[3].high52]);
  assert.equal(typeof live.items[2].high52, 'number');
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
    fetchImpl: fakeFetch(captureRoute(CAPTURE_0753)).fetchImpl, delay: noDelay, warn: silent, log: silent, now: CAPTURE_TIME[CAPTURE_0753],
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
    fetchImpl: fakeFetch(captureRoute(CAPTURE_0753)).fetchImpl, delay: noDelay, warn: silent, log: silent, now: CAPTURE_TIME[CAPTURE_0753],
  });
  payload.items[0] = { ...payload.items[0], prevCloseBasis: PREV_CLOSE_BASIS };
  const run = await buildWithIndexesFile(t, file => writeJsonAtomic(file, payload));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /data\/market-indexes\.json: invalid - items\[0\]\.prevCloseBasis is not a contract field/);
});

test('the build check reads the type of a figure, and accepts a file from before the figures existed', async t => {
  const payload = await buildLivePayload({
    fetchImpl: fakeFetch(captureRoute(CAPTURE_1136)).fetchImpl, delay: noDelay, warn: silent, log: silent, now: CAPTURE_TIME[CAPTURE_1136],
  });
  payload.items[0].fromHigh = '-42.69';
  const wrong = await buildWithIndexesFile(t, file => writeJsonAtomic(file, payload));
  assert.match(wrong.stderr, /data\/market-indexes\.json: invalid - items\[0\]\.fromHigh must be a finite number or null, got "-42\.69"/);
  const old = await buildWithIndexesFile(t, file => writeJsonAtomic(file, PUBLISHED_1243));
  assert.match(old.stdout, /\[build\] data\/market-indexes\.json: ok - 4 items/);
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
    const { price, prevClose, asOf, ret20, ret60, high52, high52Date, fromHigh } = item;
    assert.deepEqual(item, buildIndexItem(def.key, def.symbol, {
      price, prevClose, asOf, source: 'sample', ret20, ret60, high52, high52Date, fromHigh,
    }));
    assert.ok(Math.abs(fromHigh - (price / high52 - 1) * 100) <= 0.005, `${def.key}: fromHigh ${fromHigh}`);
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
  await cp(path.join(REPO_ROOT, 'src', 'data'), path.join(dir, 'src', 'data'), { recursive: true });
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
