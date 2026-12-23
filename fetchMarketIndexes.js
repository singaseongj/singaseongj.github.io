/**
 * Server-side fetcher for the market index strip on stocks.html.
 *
 * Writes data/market-indexes.json:
 *   { lastUpdated, prevCloseBasis, items: [KOSPI, KOSDAQ, S&P 500, NASDAQ 100] }
 *
 *   node fetchMarketIndexes.js            live fetch (Yahoo and Naver)
 *   node fetchMarketIndexes.js --offline  write the sample values, no network calls.
 *                                         Requires MARKET_INDEXES_OUT, or it exits 2.
 *
 * Rules:
 *   - Never invent numbers. A symbol with no live value keeps its last good
 *     value from the existing output file (stale: true, source: "cache", original
 *     asOf). With no last good value it is written as null with source "none".
 *   - Never go back in time. When the newest value found is older than the stored
 *     one, the stored one is kept in the same way (stale: true, source: "cache"):
 *     this run could not refresh it.
 *   - prevClose is the close of the session before the one the price belongs to,
 *     so change and changePct are the daily change. When that close cannot be
 *     established, prevClose, change and changePct are null and the price is
 *     still written.
 *   - ret20, ret60, high52, high52Date and fromHigh come from Naver's daily closes
 *     (indexFigures in src/data/indexCloses.js). They are null when the closes do not
 *     settle them. A value that is kept from the output file keeps its own figures.
 *   - Sample values (source "sample") are never reused as last good values.
 *   - --offline never writes to the default output file, so sample values cannot
 *     replace live data by accident.
 *
 * Which value is published:
 *   Yahoo's quote comes from the range=1d or the range=5d response, whichever has the
 *   later regularMarketTime. Yahoo answers from servers in different states: on
 *   2026-12-23 one gave the S&P 500 of the session before, with its previous close
 *   and its own time, an hour after the newer close had been published. So the quote
 *   is compared with Naver's daily closes, which name the session of every value
 *   (newestQuote): a later session in that list wins, and so does its close of a
 *   finished session when Yahoo has another value for it. Naver's last close is
 *   also the price when Yahoo has none.
 *
 * Previous close:
 *   meta.chartPreviousClose is the close before the first bar of the requested
 *   range. With range=1d that is the previous session close. With range=5d it is
 *   the close from before the five-day window, which is a different number. Each
 *   symbol is requested with both ranges, and the previous close is derived four
 *   times:
 *     meta   chartPreviousClose of the range=1d response (previousCloseFromMeta).
 *     bars   close of the latest daily bar in the range=5d response that is dated
 *            before the session of the published price (previousCloseFromBars).
 *     pct    the close implied by Yahoo's own daily change, regularMarketPrice and
 *            regularMarketChangePercent of the response that supplies the price
 *            (previousCloseFromChangePercent).
 *     naver  close of the latest bar in Naver's list that is dated before the
 *            session of the published price (previousCloseFromCloses).
 *   resolvePreviousClose decides: the value that most of them give is written when at
 *   least two agree, or the only answer when there is just one. Otherwise it is null.
 *   The three Yahoo figures are not enough on their own: for ^KQ11 the range=1d meta has
 *   been one and two sessions behind, and Yahoo sends the bar of the previous session
 *   without a close for most of a day. When the answers leave it open, a previous close
 *   that an earlier run settled for the same session still holds (withStoredPreviousClose).
 *
 * Environment:
 *   MARKET_INDEXES_OUT     output path (default data/market-indexes.json). Required with --offline.
 *   MARKET_INDEXES_SAMPLE  offline input path (default data/sample_market_data.json)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KOREA, NEW_YORK, NO_FIGURES, closesAgree, exchangeDate, exchangeTime, indexClosesUrl, indexFigures,
  latestClose, parseIndexCloses, startedSessions,
} from './src/data/indexCloses.js';

export { closesAgree };

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_OUT_FILE = path.join(__dirname, 'data', 'market-indexes.json');
const DEFAULT_SAMPLE_FILE = path.join(__dirname, 'data', 'sample_market_data.json');

// Keys, labels and symbols are the shared contract. Order is the page order.
// naver is the index in Naver's chart API, and hours are those of its exchange.
export const INDEX_DEFS = Object.freeze([
  Object.freeze({ key: 'KOSPI', symbol: '^KS11', naver: 'domestic/index/KOSPI', hours: KOREA }),
  Object.freeze({ key: 'KOSDAQ', symbol: '^KQ11', naver: 'domestic/index/KOSDAQ', hours: KOREA }),
  Object.freeze({ key: 'S&P 500', symbol: '^GSPC', naver: 'foreign/index/.INX', hours: NEW_YORK }),
  Object.freeze({ key: 'NASDAQ 100', symbol: '^NDX', naver: 'foreign/index/.NDX', hours: NEW_YORK }),
]);

// Top-level marker of the live payload: every prevClose in the file is a previous
// session close. Files written before the marker existed took prevClose from the
// range=5d chartPreviousClose, so mergeWithCache does not reuse their prevClose.
export const PREV_CLOSE_BASIS = 'previous-session';

// How long after the end of a session every source must have its close. Yahoo's times run
// to 17:16 in New York, and its Korean quotes are 20 minutes late.
const SETTLED_AFTER_MS = 2 * 60 * 60_000;

// A stored value stamped later than this from now is a broken stamp, not a newer value.
const CLOCK_SKEW_MS = 10 * 60_000;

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

// "YYYY-MM-DD" for a day number from localDay.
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

// A derivation that could not establish a previous close. note says why, for the log. It is
// null for a derivation that has nothing to do with the quote, which the log leaves out.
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

// The daily bars of a chart response as { bars: [{ time, day, close }] }, or { note }
// with the reason they cannot be read. day is a number from localDay.
function dailyBars(json) {
  const result = json?.chart?.result?.[0];
  const meta = chartMeta(json);
  if (!meta) return { note: 'no chart meta' };
  if (Object.hasOwn(meta, 'dataGranularity') && meta.dataGranularity !== '1d') {
    return { note: `the bars are ${JSON.stringify(meta.dataGranularity)}, not daily` };
  }
  if (!isFiniteNumber(meta.gmtoffset)) return { note: 'gmtoffset is missing' };
  const times = result.timestamp;
  const closes = result.indicators?.quote?.[0]?.close;
  if (!Array.isArray(times) || !Array.isArray(closes) || times.length === 0 || times.length !== closes.length) {
    return { note: 'no daily bars' };
  }
  // A bar that cannot be dated might be the previous session, so nothing is derived.
  if (!times.every(time => isFiniteNumber(time) && time > 0)) return { note: 'a bar has no valid timestamp' };
  return { bars: times.map((time, i) => ({ time, day: localDay(time, meta.gmtoffset), close: closes[i] })) };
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
  const { bars, note } = dailyBars(barsJson);
  if (!bars) return noAnswer(note);
  const sessionDay = sessionDayOf(chartMeta(quoteJson));
  if (sessionDay === null) return noAnswer('regularMarketTime or gmtoffset is missing');

  const previous = bars.reduce((best, bar) => (bar.day < sessionDay && (!best || bar.time > best.time) ? bar : best), null);
  const sessionDate = dayToDateString(sessionDay);
  if (previous === null) return noAnswer(`no bar before the ${sessionDate} session`);

  const barDate = dayToDateString(previous.day);
  const value = positiveNumberOrNull(previous.close);
  if (value === null) return noAnswer(`the ${barDate} bar has no close`);
  return { value, note: `close of the ${barDate} bar, the last one before the ${sessionDate} session` };
}

// Yahoo's close of the session of one date, from the same bars.
function yahooCloseOn(barsJson, date) {
  const { bars, note } = dailyBars(barsJson);
  if (!bars) return noAnswer(note);
  const value = positiveNumberOrNull(bars.find(bar => dayToDateString(bar.day) === date)?.close);
  return value === null ? noAnswer(`no close for ${date}`) : { value, note: `close of the ${date} bar` };
}

/**
 * Previous session close implied by Yahoo's own figure for the daily change:
 * regularMarketPrice / (1 + regularMarketChangePercent / 100), both from the meta
 * of one response. Pass the response that supplies the published price, so the
 * percentage belongs to that price. Yahoo sends the percentage with three
 * decimals, which puts the result within about 0.0005 % of the close Yahoo used,
 * well inside the tolerance of closesAgree.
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

/**
 * Previous session close from Naver's daily closes: the last one before `session`.
 * others holds the values of the other derivations. A list that does not reach the
 * session of the price can be a session behind, and then its last bar is not the
 * previous session. The answer of such a list counts only when another one agrees.
 * Returns { value, note, date }: value is a positive number and date the session it
 * closed, or value is null with the reason in note.
 */
export function previousCloseFromCloses(closes, session, others = []) {
  if (!closes.length) return noAnswer('no closes');
  if (session === null) return noAnswer('the session of the price is unknown');
  const previous = closes.findLast(({ date }) => date < session);
  if (!previous) return noAnswer(`no bar before the ${session} session`);
  const { date, close: value } = previous;
  if (value === null) return noAnswer(`the ${date} bar has no close`);
  const reached = closes.at(-1).date >= session;
  if (!reached && !others.some(other => other !== null && closesAgree(other, value))) {
    return noAnswer(`the list ends on ${date} (${value}), before the ${session} session, and no other answer confirms it`);
  }
  return { value, note: `close of ${date}`, date };
}

/**
 * Decide the previous close from its derivations. Each argument is a positive
 * number, or null when that derivation has no answer. fromPct and fromNaver may be
 * left out.
 * - The value that most answers give is used, when at least two give it and no other
 *   value has as many.
 * - A single answer is used as it is.
 * - Otherwise nothing says which one is right, so prevClose is null.
 * Among answers that agree the figure of Naver is used, then Yahoo's meta, the bars and
 * the daily change: Naver has the close with all its decimals, the bars hold the same
 * number as a 32-bit float, and the daily change is rounded.
 * Returns { prevClose, basis }. basis names the answers that agree, such as
 * "naver+pct" or "meta", or is "conflict" (no agreement) or "none" (no answer).
 */
export function resolvePreviousClose(fromMeta, fromBars, fromPct = null, fromNaver = null) {
  const answers = Object.entries({ naver: fromNaver, meta: fromMeta, bars: fromBars, pct: fromPct })
    .map(([name, value]) => ({ name, value: positiveNumberOrNull(value) }))
    .filter(({ value }) => value !== null);
  if (!answers.length) return { prevClose: null, basis: 'none' };

  const groups = answers.map(({ value }) => answers.filter(other => closesAgree(other.value, value)));
  const largest = groups.reduce((best, group) => (group.length > best.length ? group : best));
  const { value: prevClose } = largest[0];
  const rival = groups.some(group => group.length === largest.length && !closesAgree(group[0].value, prevClose));
  if (rival) return { prevClose: null, basis: 'conflict' };
  return { prevClose, basis: largest.map(({ name }) => name).join('+') };
}

/**
 * Build one quote from the two Yahoo chart responses of a symbol and Naver's closes.
 * oneDay and fiveDay are the parsed range=1d and range=5d responses, or null for
 * a request that failed. The two can come from servers in different states, so price,
 * asOf and currency come from the one with the later regularMarketTime, and from the
 * range=1d response when they are equal.
 * Returns null when neither response has a usable price. Otherwise returns
 * { source, price, asOf, currency, session, prevClose, basis, fromMeta, fromBars, fromPct,
 * fromNaver }, where session is the exchange date of the price or null, basis is the
 * resolvePreviousClose result and the from fields are the derivations as { value, note }.
 */
export function yahooQuoteFromCharts(oneDay, fiveDay, closes = []) {
  const oneDayQuote = parseYahooChart(oneDay);
  const fiveDayQuote = parseYahooChart(fiveDay);
  if (!oneDayQuote && !fiveDayQuote) return null;
  const useFiveDay = fiveDayQuote !== null && (oneDayQuote === null || quoteTime(fiveDay) > quoteTime(oneDay));
  const quoteJson = useFiveDay ? fiveDay : oneDay;
  const day = sessionDayOf(chartMeta(quoteJson));
  const session = day === null ? null : dayToDateString(day);

  // The meta derivation belongs to the session of the range=1d response. The
  // chartPreviousClose of a range=5d response is never used.
  let fromMeta = noAnswer('no usable range=1d response');
  if (oneDayQuote) {
    fromMeta = !useFiveDay || (day !== null && sessionDayOf(chartMeta(oneDay)) === day)
      ? previousCloseFromMeta(oneDay)
      : noAnswer('the range=1d response is from an earlier session');
  }
  const fromBars = fiveDay === null || fiveDay === undefined
    ? noAnswer('no range=5d response')
    : previousCloseFromBars(fiveDay, quoteJson);
  // The daily change is read from the response whose price is published.
  const fromPct = previousCloseFromChangePercent(quoteJson);
  const fromNaver = previousCloseFromCloses(closes, session, [fromMeta.value, fromBars.value, fromPct.value]);
  const { prevClose, basis } = resolvePreviousClose(fromMeta.value, fromBars.value, fromPct.value, fromNaver.value);
  return {
    source: 'yahoo', ...(useFiveDay ? fiveDayQuote : oneDayQuote), session, prevClose, basis, fromMeta, fromBars, fromPct, fromNaver,
  };
}

// regularMarketTime of a chart response, or 0 when it is missing.
function quoteTime(json) {
  return positiveNumberOrNull(chartMeta(json)?.regularMarketTime) ?? 0;
}

/**
 * Build one quote from the last bar of Naver's closes, in the shape of yahooQuoteFromCharts.
 * The previous close comes from the same list. Yahoo's meta and daily change belong to
 * Yahoo's own price, so they say nothing about this one, but a Yahoo bar of the previous
 * session must not contradict it. Returns null when the list has no usable last bar.
 */
export function naverQuoteFromCloses(closes, hours, now, fiveDay = null) {
  const latest = latestClose(closes, hours, now);
  if (!latest) return null;
  const { price, session } = latest;
  const fromNaver = previousCloseFromCloses(closes, session);
  const fromBars = fromNaver.value === null || !fiveDay ? noAnswer(null) : yahooCloseOn(fiveDay, fromNaver.date);
  const { prevClose, basis } = resolvePreviousClose(null, fromBars.value, null, fromNaver.value);
  return {
    source: 'naver', price, asOf: formatSeoulIso(new Date(latest.asOf)), currency: null, session, prevClose, basis,
    fromMeta: noAnswer(null), fromBars, fromPct: noAnswer(null), fromNaver,
  };
}

/**
 * The newer of the two quotes of a symbol. Either can be null.
 * - The later session wins, and a quote without a time loses to a dated one.
 * - In the same session Yahoo's quote is used, because it says when it was taken. Once the
 *   session has been over for SETTLED_AFTER_MS its value is the close, so a Yahoo price
 *   that is not the close in Naver's list was taken earlier, and Naver's is used.
 * Returns { quote, passedOver }: passedOver says for the log why Yahoo's quote was not used.
 */
export function newestQuote(yahoo, naver, hours, now) {
  if (!yahoo || !naver) return { quote: yahoo ?? naver, passedOver: null };
  const settled = now >= exchangeTime(naver.session, hours.close, hours) + SETTLED_AFTER_MS;
  let passedOver = null;
  if (yahoo.session === null) passedOver = 'has no time';
  else if (naver.session > yahoo.session) passedOver = `is from the ${yahoo.session} session, and Naver has ${naver.session}`;
  else if (naver.session === yahoo.session && settled && !closesAgree(naver.price, yahoo.price)) {
    passedOver = `is not the close of the finished ${naver.session} session`;
  }
  return { quote: passedOver === null ? yahoo : naver, passedOver };
}

/**
 * A quote whose previous close is open, with the one that an earlier run settled for the
 * same session. stored is the item of the output file, or null. When the answers of this
 * run disagree, one of them must repeat the stored close. The range=1d meta does not count
 * for that: it is the figure that can lag by a session, so it proves nothing.
 */
export function withStoredPreviousClose(quote, stored, hours) {
  const known = positiveNumberOrNull(stored?.prevClose);
  if (quote.prevClose !== null || quote.session === null || known === null) return quote;
  if (exchangeDate(Date.parse(stored.asOf), hours) !== quote.session) return quote;
  const repeated = [quote.fromNaver, quote.fromBars, quote.fromPct].some(({ value }) => value !== null && closesAgree(value, known));
  return quote.basis === 'none' || repeated ? { ...quote, prevClose: known, basis: 'stored' } : quote;
}

// Names of the derivations in log lines, by quote field.
const DERIVATIONS = Object.freeze({
  naver: ['Naver closes', 'fromNaver'],
  meta: ['Yahoo 1d meta', 'fromMeta'],
  bars: ['Yahoo 5d bars', 'fromBars'],
  pct: ["Yahoo's daily change", 'fromPct'],
});

// "Yahoo 1d meta 746.92; Yahoo 5d bars: the 2026-12-22 bar has no close; ..." for a log line.
function derivationsText(quote) {
  return Object.values(DERIVATIONS)
    .map(([label, field]) => ({ label, ...quote[field] }))
    .filter(({ value, note }) => value !== null || note !== null)
    .map(({ label, value, note }) => (value === null ? `${label}: ${note}` : `${label} ${value}`))
    .join('; ');
}

// One log line that states where the previous close of a quote came from.
function basisLine(key, quote) {
  const words = {
    conflict: 'none, no two agree',
    none: 'none',
    stored: 'the value settled earlier in this session',
  };
  const basis = words[quote.basis] ?? quote.basis.split('+').map(name => DERIVATIONS[name][0]).join(' + ');
  return `${key}: prevClose ${quote.prevClose}, basis: ${basis} (${derivationsText(quote)})`;
}

// The derivations that have an answer and were outvoted, for a warning. Empty
// when every answer agrees with the published previous close.
function outvotedDerivations(quote) {
  if (quote.prevClose === null) return [];
  return Object.values(DERIVATIONS)
    .filter(([, field]) => quote[field].value !== null && !closesAgree(quote[field].value, quote.prevClose))
    .map(([label, field]) => `${label} ${quote[field].value}`);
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
    ...NO_FIGURES,
  };
}

// The figures of an item from the fields of its quote. Percentages are rounded to 2
// decimals, and anything that is not a number is null. The high is nothing without its value.
function figureFields({ ret20, ret60, high52, high52Date, fromHigh }) {
  const percent = value => (isFiniteNumber(value) ? round2(dropFloatNoise(value)) : null);
  const figures = { ...NO_FIGURES, ret20: percent(ret20), ret60: percent(ret60) };
  if (positiveNumberOrNull(high52) === null) return figures;
  return { ...figures, high52, high52Date: typeof high52Date === 'string' ? high52Date : null, fromHigh: percent(fromHigh) };
}

/**
 * Build one contract item from a quote.
 * quote: { price, prevClose, asOf, source } where source is "yahoo", "naver",
 * "cache" or "sample", and the figures of indexFigures, each of which may be left out.
 * Without a usable price and a known source the item is empty (all null, source
 * "none"), so "source none" always means no value.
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
    ...figureFields(quote),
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
 * Replace each item that has no live value, or one older than the stored value, with the
 * last good value from the cached payload (stale: true, source: "cache", original asOf and
 * figures). Items with no usable cached value stay as they are. Order and length are preserved.
 *
 * A live value is older when its asOf is: from an earlier session, or from an earlier moment
 * of the same session. When both are the same close of one session, the live value is
 * current and only takes over the later time. A stored time after now is an error and
 * holds nothing back.
 *
 * The cached prevClose is reused only when the cached payload carries the
 * PREV_CLOSE_BASIS marker. Without it the basis of the cached prevClose is
 * unknown, so the price and asOf are reused and prevClose, change and changePct
 * are null. warn is called once for each prevClose that is left out this way, and once
 * for each live value that is older than the stored one.
 */
export function mergeWithCache(items, cachedPayload, { warn = () => {}, now = Date.now() } = {}) {
  const byKey = reusableCacheByKey(cachedPayload);
  const prevCloseIsPreviousSession = cachedPayload?.prevCloseBasis === PREV_CLOSE_BASIS;
  return items.map(item => {
    const last = byKey.get(item.key);
    if (!last) return item;
    if (item.price !== null) {
      const live = Date.parse(item.asOf);
      const stored = Date.parse(last.asOf);
      if (!(stored > live && stored <= now + CLOCK_SKEW_MS)) return item;
      const { hours } = INDEX_DEFS.find(def => def.key === item.key);
      if (exchangeDate(live, hours) === exchangeDate(stored, hours) && closesAgree(item.price, last.price)) {
        return { ...item, asOf: last.asOf };
      }
      warn(`${item.key}: the newest value found, ${item.price} of ${item.asOf}, is older than the stored ${last.price} of ${last.asOf}, which is kept`);
    }
    if (!prevCloseIsPreviousSession && positiveNumberOrNull(last.prevClose) !== null) {
      warn(
        `${item.key}: cached prevClose ${last.prevClose} not reused, because the cache file has no ` +
        `prevCloseBasis "${PREV_CLOSE_BASIS}" marker`
      );
    }
    return {
      ...buildIndexItem(item.key, item.symbol, {
        ...last,
        prevClose: prevCloseIsPreviousSession ? last.prevClose : null,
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

// Naver's daily closes of one index, up to the session that is running or finished last.
// A failed request or an unusable answer is reported and gives an empty list.
async function fetchNaverCloses(def, { fetchImpl, delay, warn, now }) {
  try {
    const json = await fetchJsonWithRetry(fetchImpl, indexClosesUrl(def.naver, now), NAVER_HEADERS, delay);
    const closes = startedSessions(parseIndexCloses(json), def.hours, now);
    if (!closes.length) warn(`${def.key}: Naver response had no daily closes`);
    return closes;
  } catch (err) {
    warn(`${def.key}: Naver daily closes failed (${err.message})`);
    return [];
  }
}

// One symbol: both Yahoo ranges and Naver's closes, requested in parallel. stored is the
// item of the output file whose previous close may be reused, or null. log receives one
// line per symbol that states the prevClose basis.
async function fetchIndexItem(def, { fetchImpl, delay, warn, log, now, stored }) {
  const [oneDay, fiveDay, closes] = await Promise.all([
    fetchYahooChart(def, '1d', { fetchImpl, delay, warn }),
    fetchYahooChart(def, '5d', { fetchImpl, delay, warn }),
    fetchNaverCloses(def, { fetchImpl, delay, warn, now }),
  ]);
  const yahoo = yahooQuoteFromCharts(oneDay, fiveDay, closes);
  if (!yahoo && (oneDay !== null || fiveDay !== null)) warn(`${def.key}: Yahoo response had no usable price`);

  const { quote: newest, passedOver } = newestQuote(yahoo, naverQuoteFromCloses(closes, def.hours, now, fiveDay), def.hours, now);
  if (!newest) {
    log(`${def.key}: prevClose null, basis: none (no live value)`);
    return buildIndexItem(def.key, def.symbol, null);
  }
  if (passedOver) {
    warn(`${def.key}: Yahoo's value ${yahoo.price} (${yahoo.asOf}) ${passedOver}. Naver's ${newest.price} of ${newest.session} is used`);
  }

  const quote = withStoredPreviousClose(newest, stored, def.hours);
  if (quote.basis === 'conflict') {
    warn(
      `${def.key}: the previous close derivations disagree (${derivationsText(quote)}). ` +
      'prevClose, change and changePct are written as null'
    );
  }
  const outvoted = outvotedDerivations(quote);
  if (outvoted.length) warn(`${def.key}: prevClose ${quote.prevClose} was used, outvoting ${outvoted.join(' and ')}`);
  log(basisLine(def.key, quote));
  return buildIndexItem(def.key, def.symbol, { ...quote, ...indexFigures(closes, quote) });
}

/**
 * Fetch every index from the network. Returns items in contract order, without the values
 * of the cached payload: it only settles a previous close that the answers leave open.
 * fetchImpl, delay and now can be injected for tests. warn receives problems, and log
 * receives one line per symbol that states the basis of its prevClose.
 */
export async function collectIndexItems({
  cached = null,
  fetchImpl = globalThis.fetch,
  delay = sleep,
  warn = console.warn,
  log = console.log,
  now = new Date(),
} = {}) {
  const stored = cached?.prevCloseBasis === PREV_CLOSE_BASIS ? reusableCacheByKey(cached) : new Map();
  return Promise.all(INDEX_DEFS.map(def => fetchIndexItem(def, {
    fetchImpl, delay, warn, log, now: now.getTime(), stored: stored.get(def.key) ?? null,
  })));
}

/**
 * Build the full live payload: fetch, then keep the cached value of every index that has
 * no live value or only an older one.
 */
export async function buildLivePayload({
  cached = null,
  fetchImpl = globalThis.fetch,
  delay = sleep,
  warn = console.warn,
  log = console.log,
  now = new Date(),
} = {}) {
  const items = await collectIndexItems({ cached, fetchImpl, delay, warn, log, now });
  return {
    lastUpdated: formatSeoulIso(now),
    prevCloseBasis: PREV_CLOSE_BASIS,
    items: mergeWithCache(items, cached, { warn, now: now.getTime() }),
  };
}

/**
 * Build the offline payload from the sample file. Every value is marked source "sample".
 */
export async function buildOfflinePayload({ samplePath = DEFAULT_SAMPLE_FILE, now = new Date() } = {}) {
  const raw = JSON.parse(await fs.readFile(samplePath, 'utf8'));
  const byKey = new Map((Array.isArray(raw?.items) ? raw.items : []).map(it => [it?.key, it]));
  const items = INDEX_DEFS.map(def => buildIndexItem(def.key, def.symbol, { ...byKey.get(def.key), source: 'sample' }));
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
    const figures = `ret20=${it.ret20 ?? 'n/a'}, ret60=${it.ret60 ?? 'n/a'}, high52=${it.high52 ?? 'n/a'} (${it.high52Date ?? 'n/a'}), fromHigh=${it.fromHigh ?? 'n/a'}`;
    return `${it.key} (${it.symbol}): ${it.price} (${pct}), source=${it.source}${stale}, asOf=${it.asOf ?? 'n/a'}, ${figures}`;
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
