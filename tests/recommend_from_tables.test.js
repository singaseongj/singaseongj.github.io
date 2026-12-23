// Tests for the lists that fetchStockInfo.js makes from the market tables: the fields of a pick, the
// picks of the previous file, a market that could not be measured, and data/market-trends.json.
// No network: the tables are built here and every lookup is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recommendFromTables, recommendationItem, trendsFile } from '../fetchStockInfo.js';
import { validateRecommendations } from '../tools/validate-recs.js';

// A table row as src/data/marketTable.js builds it. The made-up tickers are in no index list, so
// their names and company keys come from the rows themselves.
function row(ticker, i, fields = {}) {
  return {
    ticker, name: `회사 ${ticker}`, sector: `업종 ${i % 7}`, close: 1000 + i, day: '2026-12-23', sessions: 270, unknownReason: null, figuresAt: null,
    ret5: i % 5, ret20: (i * 7) % 24 - 6, ret60: (i * 11) % 50 - 20, fromHigh: -((i * 13) % 50), vol60: 20 + (i * 17) % 60, surge: 1 + (i % 6) / 5, flow: null,
    marketCap: (100 - i) * 1e10 + 0.0, earningsYield: 0.05 + (i % 9) / 100, per: 12.5, forwardPer: null, pbr: 1.2, dividendYield: null, targetUpside: 12.3456,
    naverPopularity: null, googleNewsCount: null, ...fields,
  };
}
const korean = (count, suffix = 'KS', from = 900000) => Array.from({ length: count }, (_, i) => row(`${from + i}.${suffix}`, i));
const tickers = list => list.map(item => item.ticker);
const quiet = { log: () => {}, warn: () => {} };

test('every pick carries its score, its parts, its figures and its returns from the same row', async () => {
  const rows = korean(80);
  const { data, trends } = await recommendFromTables({ KOSPI: rows }, null, { ...quiet, searchUrlOf: async name => `https://search/${encodeURIComponent(name)}` });
  assert.deepEqual([data.KOSPI.safe.length, data.KOSPI.aggressive.length], [5, 5]);
  assert.equal(new Set([...tickers(data.KOSPI.safe), ...tickers(data.KOSPI.aggressive)]).size, 10);
  const byTicker = new Map(rows.map(entry => [entry.ticker, entry]));
  for (const item of [...data.KOSPI.safe, ...data.KOSPI.aggressive]) {
    const source = byTicker.get(item.ticker);
    assert.deepEqual([item.name, item.sector, item.ret5, item.ret20], [source.name, source.sector, source.ret5, source.ret20]);
    assert.deepEqual([item.figures.ret60, item.figures.fromHigh, item.figures.vol60, item.figures.marketCap, item.figures.per], [source.ret60, source.fromHigh, source.vol60, source.marketCap, 12.5]);
    assert.equal(item.figures.targetUpside, 12.35);
    assert.equal(item.figures.dividendYield, null, 'not given is not zero');
    assert.equal(item.searchUrl, `https://search/${encodeURIComponent(source.name)}`);
    assert.deepEqual(Object.keys(item.factors), ['trend', 'value', 'stability', 'attention']);
    assert.ok(item.score >= 80 && item.score <= 100);
    assert.deepEqual(Object.keys(item.reasons), ['reputationScore', 'topKeywords', 'signals']);
  }
  for (const item of data.KOSPI.safe) assert.ok(item.ret20 <= 30 && byTicker.get(item.ticker).marketCap >= rows[39].marketCap);
  const file = { KOSPI: data.KOSPI, scoreVersion: 2, lastUpdated: '2026-12-23T20:30:00+09:00' };
  assert.deepEqual(validateRecommendations(file), { errors: [], warnings: [], summary: '1 market(s), 10 item(s), lastUpdated 2026-12-23T20:30:00+09:00' });
  assert.equal(trends.KOSPI.measured, 80);
  assert.equal(trends.KOSPI.leaders.length, 20);
});

test('recommendationItem rounds, and keeps what is unknown as null', () => {
  const item = recommendationItem({
    ...row('X', 1, { ret5: -1.23456, ret20: 3.005, ret60: null, fromHigh: -7.777, vol60: 40.2345, marketCap: 2.1e13, per: null, forwardPer: 8.1, pbr: 0.9, targetUpside: null }),
    score: 91, trend: 0.734, value: null, stability: 0.785, attention: 0.444, sectorRet20: 8.8449, flags: ['new'],
  });
  assert.deepEqual(item.factors, { trend: 73, value: null, stability: 79, attention: 44 });
  assert.deepEqual(item.figures, { ret60: null, fromHigh: -7.78, vol60: 40.23, marketCap: 2.1e13, per: null, forwardPer: 8.1, pbr: 0.9, dividendYield: null, targetUpside: null, sectorRet20: 8.84 });
  assert.deepEqual([item.ret5, item.ret20, item.flags, item.searchUrl], [-1.23, 3.01, ['new'], null]);
  assert.equal(recommendationItem({ ...row('X', 1, { ret5: -100 }), trend: null, value: null, stability: null, attention: null, score: null, flags: [] }).ret5, null, 'a loss of 100 % is a missing close');
});

test('picks of the previous file are kept only when it has the same score version', async () => {
  // Eighty members in rank order: each is better than the next in everything.
  const rows = Array.from({ length: 80 }, (_, i) => row(`${900000 + i}.KS`, i, {
    sector: `업종 ${i}`, ret20: 20 - i / 10, ret60: 40 - i, fromHigh: -i / 2, vol60: 20 + i, surge: 3 - i / 100, earningsYield: 0.2 - i / 1000,
  }));
  const at = places => places.map(i => rows[i].ticker);
  const picks = async file => new Set(tickers((await recommendFromTables({ KOSPI: rows }, file, quiet)).data.KOSPI.safe));
  // The candidates in places 9 and 12 are among the best 12, the one in place 13 is not.
  const previous = { KOSPI: { safe: at([8, 11, 12]).map(ticker => ({ name: ticker, ticker })), aggressive: [] } };
  assert.deepEqual(await picks(null), new Set(at([0, 1, 2, 3, 4])));
  assert.deepEqual(await picks({ ...previous, scoreVersion: 2 }), new Set(at([8, 11, 0, 1, 2])));
  for (const scoreVersion of [undefined, 1, 3, '2']) {
    assert.deepEqual(await picks({ ...previous, scoreVersion }), new Set(at([0, 1, 2, 3, 4])), `scoreVersion ${scoreVersion}`);
  }
});

const PREVIOUS = {
  scoreVersion: 2,
  lastUpdated: '2026-12-22T20:30:00+09:00',
  KOSDAQ: {
    safe: [
      { name: '회사 하나', ticker: '900001.KQ', sector: '제약', searchUrl: 'https://search/1', score: 93, ret5: 1, ret20: 2, factors: { trend: 1, value: 2, stability: 3, attention: 4 }, figures: { per: 9 }, flags: ['hot'] },
      { name: '회사 둘', ticker: '900070.KQ', sector: null, score: 92, ret5: 7, ret20: 8 },
      { name: '이름만' }, null,
    ],
    aggressive: [{ name: '회사 셋', ticker: '900080.KQ', score: 90, ret5: 3, ret20: 4 }],
  },
};

test('a market with bars for fewer than 60 % of its members keeps its picks, without any stored figure', async () => {
  const rows = korean(100, 'KQ').map((entry, i) => (i < 59 ? entry : { ...entry, ret5: null, ret20: null, ret60: null, vol60: null, close: null }));
  const warnings = [];
  const asked = [];
  const { data, trends } = await recommendFromTables({ KOSPI: korean(80), KOSDAQ: rows }, PREVIOUS, {
    log: () => {}, warn: line => warnings.push(line),
    returnsOf: async ticker => { asked.push(ticker); return ticker === '900070.KQ' ? { ret5: 1.111, ret20: -2.222 } : { ret5: null, ret20: null }; },
  });
  assert.deepEqual(warnings, ['[TABLE] KOSDAQ: only 59 of 100 members have current bars; the previous picks are kept without a score']);
  const reasons = data.KOSDAQ.safe[0].reasons;
  const kept = { score: null, factors: null, figures: null, flags: [] };
  assert.deepEqual(data.KOSDAQ, {
    safe: [
      // Measured in this table, so its returns are this run's. The stored ones are gone.
      { name: '회사 하나', ticker: '900001.KQ', sector: '제약', searchUrl: 'https://search/1', ...kept, ret5: rows[1].ret5, ret20: rows[1].ret20, reasons },
      { name: '회사 둘', ticker: '900070.KQ', sector: null, searchUrl: null, ...kept, ret5: 1.11, ret20: -2.22, reasons: data.KOSDAQ.safe[1].reasons },
    ],
    aggressive: [{ name: '회사 셋', ticker: '900080.KQ', sector: null, searchUrl: null, ...kept, ret5: null, ret20: null, reasons: data.KOSDAQ.aggressive[0].reasons }],
  });
  // Bars are asked for only where the table has none.
  assert.deepEqual(asked, ['900070.KQ', '900080.KQ']);
  assert.equal(data.KOSPI.safe.length, 5, 'the other market is not affected');
  assert.deepEqual(Object.keys(trends), ['KOSPI']);
  const file = { ...data, scoreVersion: 2, lastUpdated: '2026-12-23T20:30:00+09:00' };
  assert.deepEqual(validateRecommendations(file).errors, []);
});

test('60 % is enough to rank a market, and so is a market cap for 60 %', async () => {
  const measured = korean(100, 'KQ').map((entry, i) => (i < 60 ? entry : { ...entry, ret20: null, ret60: null, vol60: null }));
  const { data } = await recommendFromTables({ KOSDAQ: measured }, PREVIOUS, quiet);
  assert.ok(data.KOSDAQ.safe.every(item => item.score !== null));
  const noSizes = korean(100, 'KQ').map((entry, i) => (i < 59 ? entry : { ...entry, marketCap: null }));
  const warnings = [];
  const kept = await recommendFromTables({ KOSDAQ: noSizes }, PREVIOUS, { log: () => {}, warn: line => warnings.push(line), returnsOf: async () => ({ ret5: null, ret20: null }) });
  assert.match(warnings[0], /only 59 of 100 members have a market cap/);
  assert.deepEqual(tickers(kept.data.KOSDAQ.safe), ['900001.KQ', '900070.KQ']);
});

test('an unmeasured market without previous picks takes them from its pool, without a score', async () => {
  const pools = { KOSDAQ: { safe: [{ name: '풀 하나', ticker: '900001.KQ' }, { name: '풀 둘', ticker: '900002.KQ' }], aggressive: [{ name: '풀 셋', ticker: '900003.KQ' }] } };
  const { data } = await recommendFromTables({ KOSDAQ: [] }, null, { ...quiet, returnsOf: async () => ({ ret5: 1, ret20: 2 }), loadPoolsFor: async () => pools });
  assert.deepEqual(tickers(data.KOSDAQ.safe).sort(), ['900001.KQ', '900002.KQ']);
  assert.deepEqual(tickers(data.KOSDAQ.aggressive), ['900003.KQ']);
  for (const item of [...data.KOSDAQ.safe, ...data.KOSDAQ.aggressive]) assert.deepEqual([item.score, item.factors, item.figures, item.ret20], [null, null, null, 2]);
  const nothing = await recommendFromTables({ KOSDAQ: [] }, null, { ...quiet, loadPoolsFor: async () => null });
  assert.deepEqual(nothing.data.KOSDAQ, { safe: [], aggressive: [] });
});

test('search links are made one after the other, because each one is stored', async () => {
  let running = 0;
  let most = 0;
  await recommendFromTables({ KOSPI: korean(80) }, null, {
    ...quiet,
    searchUrlOf: async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise(resolve => setImmediate(resolve));
      running -= 1;
      return null;
    },
  });
  assert.equal(most, 1);
});

test('the trends file keeps the last entry of a market that was not measured, marked stale', () => {
  const previous = { lastUpdated: 'x', markets: { KOSPI: { session: '2026-12-21', measured: 199 }, KOSDAQ: { session: '2026-12-22', measured: 98 }, Moon: { session: 'never' } } };
  const at = '2026-12-23T20:30:00+09:00';
  assert.deepEqual(trendsFile({ KOSPI: { session: '2026-12-23' } }, previous, at), {
    lastUpdated: at,
    markets: { KOSPI: { session: '2026-12-23' }, KOSDAQ: { session: '2026-12-22', measured: 98, stale: true } },
  });
  // Measured again, the mark is gone; without any earlier entry the market is left out.
  const next = trendsFile({}, trendsFile({}, previous, at), at);
  assert.equal(next.markets.KOSPI.stale, true);
  assert.deepEqual(trendsFile({ KOSPI: { session: '2026-12-24' } }, next, at).markets.KOSPI, { session: '2026-12-24' });
  for (const broken of [null, {}, { markets: null }, { markets: { KOSPI: 'x' } }]) assert.deepEqual(trendsFile({}, broken, at), { lastUpdated: at, markets: {} });
});
