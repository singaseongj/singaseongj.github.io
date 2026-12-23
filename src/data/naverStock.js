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

// Naver writes the name of an industry without a space. These join several words, and are shown with
// spaces. Every other name is one word and stays as it is (list of 79 industries, 2026-12-23).
const INDUSTRY_LABELS = Object.freeze({
  '가정용기기와용품': '가정용기기와 용품',
  '건강관리업체및서비스': '건강관리업체 및 서비스',
  '건강관리장비와용품': '건강관리장비와 용품',
  '게임엔터테인먼트': '게임 엔터테인먼트',
  '다각화된소비자서비스': '다각화된 소비자서비스',
  '다각화된통신서비스': '다각화된 통신서비스',
  '도로와철도운송': '도로와 철도운송',
  '디스플레이장비및부품': '디스플레이장비 및 부품',
  '레저용장비와제품': '레저용장비와 제품',
  '무역회사와판매업체': '무역회사와 판매업체',
  '반도체와반도체장비': '반도체와 반도체장비',
  '방송과엔터테인먼트': '방송과 엔터테인먼트',
  '백화점과일반상점': '백화점과 일반상점',
  '상업서비스와공급품': '상업서비스와 공급품',
  '생명과학도구및서비스': '생명과학도구 및 서비스',
  '석유와가스': '석유와 가스',
  '섬유,의류,신발,호화품': '섬유, 의류, 신발, 호화품',
  '식품과기본식료품소매': '식품과 기본식료품 소매',
  '양방향미디어와서비스': '양방향미디어와 서비스',
  '에너지장비및서비스': '에너지장비 및 서비스',
  '우주항공과국방': '우주항공과 국방',
  '인터넷과카탈로그소매': '인터넷과 카탈로그 소매',
  '전자장비와기기': '전자장비와 기기',
  '종이와목재': '종이와 목재',
  '컴퓨터와주변기기': '컴퓨터와 주변기기',
  '항공화물운송과물류': '항공화물운송과 물류',
  '호텔,레스토랑,레저': '호텔, 레스토랑, 레저',
});
// Naver's group for listings without an industry, such as ETFs and ETNs.
const NO_INDUSTRY = '기타';

/** Naver's industry names by number as the site shows them, without the group that names no industry. */
export function industryLabels(names) {
  return Object.fromEntries(Object.entries(names)
    .filter(([, name]) => name !== NO_INDUSTRY)
    .map(([number, name]) => [number, Object.hasOwn(INDUSTRY_LABELS, name) ? INDUSTRY_LABELS[name] : name]));
}

const EXCHANGES = {
  KR: { timeZone: 'Asia/Seoul', openMinutes: 9 * 60, closeMinutes: 15 * 60 + 30 },
  US: { timeZone: 'America/New_York', openMinutes: 9 * 60 + 30, closeMinutes: 16 * 60 },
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
 * The time a session ("YYYY-MM-DD") opens at the exchange, as an ISO string: 09:00 in Seoul is midnight
 * UTC, 09:30 in New York is 14:30 UTC, or 13:30 in summer. Yahoo stamps its daily bars with it.
 */
export function sessionOpen(country, day) {
  // The clock changes on Sundays at night, so at this time of day the offset is the one of the opening.
  const asUtc = Date.parse(`${day}T00:00:00Z`) + EXCHANGES[country].openMinutes * 60_000;
  return new Date(asUtc - exchangeClock(country, asUtc).offsetSeconds * 1000).toISOString();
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

/** The milliseconds in a setting such as NAVER_BUDGET_MS, or `fallback` when it is missing or no number of 0 or more. */
export function budgetSetting(name, fallback, env = process.env) {
  const text = String(env?.[name] ?? '').trim();
  const ms = Number(text);
  return text && Number.isFinite(ms) && ms >= 0 ? ms : fallback;
}

/** Milliseconds that all requests of a run may take together, from NAVER_BUDGET_MS. */
export const naverBudgetMs = env => budgetSetting('NAVER_BUDGET_MS', DEFAULT_BUDGET_MS, env);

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
  // An answer without a market cap is a fault of the source. It is not stored, so that it neither takes the
  // place of good figures nor stops the next run from asking again.
  const answer = figures && { fetchedAt: new Date(client.now()).toISOString(), ...figures };
  if (answer && answer.marketCap !== null) {
    cache.figures[symbol] = answer;
    return answer;
  }
  return usable(stored, FIGURES_MAX_AGE_MS, nowMs) ? { ...NO_FIGURES, ...stored } : answer;
}

/**
 * The industries of Korean stocks by number, named as the site shows them (industryLabels). Names
 * younger than 20 hours are used without a request, and older ones when the request fails. {} when
 * they are unknown. The cache holds the names as Naver writes them.
 */
export async function industryNames(client, cache) {
  if (!usable(cache.industries, FIGURES_FRESH_MS, client.now())) {
    const names = parseIndustryNames(await client.getJson('https://m.stock.naver.com/api/stocks/industry?page=1&pageSize=100'));
    if (names) cache.industries = { fetchedAt: new Date(client.now()).toISOString(), names };
  }
  return industryLabels(cache.industries?.names ?? {});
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
