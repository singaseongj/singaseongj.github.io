// src/build.js
// Generates stocks.html, the main stock report page, from src/template.html.
// It also writes data/chat-context.md (src/chatContext.js). A failure there only warns.
//
// Usage
//   node src/build.js              normal build
//   OFFLINE=1 node src/build.js    offline build (see prepareKeywordSnapshot)
//
// Exit codes: 0 on success, 1 on failure.
// Importing this module has no side effects. main() runs only when this file
// is executed directly.
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeKeywordSnapshot } from './keywordCloud.js';
import { CHAT_CONTEXT_FILE, EXCHANGE_MARKS, writeChatContext } from './chatContext.js';
import { validateRecommendations as validateRecommendationRules } from '../tools/validate-recs.js';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const TEMPLATE = path.join(ROOT, 'src', 'template.html');
const OUT_HTML = path.join(ROOT, 'stocks.html');
const TAGS_JSON = path.join(ROOT, 'data', 'tags.json');
const KEYWORD_JSON = path.join(ROOT, 'keyword.json');
const DATE_PLACEHOLDER = '{{CURRENT_DATE}}';
// The page is written for Korean readers. Pin the date to Seoul time so a
// build on a UTC CI runner does not print yesterday's date before 09:00 KST.
const DATE_TIME_ZONE = 'Asia/Seoul';

const MARKET_KEYS = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];

// Data files the page loads at runtime. The build does not embed them. It only
// checks them, so a broken or missing file shows up in the build log.
// All of them are optional: a problem is a warning, not a build failure.
const SOURCES = [
  { file: 'recommendations.json', validate: validateRecommendations },
  { file: 'aiselected.json', validate: validateAiSelected },
  { file: 'data/market-news.json', validate: validateItemsFile },
  { file: 'data/market-indexes.json', validate: validateMarketIndexes },
  { file: 'data/market-trends.json', validate: validateMarketTrends },
  { file: 'data/market-rates.json', validate: validateMarketRates },
  { file: 'data/company-facts.json', validate: validateCompanyFacts },
  { file: 'stocks/fx_rates/fx_rates.json', validate: validateItemsFile },
];

// Failures that are expected and worth a clear message (no stack trace needed).
class BuildError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'BuildError';
  }
}

function relativeToRoot(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Template rendering (pure, so it can be tested without touching the disk)
// ---------------------------------------------------------------------------

// Render the template. Every {{CURRENT_DATE}} is replaced with `date`.
// Throws if the placeholder is missing, or if any other {{...}} placeholder
// (or an unclosed "{{") is left in the output.
export function renderTemplate(template, { date } = {}) {
  if (typeof template !== 'string') {
    throw new TypeError('renderTemplate: template must be a string');
  }
  if (typeof date !== 'string' || date.trim() === '') {
    throw new TypeError('renderTemplate: date must be a non-empty string');
  }
  if (!template.includes(DATE_PLACEHOLDER)) {
    throw new Error(`Template is missing the ${DATE_PLACEHOLDER} placeholder`);
  }
  // split/join is used instead of replace() so that "$" sequences in the date are inserted literally.
  const rendered = template.split(DATE_PLACEHOLDER).join(date);
  if (rendered.includes('{{')) {
    const leftovers = [...new Set(rendered.match(/\{\{[^{}]*\}\}/g) || [])];
    const detail = leftovers.length ? leftovers.join(', ') : 'an unclosed "{{"';
    throw new Error(`Template has unrendered placeholder(s): ${detail}`);
  }
  return rendered;
}

// Korean long date, e.g. "2026년 12월 10일", in Seoul time.
export function formatBuildDate(now = new Date()) {
  return now.toLocaleDateString('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: DATE_TIME_ZONE,
  });
}

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------

// Each validator returns { error } for an unusable file, or { detail } for a summary.

// Join the first few problems into one line for the build log.
function summarizeProblems(problems, max = 3) {
  const shown = problems.slice(0, max).join('; ');
  return problems.length > max ? `${shown}; and ${problems.length - max} more` : shown;
}

function isString(value) {
  return typeof value === 'string';
}

function isNumberOrNull(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isParsableDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

// Same rules as `npm run check:recs` (tools/validate-recs.js), so the build and
// the validator decide together. Validator errors make the file invalid.
// Its warnings only show up in the summary.
function validateRecommendations(data) {
  const { errors, warnings, summary } = validateRecommendationRules(data);
  if (errors.length) return { error: summarizeProblems(errors) };
  return { detail: warnings.length ? `${summary}; ${warnings.length} warning(s)` : summary };
}

function validateAiSelected(data) {
  if (!isPlainObject(data)) return { error: 'expected a JSON object' };
  const keys = ['korean_market', 'new_york_market'];
  const counts = keys.map(key => (Array.isArray(data[key]) ? data[key].length : null));
  if (counts.every(count => count === null)) return { error: 'missing korean_market and new_york_market arrays' };
  return { detail: keys.map((key, i) => `${key} ${counts[i] ?? 'missing'}`).join(', ') };
}

function validateItemsFile(data) {
  if (!isPlainObject(data) || !Array.isArray(data.items)) return { error: 'expected an object with an items array' };
  return { detail: `${data.items.length} items` };
}

// Contract for data/market-indexes.json (see buildIndexItem in fetchMarketIndexes.js).
// Each item must have these fields, with these types, and no field that is not listed here.
const MARKET_INDEX_FIELDS = {
  key: [isString, 'a string'],
  label: [isString, 'a string'],
  symbol: [isString, 'a string'],
  price: [isNumberOrNull, 'a finite number or null'],
  prevClose: [isNumberOrNull, 'a finite number or null'],
  change: [isNumberOrNull, 'a finite number or null'],
  changePct: [isNumberOrNull, 'a finite number or null'],
  unit: [isString, 'a string'],
  asOf: [value => value === null || isParsableDate(value), 'a date string or null'],
  stale: [value => typeof value === 'boolean', 'true or false'],
  source: [isString, 'a string'],
};
// Figures from daily closes. They are checked when present: a file written before they
// were added (2026-12-23) has none.
const MARKET_INDEX_FIGURES = {
  ret20: [isNumberOrNull, 'a finite number or null'],
  ret60: [isNumberOrNull, 'a finite number or null'],
  high52: [isNumberOrNull, 'a finite number or null'],
  high52Date: [value => value === null || isParsableDate(value), 'a date string or null'],
  fromHigh: [isNumberOrNull, 'a finite number or null'],
};

// lastUpdated must parse as a date. items must hold exactly MARKET_KEYS, in that order.
function validateMarketIndexes(data) {
  if (!isPlainObject(data)) return { error: 'expected a JSON object' };
  const problems = [];
  if (!isParsableDate(data.lastUpdated)) {
    problems.push(`lastUpdated must parse as a date, got ${JSON.stringify(data.lastUpdated)}`);
  }
  if (!Array.isArray(data.items)) {
    problems.push('items must be an array');
    return { error: summarizeProblems(problems) };
  }
  if (data.items.length !== MARKET_KEYS.length) {
    problems.push(`items must list ${MARKET_KEYS.length} markets, found ${data.items.length}`);
  }
  MARKET_KEYS.forEach((key, i) => {
    const where = `items[${i}]`;
    const item = data.items[i];
    if (!isPlainObject(item)) {
      problems.push(`${where} must be an object (expected ${key})`);
      return;
    }
    if (Object.hasOwn(item, 'key') && item.key !== key) {
      problems.push(`${where}.key must be "${key}", got ${JSON.stringify(item.key)}`);
    }
    const known = { ...MARKET_INDEX_FIELDS, ...MARKET_INDEX_FIGURES };
    for (const [field, [check, expected]] of Object.entries(known)) {
      if (!Object.hasOwn(item, field)) {
        if (Object.hasOwn(MARKET_INDEX_FIELDS, field)) problems.push(`${where}.${field} is missing`);
      } else if (!check(item[field])) {
        problems.push(`${where}.${field} must be ${expected}, got ${JSON.stringify(item[field])}`);
      }
    }
    for (const field of Object.keys(item)) {
      if (!Object.hasOwn(known, field)) problems.push(`${where}.${field} is not a contract field`);
    }
  });
  if (problems.length) return { error: summarizeProblems(problems) };
  return { detail: `${data.items.length} items` };
}

// A calendar date such as "2026-12-23".
function isDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function isFilledString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Adds a line to `problems` for each field of `fields` ({ name: [check, expected] }) that `item` lacks or
// that fails its check. An `optional` field may be left out.
function checkFields(item, fields, where, problems, { optional = false } = {}) {
  for (const [field, [check, expected]] of Object.entries(fields)) {
    if (!Object.hasOwn(item, field)) {
      if (!optional) problems.push(`${where}.${field} is missing`);
    } else if (!check(item[field])) {
      problems.push(`${where}.${field} must be ${expected}, got ${JSON.stringify(item[field])}`);
    }
  }
}

// Contract for data/market-trends.json, which fetchStockInfo.js writes with recommendations.json. The page
// reads each market's session date, its stale mark and the name and ret20 of its sectors.
const MARKET_TREND_FIELDS = {
  session: [isDay, 'a YYYY-MM-DD date'],
  members: [isCount, 'a whole number'],
  measured: [isCount, 'a whole number'],
  up20: [isCount, 'a whole number'],
  medianRet20: [isNumberOrNull, 'a finite number or null'],
  sectors: [Array.isArray, 'an array'],
  leaders: [Array.isArray, 'an array'],
};
const TREND_SECTOR_FIELDS = {
  name: [isFilledString, 'a non-empty string'],
  members: [isCount, 'a whole number'],
  ret20: [isNumberOrNull, 'a finite number or null'],
  ret60: [isNumberOrNull, 'a finite number or null'],
};

// lastUpdated must parse as a date, and markets must hold one or more of MARKET_KEYS and nothing else.
function validateMarketTrends(data) {
  if (!isPlainObject(data)) return { error: 'expected a JSON object' };
  const problems = [];
  if (!isParsableDate(data.lastUpdated)) {
    problems.push(`lastUpdated must parse as a date, got ${JSON.stringify(data.lastUpdated)}`);
  }
  const markets = isPlainObject(data.markets) ? Object.entries(data.markets) : [];
  if (!markets.length) problems.push('markets must be an object with at least one market');
  let sectorCount = 0;
  for (const [key, entry] of markets) {
    const where = `markets[${JSON.stringify(key)}]`;
    if (!MARKET_KEYS.includes(key)) {
      problems.push(`${where} is not a market of the page`);
      continue;
    }
    if (!isPlainObject(entry)) {
      problems.push(`${where} must be an object`);
      continue;
    }
    checkFields(entry, MARKET_TREND_FIELDS, where, problems);
    checkFields(entry, { stale: [value => typeof value === 'boolean', 'true or false'] }, where, problems, { optional: true });
    (Array.isArray(entry.sectors) ? entry.sectors : []).forEach((sector, i) => {
      sectorCount += 1;
      if (isPlainObject(sector)) checkFields(sector, TREND_SECTOR_FIELDS, `${where}.sectors[${i}]`, problems);
      else problems.push(`${where}.sectors[${i}] must be an object`);
    });
  }
  if (problems.length) return { error: summarizeProblems(problems) };
  const stale = markets.filter(([, entry]) => entry.stale === true).map(([key]) => key);
  return { detail: `${markets.length} market(s), ${sectorCount} sector(s)${stale.length ? `; stale: ${stale.join(', ')}` : ''}` };
}

const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const orNull = check => value => value === null || check(value);
const NUMBER = [isNumber, 'a finite number'];
const NUMBER_OR_NULL = [isNumberOrNull, 'a finite number or null'];
const DAY = [isDay, 'a YYYY-MM-DD date'];
const DAY_OR_NULL = [orNull(isDay), 'a YYYY-MM-DD date or null'];
const SOURCE = [isFilledString, 'a non-empty string'];
const isRange = value => isPlainObject(value) && isNumber(value.low) && isNumber(value.high);

// Contract for data/market-rates.json, which fetchMarketRates.js writes. All eight keys are always there, and one
// that is not known is null. The page leaves out an item that lacks what its line needs.
const DAILY_RATE_FIELDS = { value: NUMBER, change: NUMBER_OR_NULL, date: DAY, prevDate: DAY_OR_NULL, source: SOURCE };
const MARKET_RATES = {
  krBase: { value: NUMBER, date: DAY, since: DAY_OR_NULL, before: NUMBER_OR_NULL, source: SOURCE },
  kr3y: DAILY_RATE_FIELDS,
  kr10y: DAILY_RATE_FIELDS,
  usdkrw: DAILY_RATE_FIELDS,
  chipExports: {
    month: [value => typeof value === 'string' && isDay(`${value}-01`), 'a YYYY-MM month'],
    value: NUMBER, yearAgo: NUMBER_OR_NULL, changePct: NUMBER_OR_NULL, source: SOURCE,
  },
  usTarget: { low: NUMBER, high: NUMBER, date: DAY, since: DAY_OR_NULL, before: [orNull(isRange), 'null or an object with low and high'], source: SOURCE },
  us2y: DAILY_RATE_FIELDS,
  us10y: DAILY_RATE_FIELDS,
};

function validateMarketRates(data) {
  if (!isPlainObject(data)) return { error: 'expected a JSON object' };
  const problems = [];
  if (!isParsableDate(data.lastUpdated)) {
    problems.push(`lastUpdated must parse as a date, got ${JSON.stringify(data.lastUpdated)}`);
  }
  if (!isPlainObject(data.rates)) {
    problems.push('rates must be an object');
    return { error: summarizeProblems(problems) };
  }
  const unknown = [];
  for (const [key, fields] of Object.entries(MARKET_RATES)) {
    const where = `rates.${key}`;
    if (!Object.hasOwn(data.rates, key)) problems.push(`${where} is missing`);
    else if (data.rates[key] === null) unknown.push(key);
    else if (isPlainObject(data.rates[key])) checkFields(data.rates[key], fields, where, problems);
    else problems.push(`${where} must be an object or null`);
  }
  for (const key of Object.keys(data.rates)) {
    if (!Object.hasOwn(MARKET_RATES, key)) problems.push(`rates.${key} is not a contract key`);
  }
  if (problems.length) return { error: summarizeProblems(problems) };
  const total = Object.keys(MARKET_RATES).length;
  return { detail: `${total - unknown.length} of ${total} values${unknown.length ? `; not known: ${unknown.join(', ')}` : ''}` };
}

// Contract for data/company-facts.json, which fetchCompanyFacts.js writes for the picks of both lists. A part that
// is not known is null, and a US stock has no designations of the Korea Exchange. The page takes links to these two
// sites only.
const FILING_URL = [value => typeof value === 'string' && /^https:\/\/(dart\.fss\.or\.kr|www\.sec\.gov)\//.test(value), 'a link to dart.fss.or.kr or www.sec.gov'];
const RESULT_FIELDS = {
  start: DAY,
  end: DAY,
  months: [value => value === 3 || value === 12, '3 or 12'],
  currency: [value => typeof value === 'string' && /^[A-Z]{3}$/.test(value), 'a currency code'],
  ...Object.fromEntries(
    ['revenue', 'revenueYearAgo', 'operatingIncome', 'operatingIncomeYearAgo', 'netIncome', 'netIncomeYearAgo', 'debtRatio'].map(field => [field, NUMBER_OR_NULL])
  ),
  filed: DAY,
  url: FILING_URL,
};
const FILING_FIELDS = { date: DAY, title: [isFilledString, 'a non-empty string'], url: FILING_URL };
const isKoreanTicker = ticker => /\.K[QS]$/.test(ticker);

function validateCompanyFacts(data) {
  if (!isPlainObject(data)) return { error: 'expected a JSON object' };
  const problems = [];
  checkFields(data, { lastUpdated: [isParsableDate, 'a date'], marksDate: DAY_OR_NULL }, 'the file', problems);
  const companies = isPlainObject(data.companies) ? Object.entries(data.companies) : [];
  if (!companies.length) problems.push('companies must be an object with at least one company');
  const count = { warned: 0, unknown: 0, results: 0, filings: 0 };
  for (const [ticker, company] of companies) {
    const where = `companies[${JSON.stringify(ticker)}]`;
    if (!isPlainObject(company)) {
      problems.push(`${where} must be an object`);
      continue;
    }
    const { marks, results, filings } = company;
    if (Array.isArray(marks) && isKoreanTicker(ticker)) {
      const other = marks.find(mark => !EXCHANGE_MARKS.has(mark));
      if (other !== undefined) problems.push(`${where}.marks has ${JSON.stringify(other)}, which is not a designation of the page`);
      if (!isDay(data.marksDate)) problems.push(`${where}.marks is known, but the file has no marksDate`);
      if (marks.length) count.warned += 1;
    } else if (marks !== null) {
      problems.push(`${where}.marks must be ${isKoreanTicker(ticker) ? 'an array or null' : 'null for a US stock'}`);
    } else if (isKoreanTicker(ticker)) {
      count.unknown += 1;
    }
    if (isPlainObject(results)) {
      checkFields(results, RESULT_FIELDS, `${where}.results`, problems);
      count.results += 1;
    } else if (results !== null) {
      problems.push(`${where}.results must be an object or null`);
    }
    if (Array.isArray(filings)) {
      filings.forEach((filing, i) => {
        if (isPlainObject(filing)) checkFields(filing, FILING_FIELDS, `${where}.filings[${i}]`, problems);
        else problems.push(`${where}.filings[${i}] must be an object`);
      });
      if (filings.length) count.filings += 1;
    } else if (filings !== null) {
      problems.push(`${where}.filings must be an array or null`);
    }
  }
  if (problems.length) return { error: summarizeProblems(problems) };
  const warnings = `${count.warned} with an exchange warning${count.unknown ? ` (not known for ${count.unknown})` : ''}`;
  return { detail: `${companies.length} companies, ${warnings}, ${count.results} with results, ${count.filings} with filings` };
}

function validateKeywordSnapshot(data) {
  if (!isPlainObject(data)) return { error: 'expected a JSON object' };
  if (data.language !== 'ko') return { error: 'language must be "ko"' };
  if (!Array.isArray(data.keywords) || data.keywords.length === 0) {
    return { error: 'keywords must be a non-empty array' };
  }
  return { detail: `${data.keywords.length} keywords` };
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

// Read and validate one JSON source. Returns { file, status, detail }
// with status 'ok', 'missing' or 'invalid'.
async function inspectSource(relFile, validate) {
  const file = path.join(ROOT, relFile);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { file: relFile, status: 'missing', detail: 'file not found' };
    return { file: relFile, status: 'invalid', detail: `cannot read (${err.code || err.message})` };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { file: relFile, status: 'invalid', detail: `not valid JSON (${err.message})` };
  }
  const result = validate(data);
  if (result.error) return { file: relFile, status: 'invalid', detail: result.error };
  return { file: relFile, status: 'ok', detail: result.detail };
}

// Print one summary line per source. Missing or invalid sources are warnings.
function reportSource(item) {
  const line = `${item.file}: ${item.status} - ${item.detail}`;
  if (item.status === 'missing' || item.status === 'invalid') {
    console.warn(`[build] warning: ${line}`);
  } else {
    console.log(`[build] ${line}`);
  }
}

// Keyword snapshot (keyword.json). Generated from data/tags.json.
// OFFLINE=1 changes one case only: when data/tags.json is missing, the existing
// keyword.json is reused with a warning, so an offline build still works from a
// checkout that has no tags. Every other failure (broken tags, or any failure
// without OFFLINE=1) is fatal.
async function prepareKeywordSnapshot(offline) {
  if (await exists(TAGS_JSON)) {
    let snapshot;
    try {
      snapshot = await writeKeywordSnapshot(ROOT);
    } catch (err) {
      throw new BuildError(`keyword.json could not be generated from data/tags.json: ${err.message}`, { cause: err });
    }
    return { file: 'keyword.json', status: 'used', detail: `${snapshot.keywords.length} keywords generated from data/tags.json` };
  }
  if (!offline) {
    throw new BuildError(
      'data/tags.json is missing, so keyword.json cannot be generated. '
      + 'Generate the tags first, or run OFFLINE=1 node src/build.js to reuse the existing keyword.json.'
    );
  }
  // OFFLINE=1 reuses keyword.json only when it validates. The warning and the
  // "reused" status are printed after validation, never before.
  const item = await inspectSource(relativeToRoot(KEYWORD_JSON), validateKeywordSnapshot);
  if (item.status !== 'ok') {
    throw new BuildError(
      `data/tags.json is missing, and the existing keyword.json cannot be reused: `
      + `keyword.json is ${item.status} (${item.detail}). Generate the tags first, or restore a valid keyword.json.`
    );
  }
  console.warn('[build] warning: data/tags.json is missing; OFFLINE=1 is set, so the existing keyword.json is reused.');
  return { ...item, status: 'reused' };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

// Write to a temporary file, then rename it over the target, so a failed
// build never leaves a truncated stocks.html.
async function writeFileAtomic(file, contents) {
  const tmp = `${file}.tmp`;
  try {
    await fs.writeFile(tmp, contents, 'utf8');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new BuildError(`Cannot write ${relativeToRoot(file)}: ${err.message}`, { cause: err });
  }
}

async function main() {
  const offline = process.env.OFFLINE === '1';
  console.log(`[build] Start build${offline ? ' (OFFLINE=1)' : ''}`);

  // Keyword snapshot first, as before. A failure here is fatal unless OFFLINE=1 and tags are absent.
  reportSource(await prepareKeywordSnapshot(offline));

  // The chat context is a side output. If it cannot be written, warn and keep building.
  try {
    const length = await writeChatContext(ROOT);
    console.log(`[build] chat context: ${relativeToRoot(path.join(ROOT, CHAT_CONTEXT_FILE))} written (${length} characters)`);
  } catch (err) {
    console.warn(`[build] warning: chat context not written: ${String(err?.message ?? err).replace(/\s*\n\s*/g, ' ')}`);
  }

  let template;
  try {
    template = await fs.readFile(TEMPLATE, 'utf8');
  } catch (err) {
    throw new BuildError(`Cannot read template ${relativeToRoot(TEMPLATE)}: ${err.message}`, { cause: err });
  }

  for (const source of SOURCES) {
    reportSource(await inspectSource(source.file, source.validate));
  }

  let html;
  try {
    html = renderTemplate(template, { date: formatBuildDate(new Date()) });
  } catch (err) {
    throw new BuildError(`Cannot render ${relativeToRoot(TEMPLATE)}: ${err.message}`, { cause: err });
  }
  await writeFileAtomic(OUT_HTML, html);
  console.log('[build] Build complete →', relativeToRoot(OUT_HTML));
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(__filename);
  } catch {
    return path.resolve(entry) === __filename;
  }
}

if (isDirectRun()) {
  main().then(
    () => {
      process.exitCode = 0;
    },
    (err) => {
      if (err instanceof BuildError) {
        console.error('[build:error]', err.message);
      } else {
        console.error('[build:error] Unexpected failure in build');
        console.error(err?.stack || err);
      }
      process.exitCode = 1;
    }
  );
}
