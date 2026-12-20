// fetchReturns.js
// Copies each pick's 5-day and 20-day return (ret5, ret20, in percent) from
// recommendations.json into its entry in pools-metrics.json.
// Run after fetchStockInfo.js has produced recommendations.json.
//
// fetchStockInfo.js measures these from daily bars fetched in the same run, and
// writes null when they could not be measured. They are copied as they are, so
// the dashboard and the pool file never show a figure from older bars or a
// filled-in value for a pick. An item without the fields (a file written before
// they existed) leaves its entry unchanged.

import fs from 'fs/promises';

const REC_FILE = 'recommendations.json';
const METRICS_FILE = 'pools-metrics.json';

// Write to a temp file and rename it, so a crash mid-write never leaves half-written JSON.
async function writeJsonAtomic(dest, value) {
  const tmp = `${dest}.${process.pid}.tmp`;
  await fs.writeFile(tmp, value);
  await fs.rename(tmp, dest);
}

// A return as published: a finite number, or null.
function publishedReturn(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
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

      if (!Object.hasOwn(entry, 'ret5') && !Object.hasOwn(entry, 'ret20')) continue;

      // Only ret5/ret20 are touched; the rest of the entry (score, components) is kept.
      if (!metrics[market] || typeof metrics[market] !== 'object' || Array.isArray(metrics[market])) {
        metrics[market] = {};
      }
      if (!metrics[market][name] || typeof metrics[market][name] !== 'object') {
        metrics[market][name] = {};
      }
      metrics[market][name].ret5 = publishedReturn(entry.ret5);
      metrics[market][name].ret20 = publishedReturn(entry.ret20);
    }
  }
}

await writeJsonAtomic(METRICS_FILE, JSON.stringify(metrics, null, 2));
console.log('Updated pools-metrics.json with the picks\' measured returns (ret5/ret20).');
