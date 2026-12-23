// Contract tests for the committed JSON files that stocks.html reads.
// Each test lists every violation it finds, so a failure names the exact field to fix.
// The contract is intentionally not loosened to make a stale file pass.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HANGUL = /[ㄱ-ㆎ가-힣]/;
const HTTP_URL = /^https?:\/\//i;

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function isParsableDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Fails with one line per violation (capped at 20) so the report is actionable.
function assertNoViolations(label, violations) {
  const shown = violations.slice(0, 20).map(v => `  - ${v}`).join('\n');
  const more = violations.length > 20 ? `\n  ... and ${violations.length - 20} more` : '';
  assert.equal(
    violations.length,
    0,
    `${label}: ${violations.length} contract violation(s)\n${shown}${more}`
  );
}

test('recommendations.json: lastUpdated parses and each market has safe and aggressive arrays', () => {
  const rec = readJson('recommendations.json');
  const v = [];
  if (!isParsableDate(rec.lastUpdated)) {
    v.push(`lastUpdated must parse as a date, got ${JSON.stringify(rec.lastUpdated)}`);
  }
  const markets = Object.keys(rec).filter(key => key !== 'lastUpdated');
  if (markets.length === 0) v.push('no market keys found (expected KOSPI, KOSDAQ, S&P 500, NASDAQ 100)');

  for (const market of markets) {
    const block = rec[market];
    if (!isPlainObject(block)) {
      v.push(`${market} must be an object with safe and aggressive arrays`);
      continue;
    }
    for (const bucket of ['safe', 'aggressive']) {
      if (!Array.isArray(block[bucket])) {
        v.push(`${market}.${bucket} must be an array`);
        continue;
      }
      block[bucket].forEach((item, i) => {
        const where = `${market}.${bucket}[${i}]`;
        if (typeof item?.name !== 'string') v.push(`${where}.name must be a string, got ${JSON.stringify(item?.name)}`);
        if (typeof item?.ticker !== 'string') v.push(`${where}.ticker must be a string, got ${JSON.stringify(item?.ticker)}`);
        // Same rule as tools/validate-recs.js: a missing or null score is allowed, and a
        // score that is present is on the 80 to 100 scale.
        if (item?.score != null && !Number.isFinite(item.score)) {
          v.push(`${where}.score must be a finite number or null when present, got ${JSON.stringify(item.score)}`);
        } else if (item?.score != null && (item.score < 80 || item.score > 100)) {
          v.push(`${where}.score must be from 80 to 100, got ${JSON.stringify(item.score)}`);
        }
        if (item?.searchUrl !== undefined && typeof item.searchUrl !== 'string') {
          v.push(`${where}.searchUrl must be a string when present, got ${JSON.stringify(item.searchUrl)}`);
        }
      });
    }
  }
  assertNoViolations('recommendations.json', v);
});

test('aiselected.json: korean_market and new_york_market each hold 10 well-formed picks', () => {
  const ai = readJson('aiselected.json');
  const v = [];
  for (const market of ['korean_market', 'new_york_market']) {
    const list = ai[market];
    if (!Array.isArray(list)) {
      v.push(`${market} must be an array`);
      continue;
    }
    if (list.length !== 10) v.push(`${market} must have 10 items, found ${list.length}`);
    list.forEach((item, i) => {
      if (item?.rank !== i + 1) v.push(`${market}[${i}].rank must be ${i + 1}, got ${JSON.stringify(item?.rank)}`);
      for (const key of ['company_name', 'ticker', 'exchange', 'reason_trendy']) {
        if (typeof item?.[key] !== 'string' || !item[key].trim()) {
          v.push(`${market}[${i}].${key} must be a non-empty string`);
        }
      }
    });
  }
  assertNoViolations('aiselected.json', v);
});

test('keyword.json: every keyword has a Hangul term_ko and a numeric weight', () => {
  const kw = readJson('keyword.json');
  const v = [];
  if (!Array.isArray(kw.keywords)) v.push('keywords must be an array');
  (Array.isArray(kw.keywords) ? kw.keywords : []).forEach((k, i) => {
    if (typeof k?.term_ko !== 'string' || !HANGUL.test(k.term_ko)) {
      v.push(`keywords[${i}].term_ko must contain Hangul, got ${JSON.stringify(k?.term_ko)}`);
    }
    if (typeof k?.weight !== 'number' || !Number.isFinite(k.weight)) {
      v.push(`keywords[${i}].weight must be a finite number, got ${JSON.stringify(k?.weight)}`);
    }
  });
  assertNoViolations('keyword.json', v);
});

test('data/market-news.json: lastUpdated parses and items have a title and an http(s) link', () => {
  const news = readJson('data/market-news.json');
  const v = [];
  if (!isParsableDate(news.lastUpdated)) {
    v.push(`lastUpdated must parse as a date, got ${JSON.stringify(news.lastUpdated)}`);
  }
  if (!Array.isArray(news.items)) v.push('items must be an array');
  (Array.isArray(news.items) ? news.items : []).forEach((item, i) => {
    if (typeof item?.title !== 'string' || !item.title.trim()) {
      v.push(`items[${i}].title must be a non-empty string`);
    }
    if (typeof item?.link !== 'string' || !HTTP_URL.test(item.link)) {
      v.push(`items[${i}].link must start with http(s)://, got ${JSON.stringify(item?.link)}`);
    }
  });
  assertNoViolations('data/market-news.json', v);
});

test('stocks/fx_rates/fx_rates.json: lastUpdated parses and items have label, from, to and krw', () => {
  const fx = readJson('stocks/fx_rates/fx_rates.json');
  const v = [];
  if (!isParsableDate(fx.lastUpdated)) {
    v.push(`lastUpdated must parse as a date, got ${JSON.stringify(fx.lastUpdated)}`);
  }
  if (!Array.isArray(fx.items)) v.push('items must be an array');
  (Array.isArray(fx.items) ? fx.items : []).forEach((item, i) => {
    for (const key of ['label', 'from', 'to']) {
      if (typeof item?.[key] !== 'string' || !item[key].trim()) {
        v.push(`items[${i}].${key} must be a non-empty string, got ${JSON.stringify(item?.[key])}`);
      }
    }
    if (item?.krw !== null && typeof item?.krw !== 'number') {
      v.push(`items[${i}].krw must be a number or null, got ${JSON.stringify(item?.krw)}`);
    }
  });
  assertNoViolations('stocks/fx_rates/fx_rates.json', v);
});

test('pools-metrics.json: has KOSPI and KOSDAQ objects', () => {
  const pools = readJson('pools-metrics.json');
  const v = [];
  for (const market of ['KOSPI', 'KOSDAQ']) {
    if (!isPlainObject(pools[market])) v.push(`${market} must be an object`);
  }
  assertNoViolations('pools-metrics.json', v);
});

// Keys in page order. Same list as INDEX_DEFS in fetchMarketIndexes.js.
const MARKET_INDEX_KEYS = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];
const MARKET_INDEX_SOURCES = ['yahoo', 'naver', 'cache', 'none', 'sample'];
const isNumberOrNull = value => value === null || (typeof value === 'number' && Number.isFinite(value));
// Field name -> [type check, description for the failure message]. Same fields as the build contract in src/build.js.
const MARKET_INDEX_FIELDS = {
  key: [value => typeof value === 'string', 'a string'],
  label: [value => typeof value === 'string', 'a string'],
  symbol: [value => typeof value === 'string', 'a string'],
  price: [isNumberOrNull, 'a number or null'],
  prevClose: [isNumberOrNull, 'a number or null'],
  change: [isNumberOrNull, 'a number or null'],
  changePct: [isNumberOrNull, 'a number or null'],
  unit: [value => typeof value === 'string', 'a string'],
  asOf: [value => value === null || typeof value === 'string', 'a string or null'],
  stale: [value => typeof value === 'boolean', 'true or false'],
  source: [value => MARKET_INDEX_SOURCES.includes(value), `one of ${MARKET_INDEX_SOURCES.join(', ')}`],
};
// Figures from daily closes, as in src/build.js. A file written before 2026-12-23 has none of
// them, so an item has either all of them or none.
const MARKET_INDEX_FIGURES = {
  ret20: [isNumberOrNull, 'a number or null'],
  ret60: [isNumberOrNull, 'a number or null'],
  high52: [value => value === null || (typeof value === 'number' && value > 0), 'a number above 0 or null'],
  high52Date: [value => value === null || /^\d{4}-\d{2}-\d{2}$/.test(value), 'a YYYY-MM-DD date or null'],
  fromHigh: [value => value === null || (typeof value === 'number' && value <= 0), 'a number of 0 or less, or null'],
};

test('data/market-indexes.json: lastUpdated parses, items are the four keys in order, each with the contract fields and types', () => {
  const mi = readJson('data/market-indexes.json');
  const v = [];
  if (!isParsableDate(mi.lastUpdated)) {
    v.push(`lastUpdated must parse as a date, got ${JSON.stringify(mi.lastUpdated)}`);
  }
  if (!Array.isArray(mi.items)) {
    v.push('items must be an array');
  } else {
    const keys = mi.items.map(item => item?.key);
    if (JSON.stringify(keys) !== JSON.stringify(MARKET_INDEX_KEYS)) {
      v.push(`items must have the keys ${JSON.stringify(MARKET_INDEX_KEYS)} in that order, got ${JSON.stringify(keys)}`);
    }
  }
  (Array.isArray(mi.items) ? mi.items : []).forEach((item, i) => {
    const where = `items[${i}]`;
    if (!isPlainObject(item)) {
      v.push(`${where} must be an object`);
      return;
    }
    const hasFigures = Object.keys(MARKET_INDEX_FIGURES).some(field => Object.hasOwn(item, field));
    const contract = hasFigures ? { ...MARKET_INDEX_FIELDS, ...MARKET_INDEX_FIGURES } : MARKET_INDEX_FIELDS;
    for (const [field, [check, expected]] of Object.entries(contract)) {
      if (!Object.hasOwn(item, field)) {
        v.push(`${where}.${field} is missing`);
      } else if (!check(item[field])) {
        v.push(`${where}.${field} must be ${expected}, got ${JSON.stringify(item[field])}`);
      }
    }
    for (const field of Object.keys(item)) {
      if (!Object.hasOwn(contract, field)) v.push(`${where}.${field} is not a contract field`);
    }
  });
  assertNoViolations('data/market-indexes.json', v);
});
