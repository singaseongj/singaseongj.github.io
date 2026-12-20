/**
 * Server-side fetcher for the market index strip on stocks.html.
 *
 * Writes data/market-indexes.json:
 *   { lastUpdated, prevCloseBasis, items: [KOSPI, KOSDAQ, S&P 500, NASDAQ 100] }
 *
 *   node fetchMarketIndexes.js            live fetch (Yahoo, Naver fallback for KOSPI/KOSDAQ)
 *   node fetchMarketIndexes.js --offline  write the sample values, no network calls.
 *                                         Requires MARKET_INDEXES_OUT, or it exits 2.
 *
 * Rules:
 *   - Never invent numbers. A symbol with no live value keeps its last good
 *     value from the existing output file (stale: true, source: "cache", original
 *     asOf). With no last good value it is written as null with source "none".
 *   - prevClose is the close of the session before the one the price belongs to,
 *     so change and changePct are the daily change. When that close cannot be
 *     established, prevClose, change and changePct are null and the price is
 *     still written.
 *   - Sample values (source "sample") are never reused as last good values.
 *   - --offline never writes to the default output file, so sample values cannot
 *     replace live data by accident.
 *
 * Previous close from Yahoo:
 *   meta.chartPreviousClose is the close before the first bar of the requested
 *   range. With range=1d that is the previous session close. With range=5d it is
 *   the close from before the five-day window, which is a different number. Each
 *   symbol is requested with both ranges and the previous close is derived three
 *   times:
 *     meta  chartPreviousClose of the range=1d response (previousCloseFromMeta).
 *     bars  close of the latest daily bar in the range=5d response that is dated
 *           before the session of the published price (previousCloseFromBars).
 *     pct   the close implied by Yahoo's own daily change, regularMarketPrice and
 *           regularMarketChangePercent of the response that supplies the price
 *           (previousCloseFromChangePercent).
 *   resolvePreviousClose decides: a value is written when two derivations agree,
 *   or when only one has an answer. When the answers disagree and no two of them
 *   agree, or when none has an answer, it is null. Yahoo's range=1d meta has been
 *   seen a session behind for ^KQ11 (the 12-16 close on 12-18), which pct and the
 *   bars outvote.
 *
 * Environment:
 *   MARKET_INDEXES_OUT     output path (default data/market-indexes.json). Required with --offline.
 *   MARKET_INDEXES_SAMPLE  offline input path (default data/sample_market_data.json)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_OUT_FILE = path.join(__dirname, 'data', 'market-indexes.json');
const DEFAULT_SAMPLE_FILE = path.join(__dirname, 'data', 'sample_market_data.json');

// Keys, labels and symbols are the shared contract. Order is the page order.
export const INDEX_DEFS = Object.freeze([
  Object.freeze({ key: 'KOSPI', symbol: '^KS11', naverCode: 'KOSPI' }),
  Object.freeze({ key: 'KOSDAQ', symbol: '^KQ11', naverCode: 'KOSDAQ' }),
  Object.freeze({ key: 'S&P 500', symbol: '^GSPC', naverCode: null }),
  Object.freeze({ key: 'NASDAQ 100', symbol: '^NDX', naverCode: null }),
]);

// Top-level marker of the live payload: every prevClose in the file is a previous
// session close. Files written before the marker existed took prevClose from the
// range=5d chartPreviousClose, so mergeWithCache does not reuse their prevClose.
export const PREV_CLOSE_BASIS = 'previous-session';

// The two derivations of the previous close count as equal when they differ by
// at most 0.01 %. Yahoo sends the bar closes as 32-bit floats (5153.66015625 for
// 5153.66), which is a relative difference of about 0.000003 %.
const PREV_CLOSE_TOLERANCE = 1e-4;

const YAHOO_RANGES = Object.freeze(['1d', '5d']);
const SECONDS_PER_DAY = 86_400;

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 2;
// Delay before each retry. Index 0 is the wait before the 2nd attempt. The
// 1500 ms entry is only reached if MAX_ATTEMPTS is raised to 3 or more.
const BACKOFF_MS = [500, 1500];

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const YAHOO_HEADERS = { 'User-Agent': BROWSER_UA, Accept: 'application/json' };
const NAVER_HEADERS = { 'User-Agent': BROWSER_UA, Accept: 'application/json', Referer: 'https://finance.naver.com/' };

// Only these values may appear in the "source" field.
const KNOWN_SOURCES = new Set(['yahoo', 'naver', 'cache', 'sample']);
// Sources that came from a real fetch and may be reused as a last good value.
const REUSABLE_CACHE_SOURCES = new Set(['yahoo', 'naver', 'cache']);

const seoulFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23', // "h23" avoids the "24:00" midnight quirk of hour12:false
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Format a Date as an ISO 8601 string in Asia/Seoul time, e.g.
 * "2026-12-10T15:30:00+09:00". Returns null for an invalid date.
 */
export function formatSeoulIso(date) {
  if (date === null || date === undefined) return null;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(seoulFormatter.formatToParts(d).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+09:00`;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function positiveNumberOrNull(value) {
  return isFiniteNumber(value) && value > 0 ? value : null;
}

// Round to 2 decimals, half away from zero, without float noise (e.g. 1.005 -> 1.01, 64.585 -> 64.59).
// The scaled value is cleaned to 12 significant digits before Math.round. An absolute
// EPSILON nudge is too small once |x| is above about 2, so it cannot be used here.
function round2(x) {
  const r = Math.round(Number((Math.abs(x) * 100).toPrecision(12))) / 100;
  if (r === 0) return 0;
  return x < 0 ? -r : r;
}

// Keep 12 significant digits so a derived value such as 101.005 - 100 becomes
// 1.005 instead of 1.0049999999999955. round2 then rounds it as expected.
function dropFloatNoise(x) {
  return Number(x.toPrecision(12));
}

function epochSecondsToIso(seconds) {
  if (!isFiniteNumber(seconds) || seconds <= 0) return null;
  return formatSeoulIso(new Date(seconds * 1000));
}

function dateStringToIso(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? formatSeoulIso(new Date(ms)) : null;
}

// meta object of the first result in a Yahoo v8 chart response, or null.
function chartMeta(json) {
  const meta = json?.chart?.result?.[0]?.meta;
  return meta && typeof meta === 'object' ? meta : null;
}

// Number of the calendar day that an epoch-seconds time falls on at the exchange.
// offsetSeconds is the exchange's UTC offset (meta.gmtoffset). Two times have the
// same number exactly when they are on the same local date.
function localDay(epochSeconds, offsetSeconds) {
  return Math.floor((epochSeconds + offsetSeconds) / SECONDS_PER_DAY);
}

// "YYYY-MM-DD" for a day number from localDay. Used in log lines only.
function dayToDateString(day) {
  return new Date(day * SECONDS_PER_DAY * 1000).toISOString().slice(0, 10);
}

// Local day of the session that meta.regularMarketPrice belongs to, or null when
// regularMarketTime or gmtoffset is missing.
function sessionDayOf(meta) {
  if (!meta || !isFiniteNumber(meta.gmtoffset)) return null;
  if (!isFiniteNumber(meta.regularMarketTime) || meta.regularMarketTime <= 0) return null;
  return localDay(meta.regularMarketTime, meta.gmtoffset);
}

// A derivation that could not establish a previous close. note says why, for the log.
function noAnswer(note) {
  return { value: null, note };
}

/**
 * Read the quote fields from the meta of one Yahoo v8 chart response.
 * Returns { price, asOf, currency } or null when the payload has no usable price.
 * asOf and currency come back as null when missing or malformed.
 * The previous close is not read here, because its meaning depends on the range
 * of the response: see previousCloseFromMeta and previousCloseFromBars.
 */
export function parseYahooChart(json) {
  const meta = chartMeta(json);
  if (!meta) return null;
  const price = positiveNumberOrNull(meta.regularMarketPrice);
  if (price === null) return null;
  const currency = typeof meta.currency === 'string' && meta.currency.trim() ? meta.currency.trim() : null;
  return {
    price,
    asOf: epochSecondsToIso(meta.regularMarketTime),
    currency,
  };
}

/**
 * Previous session close from the meta of a range=1d chart response.
 * chartPreviousClose is the close before the first bar of the response's range, so
 * it is used only when the response says its range is one day. A response that
 * names another range gives no answer, whatever was requested.
 * Returns { value, note }: value is a positive number, or null with the reason in note.
 */
export function previousCloseFromMeta(json) {
  const meta = chartMeta(json);
  if (!meta) return noAnswer('no chart meta');
  if (Object.hasOwn(meta, 'range') && meta.range !== '1d') {
    return noAnswer(`the response range is ${JSON.stringify(meta.range)}, not "1d"`);
  }
  const value = positiveNumberOrNull(meta.chartPreviousClose);
  if (value === null) return noAnswer('no chartPreviousClose');
  return { value, note: 'chartPreviousClose of the 1d range' };
}

/**
 * Previous session close from the daily bars of a chart response.
 *
 * barsJson   the range=5d response.
 * quoteJson  the response whose meta supplies the published price. Its
 *            regularMarketTime and gmtoffset give the session date. Taking the
 *            date from this response keeps the price and its previous close on
 *            the same session even if the two responses were built on different
 *            sides of a session change. Defaults to barsJson.
 *
 * The answer is the close of the latest bar dated before the session date. Bars
 * on the session date (Yahoo can list the running session twice) and bars after
 * it are skipped. If that bar has no positive close there is no answer: an older
 * bar would turn the result into a two-day change.
 * Returns { value, note }: value is a positive number, or null with the reason in note.
 */
export function previousCloseFromBars(barsJson, quoteJson = barsJson) {
  const result = barsJson?.chart?.result?.[0];
  const meta = chartMeta(barsJson);
  if (!meta) return noAnswer('no chart meta');
  if (Object.hasOwn(meta, 'dataGranularity') && meta.dataGranularity !== '1d') {
    return noAnswer(`the bars are ${JSON.stringify(meta.dataGranularity)}, not daily`);
  }
  const sessionDay = sessionDayOf(chartMeta(quoteJson));
  if (sessionDay === null || !isFiniteNumber(meta.gmtoffset)) {
    return noAnswer('regularMarketTime or gmtoffset is missing');
  }

  const times = result.timestamp;
  const closes = result.indicators?.quote?.[0]?.close;
  if (!Array.isArray(times) || !Array.isArray(closes) || times.length === 0 || times.length !== closes.length) {
    return noAnswer('no daily bars');
  }
  // A bar that cannot be dated might be the previous session, so nothing is derived.
  if (!times.every(time => isFiniteNumber(time) && time > 0)) return noAnswer('a bar has no valid timestamp');

  let previous = null;
  times.forEach((time, i) => {
    const day = localDay(time, meta.gmtoffset);
    if (day < sessionDay && (previous === null || time > previous.time)) {
      previous = { time, day, close: closes[i] };
    }
  });
  const sessionDate = dayToDateString(sessionDay);
  if (previous === null) return noAnswer(`no bar before the ${sessionDate} session`);

  const barDate = dayToDateString(previous.day);
  const value = positiveNumberOrNull(previous.close);
  if (value === null) return noAnswer(`the ${barDate} bar has no close`);
  return { value, note: `close of the ${barDate} bar, the last one before the ${sessionDate} session` };
}

/**
 * Previous session close implied by Yahoo's own figure for the daily change:
 * regularMarketPrice / (1 + regularMarketChangePercent / 100), both from the meta
 * of one response. Pass the response that supplies the published price, so the
 * percentage belongs to that price. Yahoo sends the percentage with three
 * decimals, which puts the result within about 0.0005 % of the close Yahoo used,
 * well inside PREV_CLOSE_TOLERANCE.
 * Returns { value, note }: value is a positive number, or null with the reason in note.
 */
export function previousCloseFromChangePercent(json) {
  const meta = chartMeta(json);
  if (!meta) return noAnswer('no chart meta');
  const price = positiveNumberOrNull(meta.regularMarketPrice);
  if (price === null) return noAnswer('no regularMarketPrice');
  const pct = meta.regularMarketChangePercent;
  if (!isFiniteNumber(pct)) return noAnswer('no regularMarketChangePercent');
  const value = positiveNumberOrNull(price / (1 + pct / 100));
  if (value === null) return noAnswer(`regularMarketChangePercent ${pct} gives no positive close`);
  return { value, note: `regularMarketPrice ${price} and regularMarketChangePercent ${pct}` };
}

/** True when two previous closes differ by at most PREV_CLOSE_TOLERANCE of the larger one. */
export function closesAgree(a, b) {
  return Math.abs(a - b) <= PREV_CLOSE_TOLERANCE * Math.max(a, b);
}

/**
 * Decide the previous close from the three derivations. Each argument is a
 * positive number, or null when that derivation has no answer. fromPct may be
 * left out.
 * Returns { prevClose, basis }:
 *   "meta+bars"  the meta and the bars agree within PREV_CLOSE_TOLERANCE. The meta
 *                value is used: it is the figure Yahoo publishes, and the bar value
 *                is the same number stored as a 32-bit float.
 *   "meta+pct"   the meta agrees with the close implied by the daily change, and
 *                the bars have no answer or another one. The meta value is used.
 *   "bars+pct"   the bars agree with the close implied by the daily change, and
 *                the meta has no answer or another one. The bar value is used.
 *   "meta", "bars", "pct"
 *                only that derivation has an answer.
 *   "conflict"   two or three have an answer and no two of them agree. Nothing
 *                says which is right, so prevClose is null.
 *   "none"       none has an answer, so prevClose is null.
 */
export function resolvePreviousClose(fromMeta, fromBars, fromPct = null) {
  const meta = positiveNumberOrNull(fromMeta);
  const bars = positiveNumberOrNull(fromBars);
  const pct = positiveNumberOrNull(fromPct);
  if (meta !== null && bars !== null && closesAgree(meta, bars)) return { prevClose: meta, basis: 'meta+bars' };
  if (pct !== null && meta !== null && closesAgree(meta, pct)) return { prevClose: meta, basis: 'meta+pct' };
  if (pct !== null && bars !== null && closesAgree(bars, pct)) return { prevClose: bars, basis: 'bars+pct' };
  const answers = [meta, bars, pct].filter(value => value !== null).length;
  if (answers > 1) return { prevClose: null, basis: 'conflict' };
  if (meta !== null) return { prevClose: meta, basis: 'meta' };
  if (bars !== null) return { prevClose: bars, basis: 'bars' };
  if (pct !== null) return { prevClose: pct, basis: 'pct' };
  return { prevClose: null, basis: 'none' };
}

/**
 * Build one quote from the two Yahoo chart responses of a symbol.
 * oneDay and fiveDay are the parsed range=1d and range=5d responses, or null for
 * a request that failed. Price, asOf and currency come from the range=1d meta,
 * or from the range=5d meta when the range=1d response has no usable price.
 * Returns null when neither response has a usable price. Otherwise returns
 * { price, prevClose, asOf, currency, basis, fromMeta, fromBars, fromPct }, where
 * basis is the resolvePreviousClose result and fromMeta, fromBars and fromPct are
 * the three derivations as { value, note }.
 */
export function yahooQuoteFromCharts(oneDay, fiveDay) {
  const oneDayQuote = parseYahooChart(oneDay);
  const quote = oneDayQuote ?? parseYahooChart(fiveDay);
  if (!quote) return null;

  // The meta derivation is tied to the range=1d price. Without that price the
  // quote comes from the range=5d response, whose chartPreviousClose is never used.
  const fromMeta = oneDayQuote ? previousCloseFromMeta(oneDay) : noAnswer('no usable range=1d response');
  const fromBars = fiveDay === null || fiveDay === undefined
    ? noAnswer('no range=5d response')
    : previousCloseFromBars(fiveDay, oneDayQuote ? oneDay : fiveDay);
  // The daily change is read from the response whose price is published.
  const fromPct = previousCloseFromChangePercent(oneDayQuote ? oneDay : fiveDay);
  const { prevClose, basis } = resolvePreviousClose(fromMeta.value, fromBars.value, fromPct.value);
  return { ...quote, prevClose, basis, fromMeta, fromBars, fromPct };
}

// A derivation for a log line: its value, or the reason it has none.
function derivationText({ value, note }) {
  return value === null ? note : String(value);
}

// One log line that states where the previous close of a Yahoo quote came from.
function yahooBasisLine(key, quote) {
  const { basis, fromMeta, fromBars, fromPct } = quote;
  const meta = derivationText(fromMeta);
  const bars = derivationText(fromBars);
  const pct = derivationText(fromPct);
  switch (basis) {
    case 'meta+bars':
      return `${key}: prevClose ${quote.prevClose}, basis: Yahoo 1d meta, confirmed by the 5d bars (${fromBars.note}: ${fromBars.value})`;
    case 'meta+pct':
      return `${key}: prevClose ${quote.prevClose}, basis: Yahoo 1d meta, confirmed by Yahoo's daily change (${pct}; 5d bars: ${bars})`;
    case 'bars+pct':
      return `${key}: prevClose ${quote.prevClose}, basis: Yahoo 5d bars, confirmed by Yahoo's daily change (${fromBars.note}; daily change: ${pct}; 1d meta: ${meta})`;
    case 'meta':
      return `${key}: prevClose ${quote.prevClose}, basis: Yahoo 1d meta only (5d bars: ${bars}; daily change: ${pct})`;
    case 'bars':
      return `${key}: prevClose ${quote.prevClose}, basis: Yahoo 5d bars only (${fromBars.note}; 1d meta: ${meta}; daily change: ${pct})`;
    case 'pct':
      return `${key}: prevClose ${quote.prevClose}, basis: Yahoo's daily change only (1d meta: ${meta}; 5d bars: ${bars})`;
    case 'conflict':
      return `${key}: prevClose null, basis: none (Yahoo 1d meta ${meta}, 5d bars ${bars} and daily change ${pct}: no two agree)`;
    default:
      return `${key}: prevClose null, basis: none (1d meta: ${meta}; 5d bars: ${bars}; daily change: ${pct})`;
  }
}

// The derivations that have an answer and were outvoted, for a warning. Empty
// when every answer agrees with the published previous close.
function outvotedDerivations(quote) {
  if (quote.prevClose === null) return [];
  const named = [['Yahoo 1d meta', quote.fromMeta], ['5d bars', quote.fromBars], ['daily change', quote.fromPct]];
  return named
    .filter(([, derivation]) => derivation.value !== null && !closesAgree(derivation.value, quote.prevClose))
    .map(([name, derivation]) => `${name} ${derivation.value}`);
}

/**
 * Parse a Naver polling realtime response for KOSPI or KOSDAQ.
 * nv (current) and cv (change) are scaled by 100, so divide by 100.
 * prevClose = (nv - cv) / 100. Returns { price, prevClose, asOf, currency }, or null.
 */
export function parseNaverRealtime(json) {
  const row = json?.result?.areas?.[0]?.datas?.[0];
  if (!row || typeof row !== 'object') return null;
  const nv = row.nv;
  if (typeof nv !== 'number' || !Number.isFinite(nv) || nv <= 0) return null;
  const cv = row.cv;
  const prevRaw = typeof cv === 'number' && Number.isFinite(cv) ? (nv - cv) / 100 : null;
  return {
    price: nv / 100,
    prevClose: positiveNumberOrNull(prevRaw),
    asOf: dateStringToIso(row.localTradedAt),
    currency: null,
  };
}

function emptyItem(key, symbol) {
  return {
    key,
    label: key,
    symbol,
    price: null,
    prevClose: null,
    change: null,
    changePct: null,
    unit: 'pt',
    asOf: null,
    stale: false,
    source: 'none',
  };
}

/**
 * Build one contract item from a quote.
 * quote: { price, prevClose, asOf, source } where source is "yahoo", "naver",
 * "cache" or "sample". Without a usable price and a known source the item is
 * empty (all null, source "none"), so "source none" always means no value.
 * change = price - prevClose; changePct = change / prevClose * 100; both rounded to 2 decimals.
 * Without a usable prevClose, change and changePct are null.
 */
export function buildIndexItem(key, symbol, quote) {
  const price = positiveNumberOrNull(quote?.price);
  const source = KNOWN_SOURCES.has(quote?.source) ? quote.source : null;
  if (price === null || source === null) return emptyItem(key, symbol);

  const prevClose = positiveNumberOrNull(quote.prevClose);
  let change = null;
  let changePct = null;
  if (prevClose !== null) {
    const raw = dropFloatNoise(price - prevClose);
    change = round2(raw);
    changePct = round2(dropFloatNoise((raw / prevClose) * 100));
  }
  return {
    key,
    label: key,
    symbol,
    price,
    prevClose,
    change,
    changePct,
    unit: 'pt',
    asOf: typeof quote.asOf === 'string' ? quote.asOf : null,
    stale: false,
    source,
  };
}

// Map of key -> cached item that may stand in as the last good value.
function reusableCacheByKey(cachedPayload) {
  const byKey = new Map();
  if (!cachedPayload || typeof cachedPayload !== 'object') return byKey;
  if (cachedPayload.sample === true || !Array.isArray(cachedPayload.items)) return byKey;
  for (const item of cachedPayload.items) {
    if (!item || typeof item !== 'object') continue;
    if (!REUSABLE_CACHE_SOURCES.has(item.source)) continue;
    if (positiveNumberOrNull(item.price) === null) continue;
    if (!byKey.has(item.key)) byKey.set(item.key, item);
  }
  return byKey;
}

/**
 * Replace each item that has no live value with the last good value from the
 * cached payload (stale: true, source: "cache", original asOf). Items with no
 * usable cached value stay empty. Order and length are preserved.
 *
 * The cached prevClose is reused only when the cached payload carries the
 * PREV_CLOSE_BASIS marker. Without it the basis of the cached prevClose is
 * unknown, so the price and asOf are reused and prevClose, change and changePct
 * are null. warn is called once for each prevClose that is left out this way.
 */
export function mergeWithCache(items, cachedPayload, { warn = () => {} } = {}) {
  const byKey = reusableCacheByKey(cachedPayload);
  const prevCloseIsPreviousSession = cachedPayload?.prevCloseBasis === PREV_CLOSE_BASIS;
  return items.map(item => {
    if (item.price !== null) return item;
    const last = byKey.get(item.key);
    if (!last) return item;
    if (!prevCloseIsPreviousSession && positiveNumberOrNull(last.prevClose) !== null) {
      warn(
        `${item.key}: cached prevClose ${last.prevClose} not reused, because the cache file has no ` +
        `prevCloseBasis "${PREV_CLOSE_BASIS}" marker`
      );
    }
    return {
      ...buildIndexItem(item.key, item.symbol, {
        price: last.price,
        prevClose: prevCloseIsPreviousSession ? last.prevClose : null,
        asOf: last.asOf,
        source: 'cache',
      }),
      stale: true,
    };
  });
}

/**
 * URL of the daily-bar chart of one symbol. range must be "1d" or "5d". It has
 * no default, because the meaning of meta.chartPreviousClose depends on it.
 */
export function yahooChartUrl(symbol, range) {
  if (!YAHOO_RANGES.includes(range)) {
    throw new RangeError(`yahooChartUrl: range must be one of ${YAHOO_RANGES.join(', ')}, got ${JSON.stringify(range)}`);
  }
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`;
}

export function naverRealtimeUrl(code) {
  return `https://polling.finance.naver.com/api/realtime?query=${encodeURIComponent(`SERVICE_INDEX:${code}`)}`;
}

// GET a JSON document with a timeout, retrying up to MAX_ATTEMPTS times.
// Throws the last error if every attempt fails.
async function fetchJsonWithRetry(fetchImpl, url, headers, delay) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastError = err;
      if (attempt < MAX_ATTEMPTS) {
        await delay(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]);
      }
    }
  }
  throw lastError;
}

// One Yahoo chart range of one symbol. A failed request is reported and gives null.
async function fetchYahooChart(def, range, { fetchImpl, delay, warn }) {
  try {
    return await fetchJsonWithRetry(fetchImpl, yahooChartUrl(def.symbol, range), YAHOO_HEADERS, delay);
  } catch (err) {
    warn(`${def.key}: Yahoo range=${range} failed (${err.message})`);
    return null;
  }
}

// One symbol: Yahoo first (both ranges in parallel), then Naver for the Korean
// indices only. log receives one line per symbol that states the prevClose basis.
async function fetchIndexItem(def, { fetchImpl, delay, warn, log }) {
  const [oneDay, fiveDay] = await Promise.all([
    fetchYahooChart(def, '1d', { fetchImpl, delay, warn }),
    fetchYahooChart(def, '5d', { fetchImpl, delay, warn }),
  ]);
  const yahoo = yahooQuoteFromCharts(oneDay, fiveDay);
  if (yahoo) {
    if (yahoo.basis === 'conflict') {
      warn(
        `${def.key}: the previous close derivations disagree (Yahoo 1d meta ${derivationText(yahoo.fromMeta)}, ` +
        `5d bars ${derivationText(yahoo.fromBars)}, daily change ${derivationText(yahoo.fromPct)}). ` +
        'prevClose, change and changePct are written as null'
      );
    }
    const outvoted = outvotedDerivations(yahoo);
    if (outvoted.length) {
      warn(`${def.key}: prevClose ${yahoo.prevClose} was used, outvoting ${outvoted.join(' and ')}`);
    }
    log(yahooBasisLine(def.key, yahoo));
    return buildIndexItem(def.key, def.symbol, { ...yahoo, source: 'yahoo' });
  }
  if (oneDay !== null || fiveDay !== null) warn(`${def.key}: Yahoo response had no usable price`);

  if (def.naverCode) {
    try {
      const json = await fetchJsonWithRetry(fetchImpl, naverRealtimeUrl(def.naverCode), NAVER_HEADERS, delay);
      const quote = parseNaverRealtime(json);
      if (quote) {
        log(
          quote.prevClose === null
            ? `${def.key}: prevClose null, basis: none (the Naver response has no change value)`
            : `${def.key}: prevClose ${quote.prevClose}, basis: Naver price minus Naver change`
        );
        return buildIndexItem(def.key, def.symbol, { ...quote, source: 'naver' });
      }
      warn(`${def.key}: Naver response had no usable price`);
    } catch (err) {
      warn(`${def.key}: Naver failed (${err.message})`);
    }
  }

  log(`${def.key}: prevClose null, basis: none (no live value)`);
  return buildIndexItem(def.key, def.symbol, null);
}

/**
 * Fetch every index from the network (no cache merge). Returns items in contract order.
 * fetchImpl and delay can be injected for tests. warn receives problems, and log
 * receives one line per symbol that states the basis of its prevClose.
 */
export async function collectIndexItems({
  fetchImpl = globalThis.fetch,
  delay = sleep,
  warn = console.warn,
  log = console.log,
} = {}) {
  return Promise.all(INDEX_DEFS.map(def => fetchIndexItem(def, { fetchImpl, delay, warn, log })));
}

/**
 * Build the full live payload: fetch, then fill gaps from the cached payload.
 */
export async function buildLivePayload({
  cached = null,
  fetchImpl = globalThis.fetch,
  delay = sleep,
  warn = console.warn,
  log = console.log,
  now = new Date(),
} = {}) {
  const items = await collectIndexItems({ fetchImpl, delay, warn, log });
  return {
    lastUpdated: formatSeoulIso(now),
    prevCloseBasis: PREV_CLOSE_BASIS,
    items: mergeWithCache(items, cached, { warn }),
  };
}

/**
 * Build the offline payload from the sample file. Every value is marked source "sample".
 */
export async function buildOfflinePayload({ samplePath = DEFAULT_SAMPLE_FILE, now = new Date() } = {}) {
  const raw = JSON.parse(await fs.readFile(samplePath, 'utf8'));
  const byKey = new Map((Array.isArray(raw?.items) ? raw.items : []).map(it => [it?.key, it]));
  const items = INDEX_DEFS.map(def => {
    const s = byKey.get(def.key) ?? {};
    return buildIndexItem(def.key, def.symbol, {
      price: s.price,
      prevClose: s.prevClose,
      asOf: s.asOf,
      source: 'sample',
    });
  });
  return { sample: true, lastUpdated: formatSeoulIso(now), items };
}

/** Read a previous output file for use as the cache. Returns null if missing or unreadable. */
export async function readCachedPayload(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Write JSON through a temp file and rename it, so readers never see a partial file. */
export async function writeJsonAtomic(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

/** Exit code rule: 0 when at least one symbol has a value, 1 when none does. */
export function exitCodeFor(items) {
  return items.some(it => it.price !== null) ? 0 : 1;
}

/** One human-readable line per symbol. */
export function summaryLines(items) {
  return items.map(it => {
    if (it.price === null) return `${it.key} (${it.symbol}): no value, source=none`;
    const pct = it.changePct === null ? 'n/a' : `${it.changePct >= 0 ? '+' : ''}${it.changePct.toFixed(2)}%`;
    const stale = it.stale ? ', stale' : '';
    return `${it.key} (${it.symbol}): ${it.price} (${pct}), source=${it.source}${stale}, asOf=${it.asOf ?? 'n/a'}`;
  });
}

async function main() {
  const offline = process.argv.includes('--offline');
  if (offline && !process.env.MARKET_INDEXES_OUT) {
    console.error(
      'Refusing --offline: MARKET_INDEXES_OUT is not set, and the sample values would ' +
      'overwrite data/market-indexes.json. Set MARKET_INDEXES_OUT to a scratch file to write the sample.'
    );
    return 2;
  }
  const outFile = path.resolve(process.env.MARKET_INDEXES_OUT || DEFAULT_OUT_FILE);

  let payload;
  if (offline) {
    const samplePath = path.resolve(process.env.MARKET_INDEXES_SAMPLE || DEFAULT_SAMPLE_FILE);
    payload = await buildOfflinePayload({ samplePath });
  } else {
    const cached = await readCachedPayload(outFile);
    payload = await buildLivePayload({ cached });
  }

  await writeJsonAtomic(outFile, payload);
  console.log(`Wrote ${offline ? 'offline sample' : 'live'} market indexes to ${outFile}`);
  for (const line of summaryLines(payload.items)) console.log(line);
  return exitCodeFor(payload.items);
}

// Run only when executed directly, so importing this module has no side effects.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(err => {
      console.error(err);
      process.exitCode = 1;
    });
}
