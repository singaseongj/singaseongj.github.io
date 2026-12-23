// Tests for the lists that fetchStockInfo.js makes from the market tables: the fields of a pick, the
// picks of the previous file, a market that could not be measured, a run that failed, and
// data/market-trends.json.
// No network: the tables are built here and every lookup is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keptLists, recommendFromTables, recommendationItem, trendsFile } from '../fetchStockInfo.js';
import { validateRecommendations } from '../tools/validate-recs.js';

// A table row as src/data/marketTable.js builds it. The made-up tickers are in no index list, so
// their names and company keys come from the rows themselves.
function row(ticker, i, fields = {}) {
  return {
    ticker, name: `회사 ${ticker}`, sector: `업종 ${i % 7}`, close: 1000 + i, day: '2026-12-23', sessions: 270, unknownReason: null, figuresAt: null,
    ret5: i % 5, ret20: (i * 7) % 24 - 6, ret60: (i * 11) % 50 - 20, fromHigh: -((i * 13) % 50), vol20: 25, vol60: 20 + (i * 17) % 60, surge: 1 + (i % 6) / 5, flow: null,
    marketCap: (100 - i) * 1e10 + 0.0, earningsYield: 0.05 + (i % 9) / 100, loss: false, per: 12.5, forwardPer: null, pbr: 1.2, dividendYield: null, targetUpside: 12.3456,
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
    assert.equal(item.figures.loss, false);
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
    ...row('X', 1, { ret5: -1.23456, ret20: 3.005, ret60: null, fromHigh: -7.777, vol60: 40.2345, marketCap: 2.1e13, loss: true, per: null, forwardPer: 8.1, pbr: 0.9, targetUpside: null }),
    score: 91, trend: 0.734, value: null, stability: 0.785, attention: 0.444, sectorRet20: 8.8449, flags: ['new'],
  });
  assert.deepEqual(item.factors, { trend: 73, value: null, stability: 79, attention: 44 });
  assert.deepEqual(item.figures, { ret60: null, fromHigh: -7.78, vol60: 40.23, marketCap: 2.1e13, loss: true, per: null, forwardPer: 8.1, pbr: 0.9, dividendYield: null, targetUpside: null, sectorRet20: 8.84 });
  assert.deepEqual([item.ret5, item.ret20, item.flags, item.searchUrl], [-1.23, 3.01, ['new'], null]);
  assert.equal(recommendationItem({ ...row('X', 1, { ret5: -100 }), trend: null, value: null, stability: null, attention: null, score: null, flags: [] }).ret5, null, 'a loss of 100 % is a missing close');
});

test('a loss is written as true, and unknown earnings as null', () => {
  const lossOf = loss => recommendationItem({ ...row('X', 1, { loss, per: null }), trend: 0.5, value: 0.1, stability: 0.5, attention: 0.5, score: 90, flags: [] }).figures.loss;
  assert.deepEqual([true, false, null].map(lossOf), [true, false, null]);
});

test('the market cap of one share class ranks a company, but is not written as its value', async () => {
  // Large, calm and rising members come first; three of them stand for more than their own market cap.
  const us = Array.from({ length: 60 }, (_, i) => row(`U${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}Q`, i, {
    sector: `Sector ${i}`, ret20: 15 - i / 5, ret60: 30 - i, vol60: 20 + i / 2, marketCap: (100 - i) * 1e10,
  }));
  us[0] = { ...us[0], ticker: 'BRK.B', name: 'Berkshire Hathaway' };
  us[1] = { ...us[1], ticker: 'GOOGL', name: 'Alphabet Inc.' };
  us[50] = { ...us[50], ticker: 'GOOG', name: 'Alphabet Inc.' };
  const { data } = await recommendFromTables({ 'S&P 500': us }, null, quiet);
  const caps = Object.fromEntries([...data['S&P 500'].safe, ...data['S&P 500'].aggressive].map(item => [item.ticker, item.figures.marketCap]));
  assert.deepEqual([caps['BRK.B'], caps.GOOGL], [null, null]);
  const others = Object.keys(caps).filter(ticker => !['BRK.B', 'GOOGL'].includes(ticker));
  assert.equal(others.length, 8);
  for (const ticker of others) assert.equal(caps[ticker], us.find(entry => entry.ticker === ticker).marketCap, ticker);
  // The second class can be in another list: the NASDAQ 100 has only GOOGL here.
  const both = await recommendFromTables({ 'NASDAQ 100': us.filter(entry => entry.ticker !== 'GOOG'), 'S&P 500': us }, null, quiet);
  assert.equal(both.data['NASDAQ 100'].safe.find(item => item.ticker === 'GOOGL').figures.marketCap, null);
  const alone = await recommendFromTables({ 'NASDAQ 100': us.filter(entry => entry.ticker !== 'GOOG') }, null, quiet);
  assert.equal(alone.data['NASDAQ 100'].safe.find(item => item.ticker === 'GOOGL').figures.marketCap, 99e10);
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
  const kept = { score: null, factors: null, figures: null, flags: [], currentPrice: null, priceAsOf: null, price1yAgo: null, price1yDate: null, priceCurrency: 'KRW' };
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

test('bars that are cut short never empty a list: the market keeps its picks', async () => {
  for (const [fields, message] of [
    // Half a year of bars: every stock looks too new for 안전주.
    [{ sessions: 100 }, 'no stock for the list safe'],
    // Bars of 60 sessions: no 60-day return, and so no trend for anyone.
    [{ sessions: 60, ret60: null }, 'only 0 of 100 members have the close of 60 sessions ago'],
  ]) {
    const warnings = [];
    const rows = korean(100, 'KQ').map(entry => ({ ...entry, ...fields }));
    const { data, trends } = await recommendFromTables({ KOSDAQ: rows }, PREVIOUS, { log: () => {}, warn: line => warnings.push(line), returnsOf: async () => ({ ret5: null, ret20: null }) });
    assert.deepEqual(warnings, [`[TABLE] KOSDAQ: ${message}; the previous picks are kept without a score`]);
    assert.deepEqual([tickers(data.KOSDAQ.safe), tickers(data.KOSDAQ.aggressive)], [['900001.KQ', '900070.KQ'], ['900080.KQ']]);
    assert.ok([...data.KOSDAQ.safe, ...data.KOSDAQ.aggressive].every(item => item.score === null && item.figures === null));
    assert.deepEqual(trends, {});
  }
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

// --- A run that failed --------------------------------------------------------------------------------------

const POOLS = Object.fromEntries(['KOSPI', 'KOSDAQ', 'NASDAQ 100', 'S&P 500'].map((market, i) => {
  const pool = from => Array.from({ length: 12 }, (_, k) => (i < 2 ? { name: `풀 ${from + k}`, ticker: `${from + k}.${i ? 'KQ' : 'KS'}` } : { name: `Pool ${from + k}`, ticker: `P${String.fromCharCode(65 + i)}${String.fromCharCode(65 + (from % 7))}${String.fromCharCode(65 + k)}` }));
  return [market, { safe: pool(800100 + 50 * i), aggressive: pool(800120 + 50 * i) }];
}));
const lastFile = () => ({
  scoreVersion: 2,
  lastUpdated: '2026-12-23T18:00:00+09:00',
  ...Object.fromEntries(Object.keys(POOLS).map((market, i) => {
    const items = from => Array.from({ length: 5 }, (_, k) => ({
      name: `회사 ${from + k}`, sector: '제약', ticker: i < 2 ? `${from + k}.${i ? 'KQ' : 'KS'}` : `K${i}${String.fromCharCode(65 + (from % 7))}${String.fromCharCode(65 + k)}`, searchUrl: `https://search/${from + k}`,
      score: 90 + k, ret5: 1, ret20: 2, factors: { trend: 1, value: 2, stability: 3, attention: 4 }, figures: { per: 9 }, flags: ['hot'], reasons: null, currentPrice: 1000 + k, priceAsOf: '2026-12-23T00:00:00.000Z',
    }));
    return [market, { safe: items(700100 + 50 * i), aggressive: items(700120 + 50 * i) }];
  })),
});

test('a failed run keeps the picks of every market, and shows none of their old figures as today\'s', async () => {
  let asked = 0;
  const previous = lastFile();
  const { data, scoreVersion } = await keptLists(previous, { loadPoolsFor: async () => { asked += 1; return POOLS; } });
  assert.equal(asked, 0, 'the pools are not even read');
  assert.equal(scoreVersion, 2);
  for (const market of Object.keys(POOLS)) {
    for (const list of ['safe', 'aggressive']) {
      assert.deepEqual(tickers(data[market][list]), tickers(previous[market][list]), `${market} ${list}`);
      data[market][list].forEach((item, i) => {
        const { name, sector, searchUrl } = previous[market][list][i];
        assert.deepEqual([item.name, item.sector, item.searchUrl], [name, sector, searchUrl]);
        assert.deepEqual([item.score, item.ret5, item.ret20, item.factors, item.figures, item.flags], [null, null, null, null, null, []]);
        assert.deepEqual([item.currentPrice, item.priceAsOf], [null, null], 'the price is looked up again');
      });
    }
  }
  assert.deepEqual(validateRecommendations({ ...data, scoreVersion, lastUpdated: '2026-12-23T20:30:00+09:00' }), {
    errors: [], warnings: [], summary: '4 market(s), 40 item(s), lastUpdated 2026-12-23T20:30:00+09:00',
  });
});

test('after a failed run the next one picks as if it had not happened', async () => {
  const rows = korean(80);
  const first = await recommendFromTables({ KOSPI: rows }, null, quiet);
  // Two hours later the figures have moved, and other candidates have the best ranks.
  const later = rows.map((entry, i) => ({ ...entry, ret20: entry.ret20 + ((i * 5) % 7) - 3, ret60: entry.ret60 + ((i * 3) % 11) - 5, surge: 1 + (i % 4) / 5 }));
  const picksAfter = async previous => {
    const { data } = await recommendFromTables({ KOSPI: later }, previous, quiet);
    return [tickers(data.KOSPI.safe), tickers(data.KOSPI.aggressive)];
  };
  const measuredFile = { KOSPI: first.data.KOSPI, scoreVersion: 2 };
  const failed = await keptLists(measuredFile);
  const failedFile = { ...failed.data, scoreVersion: failed.scoreVersion };
  assert.deepEqual(await picksAfter(failedFile), await picksAfter(measuredFile));
  assert.notDeepEqual(await picksAfter(measuredFile), await picksAfter(null), 'the keep rule matters in this example');
});

test('only a market without any earlier pick takes some from its pool after a failed run', async () => {
  const previous = lastFile();
  delete previous.KOSDAQ;
  previous['S&P 500'] = { safe: [], aggressive: 'broken' };
  previous['NASDAQ 100'].safe = [];
  const { data } = await keptLists(previous, { loadPoolsFor: async () => POOLS });
  const inPool = market => new Set([...POOLS[market].safe, ...POOLS[market].aggressive].map(entry => entry.ticker));
  assert.deepEqual(tickers(data.KOSPI.safe), tickers(previous.KOSPI.safe));
  assert.deepEqual([tickers(data['NASDAQ 100'].safe), tickers(data['NASDAQ 100'].aggressive)], [[], tickers(previous['NASDAQ 100'].aggressive)], 'a market with some picks is not filled up with others');
  for (const market of ['KOSDAQ', 'S&P 500']) {
    for (const list of ['safe', 'aggressive']) {
      assert.equal(data[market][list].length, 5, `${market} ${list}`);
      assert.ok(data[market][list].every(item => inPool(market).has(item.ticker) && item.score === null));
    }
  }
  // A longer list of an older file is cut: a list holds five picks at most.
  const longer = lastFile();
  longer.KOSPI.safe.push({ ...longer.KOSPI.safe[0], name: '회사 여섯', ticker: '700199.KS' });
  assert.deepEqual(tickers((await keptLists(longer)).data.KOSPI.safe), tickers(longer.KOSPI.safe).slice(0, 5));
  // Nothing at all: empty lists, and no invented picks.
  assert.deepEqual((await keptLists(null)).data.KOSPI, { safe: [], aggressive: [] });
  // A file of an earlier formula passes no version on, so its picks are not held on to.
  for (const scoreVersion of [undefined, 1, '2']) assert.equal((await keptLists({ ...previous, scoreVersion })).scoreVersion, undefined);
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
