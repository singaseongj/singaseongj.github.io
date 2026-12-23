// src/scoring/attractiveness.js
// 매력점수 (version 2) and the choice of the 안전주 and 공격주 lists. Pure functions: no network, no
// files, no clock. The rows come from src/data/marketTable.js, one per member of an index.
//
// The score describes a company today by its rank among the members of its own market:
//   trend 45 %      returns over 60 and 20 days, distance from the high, its sector, buying by
//                   foreigners and institutions (Korea)
//   value 15 %      earnings, expected earnings, book value, dividend and target price per price
//   stability 20 %  low volatility over 60 days, and size
//   attention 20 %  trading value now against its own average, Naver searches, news
// It does not predict a return: over 2026 neither this score nor the earlier one did (see
// tools/backtestAttractiveness.mjs). What the rules do hold is that 안전주 are large and move less
// than 공격주, and that the lists change little from day to day.
//
// A row has these fields, each a finite number or null for unknown, percent where noted:
//   ret5, ret20, ret60, fromHigh, vol20, vol60, targetUpside, dividendYield (%), sessions, surge,
//   flow, marketCap, earningsYield, per, forwardPer, pbr, naverPopularity (0-1), googleNewsCount
// and ticker, name and sector (a string or null). Unknown is never read as zero.
import { SCORE_MIN, SCORE_MAX } from '../../tools/validate-recs.js';

export const SCORE_VERSION = 2;
// Picks per list, picks of one sector in a list, and the rank down to which a pick of the previous
// file keeps its place.
export const LIST_SIZE = 5;
export const MAX_PER_SECTOR = 2;
export const KEEP_RANK = 12;
// A market is scored only when at least this share of its members could be measured.
export const MIN_COVERAGE = 0.6;
// A sector counts (its median return, the market trend list) with at least this many members.
export const MIN_SECTOR_MEMBERS = 3;

/**
 * hot: a 20-day rise above this many percent is a surge. A 안전주 must be one of the safeTop largest
 * members (Korea), or be worth at least safeMinCap dollars (US).
 */
export const MARKET_RULES = Object.freeze({
  KOSPI: Object.freeze({ hot: 30, safeTop: 40 }),
  KOSDAQ: Object.freeze({ hot: 30, safeTop: 45 }),
  'S&P 500': Object.freeze({ hot: 20, safeMinCap: 1e11 }),
  'NASDAQ 100': Object.freeze({ hot: 20, safeMinCap: 1e11 }),
});
const SAFE_MIN_SESSIONS = 240; // about a year of trading: a newer stock is no 안전주
const SAFE_MAX_FALL = -60; // % from the highest close
const AGGRESSIVE_MIN_TREND = 0.5;
// Below this volatility over 20 days (%, annualised) a price does not follow its market any more. It is
// the price of a takeover offer: the stock jumped once and has stood still since. Among all members
// since early 2025 only such a stock and a suspended one were below it, and the next calmest was above 5.
const MIN_LIVE_VOLATILITY = 5;

const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// ---------- Ranks and means ----------

/**
 * Percentile rank of each value among the known values: 0 for the lowest, 1 for the highest, the
 * mean rank for equal values and 0.5 for a single one. An unknown value has no rank (null).
 */
export function percentileRanks(values) {
  const known = values.map((value, index) => ({ value, index })).filter(({ value }) => isNumber(value));
  known.sort((a, b) => a.value - b.value);
  const ranks = new Array(values.length).fill(null);
  const last = known.length - 1;
  for (let from = 0; from <= last;) {
    let to = from;
    while (to < last && known[to + 1].value === known[from].value) to += 1;
    const rank = last === 0 ? 0.5 : (from + to) / 2 / last;
    for (; from <= to; from += 1) ranks[known[from].index] = rank;
  }
  return ranks;
}

/**
 * Weighted mean of [weight, value] pairs over the known values, as { value, count }. The weights of
 * unknown values are left out, so what is missing neither raises nor lowers the result.
 */
export function weightedMean(parts) {
  const known = parts.filter(([, value]) => isNumber(value));
  const weight = known.reduce((sum, [w]) => sum + w, 0);
  return {
    value: known.length ? known.reduce((sum, [w, value]) => sum + w * value, 0) / weight : null,
    count: known.length,
  };
}

/** Quantile (0-1) of the known values, interpolated between neighbours, or null without any. */
export function quantile(values, share) {
  const known = values.filter(isNumber).sort((a, b) => a - b);
  if (!known.length) return null;
  const place = (known.length - 1) * share;
  const low = Math.floor(place);
  const high = Math.min(low + 1, known.length - 1);
  return known[low] + (known[high] - known[low]) * (place - low);
}

export const median = values => quantile(values, 0.5);

/**
 * Sectors with at least three members whose 20-day return is known, as a Map of
 * sector -> { members, ret20, ret60 }, where the returns are medians in percent.
 */
export function sectorMedians(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.sector || !isNumber(row.ret20)) continue;
    groups.set(row.sector, [...(groups.get(row.sector) ?? []), row]);
  }
  return new Map([...groups]
    .filter(([, members]) => members.length >= MIN_SECTOR_MEMBERS)
    .map(([sector, members]) => [sector, {
      members: members.length,
      ret20: median(members.map(row => row.ret20)),
      ret60: median(members.map(row => row.ret60)),
    }]));
}

/**
 * Why a market cannot be ranked, or null when it can: at least MIN_COVERAGE of its members need a
 * 20-day and a 60-day return, without which there is no trend, and as many a market cap, because the
 * size of a 안전주 is a rank as well.
 */
export function coverageProblem(rows) {
  for (const [field, text] of [['ret20', 'current bars'], ['ret60', 'the close of 60 sessions ago'], ['marketCap', 'a market cap']]) {
    const known = rows.filter(row => isNumber(row[field])).length;
    if (!rows.length || known / rows.length < MIN_COVERAGE) return `only ${known} of ${rows.length} members have ${text}`;
  }
  return null;
}

// ---------- Score ----------

/** The composite (0-1) on the 80-100 scale of the page: 0.2 and less is 80, 0.8 and more is 100. */
export function toScore(composite) {
  if (!isNumber(composite)) return null;
  return Math.round(SCORE_MIN + (SCORE_MAX - SCORE_MIN) * clamp((composite - 0.2) / 0.6, 0, 1));
}

/** "hot" for a stock that has surged over 20 days, "new" for one listed for less than a year. */
export function flagsOf(row, { hot }) {
  return [
    ...(isNumber(row.ret20) && row.ret20 > hot ? ['hot'] : []),
    ...(isNumber(row.sessions) && row.sessions < SAFE_MIN_SESSIONS ? ['new'] : []),
  ];
}

// The dividend yield to rank: a company with other figures and none given pays no dividend.
function rankedDividend(row) {
  if (isNumber(row.dividendYield)) return row.dividendYield;
  return [row.earningsYield, row.forwardPer, row.pbr].some(isNumber) ? 0 : null;
}

/**
 * The rows of one market with sectorRet20 (%), the components trend, value, stability and attention
 * (0-1 or null), the composite, the 매력점수 (80-100 or null) and the flags.
 * There is no trend without ret20 and ret60 or for a price that stands still (MIN_LIVE_VOLATILITY), no
 * value with fewer than two figures, no stability without vol60, and no score without trend and
 * stability. A stock without a trend is in no list and among no leaders.
 */
export function scoreMembers(rows, rules) {
  const { hot } = rules;
  const sectors = sectorMedians(rows);
  const rank = read => percentileRanks(rows.map(read));
  const inverse = value => (isNumber(value) && value > 0 ? 1 / value : null);
  const p = {
    ret60: rank(row => row.ret60),
    // A rise beyond the surge limit earns nothing more here, and is damped below.
    ret20: rank(row => (isNumber(row.ret20) ? Math.min(row.ret20, hot) : null)),
    fromHigh: rank(row => row.fromHigh),
    sector: rank(row => sectors.get(row.sector)?.ret20),
    flow: rank(row => row.flow),
    earnings: rank(row => row.earningsYield),
    forward: rank(row => inverse(row.forwardPer)),
    book: rank(row => inverse(row.pbr)),
    dividend: rank(rankedDividend),
    target: rank(row => row.targetUpside),
    vol60: rank(row => row.vol60),
    marketCap: rank(row => row.marketCap),
    surge: rank(row => row.surge),
    news: rank(row => row.googleNewsCount),
  };
  return rows.map((row, i) => {
    let trend = null;
    const frozen = isNumber(row.vol20) && row.vol20 < MIN_LIVE_VOLATILITY;
    if (isNumber(row.ret20) && isNumber(row.ret60) && !frozen) {
      trend = weightedMean([[0.30, p.ret60[i]], [0.20, p.ret20[i]], [0.20, p.fromHigh[i]], [0.20, p.sector[i]], [0.10, p.flow[i]]]).value;
      trend *= 1 - 0.5 * clamp((row.ret20 - hot) / hot, 0, 1);
    }
    const figures = weightedMean([[0.35, p.earnings[i]], [0.15, p.forward[i]], [0.25, p.book[i]], [0.10, p.dividend[i]], [0.15, p.target[i]]]);
    const value = figures.count >= 2 ? figures.value : null;
    const stability = isNumber(row.vol60) ? weightedMean([[0.65, 1 - p.vol60[i]], [0.35, p.marketCap[i]]]).value : null;
    const attention = weightedMean([[0.60, p.surge[i]], [0.25, row.naverPopularity], [0.15, p.news[i]]]).value;
    const composite = trend === null || stability === null
      ? null
      : weightedMean([[0.45, trend], [0.15, value], [0.20, stability], [0.20, attention]]).value;
    return {
      ...row,
      sectorRet20: sectors.get(row.sector)?.ret20 ?? null,
      trend, value, stability, attention, composite,
      score: toScore(composite),
      flags: flagsOf(row, rules),
    };
  });
}

// ---------- Lists ----------

// The limits a market sets for its lists: its volatility quantiles and the size of a 안전주.
function listLimits(rows, rules) {
  const vols = rows.map(row => row.vol60);
  const caps = rows.map(row => row.marketCap).filter(isNumber).sort((a, b) => b - a);
  return {
    hot: rules.hot,
    volMedian: quantile(vols, 0.5),
    volUpper: quantile(vols, 0.75),
    // One session missing in the bars of a whole market leaves every distance from the high unknown. A stock
    // without the figure then passes the rule about it, because dropping the rule would drop the volatility
    // limit first.
    highsKnown: rows.filter(row => isNumber(row.fromHigh)).length >= MIN_COVERAGE * rows.length,
    // The smallest market cap of a 안전주, with room for `widen` times as many or as small ones.
    minCap(widen) {
      if (isNumber(rules.safeMinCap)) return rules.safeMinCap / widen;
      return caps.length ? caps[Math.min(caps.length, Math.round(rules.safeTop * widen)) - 1] : Infinity;
    },
  };
}

// A list that is not full is filled by giving up one rule after the other, in this order.
const SAFE_STEPS = [
  { calm: true, nearHigh: true, widen: 1 },
  { calm: false, nearHigh: true, widen: 1, note: 'the volatility limit is dropped' },
  { calm: false, nearHigh: false, widen: 1, note: 'the limit on the fall from the high is dropped' },
  { calm: false, nearHigh: false, widen: 1.5, note: 'the size limit is widened by half' },
];
const AGGRESSIVE_STEPS = [
  { strong: true, lively: true },
  { strong: false, lively: true, note: 'the trend limit is dropped' },
  { strong: false, lively: false, note: 'the volatility limit is dropped' },
];

// A 안전주 is large, has not surged, has traded for a year, moves no more than most of its market
// and has not lost most of its price. The surge and listing rules are never given up.
function isSafe(row, limits, step = SAFE_STEPS[0]) {
  return isNumber(row.composite)
    && isNumber(row.marketCap) && row.marketCap >= limits.minCap(step.widen)
    && row.ret20 <= limits.hot
    && row.sessions >= SAFE_MIN_SESSIONS
    && (!step.calm || row.vol60 <= limits.volUpper)
    && (!step.nearHigh || (isNumber(row.fromHigh) ? row.fromHigh >= SAFE_MAX_FALL : !limits.highsKnown));
}

// A 공격주 is any other member that rises and moves more than half of its market.
function isAggressive(row, limits, step = AGGRESSIVE_STEPS[0]) {
  return isNumber(row.composite)
    && !isSafe(row, limits)
    && (!step.strong || row.trend >= AGGRESSIVE_MIN_TREND)
    && (!step.lively || row.vol60 >= limits.volMedian);
}

/**
 * Fills a list up to LIST_SIZE picks from candidates in rank order: first those of the previous file
 * (`keep`, a Set of tickers) that rank in the top KEEP_RANK, then the best others. A list holds one
 * entry per company (companyKey(row)), none of a company in `taken`, and at most MAX_PER_SECTOR of a
 * sector. `picks` are chosen already, and `better` candidates rank before the given ones.
 */
export function pickList(candidates, { keep = new Set(), taken = new Set(), companyKey = row => row.ticker, picks = [], better = 0 } = {}) {
  const list = [...picks];
  const kept = candidates.slice(0, Math.max(0, KEEP_RANK - better)).filter(row => keep.has(row.ticker));
  for (const row of [...kept, ...candidates]) {
    if (list.length === LIST_SIZE) break;
    const company = companyKey(row);
    if (taken.has(company) || list.some(pick => companyKey(pick) === company)) continue;
    if (row.sector && list.filter(pick => pick.sector === row.sector).length >= MAX_PER_SECTOR) continue;
    list.push(row);
  }
  return list;
}

// Ranks the rows that pass the rules and picks from them. While the list is not full, it is filled
// up with the rows that pass with one rule less, which never take the place of a row that needs none.
function fillList(rows, { steps, passes, rankValue, label, log, ...pickOptions }) {
  const ranked = new Set();
  let picks = [];
  for (const step of steps) {
    if (step.note) log(`${label}: ${picks.length} of ${LIST_SIZE} picks; ${step.note}`);
    const added = rows.filter(row => !ranked.has(row) && passes(row, step));
    added.sort((a, b) => rankValue(b) - rankValue(a) || a.ticker.localeCompare(b.ticker));
    picks = pickList(added, { ...pickOptions, picks, better: ranked.size });
    if (picks.length === LIST_SIZE) return picks;
    for (const row of added) ranked.add(row);
  }
  log(`${label}: only ${picks.length} of ${LIST_SIZE} picks`);
  return picks;
}

const tickersOf = list => new Set((Array.isArray(list) ? list : []).map(item => item?.ticker).filter(Boolean));

/**
 * The two lists of a market as { safe, aggressive }, from the rows of scoreMembers.
 * previous is the market of the previous file ({ safe, aggressive } of items with a ticker) and is
 * given only when that file has SCORE_VERSION: a list picked by other rules is not held on to.
 */
export function selectLists(rows, rules, { previous = null, companyKey = row => row.ticker, market = '', log = () => {} } = {}) {
  const limits = listLimits(rows, rules);
  const safe = fillList(rows, {
    steps: SAFE_STEPS,
    passes: (row, step) => isSafe(row, limits, step),
    rankValue: row => row.composite + 0.25 * row.stability,
    keep: tickersOf(previous?.safe),
    companyKey, log, label: `${market} 안전주`,
  });
  const aggressive = fillList(rows, {
    steps: AGGRESSIVE_STEPS,
    passes: (row, step) => isAggressive(row, limits, step),
    rankValue: row => row.composite + 0.25 * row.trend,
    keep: tickersOf(previous?.aggressive),
    taken: new Set(safe.map(companyKey)),
    companyKey, log, label: `${market} 공격주`,
  });
  return { safe, aggressive };
}
