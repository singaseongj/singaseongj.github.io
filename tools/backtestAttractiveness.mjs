// tools/backtestAttractiveness.mjs
// Replays the 매력점수 rules on past days and compares their picks with the ones the site published
// on the same days. It is run by hand and is not part of CI or of the publish job. It takes about a
// minute, most of it for the requests to Naver.
//
//   node tools/backtestAttractiveness.mjs [--history <folder>] [--from YYYY-MM-DD]
//
//   --history  a folder with one old recommendations.json per day, named YYYY-MM-DD.json. Without
//              it, the last version of each UTC day is read from the git history of this clone. A
//              shallow clone holds only a few days.
//   --from     the first day to replay (default: the first day of the history)
//
// On every session the tables are built from the bars up to that day with the functions the site
// uses (barFigures, memberRow, scoreMembers, selectLists) and with the same sectors, and yesterday's
// picks are passed on, so the rule that keeps picks works as on the site. A pick is bought at the
// close of the NEXT session and measured over the 20 sessions after it. So are the published picks.
// The output also tells whether a higher score came with a higher return: the rank correlation of the
// score of all members with their return minus the index over those 20 sessions.
//
// What the replay cannot know, and says in its output: the members of the index and their sectors are
// today's, value (PER, PBR, dividend, target price), searches, news and buying by foreigners have no
// past figures, and the market cap is today's number of shares at the past price.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alignSeries } from '../src/data/candleMetrics.js';
import { MARKETS, barFigures, loadMembers, memberRow, windowStart } from '../src/data/marketTable.js';
import {
  FUNDAMENTALS_CACHE_FILE, createNaverClient, exchangeClock, industryNames, parseBars, readFundamentals,
  stockBars, stockCode, stockFigures, writeFundamentals,
} from '../src/data/naverStock.js';
import { MARKET_RULES, MIN_COVERAGE, coverageProblem, percentileRanks, scoreMembers, selectLists } from '../src/scoring/attractiveness.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOLD = 20; // sessions a pick is measured over
const LISTS = [['safe', '안전주'], ['aggressive', '공격주']];
const COUNTRIES = { KR: 'Korea', US: 'US' };
// Published picks of a market that a day needs for a rank correlation of its own.
const MIN_RANKED_PICKS = 8;
const INDEX_CHARTS = { KOSPI: 'domestic/index/KOSPI', KOSDAQ: 'domestic/index/KOSDAQ', 'NASDAQ 100': 'foreign/index/.NDX', 'S&P 500': 'foreign/index/.INX' };

function option(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? null : process.argv[at + 1] ?? null;
}

// The published files as { day, data }, one per UTC day and oldest first.
function readHistory(folder) {
  if (folder) {
    return fs.readdirSync(folder).filter(file => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort().flatMap(file => {
      try {
        return [{ day: file.slice(0, 10), data: JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8')) }];
      } catch {
        return [];
      }
    });
  }
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const lastOfDay = new Map();
  for (const line of git('log', '--format=%H %ct', '--', 'recommendations.json').trim().split('\n').filter(Boolean)) {
    const [commit, seconds] = line.split(' ');
    const day = new Date(Number(seconds) * 1000).toISOString().slice(0, 10);
    if (!lastOfDay.has(day)) lastOfDay.set(day, commit); // git lists the newest first
  }
  return [...lastOfDay].reverse().flatMap(([day, commit]) => {
    try {
      return [{ day, data: JSON.parse(git('show', `${commit}:recommendations.json`)) }];
    } catch {
      return [];
    }
  });
}

const mean = values => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN);

/**
 * Rank correlation of two lists of numbers: 1 when both have the same order, -1 for opposite orders, about
 * 0 when one says nothing about the other. Equal values share their rank. null when one list has no order.
 */
export function rankCorrelation(a, b) {
  const deviations = values => {
    const ranks = percentileRanks(values);
    const average = mean(ranks);
    return ranks.map(rank => rank - average);
  };
  const [x, y] = [deviations(a), deviations(b)];
  const size = Math.sqrt(mean(x.map(d => d ** 2)) * mean(y.map(d => d ** 2)));
  return size > 0 ? mean(x.map((d, i) => d * y[i])) / size : null;
}

// An aligned series with the day of each bar ("YYYY-MM-DD").
function dated(series) {
  if (!series) return null;
  const aligned = alignSeries(series);
  return aligned.t ? { ...aligned, days: aligned.t.map(t => new Date((t + aligned.gmtoffset) * 1000).toISOString().slice(0, 10)) } : null;
}

// Number of bars up to and including a day.
function countUpTo(days, day) {
  let low = 0;
  let high = days.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (days[mid] <= day) low = mid + 1;
    else high = mid;
  }
  return low;
}

// What a pick chosen on `day` did over the next 20 sessions, or null when they are not over.
function outcome(stock, index, day) {
  if (!stock) return null;
  const start = countUpTo(stock.days, day);
  const closes = stock.c.slice(start, start + HOLD + 1);
  if (closes.length <= HOLD || closes.some(close => close === null)) return null;
  const indexAt = i => index.c[countUpTo(index.days, stock.days[i]) - 1];
  const returns = closes.slice(1).map((close, i) => Math.log(close / closes[i]));
  const average = mean(returns);
  return {
    excess: closes[HOLD] / closes[0] - indexAt(start + HOLD) / indexAt(start),
    vol: Math.sqrt(mean(returns.map(r => (r - average) ** 2)) * 252),
    worst: Math.min(...closes.map(close => close / closes[0] - 1)),
  };
}

// Collects the outcomes and the day-to-day changes of one list.
function tracker(bars, index) {
  const results = [];
  const replaced = [];
  let last = null;
  return {
    add(day, tickers) {
      if (last && tickers.length) replaced.push(tickers.filter(ticker => !last.has(ticker)).length / tickers.length);
      last = new Set(tickers);
      results.push(...tickers.map(ticker => outcome(bars.get(ticker), index, day)).filter(Boolean));
    },
    line() {
      if (!results.length) return 'no picks with 20 sessions after them';
      const percent = (value, digits = 0) => (Number.isFinite(value) ? `${(value * 100).toFixed(digits)} %` : '-');
      const signed = value => `${value >= 0 ? '+' : ''}${percent(value, 2)}`;
      return `excess ${signed(mean(results.map(r => r.excess))).padStart(8)}   beat the index ${percent(mean(results.map(r => Number(r.excess > 0)))).padStart(4)}`
        + `   volatility ${percent(mean(results.map(r => r.vol))).padStart(5)}   worst fall ${percent(mean(results.map(r => r.worst)), 1).padStart(7)}`
        + `   replaced per day ${percent(mean(replaced)).padStart(4)}   (${results.length} picks)`;
    },
  };
}

async function main() {
  const started = Date.now();
  const history = readHistory(option('history'));
  const from = option('from') ?? history[0]?.day;
  if (!from) throw new Error('no published files found; pass --history <folder> or --from YYYY-MM-DD');
  const published = new Map(history.map(({ day, data }) => [day, data]));

  // Bars from 13 months before the first day, for the members, the published picks and the indexes.
  const members = await loadMembers(path.join(ROOT, 'data', 'indexes'));
  const gics = new Map(members['S&P 500'].map(member => [member.symbol, member.sector]));
  const tickersIn = data => Object.keys(MARKETS).flatMap(market => LISTS.flatMap(([list]) => (data?.[market]?.[list] ?? []).map(item => item?.ticker).filter(Boolean)));
  const symbols = [...new Set([...Object.values(members).flat().map(member => member.symbol), ...history.flatMap(({ data }) => tickersIn(data))])];
  const client = createNaverClient();
  const cacheFile = path.join(ROOT, FUNDAMENTALS_CACHE_FILE);
  const cache = await readFundamentals(cacheFile);
  const startMs = windowStart(Date.parse(`${from}T00:00:00Z`));
  const bars = new Map(await Promise.all(symbols.map(async symbol => [symbol, dated(await stockBars(client, symbol, await stockCode(client, symbol, cache), cache, { startMs }))])));
  const stamp = (country, ms) => `${exchangeClock(country, ms).day}0000`;
  const indexes = new Map(await Promise.all(Object.entries(INDEX_CHARTS).map(async ([market, chart]) => {
    const { country } = MARKETS[market];
    const url = `https://api.stock.naver.com/chart/${chart}/day?startDateTime=${stamp(country, startMs)}&endDateTime=${stamp(country, Date.now() + 86_400_000)}`;
    return [market, dated(parseBars(await client.getJson(url), country, Date.now()))];
  })));
  const industries = await industryNames(client, cache);
  const today = new Map(await Promise.all(Object.values(members).flat().map(async ({ symbol }) => [symbol, await stockFigures(client, symbol, await stockCode(client, symbol, cache), cache)])));
  await writeFundamentals(cache, { file: cacheFile });
  console.log(`Bars for ${[...bars.values()].filter(Boolean).length} of ${symbols.length} stocks after ${Math.round((Date.now() - started) / 1000)} s\n`);

  // The days to replay: those with 20 sessions after the day the pick is bought.
  const sessionsOf = new Map(Object.keys(MARKETS).map(market => {
    const days = indexes.get(market)?.days ?? [];
    return [market, days.filter((day, i) => day >= from && i + 1 + HOLD < days.length)];
  }));
  const chosen = [...sessionsOf.values()].flat().sort();
  const measured = [...sessionsOf].filter(([, sessions]) => sessions.length).map(([market]) => indexes.get(market).days.at(-1)).sort();
  console.log(`매력점수 rules (without value, searches, news and foreign buying) against the published picks.
Period: picks chosen from ${chosen[0] ?? from} to ${chosen.at(-1) ?? '-'}, followed until ${measured.at(-1) ?? '-'}.
Every pick is bought at the close of the session after it was chosen and measured over ${HOLD} sessions:
return minus the index, share of picks above the index, annualised volatility, deepest fall below the
buying price, and the share of a list that is new from one session to the next.
Survivorship bias: today's index members are used on every past day. Companies that fell out of an index
are missing and later winners are in, so the returns of the rules look better than they could have been.
Market caps are today's shares at the past price, and sectors are today's.
Volatility, falls and replacement are the figures to compare; none of this says what comes next.\n`);

  // Rank correlations of one day and market each, by country: of the replayed score of all members, and
  // of the published score of the picks.
  const correlations = Object.fromEntries(Object.keys(COUNTRIES).map(country => [country, { rules: [], published: [] }]));
  for (const [market, { country }] of Object.entries(MARKETS)) {
    const index = indexes.get(market);
    if (!index) {
      console.log(`${market}: no index bars, left out`);
      continue;
    }
    const rules = MARKET_RULES[market];
    const replay = Object.fromEntries(LISTS.map(([list]) => [list, tracker(bars, index)]));
    const site = Object.fromEntries(LISTS.map(([list]) => [list, tracker(bars, index)]));
    const sessions = sessionsOf.get(market);
    if (!sessions.length) {
      console.log(`${market}: no session since ${from} has ${HOLD} sessions after it; pass an earlier --from`);
      continue;
    }
    // Adds the correlation of [ticker, score] pairs with what the stocks did after `day`.
    const correlate = (into, day, scores, atLeast) => {
      const pairs = scores.filter(([, score]) => Number.isFinite(score))
        .map(([ticker, score]) => [score, outcome(bars.get(ticker), index, day)?.excess]).filter(([, excess]) => Number.isFinite(excess));
      const value = pairs.length < atLeast ? null : rankCorrelation(pairs.map(([score]) => score), pairs.map(([, excess]) => excess));
      if (value !== null) into.push(value);
    };
    let previous = null;
    let left = 0;
    for (const day of sessions) {
      // Eight hours after noon at the exchange: the session is over.
      const now = (index.t[countUpTo(index.days, day) - 1] + 8 * 3600) * 1000;
      const oldest = windowStart(now) / 1000;
      const rows = members[market].map(member => {
        const stock = bars.get(member.symbol);
        const end = stock ? countUpTo(stock.days, day) : 0;
        let start = Math.max(0, end - 300);
        while (start < end && stock.t[start] < oldest) start += 1;
        const cut = end > start ? { c: stock.c.slice(start, end), v: stock.v.slice(start, end), t: stock.t.slice(start, end), gmtoffset: stock.gmtoffset, lastTradeTime: null } : null;
        const figures = barFigures(cut, { now, country });
        const lastClose = stock?.c.at(-1);
        const { marketCap: cap = null, industry = null } = today.get(member.symbol) ?? {};
        const marketCap = cap && lastClose && figures.close ? cap / lastClose * figures.close : null;
        return memberRow(member, { country, bars: figures, figures: { marketCap, industry }, industries, gicsSector: gics.get(member.symbol) ?? null });
      });
      if (coverageProblem(rows)) {
        left += 1;
        continue;
      }
      const scored = scoreMembers(rows, rules);
      const lists = selectLists(scored, rules, { previous, companyKey: row => row.name });
      previous = lists;
      const items = LISTS.map(([list]) => {
        const picks = published.get(day)?.[market]?.[list];
        return (Array.isArray(picks) ? picks : []).filter(item => item?.ticker);
      });
      LISTS.forEach(([list], i) => {
        replay[list].add(day, lists[list].map(row => row.ticker));
        if (items[i].length) site[list].add(day, items[i].map(item => item.ticker));
      });
      correlate(correlations[country].rules, day, scored.map(row => [row.ticker, row.score]), scored.length * MIN_COVERAGE);
      correlate(correlations[country].published, day, items.flat().map(item => [item.ticker, item.score]), MIN_RANKED_PICKS);
    }
    console.log(`${market}: ${sessions.length - left} sessions, ${sessions[0]} to ${sessions.at(-1)}${left ? `, ${left} left out for lack of bars` : ''}`);
    for (const [list, label] of LISTS) {
      console.log(`  ${label}  rules      ${replay[list].line()}\n          published  ${site[list].line()}`);
    }
  }

  console.log(`\nRank correlation of 매력점수 with the return minus the index over the ${HOLD} sessions after the buying day
(1: the same order, 0: no relation, -1: the opposite order). Mean of the values of all days and markets:`);
  for (const [country, label] of Object.entries(COUNTRIES)) {
    const text = values => (values.length ? `${mean(values) >= 0 ? '+' : ''}${mean(values).toFixed(2)} (${values.length} market days)` : 'too few picks');
    console.log(`  ${label.padEnd(6)} rules, all members  ${text(correlations[country].rules)}   published picks  ${text(correlations[country].published)}`);
  }
  console.log(`\nDone in ${Math.round((Date.now() - started) / 1000)} s (${client.stats.requests} requests, ${client.stats.failed} failed).`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('[backtest] failed:', err?.message || err);
    process.exitCode = 1;
  });
}
