// src/data/marketRates.js
// Interest rates, the won rate and the chip exports of data/market-rates.json, for fetchMarketRates.js.
// They come from three official sources:
//
//   ecos      Bank of Korea   base rate, government bonds of 3 and 10 years, won per dollar at 15:30 and the export
//                             value index of semiconductors. One request each, with a key (ECOS_API_KEY).
//   treasury  US Treasury     yields of 2 and 10 years from the daily par yield curve. One CSV file a year.
//   nyfed     New York Fed    target range of the federal funds rate, which is sent with the effective rate.
//
// A series is a list of { time, value }, oldest first. time is a day ("2026-12-23") or a month ("2026-11") by the
// calendar of the source's country. A value that is missing or cannot be true is null and keeps its place: the day
// before the newest one is then unknown, and no older day is taken for it.
import { isDeepStrictEqual } from 'node:util';
import { KOREA, NEW_YORK, exchangeDate } from './indexCloses.js';
import { request } from './requests.js';

const DAY_MS = 86_400_000;

// All requests of a run are made at the same time, and each has three tries: the longest run takes about 40 seconds.
export const LIMITS = Object.freeze({ timeoutMs: 12_000, tries: 3, waitMs: 600 });
// The client name that all three services have answered, also when a GitHub runner asked.
const HEADERS = Object.freeze({ 'User-Agent': 'Mozilla/5.0 (compatible; data-check)' });

// The newest 750 days of the effective rate, about three years. The service gives at most 999, and HTTP 400 for more.
// That reaches back over the two years without a change from March 2020 to March 2022. The range has also stayed the
// same for seven years (December 2008 to December 2015): since and before are null when it does for more than three.
export const NYFED_URL = 'https://markets.newyorkfed.org/api/rates/unsecured/effr/last/750.json';

// What can be true. Any other number counts as unknown.
const isPercent = value => value >= -5 && value <= 40;
const isWonPerDollar = value => value >= 300 && value <= 5000;
const isIndex = value => value > 0;

// The kinds of entries in the file: how one is made from a series, the fields it has, and how many days after its day,
// or after the end of its month, it is still shown.
const DAILY = { entryOf: dailyEntry, fields: ['value', 'change', 'date', 'prevDate', 'source'], maxAgeDays: 14 };
const STEPPED = { entryOf: steppedEntry, fields: ['value', 'date', 'since', 'before', 'source'], maxAgeDays: 14 };
const MONTHLY = { entryOf: monthlyEntry, fields: ['month', 'value', 'yearAgo', 'changePct', 'source'], maxAgeDays: 100 };

/**
 * The keys of the file, in its order. isPossible says which numbers can be true. An item of ECOS has its table, its
 * cycle (D for days, M for months) and how many days or months before today are asked for:
 * - The base rate has a value for every day of the calendar, but the newest one is two days old (seen on 2026-12-24):
 *   after a decision the old rate stays in the file for that long, with its own day. It has stayed the same for up to
 *   21 months (January 2023 to October 2024), so 999 days reach back to the last change.
 * - The Korean market has been closed for up to 10 days in a row, so 30 days always hold two trading days.
 * - The newest month that is still shown is at most 4 months ago, and the same month a year before it 16.
 */
export const RATES = Object.freeze({
  krBase: { ...STEPPED, source: 'ecos', isPossible: isPercent, table: '722Y001', cycle: 'D', item: '0101000', back: 999 },
  kr3y: { ...DAILY, source: 'ecos', isPossible: isPercent, table: '817Y002', cycle: 'D', item: '010200000', back: 30 },
  kr10y: { ...DAILY, source: 'ecos', isPossible: isPercent, table: '817Y002', cycle: 'D', item: '010210000', back: 30 },
  usdkrw: { ...DAILY, source: 'ecos', isPossible: isWonPerDollar, table: '731Y003', cycle: 'D', item: '0000003', back: 30 },
  chipExports: { ...MONTHLY, source: 'ecos', isPossible: isIndex, table: '403Y001', cycle: 'M', item: '3091AA', back: 17 },
  usTarget: {
    ...STEPPED, fields: ['low', 'high', 'date', 'since', 'before', 'source'], source: 'nyfed', isPossible: isPercent,
  },
  us2y: { ...DAILY, source: 'treasury', isPossible: isPercent, column: '2 Yr' },
  us10y: { ...DAILY, source: 'treasury', isPossible: isPercent, column: '10 Yr' },
});

const SOURCE_NAMES = Object.freeze({ ecos: 'Bank of Korea', treasury: 'US Treasury', nyfed: 'New York Fed' });

// ---------- Days and months ----------

const dateText = ms => new Date(ms).toISOString().slice(0, 10);

// The month some months before the one that a day or month falls in: ("2026-01-05", 2) gives "2025-11".
const monthsBefore = (time, months) => dateText(Date.UTC(time.slice(0, 4), time.slice(5, 7) - 1 - months)).slice(0, 7);

/** The last day of a month, or the day itself. */
export const lastDayOf = time => (time.length > 7 ? time : dateText(Date.UTC(time.slice(0, 4), time.slice(5), 0)));

/** Today's date in the country that the value of a key comes from. now is in epoch milliseconds. */
export const todayFor = (key, now) => exchangeDate(now, RATES[key].source === 'ecos' ? KOREA : NEW_YORK);

/** True for a day or a month that exists. February 30 does not: the calendar makes another day of it. */
export function isTime(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}(-\d{2})?$/.test(text)) return false;
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

// ---------- Series ----------

// The number that a source wrote as 3.25 or "3.25", or null for anything else: "", "N/A", a missing field.
function numberOf(cell) {
  const number = typeof cell === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(cell) ? Number(cell) : cell;
  return Number.isFinite(number) ? number : null;
}

function possibleNumber(cell, isPossible) {
  const number = numberOf(cell);
  return number !== null && isPossible(number) ? number : null;
}

/**
 * The rows of a source as a series, without what is dated after today and without a month that is not over. Throws
 * when a row has no date, because it could belong anywhere. Two different values for one day are none.
 */
export function seriesUpTo(today, rows) {
  const values = new Map();
  for (const { time, value } of rows) {
    if (!isTime(time)) throw new Error('a row has no date');
    values.set(time, !values.has(time) || isDeepStrictEqual(values.get(time), value) ? value : null);
  }
  return [...values].map(([time, value]) => ({ time, value }))
    .filter(({ time }) => lastDayOf(time) <= today)
    .sort((a, b) => (a.time < b.time ? -1 : 1));
}

// Place of the newest known value of a series, or -1.
const newestAt = series => series.findLastIndex(({ value }) => value !== null);

// The difference of two numbers, with the decimals that the source gives them.
function difference(a, b) {
  const decimals = Math.max(...[a, b].map(number => (String(number).split('.')[1] ?? '').length));
  return Number((a - b).toFixed(decimals));
}

/**
 * { value, change, date, prevDate }: the newest value and its difference to the day before in the series. Both change
 * and prevDate are null when that day has no value. null for a series without any value.
 */
export function dailyEntry(series) {
  const at = newestAt(series);
  if (at < 0) return null;
  const { time: date, value } = series[at];
  const previous = series[at - 1]?.value ?? null;
  if (previous === null) return { value, change: null, date, prevDate: null };
  return { value, change: difference(value, previous), date, prevDate: series[at - 1].time };
}

/**
 * { value, date, since, before }: the newest rate, the first day of it and the rate until then. A target range has
 * low and high in place of value. Both since and before are null when the series does not reach back to another
 * rate, or when the day after that rate has no value and could have been the first one.
 */
export function steppedEntry(series) {
  const at = newestAt(series);
  if (at < 0) return null;
  const { time: date, value } = series[at];
  // The last day with another rate. The present one began on the day after it.
  const other = series.slice(0, at).findLastIndex(day => day.value !== null && !isDeepStrictEqual(day.value, value));
  const isKnown = other >= 0 && series[other + 1].value !== null;
  return {
    ...(typeof value === 'number' ? { value } : value),
    date,
    since: isKnown ? series[other + 1].time : null,
    before: isKnown ? series[other].value : null,
  };
}

/**
 * { month, value, yearAgo, changePct }: the newest month that is out, the same month a year before and the change
 * between them in percent. Both are null when that month has no value.
 */
export function monthlyEntry(series) {
  const at = newestAt(series);
  if (at < 0) return null;
  const { time: month, value } = series[at];
  const yearAgo = series.find(({ time }) => time === monthsBefore(month, 12))?.value ?? null;
  const changePct = yearAgo === null ? null : Number(((value / yearAgo - 1) * 100).toFixed(2));
  return { month, value, yearAgo, changePct };
}

// ---------- Answers of the sources ----------

/**
 * Address of an ECOS item from `back` days or months ago up to today, with one row for each of them. The key is a part
 * of the path. ECOS refuses a request by the number of rows in its address, not by the rows there are: with the public
 * key "sample", which may have 10, it refuses 1000 where 9 exist (ERROR-301). So no item asks for more than it can
 * have. If a real key has a limit as well, it costs the base rate with its 1000 days and not all five items.
 */
export function ecosUrl(apiKey, { table, cycle, item, back }, today) {
  const span = cycle === 'M' ? [monthsBefore(today, back), today.slice(0, 7)] : [dateText(Date.parse(today) - back * DAY_MS), today];
  const [from, to] = span.map(time => time.replaceAll('-', ''));
  return `https://ecos.bok.or.kr/api/StatisticSearch/${encodeURIComponent(apiKey)}/json/kr/1/${back + 1}/${table}/${cycle}/${from}/${to}/${item}`;
}

// Why ECOS sent no rows. Its own text is never printed, only the code, and that only when it looks like one.
function ecosRefusal(code) {
  if (code === 'INFO-100') return 'ECOS_API_KEY was refused, INFO-100';
  return /^(INFO|ERROR)-\d+$/.test(code) ? code : 'the answer has no rows';
}

/**
 * The rows of an ECOS answer as [{ time, value }], or [] when there is no data for the days asked for (INFO-200).
 * ECOS refuses a request with HTTP 200 and a code in place of the rows, which is thrown.
 */
export function parseEcos(json, { table, cycle, item, isPossible }) {
  const code = json?.RESULT?.CODE;
  if (code === 'INFO-200') return [];
  const { list_total_count: total, row: rows } = json?.StatisticSearch ?? {};
  if (!Array.isArray(rows)) throw new Error(ecosRefusal(code));
  // The oldest rows come first, so an answer that was cut lacks the newest ones.
  if (rows.length < total) throw new Error(`only ${rows.length} of ${total} rows came`);
  if (rows.some(row => row?.STAT_CODE !== table || row.ITEM_CODE1 !== item)) throw new Error('the rows are of another item');
  const form = cycle === 'M' ? /^(\d{4})(\d{2})$/ : /^(\d{4})(\d{2})(\d{2})$/;
  return rows.map(row => ({ time: form.exec(row.TIME)?.slice(1).join('-'), value: possibleNumber(row.DATA_VALUE, isPossible) }));
}

/** Address of the Treasury's yield curve of one year. */
export const treasuryUrl = year => 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/'
  + `daily-treasury-rates.csv/${year}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${year}&page&_format=csv`;

/** The days of a Treasury file as [{ time, us2y, us10y }], or [] when it is empty. Columns are found by their names. */
export function parseTreasury(text) {
  const [header, ...lines] = text.trim().split(/\r?\n/)
    .map(line => line.split(',').map(cell => cell.trim().replace(/^"(.*)"$/, '$1')));
  if (header.every(cell => cell === '')) return [];
  if (!header.includes('Date')) throw new Error('the file has no column Date');
  return lines
    // A holiday of the bond market can be in the file without any value, like Columbus Day 2010. It is no trading day.
    .filter(cells => cells.some(cell => numberOf(cell) !== null))
    .map(cells => {
      const [, month, day, year] = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(cells[header.indexOf('Date')]) ?? [];
      // In a line with more or fewer cells than the header, nobody knows which column a number belongs to.
      const isWhole = cells.length === header.length;
      const valueOf = ({ column, isPossible }) => (isWhole ? possibleNumber(cells[header.indexOf(column)], isPossible) : null);
      return { time: `${year}-${month}-${day}`, us2y: valueOf(RATES.us2y), us10y: valueOf(RATES.us10y) };
    });
}

/** The target range of every day in an answer of the New York Fed, as [{ time, value: { low, high } }]. */
export function parseNewYorkFed(json) {
  if (!Array.isArray(json?.refRates)) throw new Error('the answer has no refRates');
  return json.refRates.map(row => {
    const [low, high] = [row.targetRateFrom, row.targetRateTo].map(cell => possibleNumber(cell, RATES.usTarget.isPossible));
    return { time: row.effectiveDate, value: low !== null && high !== null && low <= high ? { low, high } : null };
  });
}

// ---------- Reading them ----------

// The Treasury starts a new file with the first trading day of a year. Until then its address gives HTTP 404, as the one
// for 2027 does in December 2026, and after that day the file has a single line, with nothing to compare it with. So in
// the first days of January the file of the year before is read as well. When either of them fails, nothing is read and
// the stored values stay.
async function treasuryDays(ask, today) {
  const year = Number(today.slice(0, 4));
  const daysOf = async fileYear => parseTreasury(await ask(treasuryUrl(fileYear), 'text'));
  if (today.slice(5) > '01-10') return daysOf(year);
  const newFile = daysOf(year).catch(err => (err.status === 404 ? [] : Promise.reject(err)));
  return (await Promise.all([daysOf(year - 1), newFile])).flat();
}

// "us2y 4.86 (2026-12-23)" for an entry of the file.
const shown = (key, { value, low, high, date, month }) => `${key} ${value ?? `${low} to ${high}`} (${date ?? month})`;

// One line for the log: what was read from a source, and why the rest was not. problems has the reasons by key.
function sourceLine(source, rates, problems) {
  const keys = Object.keys(RATES).filter(key => RATES[key].source === source);
  const read = keys.filter(key => rates[key]).map(key => shown(key, rates[key]));
  const reasons = [...new Set(keys.filter(key => !rates[key]).map(key => problems[key]))];
  const failed = reasons.map(reason => `${keys.filter(key => problems[key] === reason).join(', ')} not read (${reason})`);
  return `${SOURCE_NAMES[source]}: ${[...read, ...failed].join(', ')}`;
}

/**
 * Asks all sources at the same time. Returns { rates, lines }: the entry of every key, or null when it could not be
 * read, and one line per source for the log. Each source fails on its own, and so does each item of ECOS. Without a
 * key ECOS is not asked. No line holds a key or an address.
 * env, now (epoch milliseconds), fetchImpl and limits are parameters for the tests.
 */
export async function readRates({ env = process.env, now = Date.now(), fetchImpl = globalThis.fetch, limits = LIMITS } = {}) {
  const apiKey = String(env.ECOS_API_KEY ?? '').trim();
  const ask = (url, as = 'json') => request(url, { ...limits, as, headers: HEADERS, fetchImpl });
  const treasury = treasuryDays(ask, todayFor('us2y', now)); // one file for two keys
  const rowsFrom = {
    ecos: async key => {
      if (!apiKey) throw new Error('ECOS_API_KEY is not set');
      return parseEcos(await ask(ecosUrl(apiKey, RATES[key], todayFor(key, now))), RATES[key]);
    },
    treasury: async key => (await treasury).map(day => ({ time: day.time, value: day[key] })),
    nyfed: async () => parseNewYorkFed(await ask(NYFED_URL)),
  };

  const rates = {};
  const problems = {};
  await Promise.all(Object.entries(RATES).map(async ([key, { source, entryOf }]) => {
    rates[key] = null; // before any wait, so the keys are in the order of RATES
    try {
      const entry = entryOf(seriesUpTo(todayFor(key, now), await rowsFrom[source](key)));
      if (entry) rates[key] = { ...entry, source };
      else problems[key] = 'no value';
    } catch (err) {
      problems[key] = err.message;
    }
  }));
  return { rates, lines: Object.keys(SOURCE_NAMES).map(source => sourceLine(source, rates, problems)) };
}
