// Offline tests for fetchFxRates.js: per-currency provider fallback, the CNY history backfill, and which
// snapshot items are written to history.
// No network: fetch is replaced on globalThis for the tests that need it, and every file is written
// under a temp directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  backfillCnyHistory,
  collectProviderItems,
  fetchFrankfurterKrwSeries,
  historyItemsToRecord,
  itemsFromRates,
  missingCnyDayPoints,
  readYearHistory,
} from '../fetchFxRates.js';

const execFileP = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FX_SCRIPT = path.join(REPO_ROOT, 'fetchFxRates.js');

// A provider with a real name, so the log line (provider.name) reads as it does in production.
function namedProvider(name, rates) {
  const provider = async () => itemsFromRates(rates);
  Object.defineProperty(provider, 'name', { value: name });
  return provider;
}

function failingProvider(name, message) {
  const provider = async () => { throw new Error(message); };
  Object.defineProperty(provider, 'name', { value: name });
  return provider;
}

function byLabel(items) {
  return Object.fromEntries(items.map(item => [item.label, item]));
}

// Replaces globalThis.fetch for one test. The returned function restores the original.
function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => handler(String(input));
  return () => { globalThis.fetch = original; };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const NAVER_LIKE = {
  USD_KRW: 1378.36,
  JPY100_KRW: 920.5,
  EUR_KRW: 1490.2,
  CNY_KRW: null,
  GBP_KRW: 1720.1,
  HKD_KRW: 176.4,
};

const FRANKFURTER_LIKE = {
  USD_KRW: 1300,
  JPY100_KRW: 900,
  EUR_KRW: 1400,
  CNY_KRW: 201.5,
  GBP_KRW: 1600,
  HKD_KRW: 160,
};

test('a currency that is null after the first provider is filled from the next provider by label', async () => {
  const logs = [];
  const items = await collectProviderItems(
    [namedProvider('naverProvider', NAVER_LIKE), namedProvider('frankfurterProvider', FRANKFURTER_LIKE)],
    { log: msg => logs.push(msg), warn: msg => logs.push(msg) },
  );
  const values = byLabel(items);

  assert.equal(values['1 CNY'].krw, 201.5);
  assert.equal(values['1 USD'].krw, 1378.36);
  assert.equal(values['100 JPY'].krw, 920.5);
  assert.equal(values['1 EUR'].krw, 1490.2);
  assert.equal(values['1 GBP'].krw, 1720.1);
  assert.equal(values['1 HKD'].krw, 176.4);
  assert.deepEqual(logs, ['[FX] 1 CNY filled from frankfurterProvider']);
});

test('filling keeps every label, amount, from and to unchanged', async () => {
  const items = await collectProviderItems(
    [namedProvider('naverProvider', NAVER_LIKE), namedProvider('frankfurterProvider', FRANKFURTER_LIKE)],
    { log: () => {}, warn: () => {} },
  );
  const shape = list => list.map(({ label, amount, from, to }) => ({ label, amount, from, to }));
  assert.deepEqual(shape(items), shape(itemsFromRates({})));
});

test('a numeric value from an earlier provider is never replaced, and later providers stop once all currencies have values', async () => {
  const calls = [];
  const second = namedProvider('frankfurterProvider', { USD_KRW: 1, CNY_KRW: 201.5, JPY100_KRW: 2, EUR_KRW: 3, GBP_KRW: 4, HKD_KRW: 5 });
  const third = async () => { calls.push('third'); return itemsFromRates({ USD_KRW: 2, CNY_KRW: 3 }); };
  const items = await collectProviderItems(
    [namedProvider('naverProvider', NAVER_LIKE), second, third],
    { log: () => {}, warn: () => {} },
  );
  const values = byLabel(items);

  assert.equal(values['1 USD'].krw, 1378.36, 'USD from the first provider must stay');
  assert.equal(values['1 EUR'].krw, 1490.2, 'EUR from the first provider must stay');
  assert.equal(values['1 CNY'].krw, 201.5, 'only the null CNY is filled');
  assert.deepEqual(calls, [], 'no provider is called once every currency has a value');
});

test('when no provider has CNY, CNY stays null, a failing provider is only warned about, and nothing throws', async () => {
  const logs = [];
  const warns = [];
  const items = await collectProviderItems(
    [
      namedProvider('naverProvider', NAVER_LIKE),
      namedProvider('frankfurterProvider', { ...FRANKFURTER_LIKE, CNY_KRW: null }),
      failingProvider('exchangerateHostProvider', 'service unavailable'),
    ],
    { log: msg => logs.push(msg), warn: msg => warns.push(msg) },
  );
  const values = byLabel(items);

  assert.equal(values['1 CNY'].krw, null);
  assert.equal(values['1 USD'].krw, 1378.36);
  assert.deepEqual(logs, []);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /exchangerateHostProvider: service unavailable/);
});

test('when the first provider throws, the next provider supplies the item list', async () => {
  const logs = [];
  const items = await collectProviderItems(
    [failingProvider('naverProvider', 'Naver parse incomplete'), namedProvider('frankfurterProvider', FRANKFURTER_LIKE)],
    { log: msg => logs.push(msg), warn: () => {} },
  );
  const values = byLabel(items);

  assert.equal(values['1 USD'].krw, 1300);
  assert.equal(values['1 CNY'].krw, 201.5);
  assert.deepEqual(logs, []);
});

test('missingCnyDayPoints adds only days of the year that have no CNY point, in ascending order', () => {
  const series = [
    { t: '2026-01-02T03:32:02+09:00', v: 190 },
    { t: '2026-01-05T00:00:00+09:00', v: 191 },
  ];
  const rates = new Map([
    ['2026-01-07', 192.456],
    ['2026-01-02', 999], // already has a point
    ['2025-12-31', 188.8], // another year
    ['2026-01-06', 191.9],
  ]);
  assert.deepEqual(missingCnyDayPoints(series, rates, 2026), [
    { t: '2026-01-06T00:00:00+09:00', v: 191.9 },
    { t: '2026-01-07T00:00:00+09:00', v: 192.46 },
  ]);
});

test('fetchFrankfurterKrwSeries requests from=CNY&to=KRW and keeps only the requested year', async () => {
  const requested = [];
  const restore = stubFetch(async (url) => {
    requested.push(url);
    return jsonResponse({
      rates: {
        '2025-12-31': { KRW: 1 },
        '2026-01-02': { KRW: 190.12 },
        '2026-01-05': { KRW: 191.5 },
      },
    });
  });
  try {
    const map = await fetchFrankfurterKrwSeries('CNY', 2026);
    assert.equal(requested.length, 1);
    assert.match(requested[0], /^https:\/\/api\.frankfurter\.app\/2026-01-01\.\.\d{4}-\d{2}-\d{2}\?from=CNY&to=KRW$/);
    assert.deepEqual([...map.entries()], [['2026-01-02', 190.12], ['2026-01-05', 191.5]]);
  } finally {
    restore();
  }
});

test('CNY backfill adds only the missing days, keeps every existing point, and writes ascending order', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fx-backfill-'));
  try {
    const existingCny = [
      { t: '2026-01-02T03:32:02+09:00', v: 190 },
      { t: '2026-01-05T00:00:00+09:00', v: 191 },
      { t: '2026-01-07T00:00:00+09:00', v: 192 },
    ];
    const usd = [{ t: '2026-01-02T03:32:02+09:00', v: 1378.36 }];
    await writeFile(
      path.join(dir, 'fx_history2026.json'),
      JSON.stringify({ year: 2026, updatedAt: '2026-01-07T00:00:00+09:00', series: { USD: usd, CNY: existingCny } }, null, 2),
    );

    const rates = new Map([
      ['2025-12-31', 188.8], // other year: ignored
      ['2026-01-02', 190.5], // existing day: kept at 190
      ['2026-01-05', 191.5], // existing day: kept at 191
      ['2026-01-06', 191.9], // missing: added
      ['2026-01-07', 192.4], // existing day: kept at 192
      ['2026-01-08', 193.024], // missing: added, rounded to 2 decimals
    ]);
    const warns = [];
    const result = await backfillCnyHistory(2026, {
      dir,
      fetchSeries: async () => rates,
      warn: msg => warns.push(msg),
    });

    assert.deepEqual(result.added, [
      { t: '2026-01-06T00:00:00+09:00', v: 191.9 },
      { t: '2026-01-08T00:00:00+09:00', v: 193.02 },
    ]);
    const history = await readYearHistory(2026, dir);
    assert.deepEqual(history.series.CNY, [
      existingCny[0],
      existingCny[1],
      { t: '2026-01-06T00:00:00+09:00', v: 191.9 },
      existingCny[2],
      { t: '2026-01-08T00:00:00+09:00', v: 193.02 },
    ]);
    assert.deepEqual(history.series.USD, usd, 'other series are not changed');
    assert.deepEqual(warns, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed CNY backfill request leaves the history file byte-for-byte unchanged and logs a warning', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fx-backfill-fail-'));
  const file = path.join(dir, 'fx_history2026.json');
  const requested = [];
  const restore = stubFetch(async (url) => {
    requested.push(url);
    return new Response('service unavailable', { status: 503 });
  });
  try {
    await writeFile(file, JSON.stringify({
      year: 2026,
      updatedAt: null,
      series: { CNY: [{ t: '2026-01-02T00:00:00+09:00', v: 190 }] },
    }, null, 2));
    const before = await readFile(file, 'utf8');

    const warns = [];
    const result = await backfillCnyHistory(2026, { dir, warn: msg => warns.push(msg) });

    assert.deepEqual(result.added, []);
    assert.ok(requested.length > 0);
    assert.ok(requested.every(url => url.includes('from=CNY&to=KRW')));
    assert.equal(warns.length, 1);
    assert.match(warns[0], /CNY history backfill skipped/);
    assert.equal(await readFile(file, 'utf8'), before);
  } finally {
    restore();
    await rm(dir, { recursive: true, force: true });
  }
});

test('historyItemsToRecord keeps only the fresh items, and skips a fresh item whose krw is null', () => {
  const freshUsd = { label: '1 USD', amount: 1, from: 'USD', to: 'KRW', krw: 1378.36 };
  const freshCny = { label: '1 CNY', amount: 1, from: 'CNY', to: 'KRW', krw: null };
  const carriedEur = { label: '1 EUR', amount: 1, from: 'EUR', to: 'KRW', krw: 1490.2 };
  const kept = historyItemsToRecord([freshUsd, freshCny, carriedEur], new Set([freshUsd, freshCny]));
  assert.equal(kept.length, 1);
  assert.equal(kept[0], freshUsd);
});

test('an item carried from the previous snapshot is not recorded, even when its krw is finite', () => {
  const freshGold = { label: 'Gold (1 g)', amount: 1, from: 'GOLD', to: 'KRW', krw: 150000 };
  const carriedUsd = { label: '1 USD', amount: 1, from: 'USD', to: 'KRW', krw: 1300 };
  const kept = historyItemsToRecord([carriedUsd, freshGold], new Set([freshGold]));
  assert.equal(kept.length, 1);
  assert.equal(kept[0], freshGold);
  assert.deepEqual(historyItemsToRecord([carriedUsd], new Set()), []);
});

test('without a fresh set, historyItemsToRecord keeps every item with a finite krw, as before', () => {
  const withValue = { krw: 1 };
  const zero = { krw: 0 };
  const missing = { krw: null };
  const text = { krw: '5' };
  const infinite = { krw: Infinity };
  assert.deepEqual(historyItemsToRecord([withValue, missing, zero, null, text, infinite]), [withValue, zero]);
  assert.deepEqual(historyItemsToRecord([withValue, missing], undefined), [withValue]);
  assert.deepEqual(historyItemsToRecord([withValue, missing], null), [withValue]);
  assert.deepEqual(historyItemsToRecord([withValue, missing], ['not a set']), [withValue]);
  assert.deepEqual(historyItemsToRecord(undefined), []);
});

test('importing fetchFxRates.js runs nothing: no output, no files written, clean exit', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fx-import-'));
  try {
    const script = `await import(${JSON.stringify(pathToFileURL(FX_SCRIPT).href)}); console.log('imported');`;
    const { stdout, stderr } = await execFileP(
      process.execPath,
      ['--input-type=module', '-e', script],
      { cwd, timeout: 20000 },
    );
    assert.equal(stdout.trim(), 'imported');
    assert.equal(stderr.trim(), '');
    await assert.rejects(stat(path.join(cwd, 'stocks')), { code: 'ENOENT' });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
