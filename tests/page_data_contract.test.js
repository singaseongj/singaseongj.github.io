// Contract tests for the committed JSON files that stocks.html reads.
// Each test lists every violation it finds, so a failure names the exact field to fix.
// The contract is intentionally not loosened to make a stale file pass.
//
// data/market-rates.json and data/company-facts.json are left out on purpose. The publish job runs these tests
// before it writes new data, so a test on a committed file can stop a publish, and the page can do without these
// two: it leaves out what it cannot read. src/build.js checks their contract and only warns (tests/build.test.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readerContractViolations } from './helpers/readerContract.js';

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
  const markets = Object.keys(rec).filter(key => key !== 'lastUpdated' && key !== 'scoreVersion');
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
        // A pick from the pools has no link yet, which is null.
        if (item?.searchUrl != null && typeof item.searchUrl !== 'string') {
          v.push(`${where}.searchUrl must be a string or null when present, got ${JSON.stringify(item.searchUrl)}`);
        }
      });
    }
  }
  assertNoViolations('recommendations.json', v);
});

test('recommendations.json keeps the names, types and ticker shapes that other programs read', () => {
  assertNoViolations('recommendations.json', readerContractViolations(readJson('recommendations.json')));

  // The check itself, on a file that breaks one rule at a time.
  const pick = (fields = {}) => ({ name: '회사', ticker: '005930.KS', score: 91, currentPrice: 178100, ...fields });
  const file = (fields = {}, item = {}) => ({
    lastUpdated: '2026-12-23T21:01:05+09:00',
    KOSPI: { safe: [pick(item)], aggressive: [pick({ ticker: '0126Z0.KS' })] },
    KOSDAQ: { safe: [], aggressive: [pick({ ticker: '247540.KQ', score: null, currentPrice: null })] },
    ...fields,
  });
  assert.deepEqual(readerContractViolations(file()), []);
  const without = field => {
    const { [field]: removed, ...rest } = pick();
    return { KOSPI: { safe: [rest], aggressive: [] } };
  };
  const broken = [
    [file({ lastUpdated: '2026-12-23T21:01:05' }), /^lastUpdated must be a time with its offset/],
    [file({ lastUpdated: '2026-12-23T12:01:05Z' }), /^lastUpdated/],
    [file({ lastUpdated: '2026-12-23 21:01' }), /^lastUpdated/],
    [file({ lastUpdated: 1787500000 }), /^lastUpdated/],
    [file({ KOSDAQ: { safe: [] } }), /^KOSDAQ\.aggressive must be an array/],
    [file({ KOSPI: { safe: Array(6).fill(pick()), aggressive: [] } }), /^KOSPI\.safe must have at most 5 picks, got 6/],
    [file({}, { ticker: '005930' }), /^KOSPI\.safe\[0\]\.ticker must be a Korean ticker/],
    [file({}, { ticker: 'AAPL' }), /ticker must be/],
    [file({}, { ticker: '005930.kq' }), /ticker must be/],
    [file({}, { name: ' ' }), /name must be a non-empty string/],
    [file({}, { score: '91' }), /score must be a number or null, got "91"/],
    [file({}, { currentPrice: 0 }), /currentPrice must be a number above 0 or null/],
    [file(without('score')), /score must be a number or null, got undefined/],
    [file(without('currentPrice')), /currentPrice must be/],
  ];
  for (const [data, expected] of broken) {
    const found = readerContractViolations(data);
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.match(found[0], expected);
  }
  const noKosdaq = file();
  delete noKosdaq.KOSDAQ;
  assert.match(readerContractViolations(noKosdaq)[0], /^KOSDAQ must be an object/);
});

// Fields that a pick carries since 매력점수 v2 (top level "scoreVersion": 2). An older file has none of them.
const FACTOR_KEYS = ['trend', 'value', 'stability', 'attention'];
const FIGURE_KEYS = ['ret60', 'fromHigh', 'vol60', 'marketCap', 'per', 'forwardPer', 'pbr', 'dividendYield', 'targetUpside', 'sectorRet20'];
const FLAGS = ['hot', 'new'];

// Violations of the v2 fields, or [] for a file without scoreVersion.
// factors and figures are objects, or null for a market that could not be measured in this run.
function scoreV2Violations(rec) {
  if (!Object.hasOwn(rec, 'scoreVersion')) return [];
  const v = [];
  if (rec.scoreVersion !== 2) v.push(`scoreVersion must be the number 2, got ${JSON.stringify(rec.scoreVersion)}`);
  for (const market of Object.keys(rec).filter(key => isPlainObject(rec[key]))) {
    for (const bucket of ['safe', 'aggressive']) {
      (Array.isArray(rec[market][bucket]) ? rec[market][bucket] : []).forEach((item, i) => {
        const where = `${market}.${bucket}[${i}]`;
        const { factors, figures, flags } = item ?? {};
        if (factors !== null && !isPlainObject(factors)) v.push(`${where}.factors must be an object or null, got ${JSON.stringify(factors)}`);
        if (isPlainObject(factors)) {
          for (const key of FACTOR_KEYS) {
            const value = factors[key];
            if (value !== null && !(Number.isInteger(value) && value >= 0 && value <= 100)) {
              v.push(`${where}.factors.${key} must be a whole number from 0 to 100 or null, got ${JSON.stringify(value)}`);
            }
          }
        }
        if (figures !== null && !isPlainObject(figures)) v.push(`${where}.figures must be an object or null, got ${JSON.stringify(figures)}`);
        if (isPlainObject(figures)) {
          for (const key of FIGURE_KEYS) {
            if (figures[key] !== null && !Number.isFinite(figures[key])) {
              v.push(`${where}.figures.${key} must be a finite number or null, got ${JSON.stringify(figures[key])}`);
            }
          }
        }
        if (!Array.isArray(flags) || flags.some(flag => !FLAGS.includes(flag))) {
          v.push(`${where}.flags must be an array of ${FLAGS.join(' and ')}, got ${JSON.stringify(flags)}`);
        }
      });
    }
  }
  return v;
}

test('recommendations.json: with scoreVersion 2, every pick has factors, figures and flags of the types the page reads', () => {
  assertNoViolations('recommendations.json', scoreV2Violations(readJson('recommendations.json')));

  // The committed file can be one from before v2, so the check itself is tested on fixtures too.
  const figures = Object.fromEntries(FIGURE_KEYS.map(key => [key, 1.5]));
  const pick = (fields = {}) => ({
    name: 'A', ticker: 'A', factors: { trend: 73, value: null, stability: 78, attention: 0 }, figures: { ...figures, per: null }, flags: [], ...fields,
  });
  const file = (...items) => ({ scoreVersion: 2, KOSPI: { safe: items, aggressive: [pick({ flags: ['hot', 'new'] })] } });
  assert.deepEqual(scoreV2Violations(file(pick(), pick({ factors: null, figures: null, flags: [] }))), []);
  assert.deepEqual(scoreV2Violations({ KOSPI: { safe: [{ name: 'A', ticker: 'A' }], aggressive: [] } }), []);
  const cases = [
    [{ factors: undefined }, /factors must be an object or null/],
    [{ factors: { trend: 73.5, value: 1, stability: 1, attention: 1 } }, /factors\.trend must be a whole number/],
    [{ factors: { trend: 1, value: 101, stability: 1, attention: 1 } }, /factors\.value must be a whole number/],
    [{ factors: { trend: 1, value: 1, stability: 1 } }, /factors\.attention must be a whole number/],
    [{ figures: { ...figures, fromHigh: '-3.1' } }, /figures\.fromHigh must be a finite number or null/],
    [{ figures: [] }, /figures must be an object or null/],
    [{ flags: ['HOT'] }, /flags must be an array/],
    [{ flags: null }, /flags must be an array/],
  ];
  for (const [fields, expected] of cases) {
    const found = scoreV2Violations(file(pick(fields)));
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.match(found[0], expected);
  }
  assert.match(scoreV2Violations({ ...file(pick()), scoreVersion: '2' })[0], /scoreVersion must be the number 2/);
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

const isDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
const isCount = value => Number.isInteger(value) && value >= 0;
// Same fields as the build contract in src/build.js.
const TREND_MARKET_FIELDS = {
  session: [isDay, 'a YYYY-MM-DD date'],
  members: [isCount, 'a whole number'],
  measured: [isCount, 'a whole number'],
  up20: [isCount, 'a whole number'],
  medianRet20: [isNumberOrNull, 'a number or null'],
  sectors: [Array.isArray, 'an array'],
  leaders: [Array.isArray, 'an array'],
};

// fetchStockInfo.js writes this file with recommendations.json. A checkout from before the first run that
// writes it does not have it, and the page then hides 업종 흐름.
const TRENDS_FILE = 'data/market-trends.json';
const trendsSkip = fs.existsSync(path.join(ROOT, TRENDS_FILE)) ? false : `${TRENDS_FILE} is not written yet`;

test('data/market-trends.json: lastUpdated parses, and each market has its session, counts and sectors, best 20-day change first', { skip: trendsSkip }, () => {
  const trends = readJson(TRENDS_FILE);
  const v = [];
  if (!isParsableDate(trends.lastUpdated)) v.push(`lastUpdated must parse as a date, got ${JSON.stringify(trends.lastUpdated)}`);
  // It is empty when no market could be measured and no earlier entry exists. The page then hides 업종 흐름.
  if (!isPlainObject(trends.markets)) v.push('markets must be an object');
  const markets = isPlainObject(trends.markets) ? Object.entries(trends.markets) : [];
  for (const [market, entry] of markets) {
    if (!MARKET_INDEX_KEYS.includes(market)) v.push(`${market} is not a market of the page`);
    if (!isPlainObject(entry)) {
      v.push(`${market} must be an object`);
      continue;
    }
    for (const [field, [check, expected]] of Object.entries(TREND_MARKET_FIELDS)) {
      if (!check(entry[field])) v.push(`${market}.${field} must be ${expected}, got ${JSON.stringify(entry[field])}`);
    }
    if (entry.stale !== undefined && typeof entry.stale !== 'boolean') v.push(`${market}.stale must be true or false when present`);
    const sectors = Array.isArray(entry.sectors) ? entry.sectors : [];
    sectors.forEach((sector, i) => {
      const where = `${market}.sectors[${i}]`;
      if (typeof sector?.name !== 'string' || !sector.name.trim()) v.push(`${where}.name must be a non-empty string`);
      if (!isCount(sector?.members) || sector.members < 3) v.push(`${where}.members must be a whole number of at least 3, got ${JSON.stringify(sector?.members)}`);
      for (const field of ['ret20', 'ret60']) {
        if (!isNumberOrNull(sector?.[field])) v.push(`${where}.${field} must be a number or null, got ${JSON.stringify(sector?.[field])}`);
      }
      if (i > 0 && sectors[i - 1]?.ret20 < sector?.ret20) v.push(`${where} is out of order: ${sectors[i - 1].ret20} before ${sector.ret20}`);
    });
    (Array.isArray(entry.leaders) ? entry.leaders : []).forEach((leader, i) => {
      for (const field of ['name', 'ticker']) {
        if (typeof leader?.[field] !== 'string' || !leader[field].trim()) v.push(`${market}.leaders[${i}].${field} must be a non-empty string`);
      }
    });
  }
  assertNoViolations(TRENDS_FILE, v);
});
