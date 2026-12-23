// src/data/indexCloses.js
// Daily closes of the stock indexes from Naver, for fetchMarketIndexes.js: a source
// that does not depend on Yahoo. Pure helpers: no network and no file access, and the
// current time is always passed in (epoch milliseconds).
//
// A session is named by its date at the exchange ("2026-12-22"), which is how Naver
// dates its bars. New York's 12-22 session ends at 06:00 on 12-23 in Seoul, so the
// date of a time stamp is always taken in the time zone of the exchange.
//
// The closes are a list of { date, close }, one per session and oldest first. A running
// session can have a bar too, whose close is the value of the moment. Naver refreshes it
// about every 5 minutes (seen on 2026-12-23 for the DAX and the FTSE 100, which were open).
import { isPositivePrice } from './candleMetrics.js';

/** Regular trading hours of the two exchanges, in their own time. */
export const KOREA = Object.freeze({ timeZone: 'Asia/Seoul', open: '09:00', close: '15:30' });
export const NEW_YORK = Object.freeze({ timeZone: 'America/New_York', open: '09:30', close: '16:00' });

// Two closes count as equal when they differ by at most 0.01 %. Yahoo sends the bar
// closes as 32-bit floats (5153.66015625 for 5153.66), which is a relative difference
// of about 0.000003 %.
const CLOSE_TOLERANCE = 1e-4;

const DAY_MS = 86_400_000;
// A year of closes for the 52-week high, and a month to spare.
const CLOSES_SPAN_DAYS = 400;

/** True when two closes differ by at most CLOSE_TOLERANCE of the larger one. */
export function closesAgree(a, b) {
  return Math.abs(a - b) <= CLOSE_TOLERANCE * Math.max(a, b);
}

const clockFormats = new Map();

// What the exchange's clock shows at a time: { date: "YYYY-MM-DD", time: "HH:MM:SS" }.
function exchangeClock(ms, timeZone) {
  if (!clockFormats.has(timeZone)) {
    clockFormats.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }));
  }
  const parts = Object.fromEntries(clockFormats.get(timeZone).formatToParts(ms).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

/** Date at the exchange of a time in epoch milliseconds, or null for a time that is not a number. */
export function exchangeDate(ms, { timeZone }) {
  return Number.isFinite(ms) ? exchangeClock(ms, timeZone).date : null;
}

/** Epoch milliseconds at which the exchange's clock shows a date and time, e.g. ("2026-12-22", "16:00"). */
export function exchangeTime(date, time, { timeZone }) {
  const asUtc = Date.parse(`${date}T${time}:00Z`);
  const shown = exchangeClock(asUtc, timeZone);
  return asUtc - (Date.parse(`${shown.date}T${shown.time}Z`) - asUtc);
}

/** URL of the daily bars of one index, over 13 months. path is e.g. "domestic/index/KOSPI". */
export function indexClosesUrl(path, now) {
  const day = ms => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');
  return `https://api.stock.naver.com/chart/${path}/day`
    + `?startDateTime=${day(now - CLOSES_SPAN_DAYS * DAY_MS)}0000&endDateTime=${day(now + DAY_MS)}2359`;
}

/**
 * The closes in a Naver chart response, or [] when it is not a list of dated bars.
 * - A close that is not a positive number is null. Its bar keeps its place, so N bars
 *   always span N sessions.
 * - A bar with a volume of 0 is no session and is left out.
 * - One bar without a date makes the list unusable, because it could be any session.
 */
export function parseIndexCloses(json) {
  if (!Array.isArray(json)) return [];
  const byDate = new Map();
  for (const bar of json) {
    const match = /^(\d{4})(\d{2})(\d{2})$/.exec(bar?.localDate);
    if (!match) return [];
    if (bar.accumulatedTradingVolume === 0) continue;
    byDate.set(match.slice(1).join('-'), isPositivePrice(bar.closePrice) ? bar.closePrice : null);
  }
  return [...byDate].map(([date, close]) => ({ date, close })).sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** The closes of sessions that have begun: none dated after today at the exchange, and today's only from the opening on. */
export function startedSessions(closes, hours, now) {
  const today = exchangeDate(now, hours);
  const begun = now >= exchangeTime(today, hours.open, hours);
  return closes.filter(({ date }) => date < today || (begun && date === today));
}

/**
 * The value of the last bar as { price, session, asOf }, or null when it has no close. The
 * bar has no time of its own: asOf is the regular end of a finished session, and now for a
 * running one, which is right to within the minutes between two refreshes.
 */
export function latestClose(closes, hours, now) {
  const last = closes.at(-1);
  if (!last || last.close === null) return null;
  return { price: last.close, session: last.date, asOf: Math.min(now, exchangeTime(last.date, hours.close, hours)) };
}

export const NO_FIGURES = Object.freeze({ ret20: null, ret60: null, high52: null, high52Date: null, fromHigh: null });

/**
 * Figures of an index from its daily closes. price is its value in `session`, prevClose
 * the close of the session before, and the closes give every earlier session.
 *   ret20, ret60          price against the close 20 and 60 sessions earlier, in percent.
 *   high52, high52Date    highest close in the year up to the session, price included, and its date.
 *   fromHigh              price against high52, in percent: 0 at a new high, below 0 otherwise.
 * A figure the closes do not settle is null:
 * - All of them, unless the last bar before the session has the close prevClose. A list
 *   that ends earlier, or misses a session, would count from the wrong day.
 * - ret20 or ret60, when the bar to compare with is missing or has no close.
 * - The high, when the list begins less than a year before the session, or a bar of that
 *   year has no close: the highest one could be the one that is missing.
 */
export function indexFigures(closes, { session, price, prevClose }) {
  const before = session === null ? [] : closes.filter(({ date }) => date < session);
  const last = before.at(-1)?.close ?? null;
  if (last === null || prevClose === null || !closesAgree(last, prevClose)) return { ...NO_FIGURES };

  const changeSince = sessions => {
    const close = before.at(-sessions)?.close ?? null;
    return close === null ? null : (price / close - 1) * 100;
  };
  const figures = { ...NO_FIGURES, ret20: changeSince(20), ret60: changeSince(60) };

  const yearAgo = `${Number(session.slice(0, 4)) - 1}${session.slice(4)}`;
  const year = before.filter(({ date }) => date > yearAgo);
  if (before[0].date <= yearAgo && year.every(({ close }) => close !== null)) {
    const high = year.reduce((best, bar) => (bar.close > best.close ? bar : best), { date: session, close: price });
    Object.assign(figures, { high52: high.close, high52Date: high.date, fromHigh: (price / high.close - 1) * 100 });
  }
  return figures;
}
