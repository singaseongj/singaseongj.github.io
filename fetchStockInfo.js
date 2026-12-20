// fetchStockInfo.js — improved version with fallbacks and KOSDAQ stocks
// === ADDITIVE ENHANCEMENT (ESM) ============================================
// Usage:
//   node fetchStockInfo.js --enhanced [--force]
// Behavior:
//   - Reads symbolNames.json to get the universe
//   - If recommendations.json is stale (> RECO_TTL_HOURS), refresh using fetchByTickers
//   - Writes data/quotes-enhanced.json { lastUpdated, items:[{symbol,name,...quoteFields}] }
// Notes:
//   - Does NOT remove or alter your existing logic; this block runs only with --enhanced.
// ==========================================================================
import fs, { writeFile, rename, readFile } from 'fs/promises';
import { existsSync, realpathSync } from 'fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowKSTISO } from './utils/time.js';
import { SCORE_MIN, SCORE_MAX } from './tools/validate-recs.js';
import { measureSeries, nearestPricedBarIndex, sanitizeReturn } from './src/data/candleMetrics.js';
import { getCandles } from './src/data/candles.js';
import { fetchByTickers } from './src/data/quotes.js';
import {
  hasKisCredentials,
  fetchDomesticPriceOnDate,
  fetchDomesticSnapshot,
  fetchOverseasPriceOnDate,
  fetchOverseasPriceDetail,
  expandOverseasSymbolCandidates
} from './utils/kis.js';

// The real location of a script path. Symlinks are followed, and an extensionless entry point such as
// `node fetchStockInfo` is matched to its .js file when the bare path does not exist. Falls back to the
// resolved path when the real location cannot be read.
function realEntryPath(p) {
  const abs = path.resolve(String(p));
  let target = abs;
  if (!existsSync(abs) && !/\.js$/i.test(abs) && existsSync(`${abs}.js`)) target = `${abs}.js`;
  try { return realpathSync(target); } catch { return target; }
}

// True only when the entry script (process.argv[1]) and this module are the same real file. Both sides are
// compared by real path, so symlinked and extensionless invocations match. Importing the module runs nothing.
export function isDirectRunEntry(entryArg, moduleUrl) {
  if (!entryArg) return false;
  return realEntryPath(entryArg) === realEntryPath(fileURLToPath(moduleUrl));
}

const IS_DIRECT_RUN = isDirectRunEntry(process.argv[1], import.meta.url);

async function readJSON(p, fallback=null){
  try { return JSON.parse(await fs.readFile(p, 'utf8')); }
  catch { return fallback; }
}
function isFresh(obj, ttlMs){
  const ts = obj?.lastUpdated && Date.parse(obj.lastUpdated);
  return !!ts && (Date.now() - ts < ttlMs);
}

export async function enhancedBuildStockInfo() {
  const names = await readJSON('./symbolNames.json', {});
  const tickers = Object.keys(names || {});
  if (!tickers.length) {
    console.warn('[enhancedStockInfo] No symbols in symbolNames.json — skipping enhanced path');
    return;
  }
  // This quote snapshot has the shape { lastUpdated, items }, which is NOT the page
  // contract (market keys with safe/aggressive arrays). It is written to its own file so
  // it can never overwrite recommendations.json.
  const outFile = path.resolve(process.cwd(), 'data', 'quotes-enhanced.json');
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  const current = await readJSON(outFile, null);
  const TTL_MS = Number(process.env.RECO_TTL_HOURS || 6) * 3600_000;
  const force = process.argv.includes('--force');
  if (current && isFresh(current, TTL_MS) && !force) {
    console.log('[enhancedStockInfo] cache is fresh; skip');
    return;
  }
  const quotes = await fetchByTickers(tickers);
  const by = Object.fromEntries(quotes.map(q => [q.symbol, q]));
  const items = tickers.map(t => ({
    symbol: t,
    name: names[t] || t,
    ...(by[t] || {})
  }));
  const payload = { lastUpdated: new Date().toISOString(), items };
  await writeAtomically(outFile, JSON.stringify(payload, null, 2));
  console.log(`[enhancedStockInfo] wrote ${items.length} items to ${outFile}`);
}

if (IS_DIRECT_RUN && process.argv.includes('--enhanced')) {
  enhancedBuildStockInfo().catch(e => {
    console.error('[enhancedStockInfo] failed:', e?.message || e);
    process.exitCode = 1;
  });
}

const poolsMetricsRaw = JSON.parse(
  await readFile(new URL('./pools-metrics.json', import.meta.url), 'utf8')
);
const newsFeatures = JSON.parse(
  await readFile(new URL('./data/news-features.json', import.meta.url), 'utf8')
);
const naverTrends = JSON.parse(
  await readFile(new URL('./data/naver-trends.json', import.meta.url), 'utf8')
);
let dynamicTickerMap = {};
try {
  dynamicTickerMap = JSON.parse(
    await readFile(new URL('./dynamicTickerMap.json', import.meta.url), 'utf8')
  );
} catch {}

const OUT_FILE = path.resolve(process.cwd(), 'recommendations.json');
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const ARGS = new Set(process.argv.slice(2));
const FORCE = ARGS.has('--force');
const SKIP_FRESH = ARGS.has('--skip-fresh');
const DELAY_ARG = Number((process.argv.find(a => a.startsWith('--delay=')) || '').split('=')[1]);
const CACHE_FILE = path.resolve(process.cwd(), 'ticker-cache.json');
const POOLS_PATH = path.resolve(process.cwd(), 'pools.json');
const POOLS_TRENDY_PATH = path.resolve(process.cwd(), 'pools-trendy.json');
const POOLS_CACHE = path.resolve(process.cwd(), 'pools-cache.json');
const POOLS_TTL_MS = Number(process.env.POOLS_TTL_MS || 24 * 60 * 60 * 1000); // default 24h
const POOLS_URL = process.env.POOLS_URL || ''; // optional remote JSON endpoint
const REFRESH_POOLS = ARGS.has('--refresh-pools');

// Cache TTLs
const NEWS_TTL_MS = Number(process.env.NEWS_TTL_MS || 12 * 60 * 60 * 1000);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const DAY_MS = 24 * 60 * 60 * 1000;
const PRICE_LOOKBACK_DAYS = Number(process.env.PRICE_LOOKBACK_DAYS || 365);
const PRICE_WINDOW_DAYS = Number(process.env.PRICE_WINDOW_DAYS || 10);
const PRICE_HISTORY_CONCURRENCY = Number(process.env.PRICE_HISTORY_CONCURRENCY || 3);
const DEFAULT_OVERSEAS_EXCHANGES = (process.env.KIS_FALLBACK_EXCHANGES || 'NAS,NYS,AMS')
  .split(',')
  .map(s => s.trim().toUpperCase())
  .filter(Boolean);
const USER_PREFERRED_EXCHANGES = (process.env.KIS_PREFERRED_EXCHANGES || '')
  .split(',')
  .map(s => s.trim().toUpperCase())
  .filter(Boolean);
const KIS_EXCHANGE_TTL_MS = Number(process.env.KIS_EXCHANGE_TTL_MS || 30 * DAY_MS);
const KIS_DOMESTIC_WINDOW_DAYS = Number(process.env.KIS_DOMESTIC_WINDOW_DAYS || 12);
const KIS_OVERSEAS_WINDOW_DAYS = Number(process.env.KIS_OVERSEAS_WINDOW_DAYS || 20);
const KIS_RECENT_FALLBACK_DAYS = Number(process.env.KIS_RECENT_FALLBACK_DAYS || 3);
const KIS_BUDGET_MS = Number(process.env.KIS_BUDGET_MS || 25000);
const KIS_MAX_ERRORS = Number(process.env.KIS_MAX_ERRORS || 6);
const US_LARGE_CAP_SAFE_THRESHOLD = Number(process.env.US_LARGE_CAP_SAFE_THRESHOLD || 1e11);
const US_AGGRESSIVE_LARGE_CAP_CUTOFF = Number(process.env.US_AGGRESSIVE_LARGE_CAP_CUTOFF || 2e11);
const KIS_OVERSEAS_HINTS = {
  'BRK-B': 'NYS',
  'BRK-A': 'NYS',
  'PLTR': 'NYS',
  'PATH': 'NYS',
  'JNJ': 'NYS',
  'PG': 'NYS',
  'V': 'NYS',
  'KO': 'NYS',
  'NOW': 'NYS',
  'LLY': 'NYS',
  'UBER': 'NYS',
  'NRG': 'NYS',
  'JPM': 'NYS',
  'UNH': 'NYS',
  'SNOW': 'NYS',
  'SHOP': 'NYS'
};

// 429-aware delay
let consecutive429 = 0;
function nextDelay() {
  if (Number.isFinite(DELAY_ARG) && DELAY_ARG > 0) return DELAY_ARG;
  const base = FORCE ? 500 : 1200;
  const jitter = Math.floor(Math.random() * (FORCE ? 200 : 800));
  const penalty = Math.min(consecutive429 * 500, 5000); // back off when throttled
  return base + jitter + penalty;
}

// Per-request timeout so one hung connection cannot stall the whole run.
const FETCH_TIMEOUT_MS = 20_000;
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);

async function fetchWithRetry(url, options = {}, { retries = 3, base = 800, jitter = true } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), ...options });
    } catch (e) {
      lastErr = e; // network error or timeout: retryable
    }
    if (res) {
      if (res.ok) return res;
      lastErr = new Error(`HTTP ${res.status}`);
      await res.body?.cancel().catch(() => {}); // release the connection before retrying
      // Permanent client errors (404, 400, ...) fail at once instead of being retried.
      if (!RETRYABLE_HTTP_STATUS.has(res.status)) throw lastErr;
    }
    if (attempt < retries) {
      const backoff = base * Math.pow(2, attempt) + (jitter ? Math.floor(Math.random() * base) : 0);
      console.log(`[RETRY] ${attempt + 1}/${retries} after ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

function noteStatus(err) {
  if ((/HTTP 429/).test(String(err))) {
    consecutive429++;
    if (consecutive429 >= 3) {
      console.log(`[THROTTLE] Detected ${consecutive429} consecutive 429s, slowing down`);
    }
  } else {
    consecutive429 = 0;
  }
}

function createKisGuard(label = 'KIS') {
  const start = Date.now();
  let errors = 0;
  let aborted = false;
  const budget = Number.isFinite(KIS_BUDGET_MS) ? KIS_BUDGET_MS : 0;
  const maxErrors = Number.isFinite(KIS_MAX_ERRORS) ? KIS_MAX_ERRORS : 0;

  function shouldAbort() {
    if (aborted) return true;
    if (maxErrors > 0 && errors >= maxErrors) {
      aborted = true;
      console.warn(`[${label}] aborting after ${errors} errors`);
      return true;
    }
    if (budget > 0 && Date.now() - start > budget) {
      aborted = true;
      console.warn(`[${label}] aborting after ${Date.now() - start}ms budget`);
      return true;
    }
    return false;
  }

  function recordError() {
    errors += 1;
  }

  return { shouldAbort, recordError };
}

async function fetchHistoricalPriceYahoo(ticker, targetDate) {
  const targetMs = targetDate.getTime();
  const period1 = Math.floor((targetMs - PRICE_WINDOW_DAYS * DAY_MS) / 1000);
  const period2 = Math.floor((targetMs + PRICE_WINDOW_DAYS * DAY_MS) / 1000);
  if (!(Number.isFinite(period1) && Number.isFinite(period2) && period2 > period1)) {
    throw new Error('invalid period for historical price');
  }

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&period1=${period1}&period2=${period2}`;
  const res = await fetchWithRetry(url, { headers: HEADERS_JSON });
  const json = await res.json();
  if (json?.chart?.error) {
    throw new Error(json.chart.error?.description || 'yahoo chart error');
  }
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error('missing chart result');
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = Array.isArray(result.indicators?.quote?.[0]?.close)
    ? result.indicators.quote[0].close
    : [];
  if (!timestamps.length || !closes.length) throw new Error('empty historical data');
  const targetSec = Math.floor(targetMs / 1000);
  // A bar without a close (Yahoo sends null for one that is not final) is skipped. Number(null) is 0,
  // so such a bar used to be picked as the nearest one and its 0 was then thrown away as "no price".
  const bestIdx = nearestPricedBarIndex(timestamps, closes, targetSec);
  if (bestIdx === -1) throw new Error('no valid historical price');
  return { price: closes[bestIdx], timestamp: timestamps[bestIdx] * 1000 };
}

async function fetchHistoricalPricesYahooBatch(tickers, targetDate) {
  const unique = [...new Set((tickers || []).filter(Boolean))];
  if (!unique.length) return {};
  const queue = unique.slice();
  const out = {};
  const workers = Math.min(Math.max(1, PRICE_HISTORY_CONCURRENCY), queue.length);

  async function worker() {
    while (true) {
      const sym = queue.shift();
      if (!sym) break;
      try {
        const hist = await fetchHistoricalPriceYahoo(sym, targetDate);
        if (hist) out[sym] = hist;
      } catch (e) {
        console.warn(`[PRICE] ${sym} 1y lookup failed: ${e.message}`);
      }
      await sleep(150);
    }
  }

  await Promise.all(Array.from({ length: workers }, worker));
  return out;
}

function uniqueValues(values) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    if (!value) continue;
    const normalized = typeof value === 'string' ? value.toUpperCase() : value;
    const key = typeof normalized === 'string' ? normalized : JSON.stringify(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

const isKrxTicker = ticker => /\.K[QS]$/i.test(ticker || '');
const isLikelyUsTicker = ticker => /^[A-Z0-9.\-]+$/.test(ticker || '') && !isKrxTicker(ticker);

function isRecentDate(targetDate, windowDays) {
  if (!(targetDate instanceof Date) || Number.isNaN(targetDate.getTime())) return false;
  return Math.abs(Date.now() - targetDate.getTime()) <= windowDays * DAY_MS;
}

function pickDomesticSnapshotForDate(snapshot, targetDate) {
  if (!snapshot) return null;
  const targetMs = targetDate.getTime();
  const tradeTs = Number(snapshot.timestamp);
  if (!Number.isFinite(tradeTs)) return null;
  if (Number.isFinite(snapshot.previousClose)) {
    const prevTs = tradeTs - DAY_MS;
    if (Math.abs(prevTs - targetMs) <= DAY_MS * 2) {
      return { price: snapshot.previousClose, timestamp: prevTs };
    }
  }
  if (Number.isFinite(snapshot.current) && Math.abs(tradeTs - targetMs) <= DAY_MS * 2) {
    return { price: snapshot.current, timestamp: tradeTs };
  }
  return null;
}

function pickOverseasDetailForDate(detail, targetDate) {
  if (!detail) return null;
  const targetMs = targetDate.getTime();
  const ts = Number(detail.timestamp);
  if (!Number.isFinite(ts)) return null;
  if (Number.isFinite(detail.previousClose)) {
    const prevTs = ts - DAY_MS;
    if (Math.abs(prevTs - targetMs) <= DAY_MS * 2) {
      return { price: detail.previousClose, timestamp: prevTs };
    }
  }
  if (Number.isFinite(detail.current) && Math.abs(ts - targetMs) <= DAY_MS * 2) {
    return { price: detail.current, timestamp: ts };
  }
  return null;
}

async function fetchHistoricalPricesBatch(tickers, targetDate, cache) {
  const uniqueTickers = [...new Set((tickers || []).filter(Boolean))];
  if (!uniqueTickers.length) return {};
  const out = {};
  const fallback = [];
  const kisEnabled = hasKisCredentials();
  const kisGuard = createKisGuard('KIS:history');
  let cacheDirty = false;
  const cacheRef = cache || {};

  if (kisEnabled) {
    for (let idx = 0; idx < uniqueTickers.length; idx++) {
      const symbol = uniqueTickers[idx];
      if (kisGuard.shouldAbort()) {
        fallback.push(...uniqueTickers.slice(idx));
        break;
      }
      if (isKrxTicker(symbol)) {
        let resolved = false;
        try {
          const res = await fetchDomesticPriceOnDate(symbol, targetDate, { windowDays: KIS_DOMESTIC_WINDOW_DAYS });
          if (res && Number.isFinite(res.price)) {
            out[symbol] = { price: res.price, timestamp: res.timestamp };
            resolved = true;
          }
        } catch (err) {
          console.warn(`[KIS:KR] ${symbol} ${err.message}`);
          noteStatus(err);
          kisGuard.recordError();
        }
        if (!resolved && isRecentDate(targetDate, KIS_RECENT_FALLBACK_DAYS)) {
          try {
            const snap = await fetchDomesticSnapshot(symbol);
            const approx = pickDomesticSnapshotForDate(snap, targetDate);
            if (approx) {
              out[symbol] = approx;
              resolved = true;
            }
          } catch (err) {
            console.warn(`[KIS:KR:snapshot] ${symbol} ${err.message}`);
            noteStatus(err);
            kisGuard.recordError();
          }
        }
        if (!resolved) fallback.push(symbol);
        continue;
      }

      if (isLikelyUsTicker(symbol)) {
        const cachedExchange = cacheGetKisExchange(cacheRef, symbol);
        const hintExchange = KIS_OVERSEAS_HINTS[symbol];
        const exchanges = uniqueValues([
          cachedExchange,
          hintExchange,
          ...USER_PREFERRED_EXCHANGES,
          ...DEFAULT_OVERSEAS_EXCHANGES
        ]);
        if (!exchanges.length) exchanges.push(...DEFAULT_OVERSEAS_EXCHANGES);
        const symbolCandidates = expandOverseasSymbolCandidates(symbol);
        let resolved = false;
        let lastError;
        for (const exchange of exchanges) {
          if (kisGuard.shouldAbort()) break;
          try {
            const res = await fetchOverseasPriceOnDate(symbol, targetDate, {
              exchange,
              symbolCandidates,
              windowDays: KIS_OVERSEAS_WINDOW_DAYS
            });
            if (res && Number.isFinite(res.price)) {
              out[symbol] = { price: res.price, timestamp: res.timestamp };
              if (exchange && exchange !== cachedExchange) {
                cachePutKisExchange(cacheRef, symbol, exchange);
                cacheDirty = true;
              }
              resolved = true;
              break;
            }
          } catch (err) {
            lastError = err;
            noteStatus(err);
            kisGuard.recordError();
          }
        }
        if (!resolved && isRecentDate(targetDate, KIS_RECENT_FALLBACK_DAYS)) {
          for (const exchange of exchanges) {
            if (kisGuard.shouldAbort()) break;
            try {
              const detail = await fetchOverseasPriceDetail(symbol, exchange, { symbolCandidates });
              const approx = pickOverseasDetailForDate(detail, targetDate);
              if (approx) {
                out[symbol] = approx;
                if (exchange && exchange !== cachedExchange) {
                  cachePutKisExchange(cacheRef, symbol, exchange);
                  cacheDirty = true;
                }
                resolved = true;
                break;
              }
            } catch (err) {
              lastError = err;
              noteStatus(err);
              kisGuard.recordError();
            }
          }
        }
        if (!resolved) {
          if (lastError) console.warn(`[KIS:US] ${symbol} ${lastError.message}`);
          fallback.push(symbol);
        }
        continue;
      }

      fallback.push(symbol);
    }
  } else {
    fallback.push(...uniqueTickers);
  }

  if (cacheDirty) {
    try {
      await saveCache(cacheRef);
    } catch (err) {
      console.warn('[CACHE] Failed to persist KIS metadata:', err.message);
    }
  }

  const remaining = uniqueTickers.filter(sym => !out[sym]);
  const fallbackSymbols = uniqueValues([...fallback, ...remaining]);
  if (fallbackSymbols.length) {
    const yahoo = await fetchHistoricalPricesYahooBatch(fallbackSymbols, targetDate);
    Object.assign(out, yahoo);
  }
  return out;
}

function deriveCurrency(ticker) {
  if (/\.K[QS]$/i.test(ticker || '')) return 'KRW';
  return 'USD';
}

function isValidPrice(value) {
  return Number.isFinite(value) && value > 0;
}

function isValidTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

// Price record for one quote. currentPrice is only a live price from this quote: when there is none
// it stays null. previousClose is kept as its own field and is never copied into currentPrice.
export function priceInfoFromQuote(q, now = new Date()) {
  const live = isValidPrice(Number(q?.regularMarketPrice));
  const previousClose = Number(q?.regularMarketPreviousClose);
  const asOf = live ? now.toISOString() : null;
  return {
    currentPrice: live ? Number(q.regularMarketPrice) : null,
    currentPriceAsOf: asOf,
    previousClose: isValidPrice(previousClose) ? previousClose : null,
    priceAsOf: asOf,
    currency: deriveCurrency(q?.symbol)
  };
}

// The currentPrice and priceAsOf written to recommendations.json. Both are null when no current price
// is known. priceAsOf is always the timestamp of the currentPrice it accompanies, never a stand-in.
export function currentPriceFields(info) {
  const live = isValidPrice(Number(info?.currentPrice));
  return {
    currentPrice: live ? Number(info.currentPrice) : null,
    priceAsOf: live ? (info.currentPriceAsOf || null) : null
  };
}

// Last-good price from the previous committed run (recommendations.json). It is carried only when this run
// found no price for the symbol: no live quote and no dated bar. The previous currentPrice is kept together
// with that run's ORIGINAL priceAsOf, so the time of this run is never written and the value stays visibly
// dated. A previous value without a valid priceAsOf is not carried, so currentPrice stays null. Returns the
// fields to assign onto the price record, or null when nothing is carried.
// A carried price expires after this age, so a long outage cannot keep an old price indefinitely.
const CARRIED_PRICE_MAX_AGE_MS = 14 * 24 * 3600 * 1000;

export function lastGoodPriceFields(info, previous, nowMs = Date.now()) {
  if (isValidPrice(Number(info?.currentPrice))) return null;
  const carriedPrice = Number(previous?.currentPrice);
  if (!isValidPrice(carriedPrice) || !isValidTimestamp(previous?.priceAsOf)) return null;
  const carriedAt = Date.parse(previous.priceAsOf);
  if (!Number.isFinite(carriedAt) || nowMs - carriedAt > CARRIED_PRICE_MAX_AGE_MS) return null;
  return { currentPrice: carriedPrice, currentPriceAsOf: previous.priceAsOf, priceAsOf: previous.priceAsOf };
}

function normalizeSymbolKey(value) {
  return String(value ?? '').trim().toUpperCase();
}

async function attachPrices(data, cache) {
  const tickers = new Set();
  const capEntries = [];
  for (const market of Object.keys(data || {})) {
    for (const bucket of ['safe', 'aggressive']) {
      const entries = data[market]?.[bucket];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (entry?.ticker) tickers.add(entry.ticker);
        if (isUsMegaIndexMarket(market) && entry?.ticker && entry?.name) {
          capEntries.push({ market, name: entry.name, ticker: entry.ticker });
        }
      }
    }
  }
  const list = [...tickers].filter(Boolean);
  if (!list.length) return;

  const now = new Date();
  const previousPrices = await loadPreviousPricesByTicker();
  const cacheRef = cache || {};
  const kisEnabled = hasKisCredentials();
  let cacheDirty = false;
  let quotes = [];
  try {
    quotes = await fetchByTickers(list);
  } catch (e) {
    console.warn('[PRICE] failed to fetch quotes:', e.message || e);
  }
  recordRealMarketCaps(capEntries, quotes);
  const priceMap = {};
  for (const q of quotes) {
    if (!q?.symbol) continue;
    const info = priceInfoFromQuote(q, now);
    if (!isValidPrice(info.currentPrice) && !isValidPrice(info.previousClose)) continue;
    priceMap[q.symbol] = info;
  }

  if (kisEnabled) {
    const kisGuard = createKisGuard('KIS:realtime');
    for (let idx = 0; idx < list.length; idx++) {
      const symbol = list[idx];
      if (kisGuard.shouldAbort()) {
        console.warn(`[KIS:realtime] skipping ${list.length - idx} remaining symbols`);
        break;
      }
      const existing = priceMap[symbol];
      const baseCurrency = existing?.currency || deriveCurrency(symbol);

      const ensureEntry = () => {
        if (!priceMap[symbol]) {
          priceMap[symbol] = { priceAsOf: now.toISOString(), currency: baseCurrency };
        } else if (!priceMap[symbol].currency) {
          priceMap[symbol].currency = baseCurrency;
        }
      };

      if (isKrxTicker(symbol)) {
        const needsCurrent = !(existing && isValidPrice(existing.currentPrice));
        const needsPrevious = !(existing && isValidPrice(existing.previousClose));
        const needsAsOf = !(existing && existing.priceAsOf);
        if (!needsCurrent && !needsPrevious && !needsAsOf) continue;
        let snapshot;
        try {
          snapshot = await fetchDomesticSnapshot(symbol);
        } catch (err) {
          console.warn(`[KIS:KR:quote] ${symbol} ${err.message}`);
          noteStatus(err);
          kisGuard.recordError();
        }

        if (snapshot) {
          const priceAsOf = Number.isFinite(snapshot.timestamp)
            ? new Date(snapshot.timestamp).toISOString()
            : now.toISOString();
          ensureEntry();
          priceMap[symbol].priceAsOf = priceAsOf;
          priceMap[symbol].currency = 'KRW';
          if (isValidPrice(Number(snapshot.current))) {
            priceMap[symbol].currentPrice = Number(snapshot.current);
            priceMap[symbol].currentPriceAsOf = priceAsOf;
          }
          if (isValidPrice(Number(snapshot.previousClose))) {
            priceMap[symbol].previousClose = Number(snapshot.previousClose);
          }
        }

        const entry = priceMap[symbol];
        const stillNeedsCurrent = !(entry && isValidPrice(entry.currentPrice));
        const stillNeedsAsOf = !(entry && entry.priceAsOf);
        if (stillNeedsCurrent || stillNeedsAsOf) {
          try {
            const latest = await fetchDomesticPriceOnDate(symbol, now, { windowDays: KIS_DOMESTIC_WINDOW_DAYS });
            if (latest && isValidPrice(Number(latest.price))) {
              ensureEntry();
              const asOf = Number.isFinite(latest.timestamp)
                ? new Date(latest.timestamp).toISOString()
                : (priceMap[symbol].priceAsOf || now.toISOString());
              priceMap[symbol].priceAsOf = asOf;
              priceMap[symbol].currency = 'KRW';
              if (!isValidPrice(priceMap[symbol].currentPrice)) {
                priceMap[symbol].currentPrice = Number(latest.price);
                priceMap[symbol].currentPriceAsOf = asOf;
              }
            }
          } catch (err) {
            console.warn(`[KIS:KR:recent] ${symbol} ${err.message}`);
            noteStatus(err);
            kisGuard.recordError();
          }
        }
        continue;
      }

      if (!isLikelyUsTicker(symbol)) continue;
      const needsCurrent = !(existing && isValidPrice(existing.currentPrice));
      const needsPrevious = !(existing && isValidPrice(existing.previousClose));
      const needsAsOf = !(existing && existing.priceAsOf);
      if (!needsCurrent && !needsPrevious && !needsAsOf) continue;

      const cachedExchange = cacheGetKisExchange(cacheRef, symbol);
      const hintExchange = KIS_OVERSEAS_HINTS[symbol];
      const exchanges = uniqueValues([
        cachedExchange,
        hintExchange,
        ...USER_PREFERRED_EXCHANGES,
        ...DEFAULT_OVERSEAS_EXCHANGES
      ]);
      if (!exchanges.length) exchanges.push(...DEFAULT_OVERSEAS_EXCHANGES);
      const symbolCandidates = expandOverseasSymbolCandidates(symbol);
      let resolved = false;

      for (const exchange of exchanges) {
        if (kisGuard.shouldAbort()) break;
        let detail;
        try {
          detail = await fetchOverseasPriceDetail(symbol, exchange, { symbolCandidates });
        } catch (err) {
          console.warn(`[KIS:US:detail] ${symbol}/${exchange} ${err.message}`);
          noteStatus(err);
          kisGuard.recordError();
        }

        if (detail) {
          const priceAsOf = Number.isFinite(detail.timestamp)
            ? new Date(detail.timestamp).toISOString()
            : now.toISOString();
          ensureEntry();
          priceMap[symbol].priceAsOf = priceAsOf;
          if (!priceMap[symbol].currency) {
            priceMap[symbol].currency = baseCurrency;
          }
          if (isValidPrice(Number(detail.current))) {
            priceMap[symbol].currentPrice = Number(detail.current);
            priceMap[symbol].currentPriceAsOf = priceAsOf;
          }
          if (isValidPrice(Number(detail.previousClose))) {
            priceMap[symbol].previousClose = Number(detail.previousClose);
          }
        }

        const entry = priceMap[symbol];
        const needsDaily = !entry || !isValidPrice(entry.currentPrice) || !entry.priceAsOf;
        if (needsDaily) {
          try {
            const latest = await fetchOverseasPriceOnDate(symbol, now, { exchange, symbolCandidates, windowDays: KIS_OVERSEAS_WINDOW_DAYS });
            if (latest && isValidPrice(Number(latest.price))) {
              ensureEntry();
              const asOf = Number.isFinite(latest.timestamp)
                ? new Date(latest.timestamp).toISOString()
                : (priceMap[symbol].priceAsOf || now.toISOString());
              priceMap[symbol].priceAsOf = asOf;
              if (!isValidPrice(priceMap[symbol].currentPrice)) {
                priceMap[symbol].currentPrice = Number(latest.price);
                priceMap[symbol].currentPriceAsOf = asOf;
              }
            }
          } catch (err) {
            console.warn(`[KIS:US:recent] ${symbol}/${exchange} ${err.message}`);
            noteStatus(err);
            kisGuard.recordError();
          }
        }

        const updated = priceMap[symbol];
        const satisfiedCurrent = !needsCurrent || isValidPrice(updated?.currentPrice);
        const satisfiedPrevious = !needsPrevious || isValidPrice(updated?.previousClose);
        const satisfiedAsOf = !needsAsOf || Boolean(updated?.priceAsOf);
        if (satisfiedCurrent && satisfiedPrevious && satisfiedAsOf) {
          if (exchange && exchange !== cachedExchange) {
            cachePutKisExchange(cacheRef, symbol, exchange);
            cacheDirty = true;
          }
          resolved = true;
          break;
        }
      }

      if (!resolved) {
        // leave unresolved symbols untouched so other fallbacks can try later
      }
    }
  }

  const targetDate = new Date(now.getTime() - PRICE_LOOKBACK_DAYS * DAY_MS);
  const historical = await fetchHistoricalPricesBatch(list, targetDate, cache);
  for (const [symbol, info] of Object.entries(historical)) {
    if (!info) continue;
    if (!priceMap[symbol]) {
      priceMap[symbol] = { priceAsOf: now.toISOString(), currency: deriveCurrency(symbol) };
    }
    if (isValidPrice(Number(info.price))) priceMap[symbol].price1yAgo = Number(info.price);
    if (Number.isFinite(info.timestamp)) priceMap[symbol].price1yDate = new Date(info.timestamp).toISOString();
  }

  const missingCurrent = list.filter(symbol => !isValidPrice(priceMap[symbol]?.currentPrice));
  if (missingCurrent.length) {
    const recent = await fetchHistoricalPricesBatch(missingCurrent, now, cache);
    for (const [symbol, info] of Object.entries(recent)) {
      if (!info || !isValidPrice(Number(info.price))) continue;
      if (!priceMap[symbol]) {
        priceMap[symbol] = { currency: deriveCurrency(symbol) };
      }
      const asOf = Number.isFinite(info.timestamp)
        ? new Date(info.timestamp).toISOString()
        : now.toISOString();
      priceMap[symbol].currentPrice = Number(info.price);
      priceMap[symbol].currentPriceAsOf = asOf;
      priceMap[symbol].priceAsOf = asOf;
      if (!priceMap[symbol].currency) priceMap[symbol].currency = deriveCurrency(symbol);
    }
  }

  for (const symbol of list) {
    const previous = previousPrices[symbol];
    if (!previous) continue;
    if (!priceMap[symbol]) {
      priceMap[symbol] = { currency: previous.priceCurrency || deriveCurrency(symbol) };
    }
    // Last-good price: used only when this run found no price for the symbol, and it keeps the previous
    // run's own priceAsOf. See lastGoodPriceFields.
    const carried = lastGoodPriceFields(priceMap[symbol], previous);
    if (carried) Object.assign(priceMap[symbol], carried);
    if (!isValidPrice(priceMap[symbol].price1yAgo) && isValidPrice(previous.price1yAgo)) {
      priceMap[symbol].price1yAgo = Number(previous.price1yAgo);
    }
    if (!priceMap[symbol].price1yDate && previous.price1yDate) {
      priceMap[symbol].price1yDate = previous.price1yDate;
    }
    if (!priceMap[symbol].currency && previous.priceCurrency) {
      priceMap[symbol].currency = previous.priceCurrency;
    }
  }

  for (const market of Object.keys(data || {})) {
    for (const bucket of ['safe', 'aggressive']) {
      const entries = data[market]?.[bucket];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const symbol = entry?.ticker;
        const info = symbol ? priceMap[symbol] : null;
        const current = currentPriceFields(info);
        entry.currentPrice = current.currentPrice;
        entry.priceAsOf = current.priceAsOf;
        if (!info) continue;
        if (isValidPrice(info.price1yAgo)) entry.price1yAgo = info.price1yAgo;
        if (info.price1yDate) entry.price1yDate = info.price1yDate;
        if (info.currency) entry.priceCurrency = info.currency;
      }
    }
  }

  if (cacheDirty) {
    try {
      await saveCache(cacheRef);
    } catch (err) {
      console.warn('[CACHE] Failed to persist KIS metadata:', err.message);
    }
  }
}

async function loadPreviousPricesByTicker() {
  const out = {};
  let previous = null;
  try {
    previous = JSON.parse(await fs.readFile(OUT_FILE, 'utf8'));
  } catch {
    return out;
  }
  for (const [market, buckets] of Object.entries(previous || {})) {
    if (market === 'lastUpdated' || !buckets || typeof buckets !== 'object') continue;
    for (const bucket of ['safe', 'aggressive']) {
      const entries = buckets[bucket];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry?.ticker) continue;
        out[entry.ticker] = {
          currentPrice: entry.currentPrice,
          price1yAgo: entry.price1yAgo,
          price1yDate: entry.price1yDate,
          priceAsOf: entry.priceAsOf,
          priceCurrency: entry.priceCurrency
        };
      }
    }
  }
  return out;
}

async function isFreshFile(p) {
  try {
    const s = await fs.stat(p);
    return (Date.now() - s.mtimeMs) < MAX_AGE_MS;
  } catch {
    return false;
  }
}

function seededRandom(seed) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => (
    h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909),
    (h >>> 0) / 2 ** 32
  );
}

function pickDeterministic(arr, k, seed) {
  const rnd = seededRandom(seed), a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, k);
}


function normalizeMetricKey(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/\./g, '-')
    .replace(/\s*\(\s*B\s*\)/g, '-B')
    .replace(/\s*\(\s*A\s*\)/g, '-A');
}

function getMarketMetricsBucket(market) {
  return poolsMetricsRaw?.markets?.[market] || poolsMetricsRaw?.[market] || null;
}

function metricNamesForMarket(market) {
  const bucket = getMarketMetricsBucket(market);
  if (!bucket || typeof bucket !== 'object') return [];
  return Object.keys(bucket).filter(Boolean);
}

function topMetricNamesForMarket(market, limit = 40) {
  return metricNamesForMarket(market)
    .map((name) => ({
      name,
      score: metricScoreForSelection(market, name, 'safe')
    }))
    .filter(x => x.name && Number.isFinite(x.score))
    .sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
    .slice(0, Math.max(1, limit))
    .map(x => x.name);
}

function getMetricsForEntry(market, nameOrTicker) {
  const bucket = getMarketMetricsBucket(market);
  if (!bucket || !nameOrTicker) return null;

  if (bucket[nameOrTicker]) return bucket[nameOrTicker];

  const lookupKeys = new Set();
  lookupKeys.add(normalizeMetricKey(nameOrTicker));
  const canon = canonSymbol(String(nameOrTicker));
  if (canon) {
    lookupKeys.add(normalizeMetricKey(canon));
    const display = INDEX_NAME[canon];
    if (display) lookupKeys.add(normalizeMetricKey(display));
  }

  for (const [k, v] of Object.entries(bucket)) {
    if (lookupKeys.has(normalizeMetricKey(k))) return v;
  }
  return null;
}
function metricScoreFor(market, name) {
  const metrics = getMetricsForEntry(market, name);
  if (typeof metrics?.score === 'number') return metrics.score;
  if (typeof metrics?.score?.total === 'number') return metrics.score.total;
  if (typeof metrics?.score?.safe === 'number') return metrics.score.safe * 100;
  return null;
}

function isUsMegaIndexMarket(market) {
  const m = String(market || '').toUpperCase();
  return m === 'S&P 500' || m === 'NASDAQ 100';
}

// Real market cap only: the positive marketCap recorded on a metrics entry, otherwise null. There is no
// built-in or guessed cap table. When no real cap exists the market-cap term is absent.
export function realMarketCap(metrics) {
  const direct = Number(metrics?.marketCap);
  return Number.isFinite(direct) && direct > 0 ? direct : null;
}

// Real market cap for a market entry, or null when none is recorded.
export function marketCapForName(market, name) {
  return realMarketCap(getMetricsForEntry(market, name));
}

// Records each quote's real marketCap on the metrics entry that realMarketCap reads. entries are
// { market, name, ticker }. Only a positive finite cap is recorded: quote providers report a missing cap as 0
// (see normalizeQuote in src/data/quotes.js), so 0 is never written, and a real value is never replaced by a
// missing one. Caps are recorded only for USD listings, because the cap scale in the scores is USD and no FX
// conversion is made here. Returns how many metrics entries were updated.
export function recordRealMarketCaps(entries, quotes, lookupMetrics = getMetricsForEntry) {
  const capBySymbol = new Map();
  for (const q of quotes || []) {
    const symbol = normalizeSymbolKey(q?.symbol);
    const cap = Number(q?.marketCap);
    if (symbol && Number.isFinite(cap) && cap > 0 && deriveCurrency(symbol) === 'USD') {
      capBySymbol.set(capKey(symbol), cap);
    }
  }
  let recorded = 0;
  for (const entry of entries || []) {
    const cap = capBySymbol.get(capKey(entry?.ticker));
    if (cap === undefined || !entry?.market || !entry?.name) continue;
    const metrics = lookupMetrics(entry.market, entry.name) || lookupMetrics(entry.market, entry.ticker);
    if (!metrics || typeof metrics !== 'object') continue;
    metrics.marketCap = cap;
    recorded++;
  }
  return recorded;
}

// Symbol key used to match a quote to an entry. Yahoo writes a share class as BRK-B and the index data may
// write BRK.B, so the dot is read as a dash on both sides.
function capKey(value) {
  return normalizeSymbolKey(value).replace('.', '-');
}

// Ticker for a metrics key without a search: the static name map (TICKER_MAP plus index names), or a key that
// is itself a US ticker. Only US keys reach this (see loadRealMarketCapsBeforeSelection).
function tickerForMetricName(name) {
  const key = String(name || '').trim();
  const normalized = normalizeKey(key);
  const mapped = Object.hasOwn(STATIC_MAP, normalized) ? STATIC_MAP[normalized] : '';
  if (mapped) return capKey(mapped);
  return /^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(key) ? capKey(key) : '';
}

// The selection rules read marketCap before attachPrices runs, so the real caps for the metrics keys of the US
// mega-index markets are looked up first. Only Yahoo is asked, because it is the keyless provider that returns
// marketCap. KOSPI and KOSDAQ caps are in KRW and are never recorded, so those markets are not looked up.
// Keys without a known US ticker keep no cap, and the cap terms stay absent for them.
const CAP_LOOKUP_CHUNK = 100;
async function loadRealMarketCapsBeforeSelection(markets) {
  const entries = [];
  for (const market of markets) {
    if (!isUsMegaIndexMarket(market)) continue;
    for (const name of metricNamesForMarket(market)) {
      const ticker = tickerForMetricName(name);
      if (ticker) entries.push({ market, name, ticker });
    }
  }
  const tickers = [...new Set(entries.map(e => e.ticker))];
  const quotes = [];
  for (let i = 0; i < tickers.length; i += CAP_LOOKUP_CHUNK) {
    try {
      quotes.push(...await fetchByTickers(tickers.slice(i, i + CAP_LOOKUP_CHUNK), { prefer: ['yahoo'] }));
    } catch (e) {
      console.warn('[MARKET_CAP] lookup failed:', e?.message || e);
    }
  }
  const recordedYahoo = recordRealMarketCaps(entries, quotes);
  // Keys that Yahoo gave no cap for are looked up in Finnhub (cache first, then the request budget).
  let recordedFinnhub = 0;
  try {
    recordedFinnhub = await recordFinnhubMarketCaps(entries);
  } catch (e) {
    console.warn('[MARKET_CAP] Finnhub lookup failed:', e?.message || e);
  }
  const recorded = recordedYahoo + recordedFinnhub;
  console.log(`[MARKET_CAP] real market caps recorded for ${recorded} of ${entries.length} metric entries (Yahoo ${recordedYahoo}, Finnhub ${recordedFinnhub})`);
  return recorded;
}

// === Market-cap fallback: Finnhub company profile ==========================
// Finnhub's profile2 endpoint reports marketCapitalization in millions of the listing currency. It is used only for
// US mega-index keys that Yahoo gave no cap for. A failed, missing, zero, non-finite or non-USD answer leaves the cap
// unset and is not cached. No value is ever invented.
export const FINNHUB_PROFILE_URL = 'https://finnhub.io/api/v1/stock/profile2';
export const MARKET_CAP_CACHE_FILE = path.resolve(process.cwd(), 'data', 'cache', 'market-caps.json');
export const MARKET_CAP_TTL_MS = 7 * DAY_MS;
export const MARKET_CAP_PACE_MS = 1100;
export const MARKET_CAP_TIMEOUT_MS = 10_000;
const MARKET_CAP_DEFAULT_MAX_REQUESTS = 300;

// Requests allowed per run, from MARKET_CAP_MAX_REQUESTS. A missing or invalid value gives the default of 300.
export function marketCapRequestBudget(env = process.env) {
  const raw = env?.MARKET_CAP_MAX_REQUESTS;
  if (raw === undefined || String(raw).trim() === '') return MARKET_CAP_DEFAULT_MAX_REQUESTS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : MARKET_CAP_DEFAULT_MAX_REQUESTS;
}

// A plain US listing symbol such as AAPL, BRK-B or BRK.B. A symbol with an exchange suffix (.KS, .HK, ...) is not.
function isPlainUsSymbol(symbol) {
  return /^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(normalizeSymbolKey(symbol));
}

// Market cap in dollars from a profile2 response, or null. The value is converted only when the currency is USD, or
// when no currency is given and the symbol is a plain US listing.
export function marketCapDollarsFromProfile(profile, symbol) {
  const millions = Number(profile?.marketCapitalization);
  if (!Number.isFinite(millions) || millions <= 0) return null;
  const currency = profile?.currency == null ? '' : normalizeSymbolKey(profile.currency);
  if (currency === '') {
    if (!isPlainUsSymbol(symbol)) return null;
  } else if (currency !== 'USD') {
    return null;
  }
  return millions * 1e6;
}

// The key comes from options.apiKey when given, otherwise from FINNHUB_API_KEY. Returns '' when there is none.
function resolveFinnhubKey(options = {}) {
  const key = options.apiKey !== undefined ? options.apiKey : process.env.FINNHUB_API_KEY;
  return typeof key === 'string' ? key.trim() : '';
}

async function discardResponseBody(res) {
  try { await res?.body?.cancel?.(); } catch {}
}

// One profile2 request. The key is sent only in the X-Finnhub-Token header. Returns { cap, rateLimited }, where cap
// is dollars or null, and rateLimited is true for a 429.
async function requestFinnhubProfile(symbol, { apiKey, fetch: doFetch }) {
  let res;
  try {
    res = await doFetch(`${FINNHUB_PROFILE_URL}?symbol=${encodeURIComponent(symbol)}`, {
      headers: { 'X-Finnhub-Token': apiKey },
      signal: AbortSignal.timeout(MARKET_CAP_TIMEOUT_MS)
    });
  } catch {
    return { cap: null, rateLimited: false }; // network error or timeout
  }
  if (!res?.ok) {
    await discardResponseBody(res);
    return { cap: null, rateLimited: res?.status === 429 };
  }
  let profile;
  try {
    profile = await res.json();
  } catch {
    return { cap: null, rateLimited: false };
  }
  return { cap: marketCapDollarsFromProfile(profile, symbol), rateLimited: false };
}

// Market cap in dollars for one US symbol from Finnhub, or null. Returns null without any request when no key is set,
// and for every failure: non-OK status (429 included), network error, timeout, missing or non-positive value, and a
// non-USD currency. options.apiKey defaults to FINNHUB_API_KEY, options.fetch defaults to the global fetch.
export async function fetchFinnhubMarketCap(symbol, options = {}) {
  const sym = normalizeSymbolKey(symbol);
  const apiKey = resolveFinnhubKey(options);
  if (!sym || !apiKey) return null;
  const { cap } = await requestFinnhubProfile(sym, { apiKey, fetch: options.fetch ?? globalThis.fetch });
  return cap;
}

// Cache file: { version: 1, entries: { SYMBOL: { marketCap, fetchedAt } } }. A missing, unreadable or other-version
// file starts empty.
export async function readMarketCapCache(file = MARKET_CAP_CACHE_FILE) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
      return { version: 1, entries: { ...parsed.entries } };
    }
  } catch {}
  return { version: 1, entries: {} };
}

// The cached cap of an entry, or null when it is missing, not a positive number, or not younger than the TTL.
function freshCachedCap(entry, nowMs) {
  const cap = Number(entry?.marketCap);
  const fetchedMs = Date.parse(entry?.fetchedAt);
  if (!(Number.isFinite(cap) && cap > 0) || !Number.isFinite(fetchedMs)) return null;
  const age = nowMs - fetchedMs;
  return age >= 0 && age < MARKET_CAP_TTL_MS ? cap : null;
}

// Market caps for the given symbols, as a Map of SYMBOL to dollars. A fresh cache entry is used without a request.
// Other symbols are fetched from Finnhub, at most one request per MARKET_CAP_PACE_MS and at most maxRequests per run.
// Only successful values are cached. The run stops early on a 429 and logs how many symbols were skipped.
// Options: apiKey, fetch, cachePath, now, sleep, maxRequests (default from MARKET_CAP_MAX_REQUESTS), log.
export async function lookupFinnhubMarketCaps(symbols, options = {}) {
  const log = options.log ?? ((msg) => console.log(msg));
  const cachePath = options.cachePath ?? MARKET_CAP_CACHE_FILE;
  const now = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? sleep;
  const doFetch = options.fetch ?? globalThis.fetch;
  const maxRequests = Number.isFinite(options.maxRequests)
    ? Math.max(0, Math.floor(options.maxRequests))
    : marketCapRequestBudget();
  const apiKey = resolveFinnhubKey(options);

  const wanted = [...new Set((symbols || []).map(normalizeSymbolKey).filter(Boolean))];
  const cache = await readMarketCapCache(cachePath);
  const caps = new Map();
  const toFetch = [];
  const nowMs = now();
  for (const sym of wanted) {
    const entry = Object.hasOwn(cache.entries, sym) ? cache.entries[sym] : undefined;
    const cached = freshCachedCap(entry, nowMs);
    if (cached !== null) caps.set(sym, cached);
    else toFetch.push(sym);
  }
  if (!toFetch.length) return caps;
  if (!apiKey) {
    log('[market-caps] FINNHUB_API_KEY not set; skipping cap lookup');
    return caps;
  }

  let requests = 0;
  let fetchedNew = 0;
  let dirty = false;
  let stop = null; // { reason, from }: the index of the first symbol that was not looked up
  let lastStart = null;
  for (let i = 0; i < toFetch.length; i++) {
    if (requests >= maxRequests) {
      stop = { reason: 'budget', from: i };
      break;
    }
    if (lastStart !== null) {
      const wait = lastStart + MARKET_CAP_PACE_MS - now();
      if (wait > 0) await sleepFn(wait);
    }
    lastStart = now();
    requests++;
    const sym = toFetch[i];
    const { cap, rateLimited } = await requestFinnhubProfile(sym, { apiKey, fetch: doFetch });
    if (cap !== null) {
      caps.set(sym, cap);
      cache.entries[sym] = { marketCap: cap, fetchedAt: new Date(now()).toISOString() };
      fetchedNew++;
      dirty = true;
    } else {
      log(`[market-caps] ${sym}: no usable market cap from Finnhub`);
    }
    if (rateLimited) {
      stop = { reason: 'rate-limit', from: i + 1 };
      break;
    }
  }

  if (stop) {
    const skipped = toFetch.length - stop.from;
    if (stop.reason === 'budget') log(`[market-caps] request budget of ${maxRequests} reached; skipped ${skipped} symbol(s)`);
    else log(`[market-caps] Finnhub rate limit (429); stopped early and skipped ${skipped} symbol(s)`);
  }
  log(`[market-caps] ${requests} request(s), ${fetchedNew} new value(s)`);

  if (dirty) {
    try {
      await fs.mkdir(path.dirname(cachePath), { recursive: true });
      await writeAtomically(cachePath, JSON.stringify({ version: 1, entries: cache.entries }, null, 2));
    } catch (e) {
      log(`[market-caps] could not write cache: ${e?.message || e}`);
    }
  }
  return caps;
}

// Records Finnhub caps on the US mega-index entries that still have no recorded cap after the Yahoo quotes. Only
// entries with a metrics object are looked up. The value goes through recordRealMarketCaps, which accepts only a
// positive finite USD cap. Returns how many metrics entries were updated.
export async function recordFinnhubMarketCaps(entries, options = {}) {
  const lookupMetrics = options.lookupMetrics ?? getMetricsForEntry;
  const missing = [];
  for (const entry of entries || []) {
    if (!entry?.market || !entry?.name || !entry?.ticker) continue;
    // Only US mega-index keys are looked up in Finnhub. KRX listings are never sent.
    if (!isUsMegaIndexMarket(entry.market) || !isPlainUsSymbol(entry.ticker)) continue;
    const metrics = lookupMetrics(entry.market, entry.name) || lookupMetrics(entry.market, entry.ticker);
    if (!metrics || typeof metrics !== 'object' || realMarketCap(metrics) !== null) continue;
    missing.push(entry);
  }
  const symbols = [...new Set(missing.map(e => e.ticker))];
  if (!symbols.length) return 0;
  const caps = await lookupFinnhubMarketCaps(symbols, options);
  const quotes = [...caps].map(([symbol, marketCap]) => ({ symbol, marketCap }));
  return recordRealMarketCaps(missing, quotes, lookupMetrics);
}

function isLargeCapSafeCandidate(market, name) {
  const cap = marketCapForName(market, name);
  return isUsMegaIndexMarket(market) && cap !== null && cap >= US_LARGE_CAP_SAFE_THRESHOLD;
}

function isTooLargeForAggressive(market, name) {
  const cap = marketCapForName(market, name);
  return isUsMegaIndexMarket(market) && cap !== null && cap >= US_AGGRESSIVE_LARGE_CAP_CUTOFF;
}

function largeMetricNamesForMarket(market) {
  if (!isUsMegaIndexMarket(market)) return [];
  const preferred = market === 'NASDAQ 100'
    ? ['Microsoft', 'Apple Inc.', 'Amazon', 'NVIDIA Corporation', 'Meta Platforms, Inc.']
    : ['Apple Inc.', 'Microsoft', 'Amazon', 'NVIDIA Corporation', 'Meta Platforms, Inc.', 'Berkshire Hathaway (B)'];
  const metricLarge = metricNamesForMarket(market).filter(name => isLargeCapSafeCandidate(market, name));
  return [...preferred, ...metricLarge];
}

// Orders items by score, highest first. Items with no score (null) sort last, in their original order.
function byScoreDescLast(a, b) {
  const aKnown = Number.isFinite(a.score);
  const bKnown = Number.isFinite(b.score);
  if (aKnown !== bKnown) return aKnown ? -1 : 1;
  if (aKnown && a.score !== b.score) return b.score - a.score;
  return a.idx - b.idx;
}

// Selection score for ranking. null means unknown: the entry has no metrics, or no score to start from.
// It is never replaced by a default base of 50.
export function metricScoreForSelection(market, name, bucket = 'safe') {
  const metrics = getMetricsForEntry(market, name);
  if (!metrics) return null;

  const scoreFromMetrics = metricScoreFor(market, name);
  const baseScore = Number.isFinite(scoreFromMetrics) ? scoreFromMetrics : deriveRawMetricsScore(metrics);
  if (!Number.isFinite(baseScore)) return null;

  // Global signals that make ranking more dynamic than a single static score.
  const naverPopularity = clamp(Number(metrics.naverPopularity) || 0, 0, 1);
  const naverAsvi = clamp(Number(metrics.naverAsvi) || 0, 0, 1);
  const naverSpike = clamp(Number(metrics.naverSpike) || 0, 0, 1);
  const unified = clamp((Number(metrics.unifiedScoreData?.score) || 0) / 100, 0, 1);
  const adv = normalizeADV(metrics.adv20);
  // The market-cap term is absent (0) when no real cap is recorded. A guessed cap is never used.
  const realCap = realMarketCap(metrics);
  const marketCapScore = realCap !== null ? normalizeMarketCap(realCap) : 0;
  const sentiment = normalizeSentiment(metrics.sentiment, metrics.posHits, metrics.negHits);
  const ret20 = normalizeFinancialMetric(metrics.ret20, { min: -10, max: 15 });

  // For S&P 500 / NASDAQ 100, intentionally weight popularity + attention more.
  if (isUsMegaIndexMarket(market)) {
    const popularityComposite = (
      naverPopularity * 0.45 +
      naverAsvi * 0.20 +
      naverSpike * 0.15 +
      sentiment * 0.10 +
      adv * 0.10
    );
    const momentumComposite = (ret20 * 0.60 + unified * 0.40);
    const safeStabilityBias = bucket === 'safe' ? marketCapScore * 24 : 0;
    const largeCapAggressivePenalty = bucket === 'aggressive' ? marketCapScore * 18 : 0;
    const bucketBias = bucket === 'aggressive' ? (momentumComposite * 10) : 0;
    return baseScore * 0.50 + popularityComposite * 30 + momentumComposite * 15 + safeStabilityBias + bucketBias - largeCapAggressivePenalty;
  }

  // Other markets keep a conservative blend.
  const qualityBlend = (unified * 0.40 + sentiment * 0.20 + adv * 0.15 + ret20 * 0.10 + marketCapScore * 0.15);
  const safeStabilityBias = bucket === 'safe' ? marketCapScore * 10 : 0;
  return baseScore * 0.75 + qualityBlend * 25 + safeStabilityBias;
}


function deriveRawMetricsScore(metrics) {
  if (!metrics) return null;
  if (typeof metrics.score === 'number') return metrics.score;
  if (typeof metrics.score?.total === 'number') return metrics.score.total;
  if (typeof metrics.score?.safe === 'number') return metrics.score.safe * 100;
  return null;
}

function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num));
}


function normalizeFinancialMetric(value, { min, max }) {
  if (!Number.isFinite(value)) return 0.5;
  const clamped = clamp(value, min, max);
  return (clamped - min) / (max - min);
}

function normalizeVolatility(vol) {
  if (!Number.isFinite(vol)) return 0.5;
  return clamp(1 - (vol / 0.15), 0, 1);
}

function normalizeADV(adv) {
  if (!Number.isFinite(adv) || adv <= 0) return 0.3;
  const logAdv = Math.log10(adv);
  return clamp((logAdv - 4) / 3, 0, 1);
}

function normalizeMarketCap(marketCap) {
  if (!Number.isFinite(marketCap) || marketCap <= 0) return 0.2;
  const logCap = Math.log10(marketCap);
  return clamp((logCap - 9) / 4, 0, 1);
}

function normalizeNewsCount(rawCount, weightedCount) {
  const count = Number.isFinite(weightedCount) ? weightedCount : rawCount;
  if (!Number.isFinite(count) || count === 0) return 0.2;

  if (count < 5) return 0.3;
  if (count <= 20) return clamp(count / 25, 0.5, 1.0);
  if (count <= 50) return 0.9;
  return clamp(100 / count, 0.5, 0.9);
}

function normalizeSentiment(sentiment, posHits, negHits) {
  let sentimentScore = 0.5;

  if (Number.isFinite(sentiment)) {
    sentimentScore = clamp((sentiment + 1) / 2, 0, 1);
  } else if (Number.isFinite(posHits) && Number.isFinite(negHits)) {
    const total = posHits + negHits;
    if (total > 0) {
      sentimentScore = posHits / total;
    }
  }

  return sentimentScore;
}

function hasMetricValues(metrics) {
  return Boolean(metrics) && typeof metrics === 'object' && Object.keys(metrics).length > 0;
}

// The price figures that the score reads from daily bars.
const CANDLE_FIELDS = ['ret5', 'ret20', 'vol20', 'turnover', 'adv20'];

// Time the fresh bar requests of one run may take in all, so that a slow or throttled provider
// cannot push the recommendation step past its 420 s limit in the publish job. The picks left
// when it is used up count as unknown.
export const FRESH_BARS_BUDGET_MS = Number(process.env.FRESH_BARS_BUDGET_MS || 150_000);
const freshBarsSpent = { ms: 0 };

/**
 * Price figures of one pick from daily bars fetched now, as { ret5, ret20, vol20, turnover, adv20 }.
 * A field is null when it cannot be computed, and every field is null when no provider answers,
 * when the bars are not current (measureSeries: a suspended or delisted stock), or when the run's
 * time budget for these requests is used up.
 *
 * The pool metrics file is not used for these: its bars can be days old, and it fills a missing
 * return from the previous run, the sector median or zero. A pick's published score and returns
 * must come from measured prices, or count as unknown.
 * candles, now, budgetMs and spent are for tests. By default the candle reader fetches the bars,
 * and the time is counted against the run's budget.
 */
export async function measuredPriceMetrics(ticker, { candles = getCandles, now = () => Date.now(), budgetMs = FRESH_BARS_BUDGET_MS, spent = freshBarsSpent } = {}) {
  const unknown = Object.fromEntries(CANDLE_FIELDS.map(field => [field, null]));
  if (!ticker) return unknown;
  if (spent.ms >= budgetMs) {
    console.warn(`[RETURNS] ${ticker}: not fetched, the ${Math.round(budgetMs / 1000)} s budget for daily bars is used up`);
    return unknown;
  }
  const started = Date.now();
  try {
    const series = await candles(ticker, { fresh: true });
    if (!series) {
      console.warn(`[RETURNS] ${ticker}: no provider returned daily bars`);
      return unknown;
    }
    const measured = measureSeries(series, { now: now() });
    if (measured.unknownReason) console.warn(`[RETURNS] ${ticker}: figures unknown (${measured.unknownReason})`);
    return Object.fromEntries(CANDLE_FIELDS.map(field => [field, Number.isFinite(measured[field]) ? measured[field] : null]));
  } catch (err) {
    console.warn(`[RETURNS] ${ticker}: no fresh daily bars (${err?.message || err})`);
    return unknown;
  } finally {
    spent.ms += Date.now() - started;
  }
}

/** True when at least one price figure was measured. Without one there is no score. */
export function hasMeasuredPrices(measured) {
  return CANDLE_FIELDS.some(field => Number.isFinite(measured?.[field]));
}

// A return in % rounded to two decimals for the output file, or null.
function roundedReturn(value) {
  const clean = sanitizeReturn(value);
  return clean === null ? null : Math.round(clean * 100) / 100;
}

// 매력점수 is shown on the SCORE_MIN to SCORE_MAX scale (80-100). The formulas below reach 82 to 99.
// Attractiveness score (80-100) computed from real metrics. Missing metrics give null (unknown): there is
// no random or default number, and the score does not depend on the name. Callers rank a null score
// last and never treat it as zero. seedKey only labels the DEBUG_SCORING output.
export function recalculateAttractivenessScoreByRegion(market = '', ticker = '', metrics = {}, seedKey = '') {
  if (!hasMetricValues(metrics)) return null;

  const isKoreanMarket = /^(KOSPI|KOSDAQ)$/i.test(market);
  if (isKoreanMarket) return calculateKoreanStockScore(metrics, seedKey);
  return calculateUSStockScore(metrics, seedKey);
}

function calculateKoreanStockScore(metrics, seedKey = '') {
  const ret5Score = normalizeFinancialMetric(sanitizeReturn(metrics.ret5), { min: -20, max: 30 });
  const ret20Score = normalizeFinancialMetric(sanitizeReturn(metrics.ret20), { min: -10, max: 15 });
  const vol20Score = normalizeVolatility(metrics.vol20);
  const turnoverScore = normalizeFinancialMetric(metrics.turnover, { min: 0.3, max: 1.5 });
  const adv20Score = normalizeADV(metrics.adv20);

  const financialComposite = clamp(
    (ret5Score * 0.30 + ret20Score * 0.30 + vol20Score * 0.15 +
     turnoverScore * 0.15 + adv20Score * 0.10) / 1.0,
    0,
    1
  );

  const naverPopScore = clamp(metrics.naverPopularity || 0, 0, 1);
  const naverAsviScore = clamp(metrics.naverAsvi || 0, 0, 1);
  const naverSpikeBonus = (metrics.naverSpike > 0.5 ? 0.2 : 0) +
                          (metrics.naverPersist ? 0.15 : 0);
  const naverCountScore = normalizeNewsCount(metrics.naverCount, null);
  const naverDataQualityBonus = metrics.naverDataQuality?.confidence
    ? clamp(metrics.naverDataQuality.confidence * 0.25, 0, 0.25)
    : 0;

  const naverComposite = clamp(
    (naverPopScore * 0.40 + naverAsviScore * 0.30 + naverCountScore * 0.15 +
     naverSpikeBonus * 0.10 + naverDataQualityBonus * 0.05) / 1.0,
    0,
    1
  );

  const newsCountScore = normalizeNewsCount(metrics.rawNewsCount, metrics.newsCount);
  const newsScoreValue = Number.isFinite(metrics.newsScore)
    ? clamp(metrics.newsScore, 0, 1)
    : 0;
  const sentimentScore = normalizeSentiment(metrics.sentiment, metrics.posHits, metrics.negHits);

  const newsComposite = clamp(
    (newsCountScore * 0.40 + newsScoreValue * 0.40 + sentimentScore * 0.20) / 1.0,
    0,
    1
  );

  const compositeScore = clamp(
    (naverComposite * 0.55) +
    (financialComposite * 0.35) +
    (newsComposite * 0.10),
    0,
    1
  );
  // The 0-1 composite is mapped onto the 80-100 display scale. Nothing else is added.
  const baseScore = 82 + Math.pow(compositeScore, 0.85) * 17;
  const finalScore = Math.round(clamp(baseScore, SCORE_MIN, SCORE_MAX));

  if (process.env.DEBUG_SCORING === '1') {
    console.log(`[KR_SCORE] ${seedKey}`);
    console.log(`  Financial: ${(financialComposite * 100).toFixed(1)}% (35% weight)`);
    console.log(`  Naver: ${(naverComposite * 100).toFixed(1)}% (55% weight)`);
    console.log(`  News: ${(newsComposite * 100).toFixed(1)}% (10% weight)`);
    console.log(`  Composite: ${(compositeScore * 100).toFixed(1)}% -> Final: ${finalScore}`);
  }

  return finalScore;
}

function calculateUSStockScore(metrics, seedKey = '') {
  const naverPopScore = clamp(metrics.naverPopularity || 0, 0, 1);
  const naverAsviScore = clamp(metrics.naverAsvi || 0, 0, 1);
  const naverCountScore = normalizeNewsCount(metrics.naverCount, null);
  const naverComposite = clamp(
    (naverPopScore * 0.50 + naverAsviScore * 0.35 + naverCountScore * 0.15) / 1.0,
    0,
    1
  );

  const ret5Score = normalizeFinancialMetric(sanitizeReturn(metrics.ret5), { min: -20, max: 30 });
  const ret20Score = normalizeFinancialMetric(sanitizeReturn(metrics.ret20), { min: -10, max: 15 });
  const vol20Score = normalizeVolatility(metrics.vol20);
  const adv20Score = normalizeADV(metrics.adv20);
  const financialComposite = clamp(
    (ret5Score * 0.35 + ret20Score * 0.35 + vol20Score * 0.20 + adv20Score * 0.10) / 1.0,
    0,
    1
  );

  const newsCountScore = normalizeNewsCount(metrics.googleNewsCount || metrics.rawNewsCount, metrics.newsCount);
  const newsScoreValue = Number.isFinite(metrics.newsScore) ? clamp(metrics.newsScore, 0, 1) : 0;
  const sentimentScore = normalizeSentiment(metrics.sentiment, metrics.posHits, metrics.negHits);
  const reputationValue = Number.isFinite(metrics.reputationScore) ? clamp(metrics.reputationScore, 0, 1) : 0.5;
  const newsComposite = clamp(
    (newsCountScore * 0.30 + newsScoreValue * 0.35 + sentimentScore * 0.20 + reputationValue * 0.15) / 1.0,
    0,
    1
  );

  const compositeScore = clamp(
    (naverComposite * 0.50) +
    (financialComposite * 0.35) +
    (newsComposite * 0.15),
    0,
    1
  );
  // The 0-1 composite is mapped onto the 80-100 display scale. Nothing else is added.
  const baseScore = 82 + Math.pow(compositeScore, 0.8) * 17;
  const finalScore = Math.round(clamp(baseScore, SCORE_MIN, SCORE_MAX));

  if (process.env.DEBUG_SCORING === '1') {
    console.log(`[US_SCORE] ${seedKey}`);
    console.log(`  Naver: ${(naverComposite * 100).toFixed(1)}% (50% weight)`);
    console.log(`  Financial: ${(financialComposite * 100).toFixed(1)}% (35% weight)`);
    console.log(`  News: ${(newsComposite * 100).toFixed(1)}% (15% weight)`);
    console.log(`  Composite: ${(compositeScore * 100).toFixed(1)}% -> Final: ${finalScore}`);
  }

  return finalScore;
}

function recalculateAttractivenessScore(metrics, seedKey = '') {
  if (!hasMetricValues(metrics)) return null;
  return calculateUSStockScore(metrics, seedKey);
}


async function writeAtomically(dest, data) {
  const tmp = dest + '.tmp';
  await writeFile(tmp, data);
  await rename(tmp, dest);
}

async function loadJsonSafe(p) { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; } }
async function isFreshPath(p, ttlMs) { try { const s = await fs.stat(p); return (Date.now() - s.mtimeMs) < ttlMs; } catch { return false; } }

function validatePoolsSchema(pools) {
  if (!pools || typeof pools !== 'object') throw new Error('pools not object');
  for (const [m, b] of Object.entries(pools)) {
    if (m === 'lastUpdated') continue;
    if (!b || !Array.isArray(b.safe) || !Array.isArray(b.aggressive)) {
      throw new Error(`invalid pools schema at ${m}`);
    }
  }
}

async function fetchPoolsRemote() {
  if (!POOLS_URL) return null;
  try {
    const res = await fetchWithRetry(POOLS_URL, { headers: HEADERS_JSON });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    validatePoolsSchema(j);
    await writeAtomically(POOLS_CACHE, JSON.stringify(j, null, 2));
    return j;
  } catch (e) {
    console.warn('[POOLS] Remote fetch failed:', e.message);
    return null;
  }
}

async function loadPools() {
  if (POOLS_URL && (REFRESH_POOLS || !(await isFreshPath(POOLS_CACHE, POOLS_TTL_MS)))) {
    const remote = await fetchPoolsRemote();
    if (remote) return remote;
  }
  if (POOLS_URL && await isFreshPath(POOLS_CACHE, POOLS_TTL_MS)) {
    const cached = await loadJsonSafe(POOLS_CACHE);
    if (cached) { try { validatePoolsSchema(cached); return cached; } catch {} }
  }
  const trendy = await loadJsonSafe(POOLS_TRENDY_PATH);
  if (trendy?.markets) { try { validatePoolsSchema(trendy.markets); return trendy.markets; } catch {} }
  if (trendy) { try { validatePoolsSchema(trendy); return trendy; } catch {} }
  const cached = await loadJsonSafe(POOLS_CACHE);
  if (cached) { try { validatePoolsSchema(cached); return cached; } catch {} }
  const local = await loadJsonSafe(POOLS_PATH);
  if (local) { validatePoolsSchema(local); return local; }

  // Embedded last-resort fallback — (optional) keep a tiny minimal set
  return {
    KOSPI: { safe: ['삼성전자'], aggressive: ['POSCO퓨처엠'] },
    KOSDAQ: { safe: ['셀트리온헬스케어'], aggressive: ['에코프로비엠'] },
    'NASDAQ 100': { safe: ['Apple','Microsoft'], aggressive: ['NVIDIA'] },
    'S&P 500': { safe: ['Berkshire Hathaway (B)'], aggressive: ['Eli Lilly'] }
  };
}

// A rotation pick, or a carried-over one, as the output item: the figures of this run are
// unknown in the fallback (no fresh bars were read), so score, ret5 and ret20 are null.
function fallbackItem({ name, ticker, sector = null, searchUrl = null }) {
  return { name, ticker, sector, searchUrl, score: null, ret5: null, ret20: null };
}

/**
 * The fallback when tryFetchAndEnrich fails: five picks per list rotated from the top of the
 * pools, or the previous file's picks for a market without pool candidates. Pool entries may be
 * names or objects with name and ticker (pools-trendy.json). An entry whose ticker cannot be
 * found from the maps is left out, because every published item needs one. Companies are
 * compared with companyKeyForEntry, so one company is not picked twice in a market. Nothing
 * measured in an earlier run is carried over as today's: see fallbackItem.
 */
export function rotateFromPools(pools, prevData, { seed = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) } = {}) {
  const out = {};
  for (const [market, buckets] of Object.entries(prevData || {})) {
    if (market === 'lastUpdated' || !buckets || typeof buckets !== 'object' || Array.isArray(buckets)) continue;
    out[market] = {};
    for (const bucket of ['safe', 'aggressive']) {
      const list = Array.isArray(buckets[bucket]) ? buckets[bucket] : [];
      out[market][bucket] = list
        .filter(e => e && typeof e.name === 'string' && e.name.trim() && typeof e.ticker === 'string' && e.ticker.trim())
        .map(e => fallbackItem({ name: e.name, ticker: e.ticker, sector: typeof e.sector === 'string' ? e.sector : null, searchUrl: typeof e.searchUrl === 'string' ? e.searchUrl : null }));
    }
  }
  for (const [market, buckets] of Object.entries(pools || {})) {
    if (!hasAnyCandidates(buckets)) continue;
    const rotated = {};
    const chosenKeys = new Set();
    for (const bucket of ['safe', 'aggressive']) {
      const candidates = [];
      (Array.isArray(buckets[bucket]) ? buckets[bucket] : []).forEach((entry, idx) => {
        const name = typeof entry === 'string' ? entry.trim() : (typeof entry?.name === 'string' ? entry.name.trim() : '');
        if (!name) return;
        const own = entry && typeof entry === 'object' && typeof entry.ticker === 'string' ? entry.ticker.trim() : '';
        const ticker = own ? canonSymbol(own) : symbolForCompanyName(market, name, null);
        const key = companyKeyForEntry(market, entry);
        if (!ticker || !key || chosenKeys.has(key) || candidates.some(c => c.key === key)) return;
        candidates.push({ name, ticker, key, idx, score: metricScoreForSelection(market, name, bucket) });
      });
      // Prioritize higher-scoring names, then rotate deterministically within the top window.
      // This avoids selecting too many low-score names when a bucket is large.
      candidates.sort((a, b) => {
        const sa = Number.isFinite(a.score) ? a.score : -Infinity;
        const sb = Number.isFinite(b.score) ? b.score : -Infinity;
        if (sb !== sa) return sb - sa;
        return a.idx - b.idx;
      });
      const topPoolSize = Math.max(5, Number(process.env.ROTATION_TOP_POOL || 12));
      const picked = pickDeterministic(candidates.slice(0, topPoolSize), 5, `${seed}:${market}:${bucket}`);
      for (const c of picked) chosenKeys.add(c.key);
      rotated[bucket] = picked.map(c => fallbackItem({
        name: INDEX_NAME[c.ticker] || c.name,
        ticker: c.ticker,
        sector: INDEX_SECTOR[c.ticker] || null,
      }));
    }
    // A market whose pool gives no usable pick keeps the previous file's picks.
    if (chosenKeys.size > 0) out[market] = rotated;
  }
  return out;
}

function hasAnyCandidates(buckets) {
  if (!buckets) return false;
  const s = Array.isArray(buckets.safe) ? buckets.safe.length : 0;
  const a = Array.isArray(buckets.aggressive) ? buckets.aggressive.length : 0;
  return (s + a) > 0;
}

function pruneEmptyMarkets(out) {
  for (const m of Object.keys(out)) {
    if (m === 'lastUpdated') continue;
    const s = out[m]?.safe?.length || 0;
    const a = out[m]?.aggressive?.length || 0;
    if ((s + a) === 0) delete out[m];
  }
}

function totalCount(out) {
  let n = 0;
  for (const m of Object.keys(out)) {
    if (m === 'lastUpdated') continue;
    n += (out[m]?.safe?.length || 0) + (out[m]?.aggressive?.length || 0);
  }
  return n;
}


// More stable headers
const HEADERS_HTML = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none'
};

const HEADERS_JSON = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
  'Connection': 'keep-alive'
};

// Extended static ticker mapping including KOSDAQ
const BASE_TICKER_MAP = {
  // KOSPI
  '삼성전자': '005930.KS', 'SK하이닉스': '000660.KS', '삼성바이오로직스': '207940.KS',
  '현대차': '005380.KS', 'LG에너지솔루션': '373220.KS', '한화에어로스페이스': '012450.KS',
  'HD현대일렉트릭': '267260.KS', 'POSCO퓨처엠': '003670.KS', '두산에너빌리티': '034020.KS',
  'HD한국조선해양': '009540.KS', 'POSCO홀딩스': '005490.KS', 'LG화학': '051910.KS',
  'SK텔레콤': '017670.KS', '카카오': '035720.KS', '네이버': '035420.KS', 'NAVER': '035420.KS',
  '셀트리온': '068270.KS', 'BGF리테일': '282330.KS', '기아': '000270.KS', 'LG전자': '066570.KS',
  '삼성SDI': '006400.KS', '에코프로': '086520.KS',

  // KOSDAQ added
  '에코프로비엠': '247540.KQ', '셀트리온헬스케어': '091990.KQ', '천보': '278280.KQ',
  '리노공업': '058470.KQ', 'JYP엔터테인먼트': '035900.KQ', '알테오젠': '196170.KQ',
  '레인보우로보틱스': '277810.KQ', 'HLB': '028300.KQ', '지아이이노베이션': '358570.KQ',
  '펩트론': '087010.KQ', '펄어비스': '263750.KQ', '아이오케이': '078860.KQ',
  'CJ ENM': '035760.KQ',

  // US stocks
  'Microsoft': 'MSFT', 'Apple': 'AAPL', 'NVIDIA': 'NVDA', 'Amazon': 'AMZN',
  'Meta Platforms': 'META', 'Alphabet': 'GOOGL', 'Tesla': 'TSLA', 'Netflix': 'NFLX',
  'Super Micro Computer': 'SMCI', 'Palantir': 'PLTR', 'Arm Holdings': 'ARM',
  'Micron Technology': 'MU', 'UiPath': 'PATH', 'CrowdStrike': 'CRWD',
  'Berkshire Hathaway (B)': 'BRK-B', 'Johnson & Johnson': 'JNJ',
  'Procter & Gamble': 'PG', 'Visa': 'V', 'Coca-Cola': 'KO',
  'ServiceNow': 'NOW', 'Eli Lilly': 'LLY', 'Uber Technologies': 'UBER',
  'NRG Energy': 'NRG', 'JPMorgan Chase': 'JPM', 'UnitedHealth': 'UNH',
  'Moderna': 'MRNA', 'Zoom': 'ZM', 'MongoDB': 'MDB', 'Snowflake': 'SNOW'
};

const DYNAMIC_TICKER_MAP = Object.fromEntries(
  Object.entries(dynamicTickerMap || {})
    .filter(([name, sym]) => typeof name === 'string' && typeof sym === 'string' && name && sym)
);

const TICKER_MAP = { ...BASE_TICKER_MAP, ...DYNAMIC_TICKER_MAP };

// Normalizer to match buildPoolsTrendy
function normalizeKey(s) {
  if (s == null) return '';
  let t = String(s).normalize('NFKC');
  try { t = t.replace(/\p{Cf}/gu, ''); } catch {}
  t = t.replace(/[\u00AD\u034F\u061C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069]/g, '');
  t = t.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').replace(/\uFEFF/g,'');
  t = t.replace(/\u2212/g, '-');
  t = t.replace(/\u00A0|\u1680|[\u2000-\u200A]|\u202F|\u205F|\u3000/g, '');
  t = t.replace(/\s+/g, '').trim();
  return t.toUpperCase();
}

// Extended static sector mapping (consistent naming)
const STATIC_SECTORS = {
  // KOSPI
  '005930.KS': 'Technology', '000660.KS': 'Technology', '005380.KS': 'Consumer Discretionary',
  '051910.KS': 'Materials', '035720.KS': 'Communication Services', '035420.KS': 'Communication Services',
  '005490.KS': 'Materials', '267260.KS': 'Industrials', '012450.KS': 'Industrials',
  '034020.KS': 'Industrials', '282330.KS': 'Consumer Staples', '000270.KS': 'Consumer Discretionary',
  '066570.KS': 'Technology', '006400.KS': 'Technology', '086520.KS': 'Materials',
  '003670.KS': 'Materials', '068270.KS': 'Healthcare', '207940.KS': 'Healthcare',

  // KOSDAQ
  '247540.KQ': 'Materials', '091990.KQ': 'Healthcare', '278280.KQ': 'Industrials',
  '058470.KQ': 'Industrials', '035900.KQ': 'Communication Services', '196170.KQ': 'Healthcare',
  '277810.KQ': 'Industrials', '028300.KQ': 'Healthcare', '358570.KQ': 'Technology',
  '087010.KQ': 'Healthcare', '263750.KQ': 'Communication Services', '078860.KQ': 'Technology',
  '035760.KQ': 'Communication Services',

  // US
  'MSFT': 'Technology', 'AAPL': 'Technology', 'NVDA': 'Technology', 'AMZN': 'Consumer Discretionary',
  'META': 'Communication Services', 'GOOGL': 'Communication Services', 'TSLA': 'Consumer Discretionary',
  'NFLX': 'Communication Services', 'SMCI': 'Technology', 'AMD': 'Technology', 'PEP': 'Consumer Staples', 'PLTR': 'Technology',
  'ARM': 'Technology',
  'MU': 'Technology', 'PATH': 'Technology', 'CRWD': 'Technology', 'BRK-B': 'Financial Services',
  'JNJ': 'Healthcare', 'PG': 'Consumer Staples', 'V': 'Financial Services', 'KO': 'Consumer Staples',
  'NOW': 'Technology', 'LLY': 'Healthcare', 'UBER': 'Technology', 'NRG': 'Utilities',
  'JPM': 'Financial Services', 'UNH': 'Healthcare', 'MRNA': 'Healthcare', 'ZM': 'Technology',
  'MDB': 'Technology', 'SNOW': 'Technology'
};

// ---------- Index lookups (robust) ----------
let indexes = {};
try {
  indexes = JSON.parse(await readFile(new URL('./src/maps.indexes.json', import.meta.url), 'utf8'));
} catch {}

const GICS_SECTORS = new Set([
  'Communication Services','Consumer Discretionary','Consumer Staples','Energy',
  'Financials','Health Care','Healthcare','Industrials','Information Technology','Technology',
  'Materials','Real Estate','Utilities'
].map(s => s.toUpperCase()));

const SECTOR_NORMALIZE = {
  'Information Technology': 'Technology',
  'Health Care': 'Healthcare',
  'Healthcare': 'Healthcare',
  'Communication Services': 'Communication Services',
  'Consumer Discretionary': 'Consumer Discretionary',
  'Consumer Staples': 'Consumer Staples',
  'Financials': 'Financial Services',
  'Industrials': 'Industrials',
  'Materials': 'Materials',
  'Utilities': 'Utilities',
  'Real Estate': 'Real Estate',
  'Energy': 'Energy',
};

// Treat both slash and dash variants as the same symbol
function canonSymbol(s) {
  if (!s) return s;
  return String(s).toUpperCase().replace('/', '.').replace('-', '.');
}
function looksLikeTickerShape(x) {
  return /^[A-Z]{1,5}(\.[A-Z]{1,3})?$/.test(x || '') || /^\d{6}\.K[QS]$/.test(x || '');
}
const looksLikeTicker = s => looksLikeTickerShape(canonSymbol(s || ''));

// Gather authoritative index rows plus Nasdaq Trader rows for supplemental
// symbol/name resolution. Nasdaq Trader is intentionally not treated as an
// index constituent source, so it cannot overwrite sector or market membership.
const rawIndexRows = [
  ...(indexes.sp500 || []),
  ...(indexes.nasdaq100 || []),
  ...(indexes.kospi200 || []),
  ...(indexes.kosdaq100 || []),
];
const rawSupplementalRows = [
  ...(indexes.nasdaqTrader || []),
];
const rawRows = [
  ...rawIndexRows.map(row => ({ ...row, _supplemental: false })),
  ...rawSupplementalRows.map(row => ({ ...row, _supplemental: true })),
];

// Build robust maps from index data that may have swapped fields
/**
 * Company names and sectors by ticker, from index rows written as { symbol, name, sector }.
 * A row with _supplemental set (the Nasdaq Trader directory) may add a missing name, but
 * never replaces a name or sets a sector.
 */
export function buildIndexNameMaps(rows) {
  const INDEX_NAME = {};   // ticker -> company name
  const INDEX_SECTOR = {}; // ticker -> normalized sector
  for (const r of rows) {
    // Pull and canonicalize
    const s1 = canonSymbol(r.symbol);
    const s2 = canonSymbol(r.name);

    const s1IsTicker = looksLikeTicker(s1);
    const s2IsTicker = looksLikeTicker(s2);

    // Determine ticker and company name. The lists are written as { symbol, name, sector },
    // so a row whose symbol has a ticker shape is read as written, also when the company
    // name looks like a ticker too (HLB, NHN, KT, IBM, ONEOK). The sector is never read as
    // a name: that showed sectors such as 정보기술 as company names. Only a row whose
    // symbol is not a ticker and whose name is one is read with the two fields swapped.
    let ticker = null;
    let company = null;
    if (s1IsTicker) {
      ticker = s1;
      company = r.name?.toString().trim() || null;
    } else if (s2IsTicker) {
      ticker = s2;
      company = r.symbol?.toString().trim() || null;
    } else {
      // Neither clearly ticker → skip; we can’t trust this row
      continue;
    }

    // Determine sector – accept known English sectors or any Korean text
    let sector = r.sector;
    if (sector && typeof sector === 'string') {
      sector = sector.trim();
      const upper = sector.toUpperCase();
      const isKorean = /[\u3131-\uD79D]/.test(sector);
      if (GICS_SECTORS.has(upper)) {
        sector = SECTOR_NORMALIZE[sector] || sector;
      } else if (!isKorean) {
        sector = null;
      }
    } else {
      sector = null;
    }

    if (company && canonSymbol(company) !== ticker && !GICS_SECTORS.has(company.toUpperCase())) {
      if (!r._supplemental || !INDEX_NAME[ticker]) INDEX_NAME[ticker] = company;
    }
    if (sector && !r._supplemental) INDEX_SECTOR[ticker] = sector;
  }
  return { names: INDEX_NAME, sectors: INDEX_SECTOR };
}

const { names: INDEX_NAME, sectors: INDEX_SECTOR } = buildIndexNameMaps(rawRows);

const INDEX_SYMBOL_SET = new Set([...new Set([...Object.keys(INDEX_NAME), ...Object.keys(INDEX_SECTOR)])]);

// Merge your hard-coded TICKER_MAP with index map names so both directions exist.
const STATIC_MAP = (() => {
  const merged = { ...TICKER_MAP };
  for (const [sym, nm] of Object.entries(INDEX_NAME)) {
    // A name that looks like a ticker (KT, NC, HLB) is not added as a name key: it could
    // stand for a ticker of another market and send that ticker to this company.
    if (nm && !looksLikeTicker(nm)) merged[nm] = sym;
  }
  const out = {};
  for (const [k, v] of Object.entries(merged)) out[normalizeKey(k)] = v;
  return out;
})();


// Company name -> symbol for each market, from that market's index list. Unlike STATIC_MAP it
// keeps names that look like tickers ("Cisco", "Intel", "KT"): within one market such a name
// cannot stand for another market's ticker. Each name is also stored without its legal suffix.
const INDEX_LIST_BY_MARKET = { 'S&P 500': 'sp500', 'NASDAQ 100': 'nasdaq100', KOSPI: 'kospi200', KOSDAQ: 'kosdaq100' };
const INDEX_SYMBOL_BY_NAME = Object.fromEntries(Object.entries(INDEX_LIST_BY_MARKET).map(([market, key]) => {
  const byName = new Map();
  for (const row of Array.isArray(indexes?.[key]) ? indexes[key] : []) {
    const sym = canonSymbol(row?.symbol);
    const name = typeof row?.name === 'string' ? row.name.trim() : '';
    if (!sym || !name || !looksLikeTickerShape(sym)) continue;
    for (const variant of [name, stripLegalSuffixForDedup(name)]) {
      const k = normalizeKey(variant);
      if (k && !byName.has(k)) byName.set(k, sym);
    }
  }
  return [market, byName];
}));

// Cache related functions
async function loadCache() {
  if (!existsSync(CACHE_FILE)) return {};
  try { return JSON.parse(await fs.readFile(CACHE_FILE, 'utf-8')); }
  catch { return {}; }
}

async function saveCache(cache) {
  try {
    await writeAtomically(CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch (e) {
    console.warn('[CACHE] Failed to save:', e.message);
  }
}

const SECTOR_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function cacheGetSector(cache, symbol) {
  const e = cache._sectors?.[symbol];
  if (!e) return undefined;
  if (Date.now() - e.ts > SECTOR_TTL_MS) return undefined;
  return e.value;
}

function cachePutSector(cache, symbol, sector) {
  cache._sectors = cache._sectors || {};
  cache._sectors[symbol] = { value: sector, ts: Date.now() };
}

function cacheGetSearchUrl(cache, name) {
  const nk = normalizeKey(name);
  const e = cache._searchUrls?.[nk];
  if (!e) return undefined;
  if (Date.now() - e.ts > NEWS_TTL_MS) return undefined;
  return e.value; // string URL
}

function cachePutSearchUrl(cache, name, url) {
  const nk = normalizeKey(name);
  cache._searchUrls = cache._searchUrls || {};
  cache._searchUrls[nk] = { value: url, ts: Date.now() };
}

function cacheGetKisExchange(cache, symbol) {
  const entry = cache?._kisExchanges?.[symbol];
  if (!entry) return undefined;
  if (Date.now() - entry.ts > KIS_EXCHANGE_TTL_MS) return undefined;
  return entry.value;
}

function cachePutKisExchange(cache, symbol, exchange) {
  if (!exchange) return;
  cache._kisExchanges = cache._kisExchanges || {};
  cache._kisExchanges[symbol] = { value: exchange.toUpperCase(), ts: Date.now() };
}

const looksKorean = s => /[가-힣]/.test(s);

// Improved Naver scraping with multiple patterns
async function naverSectorKR(symbol) {
  const m = String(symbol).match(/^(\d{6})\.K[QS]$/);
  if (!m) return null;

  const code = m[1];
  const url = `https://finance.naver.com/item/main.naver?code=${code}`;

  try {
    const res = await fetchWithRetry(url, { headers: HEADERS_HTML });
    const html = await res.text();

    const patterns = [
      />업종<\/th>\s*<td[^>]*>([^<]+)/i,
      />업종명<\/dt>\s*<dd[^>]*>([^<]+)/i,
      /"sector"\s*:\s*"([^"]+)"/i,
      /업종\s*<\/span>\s*<span[^>]*>([^<]+)/i
    ];

    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match && match[1]) {
        const sector = match[1].trim();
        if (sector && sector !== '-' && sector !== 'N/A') {
          console.log(`[NAVER] ${symbol}: ${sector}`);
          return sector;
        }
      }
    }
    return null;
  } catch (e) {
    console.warn(`[NAVER] ${symbol}: ${e.message}`);
    return null;
  }
}

const buildGoogleSERP = q =>
  `https://www.google.com/search?q=${encodeURIComponent(q)}`;


function makeSearchQuery(name) {
  // Company name only (no ticker / sector)
  return String(name || '').trim();
}

async function fetchSearchUrl(name, cache) {
  // 1) cache
  const cached = cacheGetSearchUrl(cache, name);
  if (cached !== undefined) return cached;

  const query = makeSearchQuery(name);
  // Always use plain Google web search with just the company name
  const url = buildGoogleSERP(query);

  cachePutSearchUrl(cache, name, url);
  await saveCache(cache);
  return url;
}

// Improved Yahoo search
async function yahooSearchSymbol(name, lang, region) {
  try {
    const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(name)}&lang=${lang}&region=${region}`;
    const res = await fetchWithRetry(url, { headers: HEADERS_JSON });
    return await res.json();
  } catch (e) {
    console.warn(`[YAHOO_SEARCH] ${name}: ${e.message}`);
    throw e;
  }
}

// More lenient symbol selection
function pickSymbol(name, searchJson) {
  const quotes = searchJson?.quotes || [];
  if (!quotes.length) return null;

  // For Korean stocks, prioritize KRX
  if (looksKorean(name)) {
    const krx = quotes.find(q => /\.K[QS]$/.test(q.symbol));
    if (krx) return krx.symbol;
  }

  // Prioritize EQUITY type, fallback to first result
  const equity = quotes.find(q => q.quoteType === 'EQUITY');
  if (equity && equity.symbol) return equity.symbol;

  // Just use first result
  return quotes[0]?.symbol || null;
}

async function resolveTicker(name, cache) {
  const raw = String(name);
  const nk = normalizeKey(raw);

  // 1) If it's literally a KR/US ticker we already know from index or static, pass through (canon form).
  const maybeTicker = canonSymbol(raw);
  const isTickerShape = looksLikeTickerShape(maybeTicker);
  if (isTickerShape) {
    if (STATIC_MAP[nk]) return canonSymbol(STATIC_MAP[nk]);
    if (TICKER_MAP[raw]) return canonSymbol(TICKER_MAP[raw]);
    if (TICKER_MAP[nk]) return canonSymbol(TICKER_MAP[nk]);
    if (INDEX_SYMBOL_SET.has(maybeTicker) || STATIC_SECTORS[maybeTicker]) return maybeTicker;
  }

  // 2) Static name->ticker first (your static + index map merged)
  if (STATIC_MAP[nk]) return canonSymbol(STATIC_MAP[nk]);

  // 3) Cache by normalized key
  if (cache[nk]) return canonSymbol(cache[nk]);

  // 4) Yahoo fallback (name -> best ticker)
  try {
    const lang = looksKorean(raw) ? 'ko-KR' : 'en-US';
    const region = looksKorean(raw) ? 'KR' : 'US';
    const data = await yahooSearchSymbol(raw, lang, region);
    const symbol = canonSymbol(pickSymbol(raw, data));
    if (!symbol) throw new Error(`Could not resolve ticker for "${raw}"`);
    cache[nk] = symbol;
    await saveCache(cache);
    console.log(`[RESOLVE] ${raw} -> ${symbol}`);
    return symbol;
  } catch (e) {
    console.warn(`[RESOLVE] ${raw}: ${e.message}`);
    throw e;
  }
}

// Sector fetching with index and static mapping priority
async function fetchSectorByTicker(ticker, cache) {
  const sym = canonSymbol(ticker);

  // Check cache first
  const cached = cacheGetSector(cache, sym);
  if (cached !== undefined) return cached;

  // 0) index sector first
  if (INDEX_SECTOR[sym]) {
    cachePutSector(cache, sym, INDEX_SECTOR[sym]);
    await saveCache(cache);
    return INDEX_SECTOR[sym];
  }

  // 1) static mapping
  if (STATIC_SECTORS[sym]) {
    const sector = STATIC_SECTORS[sym];
    cachePutSector(cache, sym, sector);
    await saveCache(cache);
    return sector;
  }

  // 2) NAVER for KR
  if (/\.K[QS]$/.test(sym)) {
    const sector = await naverSectorKR(sym).catch(() => null);
    if (sector) {
      cachePutSector(cache, sym, sector);
      await saveCache(cache);
      return sector;
    }
  }

  cachePutSector(cache, sym, null);
  await saveCache(cache);
  return null;
}

async function fetchSector(name, cache) {
  try {
    const ticker = await resolveTicker(name, cache);
    const sector = await fetchSectorByTicker(ticker, cache);
    return { sector, ticker };
  } catch (e) {
    console.warn(`[FETCH_SECTOR] ${name}: ${e.message}`);
    return { sector: null, ticker: null };
  }
}

function inStatic(name) {
  return !!STATIC_MAP[normalizeKey(name)];
}

function findMissingStaticMappings(recos) {
  const missing = new Set();
  for (const mkt of Object.keys(recos)) {
    const grp = recos[mkt];
    if (!grp?.safe || !grp?.aggressive) continue;
    for (const bucket of ['safe', 'aggressive']) {
      for (const entry of grp[bucket]) {
        const name = typeof entry === 'string' ? entry : entry.name;
        if (!name) continue;
        // Don’t flag plain tickers; check merged static map
        if (!looksLikeTicker(name) && !inStatic(name)) missing.add(name);
      }
    }
  }
  return [...missing];
}

function sortData(data) {
  const out = {};
  for (const market of Object.keys(data).sort()) {
    const buckets = data[market] || {};
    out[market] = {};
    for (const bucket of ['safe', 'aggressive']) {
      const arr = Array.isArray(buckets[bucket]) ? buckets[bucket].slice() : [];
      arr.sort((a, b) => a.name.localeCompare(b.name));
      out[market][bucket] = arr;
    }
  }
  return out;
}

// Throw (instead of exiting) so main() can still run the rotation fallback.
function ensureNonEmpty(out) {
  const n = totalCount(out);
  if (n === 0) {
    throw new Error('No recommendations produced (all markets empty)');
  }
}

function validateRecommendations(out) {
  if (!out.lastUpdated || totalCount(out) === 0) {
    throw new Error('Invalid recommendations structure');
  }
}

function stripLegalSuffixForDedup(name) {
  return (name || '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/[,.]?\s+(Inc|Corp|Ltd|LLC|LLP|PLC|AG|SA|NV|SE|Co|Company|Group|Holdings?|Incorporated|Limited|Partners?|Trust|Bancorp|Bancshares|Financial|Technologies|Technology|Solutions|Services|Industries|International|Worldwide|Entertainment|Communications|Systems|Networks?|Energy|Resources?|Healthcare|Pharmaceuticals?|Biosciences?|Therapeutics?|Laboratories?|Labs?)\b.*/i, '')
    .replace(/\.com$/i, '')
    .trim();
}

/**
 * One key per company, so a ticker and the company's name count as the same candidate.
 * A pool can hold a company twice, as "CPRT" and as "Copart". Ranked as two candidates,
 * both could be chosen, and the later ticker de-duplication then left the list short.
 *
 * entry is a pool entry: a name or ticker, or an object with name and ticker (pools-trendy.json,
 * which the publish job selects from). The symbol is the entry's own ticker when it has one.
 * Otherwise the name is resolved: through the pool metrics entry, TICKER_MAP, the static map,
 * the market's index list (which also knows names such as "Cisco"), the same after the legal
 * suffix is stripped, or because the name is itself a symbol (a known index symbol, or written
 * in capitals like a ticker). Then:
 * - a Korean symbol is keyed by its six-digit code, whatever market suffix a map gives it;
 * - a symbol with an index name is keyed by that name, so share classes of one company
 *   (GOOG and GOOGL, FOX and FOXA) are one company;
 * - another symbol is keyed by itself.
 * A name that resolves to nothing is keyed by its normalized text without its legal suffix.
 *
 * deps is for tests: metricsFor, tickerMap, staticMap, indexSymbols, indexSymbolByName (market ->
 * Map of normalizeKey(name) -> symbol) and indexNames (symbol -> name). Without deps the module's
 * own maps are used; with deps a map that is not given is empty.
 */
export function companyKeyForEntry(market, entry, deps = null) {
  const name = typeof entry === 'string' ? entry.trim() : (typeof entry?.name === 'string' ? entry.name.trim() : '');
  const ticker = entry && typeof entry === 'object' && typeof entry.ticker === 'string' ? entry.ticker.trim() : '';
  const sym = ticker ? canonSymbol(ticker) : symbolForCompanyName(market, name, deps);
  if (sym) return keyForCompanySymbol(sym, deps);
  if (!name) return '';
  return normalizeMetricKey(stripLegalSuffixForDedup(name) || name);
}

/** companyKeyForEntry for a name or ticker given as text. */
export function companyKeyForName(market, name, deps = null) {
  return companyKeyForEntry(market, typeof name === 'string' ? name : '', deps);
}

function symbolForCompanyName(market, raw, deps) {
  if (!raw) return '';
  const metricsFor = deps ? (deps.metricsFor || (() => null)) : getMetricsForEntry;
  const tickerMap = deps ? (deps.tickerMap || {}) : TICKER_MAP;
  const staticMap = deps ? (deps.staticMap || {}) : STATIC_MAP;
  const indexSymbols = deps ? (deps.indexSymbols || new Set()) : INDEX_SYMBOL_SET;
  const marketNames = (deps ? (deps.indexSymbolByName || {}) : INDEX_SYMBOL_BY_NAME)[market];
  const resolve = text => {
    const k = normalizeKey(text);
    return tickerMap[text] || tickerMap[k] || staticMap[k] || marketNames?.get(k) || '';
  };
  const metrics = metricsFor(market, raw);
  const mapped = metrics?.sym || metrics?.ticker || resolve(raw);
  if (mapped) return canonSymbol(mapped);
  const stripped = stripLegalSuffixForDedup(raw);
  if (stripped && stripped !== raw) {
    const mappedStripped = resolve(stripped);
    if (mappedStripped) return canonSymbol(mappedStripped);
  }
  const canon = canonSymbol(raw);
  // "Cisco" or "Intel" upper-cased look like tickers, but written that way they are names.
  if (indexSymbols.has(canon) || (raw === raw.toUpperCase() && looksLikeTickerShape(canon))) return canon;
  return '';
}

function keyForCompanySymbol(sym, deps) {
  const kr = /^(\d{6})\.K[QS]$/.exec(sym);
  if (kr) return kr[1];
  const indexName = (deps ? (deps.indexNames || {}) : INDEX_NAME)[sym];
  if (typeof indexName === 'string' && indexName.trim()) return `CO:${normalizeMetricKey(stripLegalSuffixForDedup(indexName) || indexName)}`;
  return normalizeMetricKey(sym);
}

function dedupeMarketBuckets(marketData = {}) {
  const canonKey = entry => {
    const raw = typeof entry === 'string' ? entry : entry?.name;
    if (!raw) return '';
    // 1. Already has a resolved ticker
    const ticker = typeof entry === 'object' ? entry?.ticker : null;
    if (ticker) return normalizeMetricKey(ticker);
    // 2. TICKER_MAP lookup by full name
    const mapped = TICKER_MAP[raw] || TICKER_MAP[normalizeKey(raw)];
    if (mapped) return normalizeMetricKey(mapped);
    // 3. TICKER_MAP lookup after stripping legal suffix ("EOG Resources" → "EOG")
    const stripped = stripLegalSuffixForDedup(raw);
    if (stripped !== raw) {
      const mappedStripped = TICKER_MAP[stripped] || TICKER_MAP[normalizeKey(stripped)];
      if (mappedStripped) return normalizeMetricKey(mappedStripped);
    }
    // 4. Bare ticker shape check
    const canon = canonSymbol(raw);
    if (/^[A-Z]{1,5}(\.[A-Z]{1,3})?$/.test(canon) || /^\d{6}\.K[QS]$/.test(canon)) {
      return normalizeMetricKey(canon);
    }
    // 5. Normalize the stripped name — "EOG Resources" strips to "EOG", same key as bare "EOG"
    return normalizeMetricKey(stripped || raw);
  };
  const seenSafe = new Set();
  const dedupedSafe = [];

  for (const entry of Array.isArray(marketData.safe) ? marketData.safe : []) {
    const key = canonKey(entry);
    if (!key || seenSafe.has(key)) continue;
    seenSafe.add(key);
    dedupedSafe.push(entry);
  }

  const seenAggressive = new Set();
  const dedupedAggressive = [];
  for (const entry of Array.isArray(marketData.aggressive) ? marketData.aggressive : []) {
    const key = canonKey(entry);
    if (!key || seenSafe.has(key) || seenAggressive.has(key)) continue;
    seenAggressive.add(key);
    dedupedAggressive.push(entry);
  }

  marketData.safe = dedupedSafe;
  marketData.aggressive = dedupedAggressive;
  return marketData;
}


function dedupeResolvedMarketTickers(marketData = {}) {
  const seen = new Set();
  for (const bucket of ['safe', 'aggressive']) {
    const entries = Array.isArray(marketData[bucket]) ? marketData[bucket] : [];
    const deduped = [];
    for (const entry of entries) {
      const key = entry?.ticker ? normalizeMetricKey(canonSymbol(entry.ticker)) : normalizeMetricKey(entry?.name || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      deduped.push(entry);
    }
    marketData[bucket] = deduped;
  }
  return marketData;
}

// Main data fetching function
async function tryFetchAndEnrich() {
  const POOLS = await loadPools();
  const data = {};
  const log = {};
  // Real caps must be on the metrics entries before selection reads them (see loadRealMarketCapsBeforeSelection).
  await loadRealMarketCapsBeforeSelection(Object.keys(POOLS || {}));

  // Select highest-score stocks for each market from pools + pools-metrics.
  for (const [market, buckets] of Object.entries(POOLS)) {
    if (!hasAnyCandidates(buckets)) continue;
    data[market] = {};

    const poolsSafe = Array.isArray(buckets.safe) ? buckets.safe : [];
    const poolsAggressive = Array.isArray(buckets.aggressive) ? buckets.aggressive : [];
    const metricLeaders = isUsMegaIndexMarket(market)
      ? topMetricNamesForMarket(market, Number(process.env.US_METRIC_CANDIDATES || 50))
      : [];


    // Candidates are compared by company, not by spelling: see companyKeyForEntry. Every call
    // passes the whole entry, so an entry's own ticker is used wherever it has one.
    const candidateKey = (entry) => companyKeyForEntry(market, entry);
    const uniqueCandidates = (items = []) => {
      const seen = new Set();
      const out = [];
      for (const entry of items) {
        const key = candidateKey(entry);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(entry);
      }
      return out;
    };

    const combinedSafe = uniqueCandidates([...poolsSafe, ...metricLeaders]);
    const combinedAggressive = uniqueCandidates([...poolsAggressive, ...metricLeaders]);

    const rankByMetricScore = (items = [], bucket = 'safe') => items
      .map((entry, idx) => ({
        entry,
        idx,
        name: typeof entry === 'string' ? entry : entry?.name,
        score: metricScoreForSelection(market, typeof entry === 'string' ? entry : entry?.name, bucket)
      }))
      .filter(x => x.name)
      .sort((a, b) => {
        const sa = Number.isFinite(a.score) ? a.score : -Infinity;
        const sb = Number.isFinite(b.score) ? b.score : -Infinity;
        if (sb !== sa) return sb - sa;
        return a.idx - b.idx;
      });

    const safeLargeCaps = isUsMegaIndexMarket(market)
      ? uniqueCandidates([...combinedSafe, ...largeMetricNamesForMarket(market)])
        .filter(entry => isLargeCapSafeCandidate(market, typeof entry === 'string' ? entry : entry?.name))
      : [];
    const rankedSafe = rankByMetricScore(uniqueCandidates([...safeLargeCaps, ...combinedSafe]), 'safe');
    const chosenSafe = rankedSafe.slice(0, 5).map(x => x.entry);
    data[market].safe = chosenSafe.map(n => (typeof n === 'string' ? { name: n } : n));

    const safeKeySet = new Set(chosenSafe.map(candidateKey));
    const rankedAggr = rankByMetricScore(uniqueCandidates(combinedAggressive).filter(n => {
      const nm = typeof n === 'string' ? n : n?.name;
      return !safeKeySet.has(candidateKey(n)) && !isTooLargeForAggressive(market, nm);
    }), 'aggressive');
    const chosenAggr = rankedAggr.slice(0, 5).map(x => x.entry);

    // Rebalance by attractiveness score: if an aggressive pick scores above a safe pick,
    // promote it to safe and demote the lower safe one to aggressive.
    const toName = entry => (typeof entry === 'string' ? entry : entry?.name);
    const safeWithScore = chosenSafe.map((entry, idx) => ({
      entry,
      idx,
      name: toName(entry),
      score: metricScoreForSelection(market, toName(entry), 'safe')
    })).filter(x => x.name);
    let aggrWithScore = chosenAggr.map((entry, idx) => ({
      entry,
      idx,
      name: toName(entry),
      score: metricScoreForSelection(market, toName(entry), 'safe')
    })).filter(x => x.name && !isTooLargeForAggressive(market, x.name));

    for (const ag of aggrWithScore.slice().sort(byScoreDescLast)) {
      // Only a safe pick with a known score can be demoted by this rule; a null score is not selected by it.
      const lowestSafe = safeWithScore
        .filter(s => Number.isFinite(s.score))
        .sort((a, b) => a.score - b.score || a.idx - b.idx)
        .find(s => !normalizeMetricKey(s.name).includes(normalizeMetricKey(ag.name)) && candidateKey(s.entry) !== candidateKey(ag.entry));
      if (!lowestSafe) continue;
      if (isLargeCapSafeCandidate(market, lowestSafe.name)) continue;
      if (!(Number.isFinite(ag.score) && Number.isFinite(lowestSafe.score) && ag.score > lowestSafe.score)) continue;

      const safeIdx = safeWithScore.findIndex(x => candidateKey(x.entry) === candidateKey(lowestSafe.entry));
      if (safeIdx === -1) continue;
      const demoted = safeWithScore[safeIdx];
      safeWithScore[safeIdx] = { ...ag };
      aggrWithScore = aggrWithScore
        .filter(x => candidateKey(x.entry) !== candidateKey(ag.entry))
        .concat([{ ...demoted }]);
    }

    const finalSafe = safeWithScore.slice(0, 5).map(x => x.entry);
    const finalSafeSet = new Set(finalSafe.map(x => candidateKey(x)));
    let finalAggrScored = aggrWithScore
      .filter(x => !finalSafeSet.has(candidateKey(x.entry)))
      .sort(byScoreDescLast);
    if (finalAggrScored.length < 5) {
      const already = new Set(finalAggrScored.map(x => candidateKey(x.entry)));
      const extraAggressive = rankByMetricScore(uniqueCandidates([...poolsAggressive, ...metricNamesForMarket(market)]), 'aggressive')
        .filter(x => !finalSafeSet.has(candidateKey(x.entry)))
        .filter(x => !already.has(candidateKey(x.entry)))
        .filter(x => !isTooLargeForAggressive(market, x.name));
      finalAggrScored = finalAggrScored.concat(extraAggressive);
    }
    const finalAggr = finalAggrScored
      .slice(0, 5)
      .map(x => x.entry);

    data[market].safe = finalSafe.map(n => (typeof n === 'string' ? { name: n } : n));
    data[market].aggressive = finalAggr.map(n => (typeof n === 'string' ? { name: n } : n));
    dedupeMarketBuckets(data[market]);

    log[market] = {
      safe: data[market].safe?.map(x => x.name) || [],
      aggressive: data[market].aggressive?.map(x => x.name) || []
    };
  }

  console.log('[SELECTED]', JSON.stringify(log, null, 2));

  // Log missing static mappings for future improvement
  const missingStatic = findMissingStaticMappings(data);
  if (missingStatic.length) {
    console.log('[INFO] Missing from static map (will auto-resolve):', missingStatic.join(', '));
  }

  const cache = await loadCache();
  let successCount = 0;

  // Collect sector and search URL information
  for (const market of Object.keys(data)) {
    const bucket = data[market];
    for (const group of ['safe', 'aggressive']) {
      const entries = bucket[group];
      if (!Array.isArray(entries)) continue;

      const updated = [];
      for (const entry of entries) {
        const rawName = typeof entry === 'string' ? entry : entry.name;
        const providedTicker = typeof entry === 'object' ? entry.ticker : null;
        const providedSector = typeof entry === 'object' ? entry.sector : null;
        let ticker = providedTicker ? canonSymbol(providedTicker) : null;
        let sector = providedSector || null;
        let displayName = rawName;

        try {
          const sym = canonSymbol(providedTicker || rawName);

          if (INDEX_NAME[sym] || INDEX_SECTOR[sym]) {
            ticker = ticker || sym;
            displayName = INDEX_NAME[sym] || rawName;
            sector = sector || INDEX_SECTOR[sym] || null;
          } else {
            if (ticker) {
              sector = sector || await fetchSectorByTicker(ticker, cache);
            } else {
              const res = await fetchSector(rawName, cache);
              ticker = res.ticker;
              sector = sector || INDEX_SECTOR[ticker] || res.sector;
            }
            displayName = INDEX_NAME[ticker] || (!looksLikeTicker(rawName) ? rawName : undefined) || rawName;
          }

          let searchUrl = null;
          try {
            searchUrl = await fetchSearchUrl(displayName, cache);
          } catch (e) {
            console.warn(`[SEARCH_URL_FAIL] ${rawName}: ${e.message}`);
          }

          const news = ticker ? (newsFeatures[ticker] || {}) : {};
          const trend = ticker ? (naverTrends[ticker] || {}) : {};
          const metrics = getMetricsForEntry(market, ticker || rawName) || getMetricsForEntry(market, rawName);
          // The price figures come from bars fetched now. They replace the pool file's figures,
          // also when they are unknown: a stored or filled-in return is never scored as today's.
          const measured = await measuredPriceMetrics(ticker);
          const enrichedMetrics = {
            ...metrics,
            ...measured,
            ...(newsFeatures[ticker] || {}),
            ...(naverTrends[ticker] || {})
          };
          // Without a single measured price figure the score would be built from fixed
          // stand-in values for 35 % of its weight, so it is left unknown ("—" on the page).
          const baseScore = hasMeasuredPrices(measured)
            ? recalculateAttractivenessScoreByRegion(
              market,
              ticker || sym || rawName,
              metrics ? enrichedMetrics : null,
              `${market}:${group}:${rawName}`
            )
            : null;

          const reputationScore = metrics?.reputationScore ?? news.reputationScore ?? null;
          const topKeywords = (metrics?.topKeywords && metrics.topKeywords.length)
            ? metrics.topKeywords
            : (news.topKeywords || []);
          const sentiment = Number.isFinite(metrics?.sentiment)
            ? +metrics.sentiment.toFixed(2)
            : (Number.isFinite(news.sentiment) ? +news.sentiment.toFixed(2) : 0);
          const blog = Number.isFinite(metrics?.blogScore)
            ? +metrics.blogScore.toFixed(2)
            : (Number.isFinite(metrics?.blogMentions)
                ? +metrics.blogMentions.toFixed(2)
                : (Number.isFinite(news.blogMentions) ? news.blogMentions|0 : 0));
          const naver = Number.isFinite(metrics?.naverScore)
            ? +metrics.naverScore.toFixed(2)
            : (Number.isFinite(metrics?.naverPopularity)
                ? +metrics.naverPopularity.toFixed(2)
                : (Number.isFinite(trend.naverPopularity) ? +trend.naverPopularity.toFixed(2) : 0));

          updated.push({
            name: displayName,
            sector,
            ticker,
            searchUrl,
            score: baseScore,
            // 5-day and 20-day change in %, from the same bars as the score. null when unknown.
            ret5: roundedReturn(measured.ret5),
            ret20: roundedReturn(measured.ret20),
            reasons: {
              reputationScore,
              topKeywords,
              signals: {
                sentiment,
                blog,
                naver
              }
            }
          });

          if (sector) successCount++;
        } catch (err) {
          console.error(`[ERROR] ${rawName}: ${err.message}`);
          const metrics = getMetricsForEntry(market, ticker || rawName) || getMetricsForEntry(market, rawName);
          // No fresh bars were read for this pick, so its price figures and its score are unknown.
          const baseScore = null;
          const sentiment = Number.isFinite(metrics?.sentiment) ? +metrics.sentiment.toFixed(2) : 0;
          const blog = Number.isFinite(metrics?.blogScore)
            ? +metrics.blogScore.toFixed(2)
            : (Number.isFinite(metrics?.blogMentions) ? +metrics.blogMentions.toFixed(2) : 0);
          const naver = Number.isFinite(metrics?.naverScore)
            ? +metrics.naverScore.toFixed(2)
            : (Number.isFinite(metrics?.naverPopularity) ? +metrics.naverPopularity.toFixed(2) : 0);
          // Every published item needs a ticker (tools/validate-recs.js). Without one the pick is
          // left out rather than failing the publish.
          if (ticker) {
            updated.push({ name: rawName, sector: null, ticker, searchUrl: null, score: baseScore, ret5: null, ret20: null, reasons: { reputationScore: null, topKeywords: [], signals: { sentiment, blog, naver } } });
          } else {
            console.warn(`[ERROR] ${rawName}: left out, no ticker`);
          }
          noteStatus(err);
        }

        if (consecutive429 >= 5) {
          throw new Error('Too many consecutive 429s, aborting');
        }
      }

      // Adaptive delay based on consecutive 429s
      const delay = consecutive429 >= 3 ? nextDelay() * 2 : nextDelay();
      await sleep(delay);

      data[market][group] = updated;
    }
    dedupeResolvedMarketTickers(data[market]);
  }

  try {
    await attachPrices(data, cache);
  } catch (e) {
    console.warn('[PRICE] Failed to enrich price data:', e?.message || e);
  }

  return { data, successCount };
}

// Main function
async function main() {
  if (FORCE) {
    console.log('[FORCE] Rebuilding recommendations');
  }

  let fresh = false;
  if (!FORCE) {
    fresh = await isFreshFile(OUT_FILE);
    if (fresh && SKIP_FRESH) {
      console.log('[SKIP] <6h, unchanged');
      return;
    }
    if (fresh) {
      console.log('[FRESH] <6h, rebuilding');
    }
  }

  try {
    const { data, successCount } = await tryFetchAndEnrich();

    const sorted = sortData(data);
    let out = { ...sorted, lastUpdated: nowKSTISO() };
    pruneEmptyMarkets(out);
    ensureNonEmpty(out);
    validateRecommendations(out);

    await writeAtomically(OUT_FILE, JSON.stringify(out, null, 2));
    console.log(`[SUCCESS] Wrote recommendations at ${out.lastUpdated} (sectors resolved: ${successCount})`);
  } catch (e) {
    console.warn('[FETCH ERROR]:', e?.message || e);

    // Fallback: rotation from existing data
    let prev = null;
    try {
      prev = JSON.parse(await fs.readFile(OUT_FILE, 'utf8'));
    } catch {}

    const pools = await loadPools();
    // No fresh bars were read in this run, so every score and return is unknown (see rotateFromPools).
    const rotated = sortData(rotateFromPools(pools, prev));
    let out = { ...rotated, lastUpdated: nowKSTISO() };
    pruneEmptyMarkets(out);
    ensureNonEmpty(out);
    validateRecommendations(out);

    await writeAtomically(OUT_FILE, JSON.stringify(out, null, 2));
    console.log('[FALLBACK] Used rotated selection due to fetch error');
  }
}

// Run the producer only when this file is the entry point, never on import.
if (IS_DIRECT_RUN) {
  main().catch(err => {
    console.error('[FATAL]', err);
    process.exit(1);
  });
}

// The enhanced quote path is only started by the explicit --enhanced flag (see
// enhancedBuildStockInfo above). A former unconditional copy of that path ran on
// every direct invocation and wrote its { lastUpdated, items } payload into
// recommendations.json, racing main() and breaking the page contract, so it was removed.
