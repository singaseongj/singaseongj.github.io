// Validates the shape of recommendations.json.
//
// Usage: node tools/validate-recs.js <file>
//
// validateRecommendations() is a pure function (no file or network access),
// so tests can call it directly. The CLI runs only when this file is executed
// directly, not when it is imported.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const META_KEYS = new Set(['lastUpdated', 'mode', 'scoreVersion']);
const BUCKETS = ['safe', 'aggressive'];
const MIN_TOTAL_ITEMS = 6;
// Each list is meant to hold this many picks. A shorter list is a warning, not an error.
export const BUCKET_SIZE = 5;
// 매력점수 scale. fetchStockInfo.js maps every score onto it, and the pages state it.
export const SCORE_MIN = 80;
export const SCORE_MAX = 100;
// The four parts of the score, each from 0 to 100, and the marks a pick can carry
// (src/scoring/attractiveness.js).
export const FACTORS = ['trend', 'value', 'stability', 'attention'];
export const FLAGS = ['hot', 'new'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Problems of the fields that a pick has since scoreVersion 2. All of them are optional: a file from
// before, and the picks of the fallback rotation, do not have them.
function scoreDetailProblems({ factors, figures, flags }) {
  const problems = [];
  if (factors != null) {
    const names = isPlainObject(factors) ? Object.keys(factors) : [];
    if (names.length !== FACTORS.length || FACTORS.some(name => !names.includes(name))) {
      problems.push(`factors must be null or an object of ${FACTORS.join(', ')}`);
    }
    for (const name of names) {
      const value = factors[name];
      if (value !== null && !(Number.isInteger(value) && value >= 0 && value <= 100)) {
        problems.push(`factors.${name} must be a whole number from 0 to 100 or null, got ${JSON.stringify(value)}`);
      }
    }
  }
  if (figures != null && !isPlainObject(figures)) problems.push('figures must be null or an object');
  for (const [name, value] of Object.entries(isPlainObject(figures) ? figures : {})) {
    // loss is true for a company whose earnings per share are negative. Every other figure is a number.
    const [isKind, kind] = name === 'loss' ? [typeof value === 'boolean', 'true, false'] : [Number.isFinite(value), 'a finite number'];
    if (value !== null && !isKind) problems.push(`figures.${name} must be ${kind} or null, got ${JSON.stringify(value)}`);
  }
  if (flags != null && !Array.isArray(flags)) problems.push('flags must be null or an array');
  for (const flag of Array.isArray(flags) ? flags : []) {
    if (!FLAGS.includes(flag)) problems.push(`flags has an unknown flag ${JSON.stringify(flag)}`);
  }
  return problems;
}

/**
 * Validate a parsed recommendations object.
 *
 * Rules:
 * - lastUpdated must be a string that parses as a date.
 * - scoreVersion, when present, must be a whole number of at least 1. A file
 *   without it was scored by an earlier formula, or its picks have no score.
 * - Every top-level key except lastUpdated, mode and scoreVersion whose value is
 *   an object is a market. Each market needs "safe" and "aggressive" arrays.
 * - A bucket that is empty is an error when the market has no non-empty
 *   bucket, and a warning when the other bucket has items.
 * - Each item needs a non-empty string name and a string ticker. sector, when
 *   present, must be a string or null. score, when present, must be a finite
 *   number from SCORE_MIN to SCORE_MAX (null means the score is unknown).
 * - factors, when present, holds the parts of the score (FACTORS), each a whole
 *   number from 0 to 100 or null; figures holds finite numbers or null, and loss
 *   is true, false or null; flags lists marks from FLAGS. Each of the three may
 *   also be null.
 * - Names must not repeat within one bucket.
 * - Warnings, which never fail the check: a bucket with fewer than BUCKET_SIZE
 *   items, and a ticker that is listed more than once in one market.
 * - There must be at least MIN_TOTAL_ITEMS items in total.
 *
 * @param {unknown} obj Parsed JSON value.
 * @returns {{errors: string[], warnings: string[], summary: string}}
 */
export function validateRecommendations(obj) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(obj)) {
    errors.push('top-level value must be a JSON object');
    return { errors, warnings, summary: 'not an object' };
  }

  if (typeof obj.lastUpdated !== 'string') {
    errors.push('lastUpdated missing or not a string');
  } else if (Number.isNaN(Date.parse(obj.lastUpdated))) {
    errors.push(`lastUpdated is not a valid date: "${obj.lastUpdated}"`);
  }
  if (obj.scoreVersion !== undefined && !(Number.isInteger(obj.scoreVersion) && obj.scoreVersion >= 1)) {
    errors.push(`scoreVersion must be a whole number of at least 1, got ${JSON.stringify(obj.scoreVersion)}`);
  }

  const markets = [];
  for (const key of Object.keys(obj)) {
    if (META_KEYS.has(key)) continue;
    if (isPlainObject(obj[key])) {
      markets.push(key);
    } else {
      warnings.push(`top-level key "${key}" is not a market object and is ignored`);
    }
  }
  if (markets.length === 0) errors.push('no market sections found');

  let totalItems = 0;
  for (const market of markets) {
    const section = obj[market];
    const hasNonEmptyBucket = BUCKETS.some(b => Array.isArray(section[b]) && section[b].length > 0);

    // The same company in both lists of a market, or twice in one, shows up as a repeated ticker.
    const tickerPlaces = new Map();
    for (const bucket of BUCKETS) {
      for (const item of Array.isArray(section[bucket]) ? section[bucket] : []) {
        const ticker = isPlainObject(item) && typeof item.ticker === 'string' ? item.ticker.trim().toUpperCase() : '';
        if (!ticker) continue;
        tickerPlaces.set(ticker, [...(tickerPlaces.get(ticker) ?? []), bucket]);
      }
    }
    for (const [ticker, places] of tickerPlaces) {
      if (places.length > 1) warnings.push(`${market} lists ticker ${ticker} ${places.length} times (${places.join(', ')})`);
    }

    for (const bucket of BUCKETS) {
      const arr = section[bucket];
      const where = `${market}.${bucket}`;

      if (!Array.isArray(arr)) {
        errors.push(`${where} must be an array`);
        continue;
      }

      if (arr.length === 0) {
        if (hasNonEmptyBucket) {
          warnings.push(`${where} is empty`);
        } else {
          errors.push(`${where} is empty and no bucket in ${market} has items`);
        }
      }
      if (arr.length > 0 && arr.length < BUCKET_SIZE) {
        warnings.push(`${where} has ${arr.length} item(s), ${BUCKET_SIZE} expected`);
      }

      const seenNames = new Set();
      arr.forEach((item, i) => {
        totalItems++;
        const itemWhere = `${where}[${i}]`;

        if (!isPlainObject(item)) {
          errors.push(`${itemWhere} is not an object`);
          return;
        }
        if (typeof item.name !== 'string' || item.name.trim() === '') {
          errors.push(`${itemWhere} name must be a non-empty string`);
        } else if (seenNames.has(item.name)) {
          errors.push(`${where} has duplicate name "${item.name}"`);
        } else {
          seenNames.add(item.name);
        }
        if (typeof item.ticker !== 'string') {
          errors.push(`${itemWhere} ticker must be a string`);
        }
        if (item.sector != null && typeof item.sector !== 'string') {
          errors.push(`${itemWhere} sector must be a string or null`);
        }
        if (item.score != null && !Number.isFinite(item.score)) {
          errors.push(`${itemWhere} score must be a finite number when present`);
        } else if (item.score != null && (item.score < SCORE_MIN || item.score > SCORE_MAX)) {
          errors.push(`${itemWhere} score must be from ${SCORE_MIN} to ${SCORE_MAX}, got ${item.score}`);
        }
        errors.push(...scoreDetailProblems(item).map(problem => `${itemWhere} ${problem}`));
      });
    }
  }

  if (totalItems < MIN_TOTAL_ITEMS) {
    errors.push(`only ${totalItems} items in total, at least ${MIN_TOTAL_ITEMS} required`);
  }

  const lastUpdated = typeof obj.lastUpdated === 'string' ? obj.lastUpdated : 'missing';
  const summary = `${markets.length} market(s), ${totalItems} item(s), lastUpdated ${lastUpdated}`;
  return { errors, warnings, summary };
}

function main(argv) {
  const file = argv[2];
  if (!file) {
    console.error('Usage: node tools/validate-recs.js <file>');
    return 1;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`Validation failed: cannot read or parse ${file}: ${e.message}`);
    return 1;
  }

  const { errors, warnings, summary } = validateRecommendations(data);
  for (const w of warnings) console.warn(`warning: ${w}`);

  if (errors.length > 0) {
    console.error(`Validation failed for ${file}: ${errors.length} error(s)`);
    for (const e of errors) console.error(`  - ${e}`);
    return 1;
  }

  console.log(`${file} valid: ${summary}`);
  return 0;
}

const IS_DIRECT_RUN = Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_DIRECT_RUN) {
  process.exitCode = main(process.argv);
}
