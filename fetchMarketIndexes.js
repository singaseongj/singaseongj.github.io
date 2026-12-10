/**
 * Server-side fetcher for the market index strip on stocks.html.
 *
 * Writes data/market-indexes.json:
 *   { lastUpdated, items: [KOSPI, KOSDAQ, S&P 500, NASDAQ 100] }
 *
 *   node fetchMarketIndexes.js            live fetch (Yahoo, Naver fallback for KOSPI/KOSDAQ)
 *   node fetchMarketIndexes.js --offline  write the sample values, no network calls.
 *                                         Requires MARKET_INDEXES_OUT, or it exits 2.
 *
 * Rules:
 *   - Never invent numbers. A symbol with no live value keeps its last good
 *     value from the existing output file (stale: true, source: "cache", original
 *     asOf). With no last good value it is written as null with source "none".
 *   - Sample values (source "sample") are never reused as last good values.
 *   - --offline never writes to the default output file, so sample values cannot
 *     replace live data by accident.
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

function positiveNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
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
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  return formatSeoulIso(new Date(seconds * 1000));
}

function dateStringToIso(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? formatSeoulIso(new Date(ms)) : null;
}

/**
 * Parse a Yahoo v8 chart response.
 * Returns { price, prevClose, asOf, currency } or null when the payload has no
 * usable price. Other fields that are missing or non-finite come back as null.
 */
export function parseYahooChart(json) {
  const meta = json?.chart?.result?.[0]?.meta;
  if (!meta || typeof meta !== 'object') return null;
  const price = positiveNumberOrNull(meta.regularMarketPrice);
  if (price === null) return null;
  const prevClose = positiveNumberOrNull(meta.chartPreviousClose) ?? positiveNumberOrNull(meta.previousClose);
  const currency = typeof meta.currency === 'string' && meta.currency.trim() ? meta.currency.trim() : null;
  return {
    price,
    prevClose,
    asOf: epochSecondsToIso(meta.regularMarketTime),
    currency,
  };
}

/**
 * Parse a Naver polling realtime response for KOSPI or KOSDAQ.
 * nv (current) and cv (change) are scaled by 100, so divide by 100.
 * prevClose = (nv - cv) / 100. Returns the same shape as parseYahooChart, or null.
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
 */
export function mergeWithCache(items, cachedPayload) {
  const byKey = reusableCacheByKey(cachedPayload);
  return items.map(item => {
    if (item.price !== null) return item;
    const last = byKey.get(item.key);
    if (!last) return item;
    return {
      ...buildIndexItem(item.key, item.symbol, {
        price: last.price,
        prevClose: last.prevClose,
        asOf: last.asOf,
        source: 'cache',
      }),
      stale: true,
    };
  });
}

export function yahooChartUrl(symbol) {
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`;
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

// One symbol: Yahoo first, then Naver for the Korean indices only.
async function fetchIndexItem(def, { fetchImpl, delay, warn }) {
  try {
    const json = await fetchJsonWithRetry(fetchImpl, yahooChartUrl(def.symbol), YAHOO_HEADERS, delay);
    const quote = parseYahooChart(json);
    if (quote) return buildIndexItem(def.key, def.symbol, { ...quote, source: 'yahoo' });
    warn(`${def.key}: Yahoo response had no usable price`);
  } catch (err) {
    warn(`${def.key}: Yahoo failed (${err.message})`);
  }

  if (def.naverCode) {
    try {
      const json = await fetchJsonWithRetry(fetchImpl, naverRealtimeUrl(def.naverCode), NAVER_HEADERS, delay);
      const quote = parseNaverRealtime(json);
      if (quote) return buildIndexItem(def.key, def.symbol, { ...quote, source: 'naver' });
      warn(`${def.key}: Naver response had no usable price`);
    } catch (err) {
      warn(`${def.key}: Naver failed (${err.message})`);
    }
  }

  return buildIndexItem(def.key, def.symbol, null);
}

/**
 * Fetch every index from the network (no cache merge). Returns items in contract order.
 * fetchImpl and delay can be injected for tests.
 */
export async function collectIndexItems({
  fetchImpl = globalThis.fetch,
  delay = sleep,
  warn = console.warn,
} = {}) {
  return Promise.all(INDEX_DEFS.map(def => fetchIndexItem(def, { fetchImpl, delay, warn })));
}

/**
 * Build the full live payload: fetch, then fill gaps from the cached payload.
 */
export async function buildLivePayload({
  cached = null,
  fetchImpl = globalThis.fetch,
  delay = sleep,
  warn = console.warn,
  now = new Date(),
} = {}) {
  const items = await collectIndexItems({ fetchImpl, delay, warn });
  return { lastUpdated: formatSeoulIso(now), items: mergeWithCache(items, cached) };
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
