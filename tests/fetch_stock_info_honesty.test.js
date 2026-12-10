// Honesty checks for fetchStockInfo.js. Importing it must run nothing and write nothing, and a value
// with no source must come out as null, never as an invented number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_URL = pathToFileURL(path.join(ROOT, 'fetchStockInfo.js')).href;
const GUARDED_FILES = [
  path.join(ROOT, 'recommendations.json'),
  path.join(ROOT, 'ticker-cache.json'),
];

function fingerprint(file) {
  if (!existsSync(file)) return 'missing';
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const mod = await import(MODULE_URL);

test('importing fetchStockInfo.js in a fresh process runs nothing and writes no file', () => {
  const before = GUARDED_FILES.map(fingerprint);
  // A child process that exits only after all of its async work has finished, so any producer run
  // started by the import would have written by now.
  const probe = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(MODULE_URL)});`],
    { cwd: ROOT, encoding: 'utf8', timeout: 120_000 }
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(GUARDED_FILES.map(fingerprint), before);
});

test('attractiveness score is null when metrics are missing, and the same on every call', () => {
  const score = metrics => mod.recalculateAttractivenessScoreByRegion('KOSPI', '005930', metrics, 'KOSPI:safe:삼성전자');
  for (const metrics of [null, undefined, {}]) {
    assert.equal(score(metrics), null);
    assert.equal(score(metrics), null);
  }
  assert.equal(mod.recalculateAttractivenessScoreByRegion('NASDAQ 100', 'AAPL', null, 'x'), null);
});

test('attractiveness score from real metrics is deterministic and stays in range', () => {
  const metrics = { ret5: 3, ret20: 4, vol20: 0.02, turnover: 0.8, adv20: 5e8, naverPopularity: 0.5 };
  const first = mod.recalculateAttractivenessScoreByRegion('KOSPI', '005930', metrics, 'seed-1');
  const second = mod.recalculateAttractivenessScoreByRegion('KOSPI', '005930', metrics, 'seed-1');
  assert.equal(first, second);
  assert.ok(first >= 80 && first <= 100, `expected 80-100, got ${first}`);
});

test('selection score is null for an entry with no metrics', () => {
  assert.equal(mod.metricScoreForSelection('NASDAQ 100', 'No Such Company Zzz', 'safe'), null);
  assert.equal(mod.metricScoreForSelection('NO_SUCH_MARKET', 'Apple', 'aggressive'), null);
});

test('market-cap lookup returns null when no real cap exists, for example Apple with no metrics', () => {
  assert.equal(mod.marketCapForName('NO_SUCH_MARKET', 'Apple'), null);
  assert.equal(mod.marketCapForName('NASDAQ 100', 'No Such Company Zzz'), null);
});

test('market cap is used only when a real marketCap is recorded', () => {
  assert.equal(mod.realMarketCap({ marketCap: 2.5e12 }), 2.5e12);
  assert.equal(mod.realMarketCap({ marketCap: 0 }), null);
  assert.equal(mod.realMarketCap({}), null);
  assert.equal(mod.realMarketCap(null), null);
});

test('a quote with only previousClose leaves currentPrice null and keeps previousClose', () => {
  const now = new Date('2026-12-09T20:00:00.000Z');
  const info = mod.priceInfoFromQuote(
    { symbol: 'AAPL', regularMarketPrice: 0, regularMarketPreviousClose: 190.5 },
    now
  );
  assert.equal(info.currentPrice, null);
  assert.equal(info.previousClose, 190.5);
  assert.deepEqual(mod.currentPriceFields(info), { currentPrice: null, priceAsOf: null });
});

test('a live quote sets currentPrice with the time it was read', () => {
  const now = new Date('2026-12-09T20:00:00.000Z');
  const info = mod.priceInfoFromQuote(
    { symbol: 'AAPL', regularMarketPrice: 191, regularMarketPreviousClose: 190.5 },
    now
  );
  assert.deepEqual(mod.currentPriceFields(info), { currentPrice: 191, priceAsOf: now.toISOString() });
  assert.equal(info.previousClose, 190.5);
});
