// src/data/companyReports.js
// What the Korean and the US company reports on stocks.html have in common (src/data/dart.js, src/data/secEdgar.js):
// days, how old a result may be, which filings are shown, and the stored lists of company numbers.
//
// A day is a text "YYYY-MM-DD".
import fs from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 86_400_000;

/** At most this many filings are shown for a company. */
export const MAX_FILINGS = 2;

// A result is shown while its period ended at most this many days ago. The report after a third quarter is the annual
// one, which can come 182 days after that quarter. A company that reports once a year can take 455.
const MAX_AGE_DAYS = Object.freeze({ 3: 200, 12: 460 });

/** True for a text "YYYY-MM-DD" that names a day of the calendar. */
export function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value);
}

/** Days from one day to another, or NaN when one of them is not a day. */
export const daysBetween = (from, to) => (isDay(from) && isDay(to) ? (Date.parse(to) - Date.parse(from)) / DAY_MS : NaN);

/** The day `days` after `day`, or before it when `days` is negative. */
export const addDays = (day, days) => new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);

/** True for a result with a known profit or revenue whose period is not too long ago to be shown. */
export function isShownResult(result, today) {
  const maxAge = Object.hasOwn(MAX_AGE_DAYS, result?.months) ? MAX_AGE_DAYS[result.months] : NaN;
  const age = daysBetween(result?.end, today);
  return age >= 0 && age <= maxAge
    && ['revenue', 'operatingIncome', 'netIncome'].some(name => Number.isFinite(result[name]));
}

/** True for a filing of the last `days` days. */
export function isInWindow(filing, today, days) {
  const age = daysBetween(filing?.date, today);
  return age >= 0 && age <= days;
}

/**
 * The filings to show, newest first, as { date, title, url }. Each one of the list has a `group`, and a lower
 * number goes first when there are more than MAX_FILINGS. Within a group the newest go first, and filings of one day
 * keep the order of the list. The same title twice on one day is shown once: titles are compared by `key`, or as they
 * are without one.
 */
export function chooseFilings(filings) {
  const byDate = (a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1);
  const seen = new Set();
  return filings
    .filter(({ date, title, key = title }) => {
      const id = `${date} ${key}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => a.group - b.group || byDate(a, b))
    .slice(0, MAX_FILINGS)
    .sort(byDate)
    .map(({ date, title, url }) => ({ date, title, url }));
}

const NUMBERS_FRESH_DAYS = 7;

// A stored list as { fetchedAt, numbers }, or null.
async function readNumbers(file) {
  try {
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    const isList = stored?.numbers !== null && typeof stored?.numbers === 'object' && !Array.isArray(stored.numbers);
    return stored?.version === 1 && isList && Number.isFinite(Date.parse(stored.fetchedAt)) ? stored : null;
  } catch {
    return null;
  }
}

/**
 * The numbers under which a service knows the companies, by their codes, from `load` or from the list that is stored in
 * `file`. The stored one is used for freshDays, or for a day when one of `codes` is missing from it. Numbers do not change, so
 * an older list still serves when load fails, but not when its error is `refused`: that has to be seen.
 */
export async function companyNumbers({ file, codes, nowMs, load, freshDays = NUMBERS_FRESH_DAYS }) {
  const stored = await readNumbers(file);
  const ageDays = stored ? (nowMs - Date.parse(stored.fetchedAt)) / DAY_MS : Infinity;
  const isComplete = stored && codes.every(code => Object.hasOwn(stored.numbers, code));
  if (ageDays >= 0 && ageDays < (isComplete ? freshDays : 1)) return stored.numbers;
  let numbers;
  try {
    numbers = await load();
  } catch (err) {
    if (!stored || err.refused) throw err;
    return stored.numbers;
  }
  // The list is good for this run, also when it cannot be stored. One company a line, in the order of the codes, keeps a
  // change in the committed list of OpenDART small.
  try {
    const sorted = Object.fromEntries(Object.entries(numbers).sort(([a], [b]) => (a < b ? -1 : 1)));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.tmp`, `${JSON.stringify({ version: 1, fetchedAt: new Date(nowMs).toISOString(), numbers: sorted }, null, 1)}\n`);
    await fs.rename(`${file}.tmp`, file);
  } catch {}
  return numbers;
}

/** Texts such as "timeout (AMZN GD)" from { problem: [tickers] }, for a log line. */
export const describeProblems = problems => Object.entries(problems).map(([problem, tickers]) => `${problem} (${tickers.join(' ')})`);

/** Runs `work` on every item, at most `limit` at a time, and gives the results in the order of the items. */
export async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
