// src/data/indexSources.js
// Sources and parsers for the index member lists under data/indexes/.
// The parsers are pure: they take the text of a page and return rows of
// { symbol, name, sector }. They never fill in a value the page does not give.
import * as cheerio from 'cheerio';

export const US_SYMBOL_PATTERN = /^[A-Z]{1,5}(\.[A-Z]{1,2})?$/;
export const KR_CODE_PATTERN = /^\d{6}$/;

export const canonUS = value => String(value ?? '').toUpperCase().replace('/', '.').replace('-', '.').trim();

const NAVER_MEMBERS = 'https://m.stock.naver.com/api/index';
// The member API returns an empty body for a page size above 60.
export const NAVER_PAGE_SIZE = 50;
export const naverMembersUrl = (indexCode, page) =>
  `${NAVER_MEMBERS}/${indexCode}/enrollStocks?page=${page}&pageSize=${NAVER_PAGE_SIZE}`;

// How many members each list holds. KOSDAQ has no member page of its own: the
// list is the 100 largest KOSDAQ common stocks by market value, which is what
// Naver's KOSDAQ member list returns first.
export const KOSDAQ_LIST_SIZE = 100;

export const SOURCES = {
  sp500: ['https://en.wikipedia.org/wiki/List_of_S%26P_500_companies'],
  nasdaq100: ['https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies'],
  nasdaqTrader: [
    'https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt',
    'https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt',
  ],
  kospi200Naver: [1, 2, 3, 4, 5].map(page => naverMembersUrl('KPI200', page)),
  kospi200Wiki: ['https://ko.wikipedia.org/wiki/KOSPI_200'],
  kosdaq100Naver: [1, 2, 3].map(page => naverMembersUrl('KOSDAQ', page)),
};

// Column headers of the Wikipedia member tables, by list.
const WIKI_COLUMNS = {
  sp500: { symbol: /^(symbol|ticker)$/i, name: /^(security|company)$/i, sector: /^gics sector$/i },
  nasdaq100: { symbol: /^(ticker|symbol)$/i, name: /^(company|security)$/i, sector: /^(icb industry|gics sector)$/i },
  kospi200: { symbol: /^종목\s*코드$/, name: /^(회사명|종목명|기업명)$/, sector: /^(gics\s*섹터|섹터|업종)$/i },
};

const squash = text => String(text ?? '').replace(/\s+/g, ' ').trim();

function cellText($, cell) {
  const copy = $(cell).clone();
  // Footnote markers and hidden sort keys are not part of the value.
  copy.find('sup, style, script, .sortkey, .mw-ref').remove();
  return squash(copy.text());
}

function headerIndex(headers, pattern) {
  // A header can carry a footnote marker, as in "ICB Industry[2]".
  return headers.findIndex(header => pattern.test(header.replace(/\[[^\]]*\]/g, '').trim()));
}

/**
 * Reads the rows of a Wikipedia member table. The table with id "constituents"
 * is tried first, then every table of class "wikitable". Columns are found by
 * their header text, so a new or moved column does not shift the values.
 * Returns { rows, skipped }: skipped counts the data rows that could not be read
 * (merged or missing cells, an empty symbol or name).
 */
export function readWikiTable(html, columns) {
  if (!html) return { rows: [], skipped: 0 };
  const $ = cheerio.load(html);
  const tables = [...$('table#constituents').toArray(), ...$('table.wikitable').toArray()];
  for (const table of tables) {
    const rows = $(table).find('tr').toArray();
    const headRow = rows.find(row => $(row).children('th').length >= 2);
    if (!headRow) continue;
    const headers = $(headRow).children('th, td').toArray().map(cell => cellText($, cell));
    const symbolAt = headerIndex(headers, columns.symbol);
    const nameAt = headerIndex(headers, columns.name);
    if (symbolAt < 0 || nameAt < 0) continue;
    const sectorAt = columns.sector ? headerIndex(headers, columns.sector) : -1;
    const out = [];
    let skipped = 0;
    for (const row of rows) {
      if (row === headRow) continue;
      const cells = $(row).children('th, td').toArray();
      // A row with merged or missing cells cannot be read by position.
      if (cells.length !== headers.length || cells.some(cell => $(cell).attr('colspan') || $(cell).attr('rowspan'))) {
        skipped += 1;
        continue;
      }
      const symbol = cellText($, cells[symbolAt]);
      const name = cellText($, cells[nameAt]);
      const sector = sectorAt >= 0 ? cellText($, cells[sectorAt]) : '';
      if (!symbol || !name) {
        skipped += 1;
        continue;
      }
      out.push({ symbol, name, sector: sector || null });
    }
    if (out.length) return { rows: out, skipped };
  }
  return { rows: [], skipped: 0 };
}

/** The rows of readWikiTable only. */
export function parseWikiTable(html, columns) {
  return readWikiTable(html, columns).rows;
}

// "Alphabet Inc. (Class A)" and "Alphabet Inc. (Class C)" are one company. The
// share class is dropped from the name, so both symbols carry the company name.
const withoutShareClass = name => name.replace(/\s*\((?:Class|Series) [A-Z]\)\s*$/i, '').trim() || name;

// A US member table as { rows, skipped }. A row whose symbol is not a US ticker is
// counted as skipped: a member must never drop out of the list without notice.
function readUsTable(html, columns) {
  const { rows, skipped } = readWikiTable(html, columns);
  const usable = rows
    .map(row => ({ ...row, symbol: canonUS(row.symbol), name: withoutShareClass(row.name) }))
    .filter(row => US_SYMBOL_PATTERN.test(row.symbol));
  return { rows: usable, skipped: skipped + (rows.length - usable.length) };
}

export const readSp500 = html => readUsTable(html, WIKI_COLUMNS.sp500);
export const readNasdaq100 = html => readUsTable(html, WIKI_COLUMNS.nasdaq100);
export const parseSp500 = html => readSp500(html).rows;
export const parseNasdaq100 = html => readNasdaq100(html).rows;

// The sector names of the KOSPI 200 sector indexes. A cell with other text, such
// as a description of the business, is not used as a sector.
export const KOSPI200_SECTORS = new Set([
  '커뮤니케이션서비스', '건설', '중공업', '철강/소재', '에너지/화학', '정보기술',
  '금융', '생활소비재', '경기소비재', '산업재', '헬스케어',
]);

/**
 * KOSPI 200 rows from the Korean Wikipedia table. suffix is ".KS". The table is
 * edited by hand and can lag or pair a code with the wrong name, so it is used
 * for sectors only, and only for a row whose code and name agree with Naver.
 */
export function parseKoreanWiki(html, suffix) {
  return parseWikiTable(html, WIKI_COLUMNS.kospi200)
    .filter(row => KR_CODE_PATTERN.test(row.symbol))
    .map(row => ({
      ...row,
      symbol: `${row.symbol}${suffix}`,
      sector: KOSPI200_SECTORS.has(row.sector) ? row.sector : null,
    }));
}

const EXCHANGE_BY_SUFFIX = { '.KS': 'KS', '.KQ': 'KQ' };

function parseJson(text) {
  if (text && typeof text === 'object') return text;
  try { return JSON.parse(text); } catch { return null; }
}

function naverMarketValue(row) {
  const value = Number(String(row?.marketValue ?? '').replace(/,/g, ''));
  return Number.isFinite(value) && value > 0 ? value : null;
}

// "(Reg.S)" marks how the shares were listed. It is not part of the company name.
const withoutListingMarker = name => name.replace(/\s*\(Reg\.?\s?S\)\s*$/i, '').trim() || name;

/**
 * Reads one page of Naver's index member API. Only common stocks listed on the
 * exchange that matches the suffix are kept, so a row for another market or for
 * an ETF never enters a list. The API gives no sector, so sector is null.
 *
 * `skipped` holds the members with a code that is not six digits, such as
 * 0126Z0. The rest of the pipeline reads Korean codes as six digits, so these
 * members are left out and reported instead of being stored under a wrong code.
 */
export function readNaverPage(text, suffix) {
  const data = parseJson(text);
  const rows = [];
  const skipped = [];
  if (!Array.isArray(data)) return { rows, skipped, ok: false };
  const exchange = EXCHANGE_BY_SUFFIX[suffix];
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const code = String(row.itemCode ?? '').trim().toUpperCase();
    const name = withoutListingMarker(squash(row.stockName));
    if (!code || !name) continue;
    if (row.stockEndType !== 'stock') continue;
    if (row.stockExchangeType?.code !== exchange) continue;
    if (!KR_CODE_PATTERN.test(code)) {
      skipped.push({ code, name, marketValue: naverMarketValue(row) });
      continue;
    }
    rows.push({ symbol: `${code}${suffix}`, name, sector: null, marketValue: naverMarketValue(row) });
  }
  return { rows, skipped, ok: true };
}

export const parseNaverMembers = (text, suffix) => readNaverPage(text, suffix).rows;

/**
 * Members of consecutive Naver pages, in the order the API returns them and
 * without a repeated symbol. Reading stops at the first page that cannot be
 * read or has no member, so a missing page in the middle never joins two parts
 * of the list. `skipped` holds the members left out for their code.
 */
export function readNaverPages(pages, suffix) {
  const rows = [];
  const skipped = [];
  const seen = new Set();
  for (const page of pages || []) {
    const parsed = readNaverPage(page, suffix);
    if (!parsed.rows.length && !parsed.skipped.length) break;
    skipped.push(...parsed.skipped);
    for (const row of parsed.rows) {
      if (seen.has(row.symbol)) continue;
      seen.add(row.symbol);
      rows.push(row);
    }
  }
  return { rows, skipped };
}

/**
 * The first `size` members of consecutive Naver pages, in the order the API
 * returns them (largest market value first). Returns [] when fewer than `size`
 * members could be read or when they are not in that order, because a cut
 * through a short or unordered list would not be the largest companies.
 */
export function largestNaverMembers(pages, suffix, size = KOSDAQ_LIST_SIZE) {
  const { rows } = readNaverPages(pages, suffix);
  if (rows.length < size) return [];
  const head = rows.slice(0, size + 1);
  for (let i = 0; i < head.length; i += 1) {
    if (head[i].marketValue == null) return [];
    if (i > 0 && head[i].marketValue > head[i - 1].marketValue) return [];
  }
  return rows.slice(0, size);
}

// "Nucor Corporation Common Stock", "Fox Corporation - Class A Common Stock" and
// "XTI Aerospace, Inc. Common Stock  - Common Stock" name the company and then the
// share, with qualifiers such as "(DE)", "New" or "$0.001 par value" after it. Only
// the company name, the text before the first "Common Stock", is kept.
const withoutCommonStock = name =>
  name.replace(/\s*-?\s*(?:Class [A-Z]\s+)?Common (?:Stock|Shares)\b.*$/i, '').replace(/[\s,-]+$/, '').trim() || name;

/** Symbols from the Nasdaq Trader symbol directory files (pipe separated). */
export function parseNasdaqTrader(txt) {
  if (!txt) return [];
  const [headerLine, ...lines] = String(txt).split(/\r?\n/).filter(Boolean);
  if (!headerLine?.includes('|')) return [];
  const headers = headerLine.split('|').map(h => h.trim().toLowerCase());
  const col = (...names) => names.map(n => headers.indexOf(n.toLowerCase())).find(i => i >= 0) ?? -1;
  const symbolIdx = col('Symbol', 'ACT Symbol');
  const nameIdx = col('Security Name');
  const testIdx = col('Test Issue');
  const etfIdx = col('ETF');
  if (symbolIdx < 0 || nameIdx < 0) return [];
  return lines
    .filter(line => !/^File Creation Time:/i.test(line))
    .map(line => line.split('|').map(c => c.trim()))
    .filter(cols => cols.length >= headers.length)
    .filter(cols => testIdx < 0 || cols[testIdx] === 'N')
    .filter(cols => etfIdx < 0 || cols[etfIdx] !== 'Y')
    .map(cols => ({
      symbol: canonUS(cols[symbolIdx]),
      name: withoutCommonStock(squash(cols[nameIdx])),
      sector: null,
    }))
    .filter(row => row.symbol && row.name)
    .filter(row => US_SYMBOL_PATTERN.test(row.symbol))
    .filter(row => !/(warrants?|units?|rights?|preferred|depositary|notes?|bonds?|debentures?)/i.test(row.name));
}

/** Rows without a repeated symbol, sorted by symbol, in the stored shape. */
export function uniqBySymbol(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const symbol = canonUS(row?.symbol || row?.ticker || (typeof row === 'string' ? row : ''));
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push({ symbol, name: squash(row?.name) || symbol, sector: squash(row?.sector) || null });
  }
  return out.sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/**
 * Fills a missing sector from another list of the same companies. A sector is
 * taken only from a row with the same symbol and the same name, so a code that
 * now belongs to another company does not inherit the old company's sector.
 */
export function fillSectors(rows, ...others) {
  const known = new Map();
  for (const list of others) {
    for (const row of list || []) {
      const sector = squash(row?.sector);
      if (!sector) continue;
      const key = `${canonUS(row.symbol)}|${squash(row.name)}`;
      if (!known.has(key)) known.set(key, sector);
    }
  }
  return rows.map(row => {
    if (row.sector) return row;
    const sector = known.get(`${canonUS(row.symbol)}|${squash(row.name)}`);
    return sector ? { ...row, sector } : row;
  });
}

/**
 * Takes the sector of the same symbol from another list where that list has
 * one. This is for the two US lists: a US symbol names one company in both, and
 * the page should not show two sector names for it.
 */
export function sectorsFrom(rows, other) {
  const bySymbol = new Map();
  for (const row of other || []) {
    const sector = squash(row?.sector);
    if (sector) bySymbol.set(canonUS(row.symbol), sector);
  }
  return rows.map(row => (bySymbol.has(canonUS(row.symbol)) ? { ...row, sector: bySymbol.get(canonUS(row.symbol)) } : row));
}

/**
 * The share of the symbols in either list that are in only one of them, from 0
 * to 1: added and removed symbols both count. A list that lost a third of its
 * members changes as much as one that gained a third.
 */
export function changedShare(next, existing) {
  const after = new Set((next || []).map(row => canonUS(row?.symbol)).filter(Boolean));
  const before = new Set((existing || []).map(row => canonUS(row?.symbol)).filter(Boolean));
  const union = new Set([...after, ...before]);
  if (union.size === 0) return 0;
  let differing = 0;
  for (const symbol of union) if (after.has(symbol) !== before.has(symbol)) differing += 1;
  return differing / union.size;
}

// A list is replaced only when its size is plausible and most of it is unchanged.
export const LIST_LIMITS = {
  sp500: { min: 480, max: 520 },
  nasdaq100: { min: 95, max: 110 },
  // KRX can keep more than 200 members for a while, for example after a spin-off.
  kospi200: { min: 190, max: 205 },
  kosdaq100: { min: KOSDAQ_LIST_SIZE, max: KOSDAQ_LIST_SIZE },
  'nasdaq-trader': { min: 1000, max: Infinity },
};
export const MAX_CHANGED_SHARE = 0.25;

/**
 * Decides whether a freshly read list replaces the stored one. The stored list
 * is kept when the source could not be read completely (`unreadable` gives the
 * reason), when the new list is too short or too long, or when more than a
 * quarter of the symbols would change at once (added and removed alike), which
 * points at a wrong or partial table rather than at real changes. A stored list
 * that is not of a plausible size itself (an old list) is no baseline for the
 * change check. Returns { rows, refreshed, problem }.
 */
export function chooseList(name, next, existing, { limits = LIST_LIMITS[name], maxChangedShare = MAX_CHANGED_SHARE, unreadable = null } = {}) {
  const fresh = uniqBySymbol(next);
  const stored = Array.isArray(existing) ? existing : [];
  const keep = problem => ({ rows: stored, refreshed: false, problem });
  if (unreadable) return keep(unreadable);
  if (!limits) return keep(`no size limits are defined for ${name}`);
  if (fresh.length < limits.min) return keep(`read ${fresh.length} rows, expected at least ${limits.min}`);
  if (fresh.length > limits.max) return keep(`read ${fresh.length} rows, expected at most ${limits.max}`);
  if (Number.isFinite(maxChangedShare) && stored.length >= limits.min) {
    const share = changedShare(fresh, stored);
    if (share > maxChangedShare) {
      return keep(`${Math.round(share * 100)}% of the list would change at once (limit ${Math.round(maxChangedShare * 100)}%)`);
    }
  }
  return { rows: fresh, refreshed: true, problem: null };
}

/**
 * The status entry of one list after a run. refreshedAt is the last time the
 * list was taken from its source, and it keeps its old value when the stored
 * list was kept. problem says why the stored list was kept, or is null.
 */
export function listStatus(previous, { refreshed, rows, problem, source, now }) {
  const at = new Date(now).toISOString();
  if (refreshed) return { refreshedAt: at, checkedAt: at, count: rows.length, source: source || null, problem: null };
  return {
    refreshedAt: previous?.refreshedAt ?? null,
    checkedAt: at,
    count: Array.isArray(rows) ? rows.length : 0,
    source: previous?.source ?? null,
    problem: problem || 'the stored list was kept',
  };
}

/**
 * The symbols of a list in the format of data/index-constituents/*.json, which
 * the pool builder reads for the US universe: an array of symbols such as
 * "BRK.B", sorted.
 */
export function constituentSymbols(rows) {
  return [...new Set((rows || []).map(row => canonUS(row?.symbol)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

// Where each list comes from, for data/indexes/status.json.
export const LIST_SOURCES = {
  sp500: 'en.wikipedia.org',
  nasdaq100: 'en.wikipedia.org',
  'nasdaq-trader': 'nasdaqtrader.com',
  kospi200: 'm.stock.naver.com',
  kosdaq100: 'm.stock.naver.com',
};

/**
 * Builds every list from the fetched source texts (each an array of page texts in
 * the order of SOURCES, null for a page that could not be fetched) and the stored
 * lists. Returns { lists, skipped }: lists maps each list name to the chooseList
 * result, and skipped holds the Korean members left out for their code.
 *
 * - NASDAQ 100 members take the sector of the same symbol in the S&P 500 list,
 *   so a company shows one sector name on the page.
 * - KOSPI 200 members and names come from Naver. A sector comes from the Korean
 *   Wikipedia table or the stored list, for a row with the same code and name.
 * - The KOSDAQ list is the largest Naver KOSDAQ members by market value. A sector
 *   comes from the stored list, for a row with the same code and name.
 */
export function buildLists(texts, stored = {}, {
  limits = LIST_LIMITS,
  maxChangedShare = MAX_CHANGED_SHARE,
  kosdaqSize = KOSDAQ_LIST_SIZE,
} = {}) {
  const choose = (name, rows, unreadable = null) =>
    chooseList(name, rows, stored[name] || [], { limits: limits[name], maxChangedShare, unreadable });
  const skippedRows = count => (count > 0 ? `${count} rows of the member table could not be read` : null);

  const sp = readSp500(texts?.sp500?.[0]);
  const sp500 = choose('sp500', sp.rows, skippedRows(sp.skipped));
  const ndx = readNasdaq100(texts?.nasdaq100?.[0]);
  const nasdaq100 = choose('nasdaq100', sectorsFrom(ndx.rows, sp500.rows), skippedRows(ndx.skipped));

  // The directory is two files (Nasdaq-listed and other-listed). Half of it is no directory.
  const traderParts = (texts?.nasdaqTrader || []).map(parseNasdaqTrader);
  const traderComplete = traderParts.length > 0 && traderParts.every(part => part.length > 0);
  const nasdaqTrader = choose('nasdaq-trader', traderComplete ? traderParts.flat() : [],
    traderComplete ? null : 'one of the Nasdaq Trader directory files could not be read');

  const kospi = readNaverPages(texts?.kospi200Naver, '.KS');
  const kospiWiki = parseKoreanWiki(texts?.kospi200Wiki?.[0], '.KS');
  const kospi200 = choose('kospi200', fillSectors(kospi.rows, kospiWiki, stored.kospi200));

  const kosdaq = readNaverPages(texts?.kosdaq100Naver, '.KQ');
  const kosdaqTop = largestNaverMembers(texts?.kosdaq100Naver, '.KQ', kosdaqSize);
  let kosdaqProblem = null;
  if (kosdaqTop.length === 0) {
    kosdaqProblem = kosdaq.rows.length < kosdaqSize
      ? `read ${kosdaq.rows.length} KOSDAQ members from Naver, need ${kosdaqSize}`
      : 'the Naver KOSDAQ list is not in market value order, or a market value is missing';
  }
  const kosdaq100 = choose('kosdaq100', fillSectors(kosdaqTop, stored.kosdaq100), kosdaqProblem);
  // Only a left-out member as large as the smallest one in the list would have been in it.
  const cutoff = kosdaqTop.length ? kosdaqTop[kosdaqTop.length - 1].marketValue : null;
  const kosdaqSkipped = kosdaq.skipped.filter(row => cutoff !== null && row.marketValue !== null && row.marketValue >= cutoff);
  return {
    lists: { sp500, nasdaq100, 'nasdaq-trader': nasdaqTrader, kospi200, kosdaq100 },
    skipped: [...kospi.skipped, ...kosdaqSkipped],
  };
}

export { keepIndexMembers } from './indexMembers.js';
