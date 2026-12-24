/**
 * Writes data/market-rates.json for stocks.html: base rates, bond yields, the won rate and the chip exports, with the
 * day that each value belongs to. The sources and the figures are described in src/data/marketRates.js.
 *
 *   node fetchMarketRates.js     the Korean values need ECOS_API_KEY and are left out without it
 *
 * Output: { lastUpdated, rates: { krBase, kr3y, kr10y, usdkrw, chipExports, usTarget, us2y, us10y } }
 * All eight keys are always there, and a value that is not known is null.
 *
 * Rules:
 *   - Each source fails on its own, and so does each item of the Bank of Korea. When one could not be read, the value
 *     of the stored file stays, with its own day.
 *   - A stored value never gives way to an older one.
 *   - No value is shown for more than 14 days after its day, or 100 days after the end of its month. Then it is null.
 *   - Nothing is invented: what cannot be true counts as unknown, in an answer as well as in the stored file.
 *   - Exit code 0 when at least one value is known. Otherwise it is 1, and the file stays as it is: its last values can
 *     then be older than that, each still with its own day.
 *
 * Environment:
 *   ECOS_API_KEY       key of the Bank of Korea (https://ecos.bok.or.kr/api/). It is never printed.
 *   MARKET_RATES_OUT   output path (default data/market-rates.json). The stored values are read from there too.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatSeoulIso, readCachedPayload, writeJsonAtomic } from './fetchMarketIndexes.js';
import { LIMITS, RATES, isTime, lastDayOf, readRates, todayFor } from './src/data/marketRates.js';

const DEFAULT_OUT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'market-rates.json');
const DAY_MS = 86_400_000;

const timeOf = entry => entry.date ?? entry.month;
const orNull = check => value => value === null || check(value);

/**
 * An entry of the stored file with the fields of its key, or null when one of them is missing or cannot be true. Each
 * field is checked by itself: fields that contradict each other are not noticed, but this script never writes such.
 */
function storedEntry(key, entry) {
  const { fields, isPossible, source } = RATES[key];
  const isValue = value => Number.isFinite(value) && isPossible(value);
  const isRange = range => isValue(range?.low) && isValue(range?.high);
  const isDay = text => isTime(text) && text.length === 10;
  const checks = {
    value: isValue,
    low: isValue,
    high: isValue,
    date: isDay,
    month: text => isTime(text) && text.length === 7,
    source: text => text === source,
    change: orNull(Number.isFinite),
    changePct: orNull(Number.isFinite),
    yearAgo: orNull(isValue),
    prevDate: orNull(isDay),
    since: orNull(isDay),
    before: orNull(fields.includes('low') ? isRange : isValue),
  };
  if (!fields.every(field => checks[field](entry?.[field]))) return null;
  return Object.fromEntries(fields.map(field => [field, entry[field]]));
}

// True from the day of an entry on, until it is too old to be shown.
function isCurrent(key, entry, now) {
  const age = (Date.parse(todayFor(key, now)) - Date.parse(lastDayOf(timeOf(entry)))) / DAY_MS;
  return age >= 0 && age <= RATES[key].maxAgeDays;
}

/**
 * The entry of the file for one key: the one that was just read, or the stored one when it is newer or nothing was
 * read. null when neither can be shown.
 */
export function entryFor(key, read, stored, now) {
  const [fresh, kept] = [read, storedEntry(key, stored)].map(entry => (entry && isCurrent(key, entry, now) ? entry : null));
  return kept && (!fresh || timeOf(kept) > timeOf(fresh)) ? kept : fresh;
}

/**
 * Reads the sources and writes the file. Returns what was written, or null when no value is known: the file is not
 * touched then. The clock (now, in epoch milliseconds), fetch, the environment and the limits of the requests are
 * parameters for the tests.
 */
export async function writeMarketRates({
  env = process.env, now = Date.now(), fetchImpl = globalThis.fetch, limits = LIMITS, log = console.log,
} = {}) {
  const file = path.resolve(env.MARKET_RATES_OUT || DEFAULT_OUT_FILE);
  const stored = await readCachedPayload(file);
  const read = await readRates({ env, now, fetchImpl, limits });
  for (const line of read.lines) log(line);

  const keys = Object.keys(RATES);
  const rates = Object.fromEntries(keys.map(key => [key, entryFor(key, read.rates[key], stored?.rates?.[key], now)]));
  const known = keys.filter(key => rates[key]);
  if (!known.length) {
    log(`No value is known, so ${file} stays as it is`);
    return null;
  }
  const payload = { lastUpdated: formatSeoulIso(new Date(now)), rates };
  await writeJsonAtomic(file, payload);
  const kept = known.filter(key => rates[key] !== read.rates[key]);
  log(`Wrote ${known.length} of ${keys.length} values to ${file}${kept.length ? `, kept from the last file: ${kept.join(', ')}` : ''}`);
  return payload;
}

// Run only when executed directly, so importing this module has no side effects.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  writeMarketRates()
    .then(payload => {
      process.exitCode = payload ? 0 : 1;
    })
    .catch(err => {
      console.error(err);
      process.exitCode = 1;
    });
}
