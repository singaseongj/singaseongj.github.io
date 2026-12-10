// Honesty checks for src/sources/yahoo.js and src/classify.js. With no fetched data these functions must
// report "no data" (null or an empty array), never an invented number. Importing them must run nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const YAHOO_FILE = path.join(ROOT, 'src', 'sources', 'yahoo.js');
const yahoo = await import(pathToFileURL(YAHOO_FILE).href);
const classifyMod = await import(pathToFileURL(path.join(ROOT, 'src', 'classify.js')).href);

test('yahooChartCloses returns an empty array (no data) for any symbol', async () => {
  for (const symbol of ['MSFT', 'AAPL', '005930.KS', 'NO_SUCH_SYMBOL']) {
    assert.deepEqual(await yahoo.yahooChartCloses(symbol), []);
  }
  assert.deepEqual(await yahoo.yahooChartCloses('MSFT', '1y', '1wk'), []);
});

test('yahooQuoteSummary has null marketCap and beta for MSFT, AAPL and an unknown symbol', async () => {
  for (const symbol of ['MSFT', 'AAPL', 'NO_SUCH_SYMBOL']) {
    const snap = await yahoo.yahooQuoteSummary(symbol);
    assert.equal(snap.marketCap, null, `marketCap for ${symbol}`);
    assert.equal(snap.beta, null, `beta for ${symbol}`);
    assert.equal(snap.displayName, symbol);
  }
});

test('the yahoo source module contains no numeric marketCap literal', () => {
  const src = readFileSync(YAHOO_FILE, 'utf8');
  assert.doesNotMatch(src, /marketCap\s*:\s*[-+]?\.?\d/);
});

test('annualizedVol of no closes is null, not a volatility', () => {
  assert.equal(classifyMod.annualizedVol([]), null);
  assert.equal(classifyMod.annualizedVol(undefined), null);
});

test('classify with neither vol nor marketCap returns null, not a label', () => {
  assert.equal(classifyMod.classify({ vol: null, marketCap: null }), null);
  assert.equal(classifyMod.classify({}), null);
});

test('a null marketCap is never read as zero: with vol known it stays safe, while a real zero cap is aggressive', () => {
  assert.equal(classifyMod.classify({ vol: 0.1, marketCap: null }), 'safe');
  assert.equal(classifyMod.classify({ vol: 0.1, marketCap: 0 }), 'aggressive');
});

test('classify keeps its labels for callers that have real data', () => {
  assert.equal(classifyMod.classify({ vol: 0.5, marketCap: null }), 'aggressive');
  assert.equal(classifyMod.classify({ vol: 0.1, marketCap: 1e9 }), 'aggressive');
  assert.equal(classifyMod.classify({ vol: 0.1, marketCap: 5e10 }), 'safe');
  assert.equal(classifyMod.classify({ vol: null, marketCap: 1e9 }), 'aggressive');
});

test('ensureMetrics on the no-data sources gives null vol, marketCap and beta, not a numeric score', async () => {
  assert.deepEqual(await classifyMod.ensureMetrics('MSFT'), {
    vol: null,
    marketCap: null,
    beta: null,
    name: 'MSFT'
  });
});
