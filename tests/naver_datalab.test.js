// Offline tests for src/trends/naverDatalab.js: a DataLab request that times out
// leaves the other requests' results intact, and only real responses are cached.
// The module keeps its cache under cache/naver of the working directory, so the
// tests run in a temporary directory, and fetch is replaced.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(os.tmpdir(), 'naver-datalab-'));
process.chdir(dir);
process.env.NAVER_CLIENT_ID = 'dummy';
process.env.NAVER_CLIENT_SECRET = 'dummy';
const { fetchNaverTrends, carryOverTrends } = await import('../src/trends/naverDatalab.js');

test.after(() => rm(dir, { recursive: true, force: true }));

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

// 30 daily points with a jump at the end, for one DataLab group.
function groupResult(groupName) {
  const data = Array.from({ length: 30 }, (_, i) => ({ period: `2026-11-${String(i + 1).padStart(2, '0')}`, ratio: i < 25 ? 10 : 60 }));
  return { title: groupName, keywords: [groupName], data };
}

function basket(symbol) {
  return { groupName: symbol, keywords: [symbol], weight: 1, symbol };
}

const cacheFiles = async () => (await readdir(path.join(dir, 'cache', 'naver'))).filter(name => name.endsWith('.json'));

test('a timed-out request gives no trends for its five groups, and the other requests still count', async () => {
  const baskets = ['A1', 'A2', 'A3', 'A4', 'A5', 'B1', 'B2'].map(basket);
  const requested = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const groups = body.keywordGroups.map(g => g.groupName);
    requested.push(groups);
    if (groups.includes('A1')) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    return { ok: true, status: 200, json: async () => ({ results: groups.map(groupResult) }) };
  };

  const before = await cacheFiles();
  const result = await fetchNaverTrends({ baskets, startDate: '2026-11-01', endDate: '2026-11-30', cacheTtlMs: 60_000 });
  assert.equal(requested.length, 2);
  assert.deepEqual(Object.keys(result.perSymbol).sort(), ['B1', 'B2']);
  assert.ok(result.perSymbol.B1.naverPopularity > 0);
  // Only the request that DataLab answered is cached.
  assert.equal((await cacheFiles()).length, before.length + 1);
});

test('the answered request is read from the cache next time, and the timed-out one is asked again', async () => {
  const baskets = ['A1', 'A2', 'A3', 'A4', 'A5', 'B1', 'B2'].map(basket);
  const requested = [];
  globalThis.fetch = async (url, init) => {
    const groups = JSON.parse(init.body).keywordGroups.map(g => g.groupName);
    requested.push(groups);
    return { ok: true, status: 200, json: async () => ({ results: groups.map(groupResult) }) };
  };
  const result = await fetchNaverTrends({ baskets, startDate: '2026-11-01', endDate: '2026-11-30', cacheTtlMs: 60_000 });
  assert.deepEqual(requested, [['A1', 'A2', 'A3', 'A4', 'A5']]);
  assert.deepEqual(Object.keys(result.perSymbol).sort(), ['A1', 'A2', 'A3', 'A4', 'A5', 'B1', 'B2']);
});

test('a request that fails in another way, or answers with an error, also costs only its own groups', async () => {
  const baskets = ['C1', 'C2', 'C3', 'C4', 'C5', 'D1', 'E1'].map(basket);
  globalThis.fetch = async (url, init) => {
    const groups = JSON.parse(init.body).keywordGroups.map(g => g.groupName);
    if (groups.includes('C1')) throw new Error('getaddrinfo ENOTFOUND openapi.naver.com');
    if (groups.includes('D1')) return { ok: false, status: 400, text: async () => '{"errorMessage":"bad request"}' };
    return { ok: true, status: 200, json: async () => ({ results: groups.map(groupResult) }) };
  };
  const result = await fetchNaverTrends({ baskets, startDate: '2026-11-01', endDate: '2026-11-30', cacheTtlMs: 60_000 });
  // Both requests failed: C1 to C5 share the first, D1 and E1 the second.
  assert.deepEqual(Object.keys(result.perSymbol), []);
  globalThis.fetch = async (url, init) => {
    const groups = JSON.parse(init.body).keywordGroups.map(g => g.groupName);
    if (groups.includes('C1')) throw new Error('getaddrinfo ENOTFOUND openapi.naver.com');
    return { ok: true, status: 200, json: async () => ({ results: groups.map(groupResult) }) };
  };
  const partial = await fetchNaverTrends({ baskets, startDate: '2026-11-01', endDate: '2026-11-30', cacheTtlMs: 60_000 });
  assert.deepEqual(Object.keys(partial.perSymbol).sort(), ['D1', 'E1']);
});

test('after five failed requests in a row the rest of the run asks no more', async () => {
  const baskets = Array.from({ length: 40 }, (_, i) => basket(`F${i}`));
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    return { ok: false, status: 401, text: async () => '{"errorMessage":"Authentication failed"}' };
  };
  const result = await fetchNaverTrends({ baskets, startDate: '2026-11-01', endDate: '2026-11-30', cacheTtlMs: 60_000 });
  assert.equal(asked, 5);
  assert.deepEqual(result.perSymbol, {});
});

test('carryOverTrends keeps a failed company\'s previous trends for one run, marked stale', () => {
  const fresh = { A: { naverPopularity: 0.4 } };
  const previous = { A: { naverPopularity: 0.1 }, B: { naverPopularity: 0.7 }, C: { naverPopularity: 0.2, stale: true }, Z: { naverPopularity: 0.9 } };
  assert.deepEqual(carryOverTrends(fresh, previous, ['A', 'B', 'C', 'D']), {
    A: { naverPopularity: 0.4 },
    B: { naverPopularity: 0.7, stale: true },
  });
  assert.deepEqual(carryOverTrends({}, undefined, ['A']), {});
});
