// Pure helpers for daily candle series. No network and no file access.
//
// A data provider can return a bar without a close: Yahoo sends null for a bar
// that has no final close yet. Read as a number that is 0, which turns the
// return against the previous bar into exactly -100 %. These helpers drop such
// bars before anything is computed, and refuse to compute from too few bars.

// True for a real price: a finite number above zero. null, '', NaN and 0 are not prices.
export function isPositivePrice(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Keep only the bars that have a real close.
 * data is { c: closes, v: volumes }, both oldest first. A close given as a numeric
 * string is accepted. A bar whose close is not a positive finite number is dropped
 * together with its volume. A volume that is not a finite number of at least 0 is
 * kept as 0, so closes and volumes stay aligned.
 * Returns { c, v } with the same length.
 */
export function cleanSeries(data) {
  const closes = Array.isArray(data?.c) ? data.c : [];
  const volumes = Array.isArray(data?.v) ? data.v : [];
  const c = [];
  const v = [];
  closes.forEach((raw, i) => {
    const close = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (!isPositivePrice(close)) return;
    const volume = typeof volumes[i] === 'string' && volumes[i].trim() !== '' ? Number(volumes[i]) : volumes[i];
    c.push(close);
    v.push(typeof volume === 'number' && Number.isFinite(volume) && volume >= 0 ? volume : 0);
  });
  return { c, v };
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
 * the volumes are missing or all zero.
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
