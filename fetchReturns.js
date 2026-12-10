// fetchReturns.js
// Patches trailing returns (ret5 = 5 bars, ret20 = 20 bars, in percent) into
// pools-metrics.json for every ticker in recommendations.json.
// Run after fetchStockInfo.js has produced recommendations.json.

import fs from 'fs/promises';
import { getCandles } from './src/data/candles.js';

const REC_FILE = 'recommendations.json';
const METRICS_FILE = 'pools-metrics.json';

// Write to a temp file and rename it, so a crash mid-write never leaves half-written JSON.
async function writeJsonAtomic(dest, value) {
  const tmp = `${dest}.${process.pid}.tmp`;
  await fs.writeFile(tmp, value);
  await fs.rename(tmp, dest);
}

// Percent change from `base` to `latest`, or null when either price is missing or unusable.
function pctChange(latest, base) {
  if (latest == null || base == null) return null;
  const last = Number(latest);
  const prior = Number(base);
  if (!Number.isFinite(last) || !Number.isFinite(prior) || prior === 0) return null;
  return ((last - prior) / prior) * 100;
}

const rec = JSON.parse(await fs.readFile(REC_FILE, 'utf8'));

// pools-metrics.json is the authoritative store and this script only patches ret5/ret20 into it.
// A missing file starts empty, but an unreadable one must stop the run rather than be overwritten.
let metrics = {};
try {
  metrics = JSON.parse(await fs.readFile(METRICS_FILE, 'utf8'));
} catch (err) {
  if (err?.code !== 'ENOENT') {
    throw new Error(`Refusing to overwrite ${METRICS_FILE}: ${err.message}`);
  }
}

for (const [market, buckets] of Object.entries(rec)) {
  if (market === 'lastUpdated') continue;
  if (!buckets || typeof buckets !== 'object') continue;

  for (const bucket of ['safe', 'aggressive']) {
    const list = Array.isArray(buckets[bucket]) ? buckets[bucket] : [];
    for (const entry of list) {
      const name = entry?.name;
      const ticker = entry?.ticker;
      if (!ticker || !name) continue;

      try {
        const candles = await getCandles(ticker);
        if (!candles || !Array.isArray(candles.c)) continue;
        const c = candles.c;
        const n = c.length;
        const latest = c[n - 1];
        const ret5 = n >= 6 ? pctChange(latest, c[n - 6]) : null;
        const ret20 = n >= 21 ? pctChange(latest, c[n - 21]) : null;

        // Only ret5/ret20 are touched; the rest of the entry (score, components) is kept.
        if (!metrics[market] || typeof metrics[market] !== 'object' || Array.isArray(metrics[market])) {
          metrics[market] = {};
        }
        if (!metrics[market][name] || typeof metrics[market][name] !== 'object') {
          metrics[market][name] = {};
        }
        metrics[market][name].ret5 = ret5;
        metrics[market][name].ret20 = ret20;
      } catch (e) {
        console.warn(`[returns] ${ticker} failed: ${e.message}`);
      }
    }
  }
}

await writeJsonAtomic(METRICS_FILE, JSON.stringify(metrics, null, 2));
console.log('Updated pools-metrics.json with return metrics (ret5/ret20).');
