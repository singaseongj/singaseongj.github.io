// src/chatContext.js
// Builds data/chat-context.md, the Korean reference file for the stock page's AI 도우미. The chat Worker
// fetches it from GitHub Pages (https://singaseongj.github.io/data/chat-context.md; a fetch to singaseong.uk
// from that Worker would skip the route that serves the site) and puts its text into the system prompt,
// so it is the bot's only source of site facts and current data.
//
// The file has two parts:
// - "현재 데이터": the values the page shows, read at build time from the data files that stocks.html loads
//   (recommendations.json, data/market-indexes.json, stocks/fx_rates/fx_rates.json, aiselected.json,
//   data/market-news.json and keyword.json). Nothing is fetched. A value the files do not hold is written as
//   "데이터 없음" and never estimated. The one figure this file computes is a pick's 1-year change, and only
//   from its two prices in recommendations.json. data/sample_market_news.json is never read, so sample
//   headlines are never presented as news.
// - Reference sections read from repository files (README.md, the stock-recs workflow, src/template.html,
//   fetchMarketIndexes.js). The 안전주, 공격주, 수익률, 매력점수 and 데이터 출처 주의 lines are written by
//   hand and were checked against the scripts named next to them. So were the descriptions of the lists,
//   the AI 선정 list and the keywords in the current data. Update them when those scripts change.
//   Repository file names and the commands that make them are left out: visitors never see them.
//
// - buildChatContext(root) returns the Markdown as a string. It only reads files and never throws.
//   The result is at most MAX_CHARS characters.
// - writeChatContext(root) writes data/chat-context.md atomically (temporary file, then rename) and
//   returns the number of characters it wrote.
//
// A missing or invalid source file shows "(자료 없음)" under its heading. A part over its budget keeps its
// first lines and ends with CUT_NOTE. If the whole file is still too long, whole lines are cut from the end
// and TOTAL_CUT_NOTE marks the cut. The current data comes first, so the reference sections are cut first.
//
// Importing this module has no side effects. Nothing is read or written until a function is called.
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const CHAT_CONTEXT_FILE = path.join('data', 'chat-context.md');
export const MAX_CHARS = 16000;

const MISSING = '(자료 없음)';
const NO_DATA = '데이터 없음';
const CUT_NOTE = '- (분량 제한으로 일부 생략)';
const TOTAL_CUT_NOTE = '(분량 제한으로 뒷부분 생략)';
const HEADER = [
  '# 사이트 참고 자료',
  '',
  '저장소 파일에서 자동으로 만든 자료입니다. `node src/build.js`가 다시 만들며 직접 고치지 않습니다. "현재 데이터"는 페이지가 읽는 데이터 파일의 값이고, 그 뒤의 섹션은 사이트 설명입니다.',
].join('\n');
const DATA_TITLE = '현재 데이터';
const DATA_INTRO = 'stocks.html이 읽는 데이터 파일의 값을 이 파일을 만들 때 그대로 옮겼고, 계산한 값은 추천 종목의 1년 변동률뿐입니다. 값이 없으면 "데이터 없음", 파일이 없거나 읽을 수 없으면 "(자료 없음)"으로 적었고, 추정하거나 만든 값은 없습니다. 시각은 한국 시간(KST)입니다.';

// Character budget per reference section. They add up to 5000. The current data comes first in the file,
// so when everything together is over MAX_CHARS these sections are cut before it.
const BUDGET = { site: 1400, schedule: 800, terms: 2000, caveats: 800 };

// Used when README.md exists but its page map table cannot be read.
const FALLBACK_PAGES = [
  '- `stocks.html` (메인 리포트)',
  '- `stocks/index.html` (요약 대시보드)',
  '- `stocks/rationale.html` (매력점수 계산식)',
  '- `stocks/fx_rates/index.html` (환율)',
  '- `stocks/keywords.html` (키워드 추이)',
];

// Hand-written from the list selection in fetchStockInfo.js (metricScoreForSelection and the safe and
// aggressive picks, including the swap of an aggressive pick that outscores the lowest safe pick) and
// the pools in pools.json. The Korean ranking has no market-cap term because KRW caps are never recorded.
// Neither the pools nor the selection use volatility.
const SAFE_TEXT = '시장마다 주로 pools.json의 안전주 후보에서, 검색 인기도·뉴스 반응·거래량·20일 수익률로 순위를 매겨 위에서부터 고릅니다. 미국(S&P 500·NASDAQ 100) 목록에서는 시가총액이 클수록 순위가 올라가고, 시가총액 1,000억 달러 이상인 대형주도 후보에 들어갑니다. 국내(KOSPI·KOSDAQ) 목록의 순위에는 시가총액이 반영되지 않습니다.';
const AGGRESSIVE_TEXT = '주로 pools.json의 공격주 후보에서 같은 기준으로 고르며, 같은 시장의 안전주에 뽑힌 종목은 빠집니다. 미국 목록에서는 시가총액이 클수록 순위가 내려가고 최근 상승세(20일 수익률 등)를 더 반영하며, 시가총액 2,000억 달러 이상인 종목은 제외합니다. 국내 목록의 순위에는 시가총액이 반영되지 않습니다.';
const BUCKET_NOTE = '두 목록 모두 변동성(가격이 오르내리는 폭)으로 고르지 않으므로, 안전주라도 손실 위험이 작다는 뜻은 아닙니다. 공격주 후보가 안전주 기준 점수에서 안전주 목록의 가장 낮은 종목보다 높으면 둘의 자리를 바꾸기도 합니다.';
const RETURNS_TEXT = '추천 종목마다 같은 갱신에서 받은 일봉으로, 최근 종가를 5거래일·20거래일 전 종가와 비교한 변동률(%)입니다. 페이지에서는 종목에 마우스를 올리면 보입니다.';

// The pick lists in the current data. fetchStockInfo.js fills each list from the selection ranking
// (metricScoreForSelection, a score apart from 매력점수, as stocks/rationale.html says); the page shows at
// most LIST_LIMIT picks of a list, highest 매력점수 first (src/template.html, TOP_LIMIT).
const PICK_FORMAT = '형식: 이름 (티커) | 섹터 | 매력점수 | 최근가격 (기준일 또는 가격 받은 시각) | 1년 전 가격 (1년 변동률) | 5일·20일 수익률. 1년 변동률은 이 자료를 만들 때 최근가격과 1년 전 가격으로 계산한 값이며, 페이지에는 나오지 않습니다.';
const PICK_ORDER = '종목은 매력점수와는 다른 사이트의 선정 순위(검색 인기도·뉴스 반응·거래량·20일 수익률, 미국 목록은 시가총액도 반영)로 고르고, 목록 안에서는 페이지처럼 매력점수가 높은 순서로 적었습니다.';

// A pick's priceAsOf, as fetchStockInfo.js (attachPrices) writes it, is one of two kinds:
// - The stamp of a daily bar, which names its trading session. Yahoo dates its Korean bars, and utils/kis.js
//   (parseYmd) dates every KIS row, at midnight UTC of the session day (UTC_BAR_STAMP; 09:00 KST, so the UTC
//   date is the Korean session date). Yahoo dates its US bars at the 09:30 New York open (14:30 UTC, or 13:30
//   UTC in summer), which is how a US pick without a quote gets its price. A bar stamp is a market date
//   however close it is to lastUpdated: a run that ends between 09:00 and 10:00 KST gets the bar of the
//   Korean session in progress.
// - Any other time is when a run fetched the price: a quote without a time of its own (the US quotes, or a
//   KIS answer without a date) is stamped with the time it was fetched. The run that writes the file fetches
//   it within FETCH_TIME_WINDOW_MS of lastUpdated. A fetch time more than that before lastUpdated belongs to a price
//   kept from an earlier update: lastGoodPriceFields carries the previous price with its own priceAsOf when
//   a run finds no price for a pick.
const FETCH_TIME_WINDOW_MS = 60 * 60 * 1000;
const UTC_BAR_STAMP = /T00:00:00(?:\.0+)?Z$/;
const US_OPEN_STAMP = /T1[34]:30:00(?:\.0+)?Z$/;

// The AI 선정 list, checked against airecommendations.js and stock-recs.yml: every publish asks an AI model
// through plain chat/completions, with no web search, prices, news or scores, for "currently trendy"
// companies, and tells it to prefer tickers that are not in the previous list.
const aiListIntro = (model) => `출처: aiselected.json. 갱신 때마다 AI 모델${model ? `(${model})` : ''}에게 인터넷 검색이나 시세 없이 '요즘 화제인 종목'을 물어 받은 목록입니다. 이름과 이유는 모델의 학습 지식이라 지금 상황과 다를 수 있고(옛 회사명이 나오기도 함), 갱신마다 크게 바뀝니다. 사이트의 시세·뉴스·매력점수로 고른 것이 아닙니다.`;

// The keywords, checked against src/news/marketKeywords.cjs and src/keywordCloud.js: an AI model writes
// theme phrases from recent headlines (the newest run's first) and stores them without weights, so the
// cloud weighs each phrase by its place in the list: 30, 29, ... 1. Said only when keyword.json has those
// weights; a hand-made data/tags.json (stocks/stockKeywords.cjs) carries scores of its own instead.
const KEYWORD_TEXT = 'AI 모델이 최근 뉴스 제목을 보고 쓴 테마 문구이며, 순서는 모델이 정했습니다(새로 쓴 문구가 앞). 페이지의 글자 크기(가중치)는 이 순서로 매긴 값이라, 단어가 뉴스에 나온 횟수와는 관계가 없습니다.';
const KEYWORD_OTHER_TEXT = '페이지의 글자 크기는 파일에 적힌 가중치를 따릅니다.';

// Hand-written facts about where market caps, BTC history and FX rates come from. Each fact
// names the script that implements it (`source`). When that script is missing, its line shows MISSING.
const CAVEATS = [
  {
    label: '시가총액',
    source: 'fetchStockInfo.js',
    text: 'S&P 500·NASDAQ 100 종목은 Yahoo 시세를 먼저 쓰고, 없으면 Finnhub 기업 프로필(profile2)을 씁니다. 어떤 출처에도 없으면 비워 두며 값을 만들지 않습니다.',
  },
  {
    label: 'BTC 시세',
    source: 'fetchFxRates.js',
    text: 'Yahoo BTC-USD 일봉을 원화로 환산한 값이 기본이고, 빠진 날은 Upbit KRW-BTC 일봉 종가로 채웁니다. 최근 값이 2일 넘게 없으면 Coindesk, 그래도 오래되었으면 Naver 시세로 보충합니다. 어떤 출처에도 없는 날은 보간한 추정값입니다.',
  },
  {
    label: '환율',
    source: 'fetchFxRates.js',
    text: '네이버 금융 환전 고시 환율이 기본입니다. 빈 값은 Korea Eximbank(USE_EXIM_FX_BACKUP=1이고 인증키가 있을 때), Frankfurter, exchangerate.host 순서로 채웁니다.',
  },
];

// Values that follow the page (src/template.html): market order, list labels, the top 10 of each list,
// up to 30 keywords, the AI category labels and the index codes of the FX ticker.
const MARKET_ORDER = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];
const BUCKETS = [['safe', '안전주'], ['aggressive', '공격주']];
const LIST_LIMIT = 10;
const PAGE_KEYWORD_LIMIT = 30;
const AI_CATEGORY_LABELS = new Map([['korean_market', '국내 증시'], ['new_york_market', '미국 증시']]);
const FX_POINT_CODES = new Set(['SP500', 'KOSPI', 'KOSDAQ', 'NASDAQ100']);
const HANGUL = /[가-힣]/;
// Limits of this file.
const NEWS_LIMIT = 8;
const KEYWORD_LIMIT = 10;
const INDEX_LIMIT = 10;
const FX_LIMIT = 20;
const TEXT_LIMIT = 200; // longest data text (a name, title or reason) kept on one line

// ---------------------------------------------------------------------------
// Reading sources
// ---------------------------------------------------------------------------

// Text of a repository file, or null when it is missing or unreadable.
function readSource(root, rel) {
  try {
    return readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return null;
  }
}

// Parsed JSON of a repository file, or undefined when it is missing, unreadable or not valid JSON.
function readJson(root, rel) {
  const text = readSource(root, rel);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const code = (text) => `\`${text}\``;
const stripTicks = (text) => text.replace(/`/g, '').trim();
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPositive = (value) => isNumber(value) && value > 0;

// Lines under "## heading", up to the next heading of any level.
function sectionBody(markdown, heading) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === `## ${heading}`);
  if (start === -1) return [];
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    body.push(line);
  }
  return body;
}

// Data rows of the first Markdown table under "## heading". The header and separator rows are skipped.
function tableRows(markdown, heading) {
  const rows = [];
  let inTable = false;
  for (const line of sectionBody(markdown, heading)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
    if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) continue;
    rows.push(cells);
  }
  return rows.slice(1); // the first row is the header
}

// The string value of a key in the page's translation table, for example pickNote: '...'.
function templateString(template, key) {
  const match = new RegExp(`\\b${key}:\\s*'([^']*)'`).exec(template);
  return match ? match[1] : null;
}

// The four index keys, read from the INDEXES list in fetchMarketIndexes.js.
function indexKeys(root) {
  const source = readSource(root, 'fetchMarketIndexes.js');
  if (source === null) return null;
  const keys = [...source.matchAll(/\{\s*key:\s*'([^']+)'\s*,\s*symbol:/g)].map(match => match[1]);
  return keys.length ? keys : null;
}

// UTC and Korean (UTC+9) clock times for a fixed daily cron such as "30 23 * * *".
function dailyTime(expr) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(expr);
  if (!match) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const minute = pad(Number(match[1]));
  const hour = Number(match[2]);
  return {
    utc: `${pad(hour)}:${minute}`,
    kst: `${pad((hour + 9) % 24)}:${minute}`,
    nextDay: hour + 9 >= 24,
  };
}

// UTC and Korean (UTC+9) clock times of an every-N-hours cron such as "0 */6 * * *", in order:
// { step: 6, utc: '00:00·06:00·12:00·18:00', kst: '03:00·09:00·15:00·21:00' }, or null for another shape.
function everyHoursTimes(expr) {
  const match = /^(\d{1,2}) \*\/(\d{1,2}) \* \* \*$/.exec(expr);
  if (!match) return null;
  const minute = Number(match[1]);
  const step = Number(match[2]);
  if (minute > 59 || step < 1 || step > 23) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const hours = Array.from({ length: Math.ceil(24 / step) }, (_, i) => i * step);
  const clock = (list) => list.map(hour => `${pad(hour)}:${pad(minute)}`).join('·');
  return { step, utc: clock(hours), kst: clock(hours.map(hour => (hour + 9) % 24).sort((a, b) => a - b)) };
}

// "6시간마다 00분" for "0 */6 * * *", "매일 23:30" for a fixed daily cron. Other shapes are shown as written.
function describeCron(expr) {
  const every = /^(\d{1,2}) \*\/(\d{1,2}) \* \* \*$/.exec(expr);
  if (every) return `${every[2]}시간마다 ${every[1].padStart(2, '0')}분`;
  const daily = dailyTime(expr);
  return daily ? `매일 ${daily.utc}` : '';
}

// ---------------------------------------------------------------------------
// Formatting data values. Each helper takes a value from a data file and never invents one.
// ---------------------------------------------------------------------------

// Data text as one line: strings only, whitespace (newlines too) collapsed, at most TEXT_LIMIT characters.
function oneLine(value) {
  if (typeof value !== 'string') return '';
  const chars = [...value.replace(/\s+/g, ' ').trim()];
  return chars.length > TEXT_LIMIT ? `${chars.slice(0, TEXT_LIMIT - 1).join('')}…` : chars.join('');
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

// Feed titles sometimes arrive HTML-encoded ("S&amp;P"). The page decodes them, so this does too.
function decodeEntities(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const value = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : match;
    }
    const key = body.toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
  });
}

// Number with thousands separators and between minDigits and maxDigits decimals, e.g. 1,349.9.
function formatNumber(value, maxDigits, minDigits = maxDigits) {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
  }).format(value);
}

// Signed percent with `digits` decimals (two by default, as on the page): "+1.23%", "-0.06%", "0.00%".
// A rise always shows its "+"; a value that rounds to zero shows no sign.
function signedPercent(value, digits = 2) {
  const factor = 10 ** digits;
  // "|| 0" turns -0 into 0, so a tiny fall never shows as "-0.00%".
  const rounded = Math.round(value * factor) / factor || 0;
  return `${rounded > 0 ? '+' : ''}${formatNumber(rounded, digits)}%`;
}

// Milliseconds since the epoch of a date string, or null when it is not a valid date.
function timeOf(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

// Korean time of a date string as "2026-12-20 12:42", or null. Korea has no daylight saving time, so UTC+9 is exact.
function kstTime(value) {
  const at = timeOf(value);
  if (at === null) return null;
  const shifted = new Date(at + 9 * 60 * 60 * 1000); // invalid past the end of the Date range
  return Number.isNaN(shifted.getTime()) ? null : shifted.toISOString().slice(0, 16).replace('T', ' ');
}

const kstStamp = (value) => {
  const time = kstTime(value);
  return time ? `${time} KST` : null;
};
const stampText = (value) => kstStamp(value) ?? '시각 정보 없음';

// Host of an http(s) link without "www.", or ''.
function linkHost(link) {
  if (typeof link !== 'string') return '';
  try {
    const url = new URL(link.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Current data. Each part returns an array of Markdown lines, or null when its file is missing or invalid.
// ---------------------------------------------------------------------------

// Currency of a pick, as on the page: priceCurrency when it is a 3-letter code, otherwise KRW for a
// Korean ticker (.KS or .KQ) and USD for any other.
function pickCurrency(item) {
  const currency = typeof item.priceCurrency === 'string' ? item.priceCurrency.trim().toUpperCase() : '';
  if (/^[A-Z]{3}$/.test(currency)) return currency;
  return /\.K[QS]$/i.test(oneLine(item.ticker)) ? 'KRW' : 'USD';
}

function moneyText(value, currency) {
  const amount = formatNumber(value, currency === 'KRW' ? 0 : 2);
  if (currency === 'KRW') return `${amount}원`;
  if (currency === 'USD') return `${amount}달러`;
  return `${amount} ${currency}`;
}

// True when a time is Yahoo's stamp of a US daily bar: 09:30:00 in New York, the open of the session.
function isUsBarStamp(value, at) {
  if (!US_OPEN_STAMP.test(value)) return false;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at);
    const part = (type) => parts.find(entry => entry.type === type)?.value;
    return part('hour') === '09' && part('minute') === '30';
  } catch {
    return false;
  }
}

// The session date of a daily bar's stamp: its UTC date, "2026-12-18". It equals the Korean session date of
// a midnight-UTC stamp and the New York session date of a 09:30 New York stamp.
function barDay(at) {
  const iso = new Date(at).toISOString();
  return /^\d{4}-\d{2}-\d{2}/.exec(iso)?.[0] ?? null;
}

// The date note of a pick's price (see FETCH_TIME_WINDOW_MS for the two kinds of priceAsOf):
// - a daily bar: its session date, "(2026-12-18 기준)";
// - a fetch time within FETCH_TIME_WINDOW_MS of lastUpdated (either way): "(가격 받은 시각 2026-12-20 12:42 KST,
//   직전 거래일 가격일 수 있음)", because a quote fetched while the market is closed is the last session's price;
// - a fetch time more than that before lastUpdated: "(가격 받은 시각 2026-12-20 06:42 KST, 이전 갱신 때 받은 가격)";
// - a fetch time without a valid lastUpdated, or more than FETCH_TIME_WINDOW_MS after it (which a run never
//   writes): "(가격 받은 시각 2026-12-20 12:42 KST)" alone, as nothing more is known.
// Without a valid time there is no note.
function priceDateNote(priceAsOf, updatedAt) {
  const at = timeOf(priceAsOf);
  if (at === null) return '';
  const value = priceAsOf.trim();
  if (UTC_BAR_STAMP.test(value) || isUsBarStamp(value, at)) {
    const day = barDay(at);
    return day ? ` (${day} 기준)` : '';
  }
  const stamp = kstStamp(priceAsOf);
  if (!stamp) return '';
  const updated = timeOf(updatedAt);
  if (updated !== null && Math.abs(at - updated) <= FETCH_TIME_WINDOW_MS) {
    return ` (가격 받은 시각 ${stamp}, 직전 거래일 가격일 수 있음)`;
  }
  if (updated !== null && at < updated) return ` (가격 받은 시각 ${stamp}, 이전 갱신 때 받은 가격)`;
  return ` (가격 받은 시각 ${stamp})`;
}

// One pick: 이름 (티커) | 섹터 | 매력점수 | 최근가격 (기준일 또는 가격 받은 시각) | 1년 전 가격 (1년 변동률) |
// 5일·20일 수익률. A price that is not a positive number counts as missing. The 1-year change is computed
// only when both prices are there, with one decimal and its sign: "1년 전 106,300원 (1년 +67.5%)".
function pickLine(item, updatedAt) {
  const ticker = oneLine(item.ticker);
  const currency = pickCurrency(item);
  const price = isPositive(item.currentPrice)
    ? `최근가격 ${moneyText(item.currentPrice, currency)}${priceDateNote(item.priceAsOf, updatedAt)}`
    : `최근가격 ${NO_DATA}`;
  const yearChange = isPositive(item.currentPrice) && isPositive(item.price1yAgo)
    ? ` (1년 ${signedPercent((item.currentPrice / item.price1yAgo - 1) * 100, 1)})`
    : '';
  const pastPrice = isPositive(item.price1yAgo)
    ? `1년 전 ${moneyText(item.price1yAgo, currency)}${yearChange}`
    : `1년 전 가격 ${NO_DATA}`;
  const change = (label, value) => `${label} ${isNumber(value) ? signedPercent(value) : NO_DATA}`;
  return [
    `- ${oneLine(item.name)} (${ticker || '티커 없음'})`,
    oneLine(item.sector) || '섹터 정보 없음',
    isNumber(item.score) ? `매력점수 ${item.score}` : '점수 없음',
    price,
    pastPrice,
    `${change('5일', item.ret5)}, ${change('20일', item.ret20)}`,
  ].join(' | ');
}

// The picks the page shows for one list: named items, highest 매력점수 first (unknown last, file order kept
// for ties), at most LIST_LIMIT.
function shownPicks(items) {
  const named = (Array.isArray(items) ? items : []).filter(item => isPlainObject(item) && oneLine(item.name));
  const score = (item) => (isNumber(item.score) ? item.score : Number.NEGATIVE_INFINITY);
  const sorted = [...named].sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa === sb) return 0;
    return sa > sb ? -1 : 1;
  });
  return { total: named.length, shown: sorted.slice(0, LIST_LIMIT) };
}

function recommendationLines(root) {
  const data = readJson(root, 'recommendations.json');
  if (!isPlainObject(data)) return null;
  const isMarket = (key) => key !== 'lastUpdated' && isPlainObject(data[key]);
  const extraMarkets = Object.keys(data).filter(key => isMarket(key) && !MARKET_ORDER.includes(key));
  const present = [...MARKET_ORDER.filter(isMarket), ...extraMarkets];
  if (!present.some(market => BUCKETS.some(([bucket]) => Array.isArray(data[market][bucket])))) return null;
  const lists = [];
  const sizes = [];
  for (const market of [...MARKET_ORDER, ...extraMarkets]) {
    // The page shows nothing for a market the file does not have. The bot is told so.
    if (!isMarket(market)) {
      lists.push(`#### ${market}`, `- 이번 데이터에 ${market} 추천 목록이 없습니다.`);
      continue;
    }
    for (const [bucket, label] of BUCKETS) {
      const { total, shown } = shownPicks(data[market][bucket]);
      sizes.push(total);
      lists.push(`#### ${oneLine(market)} ${label}`);
      if (!shown.length) lists.push('- 추천 종목이 없습니다');
      lists.push(...shown.map(item => pickLine(item, data.lastUpdated)));
      if (total > shown.length) lists.push(`- (전체 ${total}개 중 상위 ${shown.length}개)`);
    }
  }
  // The number of picks is said only when every list of the file has the same number.
  const sameSize = sizes[0] > 0 && sizes.every(size => size === sizes[0]);
  const size = sameSize
    ? `페이지는 목록마다 최대 ${LIST_LIMIT}개를 보여 주며, 이번 데이터는 목록마다 ${sizes[0]}개입니다.`
    : `페이지는 목록마다 최대 ${LIST_LIMIT}개를 보여 줍니다.`;
  return [
    `출처: recommendations.json, 갱신 ${stampText(data.lastUpdated)}.`,
    PICK_FORMAT,
    `${size} ${PICK_ORDER}`,
    ...lists,
  ];
}

function indexLines(root) {
  const data = readJson(root, path.join('data', 'market-indexes.json'));
  // A file of sample values (fetchMarketIndexes.js --offline) is not market data.
  if (!isPlainObject(data) || !Array.isArray(data.items) || data.sample === true) return null;
  const basis = data.prevCloseBasis === 'previous-session' ? ' 전일 대비는 전 거래일 종가와 비교한 등락률입니다.' : '';
  const lines = [`출처: data/market-indexes.json, 갱신 ${stampText(data.lastUpdated)}.${basis}`];
  const items = data.items.filter(isPlainObject).slice(0, INDEX_LIMIT);
  if (!items.length) lines.push('- 지수 데이터가 없습니다.');
  for (const item of items) {
    const label = oneLine(item.label) || oneLine(item.key) || '이름 없음';
    const real = item.source !== 'sample';
    const unit = oneLine(item.unit);
    let value = NO_DATA;
    if (real && isNumber(item.price)) {
      value = `${formatNumber(item.price, 2)}${unit ? ` ${unit}` : ''}`;
      if (item.stale === true) value += ' (이전 값: 이번 갱신에서 새 값을 얻지 못해 마지막으로 얻은 값)';
    }
    const change = real && isNumber(item.changePct) ? `전일 대비 ${signedPercent(item.changePct)}` : '변동 정보 없음';
    const asOf = real && value !== NO_DATA ? kstStamp(item.asOf) : null;
    lines.push(`- ${label}: ${value}, ${change}${asOf ? ` (시세 시각 ${asOf})` : ''}`);
  }
  return lines;
}

function fxLines(root) {
  const data = readJson(root, path.join('stocks', 'fx_rates', 'fx_rates.json'));
  if (!isPlainObject(data) || !Array.isArray(data.items)) return null;
  const lines = [`출처: stocks/fx_rates/fx_rates.json, 갱신 ${stampText(data.lastUpdated)}. 페이지 아래쪽 환율 띠에 나오는 값입니다.`];
  const items = data.items.filter(isPlainObject).slice(0, FX_LIMIT);
  if (!items.length) lines.push('- 환율 데이터가 없습니다.');
  for (const item of items) {
    const from = oneLine(item.from).toUpperCase();
    const label = oneLine(item.label) || from || '이름 없음';
    // Index entries carry index points in the krw field, as on the page.
    const unit = FX_POINT_CODES.has(from) ? ' pt' : '원';
    lines.push(`- ${label} = ${isNumber(item.krw) ? `${formatNumber(item.krw, 2, 0)}${unit}` : NO_DATA}`);
  }
  return lines;
}

// The model that writes aiselected.json, only when that is certain: the default model of
// airecommendations.js, while stock-recs.yml (the only workflow that runs it) runs it and sets neither
// GPT_MODEL nor GPT_API_ENDPOINT. Otherwise null, and the AI list is said to come from "an AI model".
function aiListModel(root) {
  const workflow = readSource(root, path.join('.github', 'workflows', 'stock-recs.yml'));
  if (workflow === null || !/\bnode airecommendations\.js\b/.test(workflow) || /GPT_MODEL|GPT_API_ENDPOINT/.test(workflow)) {
    return null;
  }
  const script = readSource(root, 'airecommendations.js');
  return (script && /\bprocess\.env\.GPT_MODEL\s*\|\|\s*'([\w.:-]+)'/.exec(script)?.[1]) || null;
}

function aiSelectedLines(root) {
  const data = readJson(root, 'aiselected.json');
  const groups = isPlainObject(data) ? Object.entries(data).filter(([, items]) => Array.isArray(items)) : [];
  if (!groups.length) return null;
  const lines = [aiListIntro(aiListModel(root))];
  for (const [category, items] of groups) {
    lines.push(`#### ${AI_CATEGORY_LABELS.get(category) ?? oneLine(category)}`);
    const named = items.filter(item => isPlainObject(item) && oneLine(item.company_name)).slice(0, LIST_LIMIT);
    if (!named.length) lines.push('- 추천 종목이 없습니다');
    named.forEach((item, index) => {
      const rankValue = Number(item.rank);
      const rank = Number.isInteger(rankValue) && rankValue > 0 ? rankValue : index + 1;
      const ticker = typeof item.ticker === 'number' ? String(item.ticker) : oneLine(item.ticker);
      const codes = [ticker, oneLine(item.exchange)].filter(Boolean).join(', ');
      const reason = oneLine(item.reason_trendy) || '이유 없음';
      lines.push(`${rank}. ${oneLine(item.company_name)}${codes ? ` (${codes})` : ''}: ${reason}`);
    });
  }
  return lines;
}

// Only data/market-news.json is read. The page's fallback, data/sample_market_news.json, holds sample
// headlines, which must never be presented as news.
function newsLines(root) {
  const data = readJson(root, path.join('data', 'market-news.json'));
  let source = null;
  if (Array.isArray(data)) source = data;
  else if (isPlainObject(data) && Array.isArray(data.items)) source = data.items;
  if (!source) return null;
  const items = source
    .map(entry => {
      if (typeof entry === 'string') return { title: oneLine(decodeEntities(entry)), link: '' };
      if (isPlainObject(entry) && typeof entry.title === 'string') {
        return { title: oneLine(decodeEntities(entry.title)), link: entry.link };
      }
      return null;
    })
    .filter(item => item && item.title);
  const shown = items.slice(0, NEWS_LIMIT);
  const stamp = stampText(isPlainObject(data) ? data.lastUpdated : null);
  const count = items.length > shown.length ? `전체 ${items.length}개 중 앞의 ${shown.length}개` : `${shown.length}개`;
  const lines = [`출처: data/market-news.json, 수집 ${stamp}. 페이지에 나오는 순서대로 ${count}입니다. 기사별 발행 시각은 파일에 없고, 괄호 안은 기사 링크의 도메인입니다. 제목은 외부 기사 제목을 그대로 옮긴 것입니다.`];
  if (!shown.length) lines.push('- 표시할 뉴스가 없습니다.');
  shown.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.title} (${linkHost(item.link) || '출처 정보 없음'})`);
  });
  return lines;
}

// The page shows up to 30 Korean keywords, sized by weight. The top ones are those with the largest weight.
// KEYWORD_TEXT says what the keywords are only when every weight is the one src/keywordCloud.js gives by
// place in the list (30, 29, ... 1), as it does for the keywords the publish workflow writes.
function keywordLines(root) {
  const data = readJson(root, 'keyword.json');
  if (!isPlainObject(data) || !Array.isArray(data.keywords)) return null;
  const entries = data.keywords
    .filter(entry => isPlainObject(entry) && HANGUL.test(oneLine(entry.term_ko)))
    .slice(0, PAGE_KEYWORD_LIMIT)
    .map((entry, index) => {
      const weight = Number(entry.weight);
      return { term: oneLine(entry.term_ko), weight: Number.isFinite(weight) && weight > 0 ? weight : 1, index };
    });
  const top = [...entries].sort((a, b) => b.weight - a.weight || a.index - b.index).slice(0, KEYWORD_LIMIT);
  const byPlace = data.keywords.length > 0 && data.keywords
    .slice(0, PAGE_KEYWORD_LIMIT)
    .every((entry, index) => isPlainObject(entry) && entry.weight === Math.max(1, PAGE_KEYWORD_LIMIT - index));
  return [
    `출처: keyword.json, 생성 ${stampText(data.generatedAt)}. ${byPlace ? KEYWORD_TEXT : KEYWORD_OTHER_TEXT} 아래는 페이지 "오늘의 키워드"에서 글자가 큰 순서로 ${top.length}개입니다.`,
    top.length ? `- ${top.map(entry => entry.term).join(', ')}` : '- 표시할 키워드가 없습니다.',
  ];
}

const DATA_PARTS = [
  { title: '포트폴리오 추천', budget: 10500, lines: recommendationLines },
  { title: '주요 지수', budget: 1000, lines: indexLines },
  { title: '환율', budget: 1500, lines: fxLines },
  { title: 'AI 선정 트렌드 추천', budget: 2600, lines: aiSelectedLines },
  { title: '최신 마켓 뉴스', budget: 2200, lines: newsLines },
  { title: '오늘의 키워드', budget: 800, lines: keywordLines },
];

// ---------------------------------------------------------------------------
// Reference sections. Each returns an array of Markdown lines, or null when its source is missing.
// ---------------------------------------------------------------------------

function siteLines(root) {
  const readme = readSource(root, 'README.md');
  if (readme === null) return null;
  const rows = tableRows(readme, 'Page map');
  const lines = rows.length
    ? rows.map(([page = '', title = '', note = '']) => `- ${code(stripTicks(page))} (${title})${note ? `: ${note}` : ''}`)
    : [...FALLBACK_PAGES];
  const order = sectionBody(readme, 'What the page shows')
    .filter(line => /^\s*-\s/.test(line))
    .map(line => /\*\*([^*]+)\*\*/.exec(line)?.[1].trim())
    .filter(Boolean);
  if (order.length) lines.push(`- stocks.html 화면 순서: ${order.join(' → ')}`);
  const home = readme.split(/\r?\n/).find(line => line.startsWith('The root `index.html`'));
  if (home) lines.push(`- ${home.trim()}`);
  return lines;
}

function scheduleLines(root) {
  const workflow = readSource(root, path.join('.github', 'workflows', 'stock-recs.yml'));
  if (workflow === null) return null;
  const crons = [...workflow.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map(match => match[1].trim());
  if (!crons.length) return null;
  const name = /^name:\s*["']?(.+?)["']?\s*$/m.exec(workflow)?.[1];
  const lines = [`- 워크플로: ${code('.github/workflows/stock-recs.yml')}${name ? ` ("${name}")` : ''}`];
  for (const expr of crons) {
    const described = describeCron(expr);
    lines.push(`- ${code(expr)} (UTC${described ? `, ${described}` : ''})`);
  }
  const hourly = crons.map(expr => everyHoursTimes(expr)).find(Boolean);
  if (hourly) {
    lines.push(`- ${hourly.step}시간마다 실행은 UTC ${hourly.utc}, 한국 시간 ${hourly.kst}입니다.`);
  }
  const daily = crons.map(expr => dailyTime(expr)).find(Boolean);
  if (daily) {
    lines.push(`- 일일 실행은 UTC ${daily.utc}, 한국 시간 ${daily.nextDay ? '다음 날 ' : ''}${daily.kst}입니다.`);
  }
  // Checked against stock-recs.yml: each run runs every generator of the page's data, then src/build.js.
  lines.push(`- 실행마다 페이지의 데이터(${DATA_PARTS.map(part => part.title).join(', ')})와 이 자료를 다시 만듭니다. 실행이 예약 시각보다 늦어지거나 일부 값을 새로 받지 못할 수 있으니, 데이터마다 실제 시각은 "${DATA_TITLE}"의 출처 줄을 따릅니다.`);
  return lines;
}

function termLines(root) {
  // The page's own pick note and stale marker are quoted from the template. The 안전주, 공격주 and 수익률
  // descriptions follow fetchStockInfo.js; without it they show MISSING.
  const template = readSource(root, path.join('src', 'template.html')) ?? '';
  const pickNote = templateString(template, 'pickNote');
  const staleValue = templateString(template, 'staleValue') ?? '(이전 값)';
  const selection = readSource(root, 'fetchStockInfo.js') !== null;
  const keys = indexKeys(root);
  const rationale = readSource(root, path.join('stocks', 'rationale.html'));
  return [
    ...(pickNote ? [`- 포트폴리오 추천 안내문(페이지에 표시되는 글): ${oneLine(pickNote)}`] : []),
    `- 안전주: ${selection ? SAFE_TEXT : MISSING}`,
    `- 공격주: ${selection ? AGGRESSIVE_TEXT : MISSING}`,
    `- 안전주·공격주 참고: ${selection ? BUCKET_NOTE : MISSING}`,
    rationale === null
      ? `- 매력점수: ${MISSING}`
      : '- 매력점수: 화면에 표시되는 종목 점수로, 80~100점 범위입니다. 네이버 검색 인기도, 수익률·변동성·거래 규모, 뉴스를 합친 종합점수(0~1)를 80~100점 구간으로 옮긴 값이며, 종목 이름이나 난수에 따른 가감은 없습니다. 목록에 넣을 종목을 고르는 선정 순위와는 다른 점수이고, 목록 안의 순서를 정합니다. 값이 없으면 점수를 알 수 없다는 뜻입니다. 계산식은 `stocks/rationale.html`에 있습니다.',
    `- 5일·20일 수익률: ${selection ? RETURNS_TEXT : MISSING}`,
    keys
      ? `- 시장 지수 (${keys.length}개): ${keys.join(', ')}. 값은 data/market-indexes.json에 있습니다.`
      : `- 시장 지수: ${MISSING}`,
    `- 현재가(최근가격): 가장 최근에 가져온 가격입니다. 추천 종목 옆에는 매력점수 / 최근가격 / 1년 전 가격 순서로 표시됩니다. 시장 지수 값 뒤에 '${staleValue}'이 붙으면 이번 갱신에서 실시간 값을 얻지 못해 마지막으로 얻은 값을 보여준다는 뜻입니다.`,
  ];
}

function caveatLines(root) {
  return CAVEATS.map(({ label, source, text }) => (
    readSource(root, source) === null ? `- ${label}: ${MISSING}` : `- ${label}: ${text}`
  ));
}

const SECTIONS = [
  { title: '사이트 구성', budget: BUDGET.site, lines: siteLines },
  { title: '갱신 주기', budget: BUDGET.schedule, lines: scheduleLines },
  { title: '용어', budget: BUDGET.terms, lines: termLines },
  { title: '데이터 출처 주의', budget: BUDGET.caveats, lines: caveatLines },
];

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

// After a cut, a heading or blank line left at the end has nothing under it, so it goes too.
function dropOpenEnd(kept) {
  while (kept.length && (kept.at(-1) === '' || /^#{1,6} /.test(kept.at(-1)))) kept.pop();
  return kept;
}

// Keeps lines in order while they fit the budget. If the part is cut, CUT_NOTE is
// added at the end, so the reader can see that lines were left out.
function fitLines(lines, budget) {
  const size = (line) => line.length + 1; // +1 for the newline
  if (lines.reduce((sum, line) => sum + size(line), 0) <= budget) return lines.join('\n');
  const room = budget - size(CUT_NOTE);
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + size(line) > room) break;
    kept.push(line);
    used += size(line);
  }
  return [...dropOpenEnd(kept), CUT_NOTE].join('\n');
}

// The body of a section or part: its lines fitted to the budget, or MISSING when its source is
// missing or invalid. A builder that throws counts as a missing source.
function bodyOf(part, root) {
  let lines = null;
  try {
    lines = part.lines(root);
  } catch {
    lines = null;
  }
  return Array.isArray(lines) && lines.length ? fitLines(lines, part.budget) : MISSING;
}

function currentDataBlock(root) {
  const parts = DATA_PARTS.map(part => `### ${part.title}\n${bodyOf(part, root)}`);
  return [`## ${DATA_TITLE}\n${DATA_INTRO}`, ...parts].join('\n\n');
}

// Keeps whole lines from the start while the text fits MAX_CHARS, then adds TOTAL_CUT_NOTE
// after a blank line.
function fitTotal(text) {
  if (text.length <= MAX_CHARS) return text;
  const room = MAX_CHARS - TOTAL_CUT_NOTE.length - 2; // the note and the newlines around it
  const kept = [];
  let used = 0;
  for (const line of text.split('\n')) {
    if (used + line.length + 1 > room) break;
    kept.push(line);
    used += line.length + 1;
  }
  return `${dropOpenEnd(kept).join('\n')}\n\n${TOTAL_CUT_NOTE}\n`;
}

/**
 * Markdown for data/chat-context.md, at most MAX_CHARS characters. Never throws.
 * The current data comes first, then the reference sections. A part over its budget is cut to its first
 * lines, and the text says so with CUT_NOTE. A missing or invalid source shows "(자료 없음)".
 * @param {string} [root] repository root (defaults to this checkout)
 * @returns {string}
 */
export function buildChatContext(root = ROOT) {
  try {
    const blocks = [HEADER, currentDataBlock(root)];
    for (const section of SECTIONS) blocks.push(`## ${section.title}\n${bodyOf(section, root)}`);
    return fitTotal(`${blocks.join('\n\n')}\n`);
  } catch {
    const titles = [DATA_TITLE, ...SECTIONS.map(section => section.title)];
    return `${HEADER}\n\n${titles.map(title => `## ${title}\n${MISSING}`).join('\n\n')}\n`;
  }
}

/**
 * Writes data/chat-context.md under `root`, atomically (temporary file, then rename).
 * The file is UTF-8, so its size in bytes is larger than the returned length.
 * @param {string} [root] repository root (defaults to this checkout)
 * @returns {Promise<number>} the number of characters written
 */
export async function writeChatContext(root = ROOT) {
  const text = buildChatContext(root);
  const file = path.join(root, CHAT_CONTEXT_FILE);
  const tmp = `${file}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return text.length;
}
