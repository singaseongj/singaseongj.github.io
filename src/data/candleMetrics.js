// Pure helpers for daily candle series. No network and no file access.
//
// A data provider can return a bar without a close: Yahoo sends null for a bar
// that has no final close yet, or for a session it is missing. Read as a number
// that is 0, which turns the return against the previous bar into exactly -100 %.
// Dropping such a bar is wrong too: the bars after it move up one place, so a
// "5-day" return compares against six sessions back. The series here keep every
// bar in its place, with null for a missing close or volume, and a figure whose
// window holds a missing value is not computed.

const SECONDS_PER_DAY = 86_400;

// True for a real price: a finite number above zero. null, '', NaN and 0 are not prices.
export function isPositivePrice(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function toNumber(raw) {
  return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
}

function priceOrNull(raw) {
  const value = toNumber(raw);
  return isPositivePrice(value) ? value : null;
}

function volumeOrNull(raw) {
  const value = toNumber(raw);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

// Number of the calendar day that an epoch-seconds time falls on at the exchange.
function localDay(seconds, offsetSeconds) {
  return Math.floor((seconds + offsetSeconds) / SECONDS_PER_DAY);
}

/**
 * The bars of a provider's answer, oldest first, each in its place.
 * data is { c: closes, v: volumes, t?: bar times in epoch seconds, gmtoffset?: the
 * exchange's UTC offset in seconds, lastTradeTime?: epoch seconds of the last trade }.
 * - A close that is not a positive finite number (a numeric string is read) becomes
 *   null, and a volume that is not a finite number of at least 0 becomes null. The
 *   bar keeps its place, so a window of N bars always spans N sessions.
 * - With a time for every bar, the bars are put in time order, and when two bars fall
 *   on the same day at the exchange only the later one is kept: Yahoo can list the
 *   running session twice, with the same price.
 * Returns { c, v, t, gmtoffset, lastTradeTime } with c, v (and t) of the same length.
 * t is null when the answer has no usable bar times.
 */
export function alignSeries(data) {
  const closes = Array.isArray(data?.c) ? data.c : [];
  const volumes = Array.isArray(data?.v) ? data.v : [];
  const times = Array.isArray(data?.t) ? data.t : null;
  const offset = Number.isFinite(data?.gmtoffset) ? data.gmtoffset : 0;
  let bars = closes.map((close, i) => ({ c: priceOrNull(close), v: volumeOrNull(volumes[i]), t: times ? times[i] : null }));
  const dated = times !== null && times.length === closes.length && bars.length > 0 && bars.every(bar => Number.isFinite(bar.t) && bar.t > 0);
  if (dated) {
    bars = [...bars].sort((a, b) => a.t - b.t);
    bars = bars.filter((bar, i) => i === bars.length - 1 || localDay(bar.t, offset) !== localDay(bars[i + 1].t, offset));
  }
  return {
    c: bars.map(bar => bar.c),
    v: bars.map(bar => bar.v),
    t: dated ? bars.map(bar => bar.t) : null,
    gmtoffset: Number.isFinite(data?.gmtoffset) ? data.gmtoffset : null,
    lastTradeTime: Number.isFinite(data?.lastTradeTime) && data.lastTradeTime > 0 ? data.lastTradeTime : null,
  };
}

/** True when a series has at least one bar with a real close. */
export function hasPricedBar(series) {
  return Array.isArray(series?.c) && series.c.some(isPositivePrice);
}

const NO_METRICS = Object.freeze({ ret5: null, ret20: null, vol20: null, turnover: null, adv20: null, close: null });
// ret20 needs the close of 20 bars before the last one, so 21 bars.
const BARS_NEEDED = 21;

/**
 * Return and volatility figures from daily closes and volumes, oldest first.
 *   ret5, ret20  change of the last close against the close 5 and 20 bars earlier, in %.
 *   vol20        standard deviation of the last 20 daily returns (0.02 is 2 %).
 *   turnover     average volume of the last 5 bars over the average of the last 20.
 *   adv20        average volume of the last 20 bars.
 *   close        the last close.
 * Every figure is null when fewer than 21 bars are given or one of the last 21
 * closes is not a positive finite number. turnover and adv20 are also null when
 * one of the last 20 volumes is missing, or they are all zero.
 */
export function computeCandleMetrics(c, v) {
  if (!Array.isArray(c) || c.length < BARS_NEEDED) return { ...NO_METRICS };
  const n = c.length;
  for (let i = n - BARS_NEEDED; i < n; i += 1) {
    if (!isPositivePrice(c[i])) return { ...NO_METRICS };
  }

  const ret5 = (c[n - 1] - c[n - 6]) / c[n - 6] * 100;
  const ret20 = (c[n - 1] - c[n - 21]) / c[n - 21] * 100;

  const rets = [];
  for (let i = n - 20; i < n; i += 1) rets.push((c[i] - c[i - 1]) / c[i - 1]);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const vol20 = Math.sqrt(variance);

  let turnover = null;
  let adv20 = null;
  if (Array.isArray(v) && v.length === n) {
    const last20 = v.slice(n - 20, n);
    if (last20.every(x => typeof x === 'number' && Number.isFinite(x) && x >= 0)) {
      const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
      const v20avg = avg(last20);
      if (v20avg > 0) {
        turnover = avg(last20.slice(-5)) / v20avg;
        adv20 = v20avg;
      }
    }
  }
  return { ret5, ret20, vol20, turnover, adv20, close: c[n - 1] };
}

/**
 * A return in % as the scoring code may use it, or null.
 * A listed stock cannot lose 100 % or more of its price, so such a figure is an
 * artifact of a missing close and counts as unknown.
 */
export function sanitizeReturn(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > -100 ? value : null;
}

/**
 * Index of the bar closest in time to targetSec among the bars that have a real
 * close, or -1 when there is none. timestamps are in seconds.
 */
export function nearestPricedBarIndex(timestamps, closes, targetSec) {
  let bestIdx = -1;
  let bestDiff = Infinity;
  const count = Math.min(Array.isArray(timestamps) ? timestamps.length : 0, Array.isArray(closes) ? closes.length : 0);
  for (let i = 0; i < count; i += 1) {
    if (!isPositivePrice(closes[i]) || !Number.isFinite(timestamps[i])) continue;
    const diff = Math.abs(timestamps[i] - targetSec);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

// A pick's figures are published as today's only when its last bar is at most
// this many days old. A suspended or delisted stock can still return weeks of bars.
export const MAX_BAR_AGE_DAYS = 7;

/**
 * Figures for publishing, from a series of alignSeries: computeCandleMetrics, after
 * checks that the bars are current. Every figure is null, with the reason in
 * `unknownReason`, when
 * - the bars have no dates, so their age cannot be checked;
 * - the last bar, or the last trade the provider reports, is more than maxAgeDays old;
 * - the last 5 bars all have a volume of 0 (placeholder bars of a suspended stock).
 * A last bar without a close that falls on today at the exchange is the session that
 * has not traded yet; it is left out before the checks. Any other missing close in
 * the window makes computeCandleMetrics give nothing.
 * now is in milliseconds.
 */
export function measureSeries(series, { now = Date.now(), maxAgeDays = MAX_BAR_AGE_DAYS } = {}) {
  const unknown = reason => ({ ...NO_METRICS, unknownReason: reason });
  if (!series || !Array.isArray(series.c) || series.c.length === 0) return unknown('no bars');
  if (!Array.isArray(series.t) || series.t.length !== series.c.length) return unknown('the bars have no dates');
  let { c, v, t } = series;
  const offset = Number.isFinite(series.gmtoffset) ? series.gmtoffset : 0;
  const nowSeconds = now / 1000;
  const last = c.length - 1;
  if (c[last] === null && Number.isFinite(series.gmtoffset) && localDay(t[last], offset) === localDay(nowSeconds, offset)) {
    c = c.slice(0, last);
    v = Array.isArray(v) ? v.slice(0, last) : v;
    t = t.slice(0, last);
  }
  if (c.length === 0) return unknown('no bars');
  const maxAgeSeconds = maxAgeDays * SECONDS_PER_DAY;
  const lastBar = t[t.length - 1];
  if (nowSeconds - lastBar > maxAgeSeconds) {
    return unknown(`the last bar is from ${new Date(lastBar * 1000).toISOString().slice(0, 10)}`);
  }
  if (series.lastTradeTime !== null && series.lastTradeTime !== undefined && nowSeconds - series.lastTradeTime > maxAgeSeconds) {
    return unknown(`the last trade was on ${new Date(series.lastTradeTime * 1000).toISOString().slice(0, 10)}`);
  }
  const recentVolumes = Array.isArray(v) ? v.slice(-5) : [];
  if (recentVolumes.length === 5 && recentVolumes.every(x => x === 0)) return unknown('no trading in the last 5 bars');
  return { ...computeCandleMetrics(c, v), unknownReason: null };
}
