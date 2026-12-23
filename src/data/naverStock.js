// src/data/naverStock.js
// Daily bars and valuation figures of single stocks from Naver's stock API (no key), for the
// market tables of src/data/marketTable.js.
//
//   Korean figures   m.stock.naver.com/api/stock/{6 digits}/integration
//   US figures       api.stock.naver.com/stock/{Naver code}/basic
//   US codes         ac.stock.naver.com/ac?q={symbol}      AAPL -> AAPL.O, BRK.B -> BRKb
//   daily bars       api.stock.naver.com/chart/{domestic|foreign}/item/{code}/day
//   industry names   m.stock.naver.com/api/stocks/industry
//
// Rules:
// - A figure that Naver does not give ("N/A", a missing field, a text that is not one number)
//   is null. A request that fails gives null too. Nothing is read as zero and nothing is invented.
// - All requests of a run share one client (createNaverClient): at most 10 at a time, 8 seconds
//   each, two more tries, and a time budget for the whole run (NAVER_BUDGET_MS). What is left
//   when the budget is used up counts as unknown.
// - Figures and codes are kept in data/cache/fundamentals.json, which the publish job stores with
//   actions/cache and never commits. Bars are not kept: a price must come from this run.
// - The Korean closes are not the official ones of 15:30: they include the trading after hours.
//   For 20 stocks over the last 62 sessions of 2026 they differed from Yahoo's by 0.5 % in the
//   median, by more than 4 % on one day in a hundred, and once by 21 % (456160 on 10-19). Returns
//   are computed within this series only, so they never mix the two. US closes agree with Yahoo's.
import fs from 'node:fs/promises';
import path from 'node:path';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const FUNDAMENTALS_CACHE_FILE = path.join('data', 'cache', 'fundamentals.json');
// Figures younger than this are used without a request.
export const FIGURES_FRESH_MS = 20 * HOUR_MS;
// When the request fails, figures up to this age are used, with the time they were fetched.
export const FIGURES_MAX_AGE_MS = 14 * DAY_MS;
export const NAVER_CONCURRENCY = 10;
export const NAVER_TIMEOUT_MS = 8000;
export const NAVER_RETRIES = 2;
const DEFAULT_BUDGET_MS = 150_000;
// After this many failures in a row a host is taken to be down and is not asked again in the run.
// Without it an outage would use up the whole budget with requests that time out.
const MAX_FAILURES_IN_A_ROW = 30;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36',
  Accept: 'application/json',
};

const isNumber = value => typeof value === 'number' && Number.isFinite(value);

// ---------- Parsers ----------

/**
 * The number in a Naver text with at most one unit: "5.72배" is 5.72, "-1,129원" is -1129,
 * "3.31%" is 3.31, "+277,367" is 277367. Anything else ("N/A", "-", "", "4조 7,860억") is null.
 */
export function parseNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const match = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(?:배|원|%)?$/.exec(value.trim().replace(/\u2212/g, '-'));
  if (!match) return null;
  const number = Number(match[2].replace(/,/g, '') + (match[3] ?? ''));
  return match[1] === '-' && number !== 0 ? -number : number;
}

/**
 * A won amount in 조 (1e12) and 억 (1e8): "1,064조 227억" is 1064022700000000, "954억" is
 * 95400000000. An amount without a unit, an amount of zero and any other text are null.
 */
export function parseWonAmount(value) {
  if (typeof value !== 'string') return null;
  const match = /^(?:([\d,.]+)\s*조)?\s*(?:([\d,.]+)\s*억)?\s*원?$/.exec(value.trim());
  if (!match || (match[1] === undefined && match[2] === undefined)) return null;
  const [trillions, hundredMillions] = [match[1], match[2]].map(text => (text === undefined ? 0 : parseNumber(text)));
  if (trillions === null || hundredMillions === null) return null;
  const won = Math.round(trillions * 1e12 + hundredMillions * 1e8);
  return won > 0 ? won : null;
}

const positive = value => (isNumber(value) && value > 0 ? value : null);

// The values of a [{ code, value }] list by code, or null when the answer has no such list.
function valuesByCode(list) {
  if (!Array.isArray(list) || !list.length) return null;
  return Object.fromEntries(list.filter(entry => typeof entry?.code === 'string').map(entry => [entry.code, entry.value]));
}

// The figures of one stock with every field unknown. All parsers and the cache use this shape.
const NO_FIGURES = Object.freeze({
  marketCap: null, // in the currency of the listing: KRW or USD
  per: null,
  eps: null,
  forwardPer: null, // from analysts' estimates, Korean stocks only; negative for an expected loss
  pbr: null,
  dividendYield: null, // %
  target: null, // analysts' mean price target, Korean stocks only
  industry: null, // Naver's industry number, Korean stocks only
  flows: null, // [{ date, foreign, institution, close }], newest first, Korean stocks only
});

/** Figures from an answer of /api/stock/{code}/integration, or null when it is not one. */
export function parseKrFigures(json) {
  const info = valuesByCode(json?.totalInfos);
  if (!info) return null;
  const flows = (Array.isArray(json.dealTrendInfos) ? json.dealTrendInfos : [])
    .map(row => ({
      date: typeof row?.bizdate === 'string' && /^\d{8}$/.test(row.bizdate) ? row.bizdate : null,
      foreign: parseNumber(row?.foreignerPureBuyQuant),
      institution: parseNumber(row?.organPureBuyQuant),
      close: positive(parseNumber(row?.closePrice)),
    }))
    .filter(row => row.date !== null)
    .sort((a, b) => b.date.localeCompare(a.date));
  return {
    ...NO_FIGURES,
    marketCap: parseWonAmount(info.marketValue),
    per: parseNumber(info.per),
    eps: parseNumber(info.eps),
    forwardPer: parseNumber(info.cnsPer),
    pbr: parseNumber(info.pbr),
    dividendYield: parseNumber(info.dividendYieldRatio),
    target: positive(parseNumber(json.consensusInfo?.priceTargetMean)),
    industry: /^\d+$/.test(String(json.industryCode ?? '')) ? String(json.industryCode) : null,
    flows,
  };
}

/** Figures from an answer of /stock/{code}/basic, or null when it is not one. */
export function parseUsFigures(json) {
  const info = valuesByCode(json?.stockItemTotalInfos);
  if (!info) return null;
  return {
    ...NO_FIGURES,
    marketCap: positive(parseNumber(json.marketValueFullRaw)),
    per: parseNumber(info.per),
    eps: parseNumber(info.eps),
    pbr: parseNumber(info.pbr),
    dividendYield: parseNumber(info.dividendYieldRatio),
  };
}

// The member lists write a share class as BRK.B, Naver as "BRK B".
const symbolKey = value => String(value ?? '').trim().toUpperCase().replace(/[\s./-]+/g, '.');

/** Naver's code of a US symbol from a search answer, or null when the symbol is not in it. */
export function parseUsCode(json, symbol) {
  const wanted = symbolKey(symbol);
  const hit = (Array.isArray(json?.items) ? json.items : [])
    .find(item => item?.nationCode === 'USA' && symbolKey(item.code) === wanted);
  return typeof hit?.reutersCode === 'string' && hit.reutersCode ? hit.reutersCode : null;
}

/** Industry names by number from an answer of /api/stocks/industry, or null when it has none. */
export function parseIndustryNames(json) {
  const names = Object.fromEntries((Array.isArray(json?.groups) ? json.groups : [])
    .filter(group => /^\d+$/.test(String(group?.no ?? '')) && typeof group.name === 'string' && group.name.trim())
    .map(group => [String(group.no), group.name.trim()]));
  return Object.keys(names).length ? names : null;
}

const EXCHANGES = {
  KR: { timeZone: 'Asia/Seoul', closeMinutes: 15 * 60 + 30 },
  US: { timeZone: 'America/New_York', closeMinutes: 16 * 60 },
};
const clockFormats = Object.fromEntries(Object.entries(EXCHANGES).map(([country, { timeZone }]) => [country, new Intl.DateTimeFormat('en-US', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})]));

/**
 * The wall clock at the exchange of a country ("KR" or "US") at a time in milliseconds:
 * { day: "YYYYMMDD", minutes since midnight, offsetSeconds: UTC offset, closeMinutes }.
 */
export function exchangeClock(country, nowMs) {
  const p = Object.fromEntries(clockFormats[country].formatToParts(new Date(nowMs)).map(part => [part.type, part.value]));
  const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
  return {
    day: `${p.year}${p.month}${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
    offsetSeconds: local - Math.floor(nowMs / 1000),
    closeMinutes: EXCHANGES[country].closeMinutes,
  };
}

/**
 * A chart answer as { c: closes, v: volumes, t: bar times, gmtoffset }, the shape that
 * alignSeries and measureSeries (candleMetrics.js) read, or null when it holds no bar. Naver
 * dates a bar by its session day only, so each bar is placed at noon of that day at the
 * exchange. Prices and volumes are passed on as they came: alignSeries checks them.
 */
export function parseBars(json, country, nowMs) {
  const rows = (Array.isArray(json) ? json : []).filter(row => /^\d{8}$/.test(String(row?.localDate ?? '')));
  if (!rows.length) return null;
  const { offsetSeconds } = exchangeClock(country, nowMs);
  return {
    c: rows.map(row => row.closePrice),
    v: rows.map(row => row.accumulatedTradingVolume),
    t: rows.map(({ localDate: d }) => Date.UTC(d.slice(0, 4), d.slice(4, 6) - 1, d.slice(6, 8), 12) / 1000 - offsetSeconds),
    gmtoffset: offsetSeconds,
  };
}

// ---------- Requests ----------

/** Milliseconds that all requests of a run may take together, from NAVER_BUDGET_MS. */
export function naverBudgetMs(env = process.env) {
  const text = String(env?.NAVER_BUDGET_MS ?? '').trim();
  const ms = Number(text);
  return text && Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_BUDGET_MS;
}

/**
 * A client whose getJson(url) gives the parsed answer, or null when there is none: the request
 * failed after its retries, the stock does not exist (404, 409), the budget is used up, or the host
 * failed too often in a row. The budget runs from the creation of the client.
 * fetch, now, sleep, log and the limits can be replaced for tests.
 */
export function createNaverClient({
  fetch: doFetch = globalThis.fetch,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = message => console.warn(message),
  budgetMs = naverBudgetMs(),
  concurrency = NAVER_CONCURRENCY,
  timeoutMs = NAVER_TIMEOUT_MS,
  retries = NAVER_RETRIES,
  retryPauseMs = 500,
  maxFailuresInARow = MAX_FAILURES_IN_A_ROW,
} = {}) {
  const started = now();
  const stats = { requests: 0, answered: 0, failed: 0, skipped: 0 };
  const waiting = [];
  const failuresInARow = new Map(); // by host
  const reported = new Set();
  let active = 0;

  const timeLeft = () => budgetMs - (now() - started);
  // Why nothing more is asked of a host, or null while it may be asked.
  const stopReason = host => {
    if (timeLeft() <= 0) return `the budget of ${Math.round(budgetMs / 1000)} s is used up`;
    return (failuresInARow.get(host) ?? 0) >= maxFailuresInARow ? `${maxFailuresInARow} requests to ${host} failed in a row` : null;
  };

  async function acquire() {
    if (active >= concurrency) await new Promise(resolve => waiting.push(resolve));
    else active += 1;
  }
  // A freed place goes straight to the next request in line, so `active` stays as it is.
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }

  async function ask(url) {
    const host = new URL(url).hostname;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await sleep(retryPauseMs * attempt);
      const reason = stopReason(host);
      if (reason !== null) {
        if (!reported.has(reason)) log(`[NAVER] ${reason}; what is left counts as unknown`);
        reported.add(reason);
        stats.skipped += 1;
        return null;
      }
      stats.requests += 1;
      let status = 0; // stays 0 after a network error, a timeout or an unreadable answer
      try {
        const res = await doFetch(url, { headers: HEADERS, signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, timeLeft()))) });
        if (res.ok) {
          const data = await res.json();
          failuresInARow.delete(host);
          stats.answered += 1;
          return data;
        }
        status = res.status;
        await res.body?.cancel?.();
      } catch {}
      // "No such stock" is an answer. Another refusal (403) is final too, but it is a failure.
      if (status === 404 || status === 409) {
        failuresInARow.delete(host);
        return null;
      }
      if (status !== 0 && status !== 429 && status < 500) break;
    }
    failuresInARow.set(host, (failuresInARow.get(host) ?? 0) + 1);
    stats.failed += 1;
    return null;
  }

  return {
    stats,
    now,
    async getJson(url) {
      await acquire();
      try {
        return await ask(url);
      } finally {
        release();
      }
    },
  };
}

// ---------- Cache of figures, codes and industry names ----------

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The stored figures and codes: { figures: { SYMBOL: { fetchedAt, ...figures } },
 * codes: { SYMBOL: Naver code }, industries: { fetchedAt, names } or null }.
 * A missing or unreadable file starts empty.
 */
export async function readFundamentals(file = FUNDAMENTALS_CACHE_FILE) {
  let stored = null;
  try {
    stored = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {}
  const valid = stored?.version === 1;
  return {
    figures: valid && isPlainObject(stored.figures) ? { ...stored.figures } : {},
    codes: valid && isPlainObject(stored.codes) ? { ...stored.codes } : {},
    industries: valid && isPlainObject(stored.industries?.names) ? stored.industries : null,
  };
}

/** Stores the cache (temporary file, then rename). Figures too old to be used again are dropped. */
export async function writeFundamentals(cache, { file = FUNDAMENTALS_CACHE_FILE, now = Date.now() } = {}) {
  const figures = Object.fromEntries(Object.entries(cache.figures).filter(([, entry]) => usable(entry, FIGURES_MAX_AGE_MS, now)));
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ version: 1, figures, codes: cache.codes, industries: cache.industries }));
  await fs.rename(tmp, file);
}

// True when a stored entry was fetched at most maxAgeMs ago, and not in the future.
function usable(entry, maxAgeMs, nowMs) {
  const age = nowMs - Date.parse(entry?.fetchedAt);
  return age >= 0 && age <= maxAgeMs;
}

const krCode = symbol => /^(\d{6})\.K[SQ]$/.exec(symbol)?.[1] ?? null;
export const countryOf = symbol => (krCode(symbol) ? 'KR' : 'US');

/**
 * Naver's code of a stock: the six digits of a Korean symbol, or the code of a US symbol, which
 * is looked up once and then kept until it stops working (stockBars). null when it is not known.
 */
export async function stockCode(client, symbol, cache) {
  const code = krCode(symbol);
  if (code) return code;
  if (typeof cache.codes[symbol] === 'string' && cache.codes[symbol]) return cache.codes[symbol];
  const query = symbolKey(symbol).replace(/\./g, ' ');
  const found = parseUsCode(await client.getJson(`https://ac.stock.naver.com/ac?q=${encodeURIComponent(query)}&target=stock`), symbol);
  if (found) cache.codes[symbol] = found;
  return found;
}

/**
 * The figures of a stock as { fetchedAt, ...figures }, or null when they are unknown. Stored
 * figures younger than 20 hours are used without a request. Older ones are asked for again and
 * used, with their own fetchedAt, only when the request fails and they are at most 14 days old.
 */
export async function stockFigures(client, symbol, code, cache) {
  const stored = Object.hasOwn(cache.figures, symbol) ? cache.figures[symbol] : null;
  const nowMs = client.now();
  if (usable(stored, FIGURES_FRESH_MS, nowMs)) return { ...NO_FIGURES, ...stored };
  let figures = null;
  if (code) {
    figures = countryOf(symbol) === 'KR'
      ? parseKrFigures(await client.getJson(`https://m.stock.naver.com/api/stock/${code}/integration`))
      : parseUsFigures(await client.getJson(`https://api.stock.naver.com/stock/${encodeURIComponent(code)}/basic`));
  }
  if (figures) {
    cache.figures[symbol] = { fetchedAt: new Date(client.now()).toISOString(), ...figures };
    return cache.figures[symbol];
  }
  return usable(stored, FIGURES_MAX_AGE_MS, nowMs) ? { ...NO_FIGURES, ...stored } : null;
}

/**
 * Names of Naver's industries by number. Names younger than 20 hours are used without a request,
 * and older ones when the request fails. {} when they are unknown.
 */
export async function industryNames(client, cache) {
  if (usable(cache.industries, FIGURES_FRESH_MS, client.now())) return cache.industries.names;
  const names = parseIndustryNames(await client.getJson('https://m.stock.naver.com/api/stocks/industry?page=1&pageSize=100'));
  if (names) cache.industries = { fetchedAt: new Date(client.now()).toISOString(), names };
  return cache.industries?.names ?? {};
}

/**
 * Daily bars of a stock from startMs up to now, in the shape of parseBars, or null. The running
 * session is included, with its price so far. Bars are always asked for and never stored.
 * For a code it does not know Naver sends an empty list. A stock that moves to another exchange
 * gets a new code (WMT became WMT.O), so the stored one is forgotten and looked up in the next run.
 */
export async function stockBars(client, symbol, code, cache, { startMs }) {
  if (!code) return null;
  const country = countryOf(symbol);
  const nowMs = client.now();
  // The end is a day ahead, so the running session is included.
  const stamp = ms => `${exchangeClock(country, ms).day}0000`;
  const kind = country === 'KR' ? 'domestic' : 'foreign';
  const url = `https://api.stock.naver.com/chart/${kind}/item/${encodeURIComponent(code)}/day?startDateTime=${stamp(startMs)}&endDateTime=${stamp(nowMs + DAY_MS)}`;
  const json = await client.getJson(url);
  if (Array.isArray(json) && !json.length) delete cache.codes[symbol];
  return parseBars(json, country, nowMs);
}
