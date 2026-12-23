// Tests for src/scoring/attractiveness.js: the 매력점수 (version 2) and the choice of the 안전주 and
// 공격주 lists. Pure functions, so every expected value is worked out by hand from the rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEEP_RANK, LIST_SIZE, MARKET_RULES, MAX_PER_SECTOR, MIN_COVERAGE, SCORE_VERSION,
  coverageProblem, flagsOf, median, percentileRanks, pickList, quantile, scoreMembers, sectorMedians, selectLists, toScore, weightedMean,
} from '../src/scoring/attractiveness.js';
import { FLAGS } from '../tools/validate-recs.js';

const near = (actual, expected, label = '') => assert.ok(Math.abs(actual - expected) < 1e-12, `${label}: ${actual} against ${expected}`);
const KOSPI = MARKET_RULES.KOSPI;
const US = MARKET_RULES['S&P 500'];

// --- Ranks and means ------------------------------------------------------------------------------

test('percentile ranks run from 0 to 1 among the known values, whatever their order', () => {
  assert.deepEqual(percentileRanks([30, 10, 20, 50, 40]), [0.5, 0, 0.25, 1, 0.75]);
  assert.deepEqual(percentileRanks([-5, -1, -3]), [0, 1, 0.5]);
});

test('equal values share the mean of their ranks', () => {
  assert.deepEqual(percentileRanks([3, 1, 2, 2, 5]), [0.75, 0, 0.375, 0.375, 1]);
  assert.deepEqual(percentileRanks([7, 7, 7]), [0.5, 0.5, 0.5]);
  assert.deepEqual(percentileRanks([1, 9, 9]), [0, 0.75, 0.75]);
});

test('an unknown value has no rank and does not move the others', () => {
  assert.deepEqual(percentileRanks([3, null, 1, undefined, NaN, 2]), [1, null, 0, null, null, 0.5]);
  assert.deepEqual(percentileRanks([null, 4]), [null, 0.5]);
  assert.deepEqual(percentileRanks([]), []);
  // Zero is a value, not a gap.
  assert.deepEqual(percentileRanks([0, -1, 1]), [0.5, 0, 1]);
});

test('the weighted mean leaves out unknown parts together with their weights', () => {
  assert.deepEqual(weightedMean([[0.3, 0.5], [0.2, null], [0.5, 1]]), { value: 0.8125, count: 2 });
  assert.deepEqual(weightedMean([[0.3, null], [0.7, undefined]]), { value: null, count: 0 });
  assert.deepEqual(weightedMean([[0.6, 0]]), { value: 0, count: 1 });
});

test('quantiles are interpolated between neighbours', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.75), 3.25);
  assert.equal(median([4, 1, null, 2]), 2);
  assert.equal(median([4, 1]), 2.5);
  assert.equal(quantile([null], 0.5), null);
});

test('a sector needs three members with a known return', () => {
  const rows = [
    { sector: '건설', ret20: 4, ret60: -9 }, { sector: '건설', ret20: 10, ret60: null }, { sector: '건설', ret20: 1, ret60: 3 },
    { sector: '금융', ret20: 7, ret60: 7 }, { sector: '금융', ret20: 8, ret60: 8 }, { sector: '금융', ret20: null, ret60: null },
    { sector: null, ret20: 1 }, { sector: null, ret20: 2 }, { sector: null, ret20: 3 },
  ];
  assert.deepEqual([...sectorMedians(rows)], [['건설', { members: 3, ret20: 4, ret60: -3 }]]);
});

// --- Score ------------------------------------------------------------------------------------------

const UNKNOWN = {
  sector: null, sessions: 270, ret5: null, ret20: null, ret60: null, fromHigh: null, vol20: null, vol60: null, surge: null, flow: null,
  marketCap: null, earningsYield: null, per: null, forwardPer: null, pbr: null, dividendYield: null, targetUpside: null,
  naverPopularity: null, googleNewsCount: null,
};
const member = (ticker, fields = {}) => ({ ...UNKNOWN, ticker, name: `Name ${ticker}`, ...fields });

// Three companies of one sector: A is best at everything, C worst, B in the middle.
const A = member('A', { sector: 'S', ret20: 20, ret60: 30, fromHigh: -1, flow: 0.3, vol60: 20, marketCap: 9e12, surge: 3, naverPopularity: 0.8, googleNewsCount: 9, earningsYield: 0.2, forwardPer: 4, pbr: 0.5, dividendYield: 5, targetUpside: 40 });
const B = member('B', { sector: 'S', ret20: 10, ret60: 15, fromHigh: -5, flow: 0.2, vol60: 30, marketCap: 5e12, surge: 2, naverPopularity: 0.4, googleNewsCount: 5, earningsYield: 0.1, forwardPer: 8, pbr: 1, dividendYield: 2, targetUpside: 20 });
const C = member('C', { sector: 'S', ret20: 5, ret60: 1, fromHigh: -9, flow: 0.1, vol60: 40, marketCap: 1e12, surge: 1, naverPopularity: 0, googleNewsCount: 1, earningsYield: 0.05, forwardPer: 16, pbr: 2, dividendYield: 0, targetUpside: 5 });

test('the components and the composite follow the written weights', () => {
  const [a, b, c] = scoreMembers([A, B, C], KOSPI);
  // All three share the sector's median return of 10 %, so their sector rank is 0.5.
  near(a.trend, 0.30 + 0.20 + 0.20 + 0.20 * 0.5 + 0.10, 'trend');
  near(c.trend, 0.20 * 0.5, 'trend of the last');
  near(b.trend, 0.5, 'trend of the middle');
  assert.equal(a.sectorRet20, 10);
  near(a.value, 1, 'value');
  near(b.value, 0.5, 'value of the middle');
  near(c.value, 0, 'value of the last');
  near(a.stability, 1, 'stability');
  near(c.stability, 0, 'stability of the last');
  near(a.attention, 0.60 + 0.25 * 0.8 + 0.15, 'attention uses the popularity itself, not its rank');
  near(b.attention, 0.60 * 0.5 + 0.25 * 0.4 + 0.15 * 0.5, 'attention of the middle');
  near(b.composite, 0.45 * b.trend + 0.15 * b.value + 0.20 * b.stability + 0.20 * b.attention, 'composite');
  assert.equal(b.score, Math.round(80 + 20 * (b.composite - 0.2) / 0.6));
  assert.deepEqual([a.score, c.score], [100, 80]);
});

test('what is missing is left out of the mean and never counts as zero', () => {
  // B without the figures that only Korean stocks have, and without searches, news and value.
  const bare = { ...B, flow: null, sector: null, forwardPer: null, targetUpside: null, earningsYield: null, pbr: null, dividendYield: null, naverPopularity: null, googleNewsCount: null };
  const [, b] = scoreMembers([A, bare, C], KOSPI);
  near(b.trend, 0.5, 'trend from three parts');
  assert.equal(b.value, null);
  near(b.attention, 0.5, 'attention from the trading value alone');
  near(b.composite, (0.45 * 0.5 + 0.20 * 0.5 + 0.20 * 0.5) / 0.85, 'composite without value');
});

test('there is no trend without both returns, and no score without trend and stability', () => {
  const [young, noVolatility, nothing] = scoreMembers([{ ...A, ret60: null }, { ...B, vol60: null }, member('N')], KOSPI);
  assert.deepEqual([young.trend, young.composite, young.score], [null, null, null]);
  assert.ok(young.stability !== null && young.value !== null, 'the known components stay');
  assert.deepEqual([noVolatility.stability, noVolatility.composite, noVolatility.score], [null, null, null]);
  assert.deepEqual([nothing.trend, nothing.value, nothing.stability, nothing.attention, nothing.composite, nothing.score], [null, null, null, null, null, null]);
});

test('a price that has stood still for 20 days has no trend and no score', () => {
  const scoresAt = vol20 => scoreMembers([{ ...A, vol20 }, { ...B, vol20: 40 }, C], KOSPI);
  const [frozen, other] = scoresAt(4.99);
  assert.deepEqual([frozen.trend, frozen.composite, frozen.score], [null, null, null]);
  assert.ok(frozen.stability !== null && frozen.value !== null && frozen.attention !== null, 'the other components stay');
  assert.deepEqual([scoresAt(5)[0].score, scoresAt(null)[0].score], [100, 100], 'at the limit, and when it is unknown');
  assert.equal(other.score, scoresAt(5)[1].score, 'the others are not affected');
});

test('value needs two figures, and a company that pays no dividend counts as paying none', () => {
  const rows = scoreMembers([
    member('BOOK', { pbr: 1 }),            // its book value and no dividend: two figures
    member('PAYS', { dividendYield: 3 }),  // only a dividend: one figure
    member('BOTH', { pbr: 2, dividendYield: 3 }),
  ], US);
  // Book value: BOOK is cheaper than BOTH. Dividend: 0 for BOOK, 3 % for the other two.
  near(rows[0].value, (0.25 * 1 + 0.10 * 0) / 0.35, 'BOOK');
  assert.equal(rows[1].value, null);
  near(rows[2].value, (0.25 * 0 + 0.10 * 0.75) / 0.35, 'BOTH');
});

test('a loss ranks a company last by earnings, and an expected loss gives no forward PER', () => {
  const rows = scoreMembers([
    member('LOSS', { earningsYield: -0.2, per: null, forwardPer: null, pbr: 1 }),
    member('LOW', { earningsYield: 0.01, per: 100, forwardPer: 50, pbr: 1 }),
    member('HIGH', { earningsYield: 0.2, per: 5, forwardPer: 5, pbr: 1 }),
  ], KOSPI);
  const [loss, low, high] = rows.map(row => row.value);
  // Equal book values and dividends (none) rank 0.5; the loss-maker has no forward PER part.
  near(loss, (0.35 * 0 + 0.25 * 0.5 + 0.10 * 0.5) / 0.70, 'LOSS');
  near(low, (0.35 * 0.5 + 0.15 * 0 + 0.25 * 0.5 + 0.10 * 0.5) / 0.85, 'LOW');
  near(high, (0.35 * 1 + 0.15 * 1 + 0.25 * 0.5 + 0.10 * 0.5) / 0.85, 'HIGH');
  assert.ok(loss < low && low < high);
  // A negative or zero multiple is no price to compare.
  const [odd] = scoreMembers([member('ODD', { forwardPer: -5, pbr: 0, earningsYield: 0.1 })], KOSPI);
  near(odd.value, 0.5, 'only earnings and dividend count');
});

test('a surge damps the trend: not at the limit, by a quarter halfway to double it, by half from there on', () => {
  const trendOf = (ret20, rules) => {
    // The other members are far below, so every rank of X is 1, also when its return is capped.
    const others = [member('L', { ret20: -9, ret60: -9, fromHigh: -50 }), member('M', { ret20: -8, ret60: -8, fromHigh: -40 })];
    return scoreMembers([member('X', { ret20, ret60: 50, fromHigh: 0 }), ...others], rules)[0].trend;
  };
  for (const [ret20, damping] of [[29, 1], [30, 1], [45, 0.75], [60, 0.5], [121, 0.5]]) near(trendOf(ret20, KOSPI), damping, `Korea ${ret20} %`);
  for (const [ret20, damping] of [[20, 1], [30, 0.75], [40, 0.5], [80, 0.5]]) near(trendOf(ret20, US), damping, `US ${ret20} %`);
});

test('beyond the surge limit a larger rise earns no better rank', () => {
  const rows = [31, 90, 10].map((ret20, i) => member(`R${i}`, { ret20, ret60: 0, fromHigh: 0 }));
  const [mild, wild] = scoreMembers(rows, KOSPI).map(row => row.trend / (1 - 0.5 * Math.min(1, Math.max(0, (row.ret20 - 30) / 30))));
  near(mild, wild, 'both rank as a 30 % rise');
});

test('the score is a whole number from 80 to 100, or null', () => {
  assert.deepEqual([-1, 0, 0.2, 0.35, 0.5, 0.515, 0.8, 1].map(toScore), [80, 80, 80, 85, 90, 91, 100, 100]);
  assert.equal(toScore(null), null);
  assert.equal(toScore(NaN), null);
});

test('the flags mark a surge and a listing younger than a year', () => {
  assert.deepEqual(flagsOf({ ret20: 30, sessions: 240 }, KOSPI), []);
  assert.deepEqual(flagsOf({ ret20: 30.01, sessions: 239 }, KOSPI), ['hot', 'new']);
  assert.deepEqual(flagsOf({ ret20: 20.5, sessions: 270 }, US), ['hot']);
  assert.deepEqual(flagsOf({ ret20: null, sessions: null }, US), []);
  assert.deepEqual(FLAGS, ['hot', 'new'], 'the validator knows the same flags');
});

test('the same figures give the same scores, whatever the order, the names and the tickers', () => {
  const rows = [A, B, C, { ...B, ticker: 'D' }];
  const scores = list => scoreMembers(list, KOSPI).map(row => row.composite);
  assert.deepEqual(scores([...rows].reverse()), scores(rows).reverse());
  assert.deepEqual(scores(rows.map((row, i) => ({ ...row, ticker: `other${i}`, name: `다른 이름 ${i}` }))), scores(rows));
  assert.equal(scores(rows)[1], scores(rows)[3]);
});

// --- Lists ------------------------------------------------------------------------------------------

// A scored row as selectLists reads it. The defaults pass every 안전주 rule.
function scored(ticker, fields = {}) {
  return { ticker, name: ticker, sector: `Sector ${ticker}`, marketCap: 2e11, ret20: 5, sessions: 270, vol60: 20, fromHigh: -10, trend: 0.5, stability: 0.8, composite: 0.6, ...fields };
}
// Members that set the volatility quantiles of the market but are no candidates themselves.
const filler = (count, vol60 = 60) => Array.from({ length: count }, (_, i) => scored(`fill${i}`, { marketCap: 1e9, trend: 0.1, vol60, composite: 0.1 }));
const tickers = list => list.map(row => row.ticker);

test('안전주: each rule holds at its edge and fails just beyond it', () => {
  // Thirteen quiet large members and four wild ones: with X at 30, the 75th percentile of the
  // volatility is 30, and with X just above it the percentile stays below X.
  const base = [...Array.from({ length: 13 }, (_, i) => scored(`calm${i}`, { vol60: 30 })), ...filler(4)];
  assert.equal(quantile([...base, scored('X')].map(row => row.vol60), 0.75), 30);
  const picked = (fields, rules = US) => {
    const x = scored('X', { composite: 0.9, vol60: 30, ...fields });
    const { safe } = selectLists([x, ...base], rules);
    return tickers(safe).includes('X');
  };
  assert.equal(picked({}), true);
  assert.equal(picked({ ret20: 20 }), true, 'a rise of exactly the limit');
  assert.equal(picked({ ret20: 20.01 }), false, 'a surge');
  assert.equal(picked({ sessions: 240 }), true, 'a year of trading');
  assert.equal(picked({ sessions: 239 }), false, 'a new listing');
  assert.equal(picked({ vol60: 30 }), true, 'at the 75th percentile');
  assert.equal(picked({ vol60: 30.01 }), false, 'more volatile than three quarters');
  assert.equal(picked({ fromHigh: -60 }), true, '60 % below the high');
  assert.equal(picked({ fromHigh: -60.01 }), false, 'further below the high');
  assert.equal(picked({ fromHigh: null }), false, 'an unknown distance is not a small one');
  assert.equal(picked({ marketCap: 1e11 }), true, '100 billion dollars');
  assert.equal(picked({ marketCap: 0.999e11 }), false, 'less than that');
  assert.equal(picked({ marketCap: null }), false, 'an unknown size');
  assert.equal(picked({ composite: null }), false, 'no score');
});

test('안전주 of a Korean market must be among the largest 40 of KOSPI and 45 of KOSDAQ', () => {
  for (const [market, size] of [['KOSPI', 40], ['KOSDAQ', 45]]) {
    // caps 100, 99, 98, ... : member k is the k-th largest.
    const rows = Array.from({ length: 100 }, (_, i) => scored(`m${i + 1}`, { marketCap: (100 - i) * 1e12, composite: 0.3 }));
    const best = place => rows.map((row, i) => (i === place - 1 ? { ...row, composite: 0.9 } : row));
    assert.ok(tickers(selectLists(best(size), MARKET_RULES[market]).safe).includes(`m${size}`), `${market} ${size}`);
    assert.ok(!tickers(selectLists(best(size + 1), MARKET_RULES[market]).safe).includes(`m${size + 1}`), `${market} ${size + 1}`);
  }
});

test('공격주: a rising member that moves more than half of its market and is no 안전주', () => {
  // With X at 50 the median volatility is 50, and with X just below it the median stays above X.
  const base = [...Array.from({ length: 8 }, (_, i) => scored(`calm${i}`)), ...Array.from({ length: 9 }, (_, i) => scored(`wild${i}`, { marketCap: 1e9, vol60: 50, trend: 0.6, composite: 0.3 }))];
  const picked = fields => {
    const { aggressive } = selectLists([scored('X', { marketCap: 1e9, vol60: 50, trend: 0.6, composite: 0.9, ...fields }), ...base], US);
    return tickers(aggressive).includes('X');
  };
  assert.equal(picked({}), true);
  assert.equal(picked({ trend: 0.5 }), true, 'a trend of exactly one half');
  assert.equal(picked({ trend: 0.499 }), false, 'a weaker trend');
  assert.equal(picked({ vol60: 49 }), false, 'below the median volatility of 50');
  assert.equal(picked({ composite: null }), false, 'no score');
  // The same company, large and calm enough for the 안전주 rules, is never a 공격주.
  assert.equal(picked({ marketCap: 5e11, vol60: 50, ret20: 5, sessions: 270 }), false);
});

test('a large company that surged, is newly listed or fell deeply can be a 공격주', () => {
  const base = [...Array.from({ length: 8 }, (_, i) => scored(`calm${i}`)), ...Array.from({ length: 8 }, (_, i) => scored(`wild${i}`, { marketCap: 1e9, vol60: 50, trend: 0.6, composite: 0.3 }))];
  for (const fields of [{ ret20: 45 }, { sessions: 130 }, { fromHigh: -70 }]) {
    const lists = selectLists([scored('BIG', { marketCap: 4e12, vol60: 50, trend: 0.7, composite: 0.9, ...fields }), ...base], US);
    assert.ok(!tickers(lists.safe).includes('BIG'), JSON.stringify(fields));
    assert.equal(lists.aggressive[0].ticker, 'BIG', JSON.stringify(fields));
  }
});

test('a large company at a takeover price is in no list, however calm it looks', () => {
  // Forty large members of a falling market. The offer for K came more than 60 sessions ago, so K has held
  // its price best and moved least.
  const table = vol20 => Array.from({ length: 40 }, (_, i) => member(`k${i}`, {
    sector: `S${i}`, ret20: -(i % 9), ret60: -((i * 7) % 30), fromHigh: -5 - (i % 20), vol20: 30, vol60: 30 + i, marketCap: (50 - i) * 1e12, surge: 1 + (i % 5) / 5,
  })).concat(member('K', { sector: 'K', ret20: 0.1, ret60: 0.4, fromHigh: -0.3, vol20, vol60: 3, marketCap: 60e12, surge: 1.5 }));
  const listed = vol20 => {
    const { safe, aggressive } = selectLists(scoreMembers(table(vol20), KOSPI), KOSPI);
    return { safe: tickers(safe).includes('K'), aggressive: tickers(aggressive).includes('K') };
  };
  assert.deepEqual(listed(6), { safe: true, aggressive: false }, 'the same company with a live price');
  assert.deepEqual(listed(2), { safe: false, aggressive: false });
});

test('안전주 are ranked by the composite plus a quarter of the stability, 공격주 plus a quarter of the trend', () => {
  const rows = [
    scored('steady', { composite: 0.6, stability: 0.9 }), scored('better', { composite: 0.65, stability: 0.6 }),
    scored('riser', { marketCap: 1e9, vol60: 50, composite: 0.6, trend: 0.9 }), scored('active', { marketCap: 1e9, vol60: 50, composite: 0.65, trend: 0.6 }),
    ...filler(4, 40),
  ];
  const { safe, aggressive } = selectLists(rows, US);
  assert.deepEqual(tickers(safe).slice(0, 2), ['steady', 'better']);
  assert.deepEqual(tickers(aggressive).slice(0, 2), ['riser', 'active']);
});

test('a list that is not full gives up its rules in a fixed order, and says so', () => {
  const few = [scored('calm1'), scored('calm2')];
  const wild = scored('wild', { vol60: 90 });
  const fallen = scored('fallen', { vol60: 90, fromHigh: -80, composite: 0.95 });
  const smaller = scored('smaller', { marketCap: 7e10, vol60: 90, fromHigh: -80, composite: 0.99 });
  const tooSmall = scored('tooSmall', { marketCap: 6e10, composite: 0.99 });
  const never = [scored('surged', { ret20: 25, composite: 0.99 }), scored('listed', { sessions: 100, composite: 0.99 })];
  const log = [];
  const { safe } = selectLists([...few, wild, fallen, smaller, tooSmall, ...never, ...filler(20, 30)], US, { market: 'S&P 500', log: line => log.push(line) });
  // Each step only fills the places left, so the calm ones stay first although the others score higher.
  assert.deepEqual(tickers(safe), ['calm1', 'calm2', 'wild', 'fallen', 'smaller']);
  assert.deepEqual(log.filter(line => line.includes('안전주')), [
    'S&P 500 안전주: 2 of 5 picks; the volatility limit is dropped',
    'S&P 500 안전주: 3 of 5 picks; the limit on the fall from the high is dropped',
    'S&P 500 안전주: 4 of 5 picks; the size limit is widened by half',
  ]);
});

test('when the high of the year is unknown for a whole market, 안전주 still move no more than most of it', () => {
  const calm = Array.from({ length: 6 }, (_, i) => scored(`calm${i}`));
  const wild = scored('wild', { vol60: 90, composite: 0.99 });
  const market = highs => [...calm, wild, ...filler(20, 30)].map((row, i) => ({ ...row, fromHigh: i < highs ? row.fromHigh : null }));
  for (const highs of [0, 15]) {
    const log = [];
    const { safe } = selectLists(market(highs), US, { log: line => log.push(line) });
    assert.ok(safe.length === LIST_SIZE && safe.every(row => row.ticker.startsWith('calm')), tickers(safe).join());
    assert.deepEqual(log.filter(line => line.includes('안전주')), []);
  }
  // A fall that is known counts all the same.
  const fallen = market(15).map(row => (row.ticker === 'calm0' ? { ...row, fromHigh: -80, composite: 0.99 } : row));
  assert.deepEqual(tickers(selectLists(fallen, US).safe).sort(), ['calm1', 'calm2', 'calm3', 'calm4', 'calm5']);
  // Known for most of the market, a stock without the figure does not pass the rule.
  const { safe } = selectLists(market(27).map(row => (row.ticker === 'calm0' ? { ...row, fromHigh: null } : row)), US);
  assert.deepEqual(tickers(safe).sort(), ['calm1', 'calm2', 'calm3', 'calm4', 'calm5']);
});

test('a previous pick that needs a dropped rule does not take the place of one that needs none', () => {
  const calm = [scored('calm1'), scored('calm2')];
  const wild = Array.from({ length: 6 }, (_, i) => scored(`wild${i + 1}`, { vol60: 90, composite: 0.9 - i / 100 }));
  const previous = { safe: ['wild6', 'wild5', 'wild4', 'wild3', 'wild2'].map(ticker => ({ ticker })) };
  const { safe } = selectLists([...calm, ...wild, ...filler(20, 30)], US, { previous });
  assert.deepEqual(tickers(safe), ['calm1', 'calm2', 'wild2', 'wild3', 'wild4']);
  // The rank counts all candidates: with eleven better ones only the first of these is in the top 12.
  const added = Array.from({ length: 3 }, (_, i) => scored(`late${i + 1}`));
  assert.deepEqual(tickers(pickList(added, { keep: new Set(['late1']), better: 11 })), ['late1', 'late2', 'late3']);
  assert.deepEqual(tickers(pickList(added, { keep: new Set(['late3']), better: 9 })), ['late3', 'late1', 'late2']);
  assert.deepEqual(tickers(pickList(added, { keep: new Set(['late3']), better: 10 })), ['late1', 'late2', 'late3']);
  assert.deepEqual(tickers(pickList(added, { keep: new Set(['late3']), better: 30 })), ['late1', 'late2', 'late3']);
});

test('the Korean size limit is widened from 40 to 60 members', () => {
  const rows = Array.from({ length: 100 }, (_, i) => scored(`m${i + 1}`, { marketCap: (100 - i) * 1e12, ret20: i < 40 || i === 60 ? 50 : 5, composite: i === 60 ? 0.9 : 0.5 }));
  const { safe } = selectLists(rows, KOSPI);
  assert.equal(safe.length, LIST_SIZE);
  assert.ok(safe.every(row => Number(row.ticker.slice(1)) > 40 && Number(row.ticker.slice(1)) <= 60), tickers(safe).join());
});

test('공격주 give up the trend limit first and the volatility limit second', () => {
  const log = [];
  const rows = [
    scored('strong', { marketCap: 1e9, vol60: 50, trend: 0.8 }),
    scored('weak', { marketCap: 1e9, vol60: 50, trend: 0.2, composite: 0.9 }),
    scored('quiet', { marketCap: 1e9, vol60: 10, trend: 0.2, composite: 0.99 }),
    ...Array.from({ length: 4 }, (_, i) => scored(`calm${i}`)),
  ];
  const { aggressive } = selectLists(rows, US, { market: 'S&P 500', log: line => log.push(line) });
  assert.deepEqual(tickers(aggressive), ['strong', 'weak', 'quiet']);
  assert.deepEqual(log.filter(line => line.includes('공격주')), [
    'S&P 500 공격주: 1 of 5 picks; the trend limit is dropped',
    'S&P 500 공격주: 2 of 5 picks; the volatility limit is dropped',
    'S&P 500 공격주: only 3 of 5 picks',
  ]);
});

test('a full list changes no rule and logs nothing', () => {
  const log = [];
  const rows = [...Array.from({ length: 6 }, (_, i) => scored(`calm${i}`)), ...Array.from({ length: 6 }, (_, i) => scored(`wild${i}`, { marketCap: 1e9, vol60: 50, trend: 0.7 }))];
  const { safe, aggressive } = selectLists(rows, US, { log: line => log.push(line) });
  assert.deepEqual([safe.length, aggressive.length, log.length], [5, 5, 0]);
});

// Twenty 안전주 candidates in rank order: c1 is the best.
const ranked = Array.from({ length: 20 }, (_, i) => scored(`c${i + 1}`, { composite: 0.9 - i / 100 }));

test('a pick of the previous file stays while it is among the best 12 candidates', () => {
  const items = names => names.map(ticker => ({ name: 'any', ticker }));
  const picks = previous => tickers(selectLists([...ranked, ...filler(4)], US, { previous }).safe);
  assert.deepEqual(picks(null), ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.deepEqual(picks({ safe: items(['c7', 'c12', 'c3']), aggressive: [] }), ['c3', 'c7', 'c12', 'c1', 'c2']);
  assert.deepEqual(picks({ safe: items(['c13', 'c20', 'gone']) }), ['c1', 'c2', 'c3', 'c4', 'c5'], 'rank 13 is too low');
  assert.deepEqual(picks({ aggressive: items(['c9']) }), ['c1', 'c2', 'c3', 'c4', 'c5'], 'a pick of the other list');
  assert.deepEqual(picks({ safe: null }), ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.equal(KEEP_RANK, 12);
});

test('a pick of the previous file leaves when it is no candidate any more', () => {
  const rows = ranked.map(row => (row.ticker === 'c2' ? { ...row, ret20: 40 } : row));
  const { safe } = selectLists([...rows, ...filler(4)], US, { previous: { safe: [{ ticker: 'c2' }, { ticker: 'c6' }] } });
  assert.deepEqual(tickers(safe), ['c6', 'c1', 'c3', 'c4', 'c5']);
});

test('at most two picks of a list share a sector, also among kept ones; no sector is no limit', () => {
  const rows = ranked.map((row, i) => ({ ...row, sector: i < 6 ? '금융' : null }));
  assert.deepEqual(tickers(pickList(rows)), ['c1', 'c2', 'c7', 'c8', 'c9']);
  assert.deepEqual(tickers(pickList(rows, { keep: new Set(['c4', 'c5', 'c6']) })), ['c4', 'c5', 'c7', 'c8', 'c9']);
  assert.equal(MAX_PER_SECTOR, 2);
});

test('two share classes of a company count as one, in a list and across both', () => {
  const companyKey = row => row.ticker.replace(/[AC]$/, '');
  const rows = [
    scored('GOOGC', { composite: 0.99 }), scored('GOOGA', { composite: 0.98 }),
    ...ranked,
    // The third class surged, so it is no 안전주 candidate, but its company is already listed there.
    scored('GOOG', { ret20: 50, vol60: 60, trend: 0.9, composite: 0.99 }),
    ...Array.from({ length: 6 }, (_, i) => scored(`wild${i}`, { marketCap: 1e9, vol60: 60, trend: 0.6 })),
  ];
  const { safe, aggressive } = selectLists(rows, US, { companyKey });
  assert.deepEqual(tickers(safe), ['GOOGC', 'c1', 'c2', 'c3', 'c4']);
  assert.ok(!tickers(aggressive).includes('GOOG'));
  assert.equal(aggressive.length, 5);
  // The class that was listed before stays, also when the other one now ranks higher.
  assert.deepEqual(tickers(selectLists(rows, US, { companyKey, previous: { safe: [{ ticker: 'GOOGA' }] } }).safe), ['GOOGA', 'c1', 'c2', 'c3', 'c4']);
});

test('no company is in both lists, and every pick has a score', () => {
  const rows = scoreMembers(Array.from({ length: 60 }, (_, i) => member(`k${i}`, {
    sector: `S${i % 9}`, ret20: (i * 37) % 55 - 10, ret60: (i * 53) % 80 - 40, fromHigh: -((i * 29) % 75), vol60: 20 + (i * 31) % 70, marketCap: (60 - i) * 1e11, surge: 1 + (i % 7) / 3, sessions: i % 11 === 0 ? 120 : 270,
  })), KOSPI);
  const { safe, aggressive } = selectLists(rows, KOSPI);
  assert.equal(new Set([...tickers(safe), ...tickers(aggressive)]).size, 10);
  for (const row of [...safe, ...aggressive]) assert.ok(row.score >= 80 && row.score <= 100);
  for (const row of safe) assert.ok(row.ret20 <= 30 && row.sessions >= 240);
});

// --- Coverage ---------------------------------------------------------------------------------------

test('a market is ranked only when 60 % of its members have current bars, a 60-day return and a market cap', () => {
  const rows = (bars, long, caps) => Array.from({ length: 10 }, (_, i) => member(`m${i}`, { ret20: i < bars ? 1 : null, ret60: i < long ? 1 : null, marketCap: i < caps ? 1e12 : null }));
  assert.equal(coverageProblem(rows(6, 6, 6)), null);
  assert.equal(coverageProblem(rows(5, 10, 10)), 'only 5 of 10 members have current bars');
  assert.equal(coverageProblem(rows(10, 5, 10)), 'only 5 of 10 members have the close of 60 sessions ago');
  assert.equal(coverageProblem(rows(10, 10, 5)), 'only 5 of 10 members have a market cap');
  assert.equal(coverageProblem([]), 'only 0 of 0 members have current bars');
  assert.equal(MIN_COVERAGE, 0.6);
  assert.equal(SCORE_VERSION, 2);
});
