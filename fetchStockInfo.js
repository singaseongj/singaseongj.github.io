// fetchStockInfo.js
// Writes recommendations.json (the 안전주 and 공격주 lists of the stock page) and
// data/market-trends.json. Every run measures all members of the KOSPI 200, the KOSDAQ list, the
// NASDAQ 100 and the S&P 500 (src/data/marketTable.js), scores them and picks the lists
// (src/scoring/attractiveness.js), and then adds the prices of the picks (attachPrices).
// A market that cannot be ranked keeps the picks of the previous file without a score, and so does
// every market when the run fails (keptLists). Only a market without earlier picks takes some from the
// pools (rotateFromPools). lastUpdated is the time of the Korean lists: a run that could not rank them leaves it
// as it was (recommendationsFile).
//
// Other programs read recommendations.json: never rename or remove a field, or change what it means.
//
//   node fetchStockInfo.js [--force] [--skip-fresh] [--refresh-pools]
//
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
import { measureSeries, nearestPricedBarIndex, sanitizeReturn } from './src/data/candleMetrics.js';
import { getCandles } from './src/data/candles.js';
import { fetchByTickers } from './src/data/quotes.js';
import { budgetSetting, createNaverClient, exchangeClock, readFundamentals, sessionOpen, writeFundamentals } from './src/data/naverStock.js';
import { MARKETS, buildMarketTables, loadMembers, marketTrends } from './src/data/marketTable.js';
import { LIST_SIZE, MARKET_RULES, SCORE_VERSION, coverageProblem, scoreMembers, selectLists } from './src/scoring/attractiveness.js';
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
const TRENDS_FILE = path.resolve(process.cwd(), 'data', 'market-trends.json');
const MEMBERS_DIR = fileURLToPath(new URL('./data/indexes', import.meta.url));
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const ARGS = new Set(process.argv.slice(2));
const FORCE = ARGS.has('--force');
const SKIP_FRESH = ARGS.has('--skip-fresh');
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
// Smallest market cap (USD) of a US 안전주.
const US_LARGE_CAP_SAFE_THRESHOLD = Number(process.env.US_LARGE_CAP_SAFE_THRESHOLD) || 1e11;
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

// 429 answers in a row, for the log.
let consecutive429 = 0;

// Per-request timeout so one hung connection cannot stall the whole run.
const FETCH_TIMEOUT_MS = 20_000;
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);

// msLeft gives the time that all tries together may still take.
async function fetchWithRetry(url, options = {}, { retries = 3, base = 800, jitter = true, msLeft = () => Infinity } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, msLeft()))), ...options });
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
      if (backoff >= msLeft()) break;
      console.log(`[RETRY] ${attempt + 1}/${retries} after ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

/**
 * The time that the price lookups of a run may take together: PRICE_BUDGET_MS, or 120 seconds. The lists
 * are written after them, and the publish job gives the whole script 420 seconds.
 * msLeft() is the time left, and spent() is true once nothing more may be asked. wait(work) waits for
 * work() until it is done or the time is up, whichever comes first.
 */
export function createPriceBudget(ms = budgetSetting('PRICE_BUDGET_MS', 120_000)) {
  const end = Date.now() + ms;
  let reported = false;
  const msLeft = () => Math.max(0, end - Date.now());
  return {
    msLeft,
    spent() {
      if (msLeft() > 0) return false;
      if (!reported) console.warn(`[PRICE] the budget of ${Math.round(ms / 1000)} s is used up; the lookups that are left are skipped`);
      reported = true;
      return true;
    },
    async wait(work) {
      if (this.spent()) return;
      let timer;
      const timeUp = new Promise(resolve => { timer = setTimeout(resolve, msLeft()); });
      try {
        await Promise.race([work(), timeUp]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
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

function createKisGuard(label, priceBudget) {
  const start = Date.now();
  let errors = 0;
  let aborted = false;
  const budget = Number.isFinite(KIS_BUDGET_MS) ? KIS_BUDGET_MS : 0;
  const maxErrors = Number.isFinite(KIS_MAX_ERRORS) ? KIS_MAX_ERRORS : 0;

  function shouldAbort() {
    if (aborted || priceBudget.spent()) return true;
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

// Yahoo writes a US share class with a dash: BRK-B for BRK.B.
export function yahooSymbol(ticker) {
  return isKrxTicker(ticker) ? ticker : String(ticker).replace('.', '-');
}

async function fetchHistoricalPriceYahoo(ticker, targetDate, { msLeft }) {
  const targetMs = targetDate.getTime();
  const period1 = Math.floor((targetMs - PRICE_WINDOW_DAYS * DAY_MS) / 1000);
  const period2 = Math.floor((targetMs + PRICE_WINDOW_DAYS * DAY_MS) / 1000);
  if (!(Number.isFinite(period1) && Number.isFinite(period2) && period2 > period1)) {
    throw new Error('invalid period for historical price');
  }

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(ticker))}?interval=1d&period1=${period1}&period2=${period2}`;
  const res = await fetchWithRetry(url, { headers: HEADERS_JSON }, { msLeft });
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

async function fetchHistoricalPricesYahooBatch(tickers, targetDate, priceBudget, out) {
  const queue = [...new Set((tickers || []).filter(Boolean))];
  const workers = Math.min(Math.max(1, PRICE_HISTORY_CONCURRENCY), queue.length);

  async function worker() {
    while (true) {
      const sym = priceBudget.spent() ? null : queue.shift();
      if (!sym) break;
      try {
        const hist = await fetchHistoricalPriceYahoo(sym, targetDate, priceBudget);
        if (hist) out[sym] = hist;
      } catch (e) {
        console.warn(`[PRICE] ${sym} 1y lookup failed: ${e.message}`);
      }
      await sleep(150);
    }
  }

  await Promise.all(Array.from({ length: workers }, worker));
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

// The close nearest to targetDate for every ticker, as { price, timestamp }. Each one is written into `out`
// as it is found, so the ones found before the price budget ends count.
async function fetchHistoricalPricesBatch(tickers, targetDate, cache, priceBudget, out) {
  const uniqueTickers = [...new Set((tickers || []).filter(Boolean))];
  if (!uniqueTickers.length) return;
  const fallback = [];
  const kisEnabled = hasKisCredentials();
  const kisGuard = createKisGuard('KIS:history', priceBudget);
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
  if (fallbackSymbols.length) await fetchHistoricalPricesYahooBatch(fallbackSymbols, targetDate, priceBudget, out);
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

/**
 * The newest session ("YYYY-MM-DD") that a price with this time can belong to. Midnight UTC is the stamp
 * of a daily bar and names its session, also for a US bar from KIS. Any other time belongs to the session
 * of its day at the exchange once that has opened, and to an earlier session before.
 */
export function newestSessionOf(priceAsOf, country) {
  if (/T00:00:00(?:\.0+)?Z$/.test(priceAsOf)) return priceAsOf.slice(0, 10);
  const at = Date.parse(priceAsOf);
  const day = exchangeClock(country, at).day.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  return at >= Date.parse(sessionOpen(country, day)) ? day : new Date(Date.parse(day) - DAY_MS).toISOString().slice(0, 10);
}

/**
 * The price fields that replace those of `info`, or null when its price stays as it is.
 * lastClose is the pick's last close in the table of its market, { close, day, country }, read in this
 * run, and previous its item in the previous file. Either can be missing.
 * - A price that this run looked up stays, unless it is from an earlier session than the last close: a
 *   provider can be a day behind. Then the last close takes its place, dated like a daily bar.
 * - Without such a price the last close is taken, or the previous price (lastGoodPriceFields) when
 *   there is no last close or that price is from a later session.
 */
export function settledPriceFields(info, { lastClose = null, previous = null, nowMs = Date.now() } = {}) {
  const country = lastClose?.country;
  const asOf = lastClose && sessionOpen(country, lastClose.day);
  const close = lastClose && { currentPrice: lastClose.close, currentPriceAsOf: asOf, priceAsOf: asOf };
  if (isValidPrice(Number(info?.currentPrice))) {
    const isOlder = close && isValidTimestamp(info.currentPriceAsOf) && newestSessionOf(info.currentPriceAsOf, country) < lastClose.day;
    return isOlder ? close : null;
  }
  const carried = lastGoodPriceFields(info, previous, nowMs);
  return close && !(carried && newestSessionOf(carried.priceAsOf, country) > lastClose.day) ? close : carried;
}

// Every pick of the lists, one list after the other.
const picksOf = data => Object.values(data ?? {}).flatMap(market => ['safe', 'aggressive'].flatMap(list => (Array.isArray(market?.[list]) ? market[list] : [])));

/**
 * Fills the price fields of every pick: currentPrice with its time (priceAsOf), the price of a year ago
 * with its day, and the currency. A price that nobody gives is null.
 * lastCloses holds the last closes of the market tables by ticker. The lookups end with the price
 * budget. What they have not found by then comes from the last closes and the previous file.
 */
async function attachPrices(data, cache, { lastCloses = new Map(), priceBudget = createPriceBudget() } = {}) {
  const picks = picksOf(data);
  const list = [...new Set(picks.map(pick => pick.ticker).filter(Boolean))];
  if (!list.length) return;

  const now = new Date();
  const previousPrices = await loadPreviousPricesByTicker();
  const cacheRef = cache || {};
  const priceMap = {}; // from quotes and KIS
  const lastBars = {}; // for the picks without one: the newest daily bar
  const yearAgo = {};
  try {
    await priceBudget.wait(async () => {
      await lookUpQuotes(list, priceMap, { now, cacheRef, priceBudget });
      await fetchHistoricalPricesBatch(list, new Date(now.getTime() - PRICE_LOOKBACK_DAYS * DAY_MS), cacheRef, priceBudget, yearAgo);
      const missing = list.filter(symbol => !isValidPrice(priceMap[symbol]?.currentPrice));
      await fetchHistoricalPricesBatch(missing, now, cacheRef, priceBudget, lastBars);
    });
  } catch (e) {
    console.warn('[PRICE] the lookups ended early:', e?.message || e);
  }

  const isoTime = timestamp => (Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null);
  const settled = [];
  for (const symbol of list) {
    const info = (priceMap[symbol] ??= {});
    const previous = previousPrices[symbol];
    if (!isValidPrice(info.currentPrice) && isValidPrice(Number(lastBars[symbol]?.price))) {
      info.currentPrice = Number(lastBars[symbol].price);
      info.currentPriceAsOf = isoTime(lastBars[symbol].timestamp) ?? now.toISOString();
    }
    const fields = settledPriceFields(info, { lastClose: lastCloses.get(symbol), previous });
    if (fields) {
      Object.assign(info, fields);
      settled.push(symbol);
    }
    if (isValidPrice(Number(yearAgo[symbol]?.price))) {
      info.price1yAgo = Number(yearAgo[symbol].price);
      info.price1yDate = isoTime(yearAgo[symbol].timestamp);
    } else if (isValidPrice(previous?.price1yAgo)) {
      info.price1yAgo = previous.price1yAgo;
      info.price1yDate = previous.price1yDate;
    }
    info.currency ||= previous?.priceCurrency || deriveCurrency(symbol);
  }
  if (settled.length) console.log(`[PRICE] no newer price found for ${settled.length} picks; they show their last close or the previous price: ${settled.join(', ')}`);

  for (const pick of picks) {
    const info = priceMap[pick.ticker];
    Object.assign(pick, currentPriceFields(info), {
      price1yAgo: info?.price1yAgo ?? null,
      price1yDate: info?.price1yDate ?? null,
      priceCurrency: info?.currency ?? deriveCurrency(pick.ticker),
    });
  }
}

// Looks up the current price of every symbol in list, from quotes and then from KIS, and writes the
// price records into priceMap.
async function lookUpQuotes(list, priceMap, { now, cacheRef, priceBudget }) {
  const kisEnabled = hasKisCredentials();
  let cacheDirty = false;
  let quotes = [];
  try {
    quotes = await fetchByTickers(list);
  } catch (e) {
    console.warn('[PRICE] failed to fetch quotes:', e.message || e);
  }
  for (const q of quotes) {
    if (!q?.symbol) continue;
    const info = priceInfoFromQuote(q, now);
    if (!isValidPrice(info.currentPrice) && !isValidPrice(info.previousClose)) continue;
    priceMap[q.symbol] = info;
  }

  if (kisEnabled) {
    const kisGuard = createKisGuard('KIS:realtime', priceBudget);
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

// The pool builder's own score of a pool entry, which ranks the fallback rotation, or null. It is
// not the 매력점수 and is never published.
export function poolScore(market, name) {
  const score = getMetricsForEntry(market, name)?.score;
  return Number.isFinite(score) ? score : null;
}

// Time the requests for daily bars of single picks may take in all. They are made only for the picks
// of a market whose table could not be measured, so after Naver has already used up its own time,
// and the step must end within the 420 s it has in the publish job. The picks left count as unknown.
export const FRESH_BARS_BUDGET_MS = Number(process.env.FRESH_BARS_BUDGET_MS || 30_000);
const freshBarsSpent = { ms: 0 };

/**
 * The 5-day and 20-day return (%) of one pick from daily bars fetched now, as { ret5, ret20 }. Both
 * are null when no provider answers, when the bars are not current (measureSeries: a suspended or
 * delisted stock), or when the run's time budget for these requests is used up. The pool metrics
 * file is not used: its returns can be days old or filled in.
 * candles, now, budgetMs and spent are for tests.
 */
export async function measuredReturns(ticker, { candles = getCandles, now = () => Date.now(), budgetMs = FRESH_BARS_BUDGET_MS, spent = freshBarsSpent } = {}) {
  const unknown = { ret5: null, ret20: null };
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
    return { ret5: measured.ret5, ret20: measured.ret20 };
  } catch (err) {
    console.warn(`[RETURNS] ${ticker}: no fresh daily bars (${err?.message || err})`);
    return unknown;
  } finally {
    spent.ms += Date.now() - started;
  }
}

// A figure rounded to two decimals for the output file, or null.
function rounded(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

// A return in % as rounded, or null. A loss of 100 % or more is a missing close, not a return.
const roundedReturn = value => rounded(sanitizeReturn(value));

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

// The price fields of an item before attachPrices fills them in.
const noPrices = ticker => ({ currentPrice: null, priceAsOf: null, price1yAgo: null, price1yDate: null, priceCurrency: deriveCurrency(ticker) });

// A pick that this run did not rank, as an item of recommendations.json. Nothing that was measured in
// an earlier run is shown as today's: its score, returns, parts and figures are null.
function unrankedItem(market, { name, ticker, sector = null, searchUrl = null }) {
  return {
    name, sector, ticker, searchUrl,
    score: null, ret5: null, ret20: null, factors: null, figures: null, flags: [],
    reasons: reasonsOf(market, { ticker, name }),
    ...noPrices(ticker),
  };
}

// The usable picks of a list in the previous file, as unranked items.
function previousItems(market, list) {
  return (Array.isArray(list) ? list : [])
    .filter(e => e && typeof e.name === 'string' && e.name.trim() && typeof e.ticker === 'string' && e.ticker.trim())
    .slice(0, LIST_SIZE)
    .map(e => unrankedItem(market, { name: e.name, ticker: e.ticker, sector: typeof e.sector === 'string' ? e.sector : null, searchUrl: typeof e.searchUrl === 'string' ? e.searchUrl : null }));
}

/**
 * Picks for the markets of `pools`, for a market that could not be ranked and has no earlier picks: five
 * per list, rotated from the top of its pool. Pool entries may be names or objects with name and ticker
 * (pools-trendy.json). An entry whose ticker cannot be found from the maps is left out, because every
 * published item needs one, and so is one of KOSPI or KOSDAQ without a Korean ticker. Companies are
 * compared with companyKeyForEntry, so one company is not picked twice in a market. A market without a
 * usable entry is left out.
 */
export function rotateFromPools(pools, { seed = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) } = {}) {
  const out = {};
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
        if (MARKETS[market]?.country === 'KR' && !/^[0-9A-Z]{6}\.K[SQ]$/.test(ticker)) return;
        candidates.push({ name, ticker, key, idx, score: poolScore(market, name) });
      });
      // Prioritize higher-scoring names, then rotate deterministically within the top window.
      // This avoids selecting too many low-score names when a bucket is large.
      candidates.sort((a, b) => {
        const sa = Number.isFinite(a.score) ? a.score : -Infinity;
        const sb = Number.isFinite(b.score) ? b.score : -Infinity;
        if (sb !== sa) return sb - sa;
        return a.idx - b.idx;
      });
      const topPoolSize = Math.max(LIST_SIZE, Number(process.env.ROTATION_TOP_POOL || 12));
      const picked = pickDeterministic(candidates.slice(0, topPoolSize), LIST_SIZE, `${seed}:${market}:${bucket}`);
      for (const c of picked) chosenKeys.add(c.key);
      rotated[bucket] = picked.map(c => unrankedItem(market, {
        name: INDEX_NAME[c.ticker] || c.name,
        ticker: c.ticker,
        sector: INDEX_SECTOR[c.ticker] || null,
      }));
    }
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

// Leaves out the US markets without picks. KOSPI and KOSDAQ always stay, because other programs read
// them: with empty lists the file fails its check (tools/validate-recs.js), and the last good one stays.
function pruneEmptyMarkets(out) {
  for (const m of Object.keys(out)) {
    if (m === 'lastUpdated' || MARKETS[m]?.country === 'KR') continue;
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

function stripLegalSuffixForDedup(name) {
  return (name || '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/[,.]?\s+(Inc|Corp|Ltd|LLC|LLP|PLC|AG|SA|NV|SE|Co|Company|Group|Holdings?|Incorporated|Limited|Partners?|Trust|Bancorp|Bancshares|Financial|Technologies|Technology|Solutions|Services|Industries|International|Worldwide|Entertainment|Communications|Systems|Networks?|Energy|Resources?|Healthcare|Pharmaceuticals?|Biosciences?|Therapeutics?|Laboratories?|Labs?)\b.*/i, '')
    .replace(/\.com$/i, '')
    .trim();
}

/**
 * One key per company, so a ticker and the company's name count as the same candidate.
 * A pool can hold a company twice, as "CPRT" and as "Copart", and an index can hold two share
 * classes of one, as GOOG and GOOGL. A market lists each company once.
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

// === Lists from the market tables ==========================================
// The score, the factors, the figures, the returns and the sector of a pick all come from its row in
// the table of its market, so they always belong together.

const rulesOf = market => ({
  ...MARKET_RULES[market],
  ...(MARKET_RULES[market].safeMinCap ? { safeMinCap: US_LARGE_CAP_SAFE_THRESHOLD } : {}),
});

const nameOf = row => INDEX_NAME[canonSymbol(row.ticker)] || row.name;

// What is known about the interest in a member: its Naver search popularity, unless the trends file
// only carried an older one over (stale), and its number of Google news items (0 is "not found").
function attentionOf(market, { symbol, name }) {
  const trend = naverTrends?.perSymbol?.[symbol];
  const metrics = getMetricsForEntry(market, name) || getMetricsForEntry(market, symbol);
  return {
    naverPopularity: trend && !trend.stale ? trend.naverPopularity : null,
    googleNewsCount: metrics?.googleNewsCount ?? null,
  };
}

// News, search and reputation signals of a pick, from the pool metrics and the news features.
function reasonsOf(market, { ticker, name }) {
  const news = newsFeatures[ticker] || {};
  const metrics = getMetricsForEntry(market, ticker) || getMetricsForEntry(market, name) || {};
  const first = (...values) => rounded(values.find(value => Number.isFinite(value))) ?? 0;
  return {
    reputationScore: metrics.reputationScore ?? news.reputationScore ?? null,
    topKeywords: metrics.topKeywords?.length ? metrics.topKeywords : (news.topKeywords || []),
    signals: {
      sentiment: first(metrics.sentiment, news.sentiment),
      blog: first(metrics.blogScore, metrics.blogMentions, news.blogMentions),
      naver: first(metrics.naverScore, metrics.naverPopularity, naverTrends?.perSymbol?.[ticker]?.naverPopularity),
    },
  };
}

/**
 * A scored row of a market table as an item of recommendations.json, still without its prices.
 * oneClass is true for a share class of a company that has others: Naver gives the market cap of the
 * class alone, which is good enough to rank by size but is not the value of the company, so it is left out.
 */
export function recommendationItem(row, { name = row.name, searchUrl = null, reasons = null, oneClass = false } = {}) {
  const share = value => (value === null ? null : Math.round(value * 100));
  return {
    name,
    sector: row.sector,
    ticker: row.ticker,
    searchUrl,
    score: row.score,
    ret5: roundedReturn(row.ret5),
    ret20: roundedReturn(row.ret20),
    factors: { trend: share(row.trend), value: share(row.value), stability: share(row.stability), attention: share(row.attention) },
    figures: {
      ret60: roundedReturn(row.ret60),
      fromHigh: rounded(row.fromHigh),
      vol60: rounded(row.vol60),
      marketCap: oneClass ? null : row.marketCap,
      loss: row.loss,
      per: row.per,
      forwardPer: row.forwardPer,
      pbr: row.pbr,
      dividendYield: row.dividendYield,
      targetUpside: rounded(row.targetUpside),
      sectorRet20: rounded(row.sectorRet20),
    },
    flags: row.flags,
    reasons,
    ...noPrices(row.ticker),
  };
}

// Tells the rows whose market cap is that of one share class: the ticker names a class (BRK.B), or the
// lists hold two classes of the company (GOOG and GOOGL).
function shareClassCheck(tables) {
  const tickers = new Map(); // company -> its tickers
  for (const [market, rows] of Object.entries(tables)) {
    for (const row of rows) {
      const company = companyKeyForEntry(market, row);
      tickers.set(company, new Set(tickers.get(company)).add(row.ticker));
    }
  }
  return (market, row) => /[.-][A-Z]$/.test(row.ticker) || tickers.get(companyKeyForEntry(market, row)).size > 1;
}

// The scored rows and the two lists of a market, or { problem } when it cannot be ranked: too few of its members
// were measured (coverageProblem), or a list would be empty. With bars of half a year, for example, every stock
// looks too new for 안전주, and an empty list must not take the place of the earlier picks.
function rankMarket(market, rows, { companyKey, previous, log }) {
  const problem = coverageProblem(rows);
  if (problem) return { problem };
  const rules = rulesOf(market);
  const scored = scoreMembers(rows, rules);
  const lists = selectLists(scored, rules, { previous, companyKey, market, log });
  const empty = Object.keys(lists).filter(bucket => !lists[bucket].length);
  return empty.length ? { problem: `no stock for the list ${empty.join(' and ')}` } : { scored, lists };
}

/**
 * The lists of every market from its table, as { data, trends }: data is { market: { safe,
 * aggressive } } of items without prices, trends the entries of data/market-trends.json.
 * A market that cannot be ranked (rankMarket) keeps the picks of the
 * previous file without a score, with their returns measured now where that is possible, and has no
 * entry in trends. A market without previous picks takes them from the pools.
 * previous is the parsed previous file or null. The other options are for tests.
 */
export async function recommendFromTables(tables, previous, {
  searchUrlOf = async () => null,
  returnsOf = measuredReturns,
  loadPoolsFor = async () => null,
  log = message => console.log(message),
  warn = message => console.warn(message),
} = {}) {
  const data = {};
  const trends = {};
  const isOneClass = shareClassCheck(tables);
  for (const [market, rows] of Object.entries(tables)) {
    const companyKey = row => companyKeyForEntry(market, row);
    const { problem, scored, lists } = rankMarket(market, rows, {
      previous: previous?.scoreVersion === SCORE_VERSION ? previous[market] : null,
      companyKey, log: message => log(`[SELECT] ${message}`),
    });
    if (problem) {
      warn(`[TABLE] ${market}: ${problem}; the previous picks are kept without a score`);
      data[market] = await unrankedLists(market, previous?.[market], loadPoolsFor);
      const measured = new Map(rows.filter(row => row.ret20 !== null).map(row => [row.ticker, row]));
      for (const item of [...data[market].safe, ...data[market].aggressive]) {
        const returns = measured.get(item.ticker) ?? await returnsOf(item.ticker);
        Object.assign(item, { ret5: roundedReturn(returns.ret5), ret20: roundedReturn(returns.ret20) });
      }
      continue;
    }
    data[market] = { safe: [], aggressive: [] };
    for (const [bucket, picks] of Object.entries(lists)) {
      for (const row of picks) {
        // One after the other: each new link is stored in ticker-cache.json.
        const searchUrl = await searchUrlOf(nameOf(row));
        data[market][bucket].push(recommendationItem(row, { name: nameOf(row), searchUrl, reasons: reasonsOf(market, row), oneClass: isOneClass(market, row) }));
      }
      log(`[SELECTED] ${market} ${bucket}: ${data[market][bucket].map(item => `${item.name} ${item.score}`).join(', ')}`);
    }
    trends[market] = marketTrends(scored, { companyKey, nameOf });
  }
  return { data, trends };
}

// The previous picks of a market that could not be ranked, or picks from its pool when it has none.
async function unrankedLists(market, previousMarket, loadPoolsFor) {
  const lists = { safe: previousItems(market, previousMarket?.safe), aggressive: previousItems(market, previousMarket?.aggressive) };
  if (lists.safe.length || lists.aggressive.length) return lists;
  const pool = (await loadPoolsFor())?.[market];
  return rotateFromPools({ [market]: pool })[market] ?? lists;
}

// The score version of a file whose picks all come from the previous one: that file's own, so the next run holds
// on to picks of these rules, and only to those.
const keptVersion = previous => (previous?.scoreVersion === SCORE_VERSION ? SCORE_VERSION : undefined);

/**
 * The lists of a run that failed before it could rank anything, as { data, scoreVersion }. Every market
 * keeps the picks of the previous file, and only one without any takes them from its pool: a fault of
 * the script or of a source is no reason to show other companies.
 */
export async function keptLists(previous, { loadPoolsFor = async () => null } = {}) {
  const data = {};
  for (const market of Object.keys(MARKETS)) data[market] = await unrankedLists(market, previous?.[market], loadPoolsFor);
  return { data, scoreVersion: keptVersion(previous) };
}

/**
 * The content of data/market-trends.json. A market without a new entry keeps the one of the previous
 * file, marked stale: true.
 */
export function trendsFile(trends, previous, lastUpdated) {
  const markets = {};
  for (const market of Object.keys(MARKETS)) {
    const last = previous?.markets?.[market];
    if (trends[market]) markets[market] = trends[market];
    else if (last && typeof last === 'object') markets[market] = { ...last, stale: true };
  }
  return { lastUpdated, markets };
}

// The last close of every member with current bars, by ticker, for settledPriceFields.
const lastClosesOf = tables => new Map(Object.entries(tables).flatMap(([market, rows]) => rows
  .filter(row => row.close !== null)
  .map(row => [row.ticker, { close: row.close, day: row.day, country: MARKETS[market].country }])));

// Measures the markets, picks the lists and adds the prices of the picks. previous is the previous file.
async function buildRecommendations(previous) {
  const client = createNaverClient();
  const fundamentals = await readFundamentals();
  const tables = await buildMarketTables(await loadMembers(MEMBERS_DIR), { client, cache: fundamentals, attentionOf });
  const { requests, failed, skipped } = client.stats;
  console.log(`[NAVER] ${requests} requests, ${failed} failed, ${skipped} not made`);
  try {
    await writeFundamentals(fundamentals);
  } catch (e) {
    console.warn('[NAVER] the figures could not be stored:', e?.message || e);
  }

  const cache = await loadCache();
  const { data, trends } = await recommendFromTables(tables, previous, {
    searchUrlOf: name => fetchSearchUrl(name, cache),
    loadPoolsFor: loadPools,
  });
  await addPrices(data, cache, { lastCloses: lastClosesOf(tables) });
  return { data, trends };
}

// attachPrices, whose failure leaves the prices unknown and never stops the lists.
async function addPrices(data, cache, options) {
  try {
    await attachPrices(data, cache, options);
  } catch (e) {
    console.warn('[PRICE] Failed to enrich price data:', e?.message || e);
  }
}

// The output file: the markets in name order, the score version (none when undefined) and lastUpdated. The time is
// new only when KOSPI and KOSDAQ were both ranked, and otherwise the one of the previous file: other programs read
// the Korean lists and tell by it whether these are new, and so does publish-watchdog.yml. The page says of every
// list by itself when it was not ranked.
function recommendationsFile(data, scoreVersion, previous) {
  const markets = sortData(data);
  pruneEmptyMarkets(markets);
  if (totalCount(markets) === 0) throw new Error('No recommendations produced (all markets empty)');
  const isRanked = market => picksOf({ [market]: markets[market] }).some(pick => pick.score !== null);
  const isNew = Object.keys(MARKETS).filter(market => MARKETS[market].country === 'KR').every(isRanked);
  return { ...markets, scoreVersion, lastUpdated: (isNew ? null : previous?.lastUpdated) ?? nowKSTISO() };
}

async function writeTrends(trends, lastUpdated) {
  try {
    const file = trendsFile(trends, await loadJsonSafe(TRENDS_FILE), lastUpdated);
    await writeAtomically(TRENDS_FILE, JSON.stringify(file, null, 2));
  } catch (e) {
    // The lists are already written and stay valid without the trends.
    console.warn('[TRENDS] data/market-trends.json could not be written:', e?.message || e);
  }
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

  const previous = await loadJsonSafe(OUT_FILE);
  let out;
  let trends = {};
  try {
    const built = await buildRecommendations(previous);
    const isRanked = Object.keys(built.trends).length > 0;
    out = recommendationsFile(built.data, isRanked ? SCORE_VERSION : keptVersion(previous), previous);
    trends = built.trends;
  } catch (e) {
    console.warn('[FETCH ERROR]:', e?.message || e);
    const kept = await keptLists(previous, { loadPoolsFor: loadPools });
    await addPrices(kept.data, await loadCache());
    out = recommendationsFile(kept.data, kept.scoreVersion, previous);
    console.log('[FALLBACK] Nothing could be ranked: the previous picks stay, without a score');
  }
  await writeAtomically(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`[SUCCESS] Wrote recommendations of ${out.lastUpdated}`);
  await writeTrends(trends, out.lastUpdated);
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
