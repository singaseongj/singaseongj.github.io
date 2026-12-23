// src/data/marketTable.js
// The table of a market: one row per member of its index, with the figures that
// src/scoring/attractiveness.js scores. The members are the lists in data/indexes, the bars and
// valuation figures come from src/data/naverStock.js.
//
// The price figures are computed from the bars of the last 13 months with the checks of
// candleMetrics.js: bars that are not current give nothing, and a missing close is never a price
// of zero. A figure that cannot be computed is null.
import fs from 'node:fs/promises';
import path from 'node:path';
import { alignSeries, isPositivePrice, measureSeries, MAX_BAR_AGE_DAYS } from './candleMetrics.js';
import { FIGURES_FRESH_MS, exchangeClock, industryNames, stockBars, stockCode, stockFigures } from './naverStock.js';
import { median, sectorMedians } from '../scoring/attractiveness.js';

// The markets of the page, in the order they are measured. Each one is finished before the next one
// starts, so when the time budget runs out the first ones are complete. country gives the exchange
// clock and the currency.
export const MARKETS = Object.freeze({
  KOSPI: Object.freeze({ list: 'kospi200', country: 'KR' }),
  KOSDAQ: Object.freeze({ list: 'kosdaq100', country: 'KR' }),
  'NASDAQ 100': Object.freeze({ list: 'nasdaq100', country: 'US' }),
  'S&P 500': Object.freeze({ list: 'sp500', country: 'US' }),
});

const WINDOW_MONTHS = 13;
const HIGH_SESSIONS = 250;
const LONG_SESSIONS = 60;
// Sessions of the last 60 that a volatility or a mean trading value needs.
const MIN_LONG_SESSIONS = 40;
const MONTH_SESSIONS = 20;
const RECENT_SESSIONS = 5;
// The day's volume is taken as final half an hour after the close, because the feed is delayed.
const SETTLE_MINUTES = 30;
const LEADERS = 20;

const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => (isNumber(value) && value > 0 ? value : null);
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const dayOf = seconds => new Date(seconds * 1000).toISOString().slice(0, 10);

// Standard deviation of daily log returns, annualised, in %.
function volatility(returns) {
  const average = mean(returns);
  return Math.sqrt(mean(returns.map(r => (r - average) ** 2))) * Math.sqrt(252) * 100;
}

/** Start of the bar window, 13 months before a time in milliseconds. */
export function windowStart(nowMs) {
  const start = new Date(nowMs);
  start.setUTCMonth(start.getUTCMonth() - WINDOW_MONTHS);
  return start.getTime();
}

// ---------- Figures from the bars ----------

const NO_BAR_FIGURES = Object.freeze({
  close: null, day: null, sessions: null, ret5: null, ret20: null, ret60: null, fromHigh: null, vol20: null, vol60: null, surge: null,
});

/**
 * Price figures of a stock from its bars of the last 13 months (an aligned series, see alignSeries):
 *   close, day      the last close and its session ("YYYY-MM-DD")
 *   sessions        number of bars with a close
 *   ret5/20/60      change of the last close against the close 5, 20 and 60 sessions earlier, %
 *   fromHigh        last close against the highest close of the last 250 sessions, %. Null when one of
 *                   them is missing, because it could be the highest
 *   vol20, vol60    standard deviation of the last 20 and 60 daily log returns, annualised, %
 *   surge           mean trading value of the last 5 completed sessions over that of the last 60
 * Every figure is null, with the reason in unknownReason, when the bars are not current or a close
 * of the last 21 sessions is missing (measureSeries). The running session counts, with its price so
 * far, for all figures but surge: half a day of trading is no session's volume.
 */
export function barFigures(series, { now, country }) {
  const unknown = unknownReason => ({ ...NO_BAR_FIGURES, unknownReason });
  if (!series?.t?.length) return unknown('no bars');
  const clock = exchangeClock(country, now);
  const sessionDay = i => dayOf(series.t[i] + (series.gmtoffset ?? 0));
  const isToday = i => sessionDay(i).replaceAll('-', '') === clock.day;
  // Before the first trade of the day its bar has no close, or the last close with no volume.
  let n = series.c.length;
  if (isToday(n - 1) && (series.c[n - 1] === null || series.v[n - 1] === 0)) n -= 1;
  const c = series.c.slice(0, n);
  const v = series.v.slice(0, n);
  const measured = measureSeries({ ...series, c, v, t: series.t.slice(0, n) }, { now });
  if (measured.close === null) return unknown(measured.unknownReason ?? 'a close of the last 21 sessions is missing');

  const close = c[n - 1];
  const before = c[n - 1 - LONG_SESSIONS];
  const returns = [];
  for (let i = Math.max(1, n - LONG_SESSIONS); i < n; i += 1) {
    if (isPositivePrice(c[i]) && isPositivePrice(c[i - 1])) returns.push(Math.log(c[i] / c[i - 1]));
  }

  const year = c.slice(-HIGH_SESSIONS);
  const running = isToday(n - 1) && clock.minutes < clock.closeMinutes + SETTLE_MINUTES;
  const done = running ? n - 1 : n;
  const tradingValues = (from, to) => c.slice(from, to).map((price, i) => (isPositivePrice(price) && isNumber(v[from + i]) ? price * v[from + i] : null)).filter(isNumber);
  const recent = tradingValues(Math.max(0, done - RECENT_SESSIONS), done);
  const long = tradingValues(Math.max(0, done - LONG_SESSIONS), done);
  const usual = long.length >= MIN_LONG_SESSIONS ? mean(long) : 0;

  return {
    close,
    day: sessionDay(n - 1),
    sessions: c.filter(isPositivePrice).length,
    ret5: measured.ret5,
    ret20: measured.ret20,
    ret60: isPositivePrice(before) ? (close / before - 1) * 100 : null,
    fromHigh: year.every(isPositivePrice) ? (close / Math.max(...year) - 1) * 100 : null,
    // The last 21 closes are all there (measureSeries), so these are the returns of the last 20 sessions.
    vol20: volatility(returns.slice(-MONTH_SESSIONS)),
    vol60: returns.length >= MIN_LONG_SESSIONS ? volatility(returns) : null,
    surge: recent.length === RECENT_SESSIONS && usual > 0 ? mean(recent) / usual : null,
    unknownReason: null,
  };
}

// ---------- Figures from the valuation answers ----------

/**
 * Earnings per share over the price (0.1 is a PER of 10; negative for a loss), or null.
 * Naver gives the earnings of some US listings in another currency (PDD: yuan) or per another
 * share class (BRK.B: the class A share). When they are more than a factor of two away from the
 * PER given with them, the PER is used. Earnings above the price itself are taken as such a fault.
 */
export function earningsYield({ eps, per } = {}, price) {
  const fromPer = isNumber(per) && per > 0 ? 1 / per : null;
  let result = isNumber(eps) && isPositivePrice(price) ? eps / price : fromPer;
  if (result !== null && result > 0 && fromPer !== null && Math.abs(Math.log(result / fromPer)) > Math.log(2)) result = fromPer;
  return result !== null && result > 1 ? null : result;
}

/**
 * Shares bought by foreigners and institutions over the 5 newest days, at each day's close, as a
 * share of the market cap (Korean stocks), or null when one of the days is missing or the newest is
 * more than a week before the last bar.
 */
export function buyingFlow({ flows, marketCap } = {}, lastDay) {
  const newest = (Array.isArray(flows) ? flows : []).slice(0, RECENT_SESSIONS);
  if (newest.length < RECENT_SESSIONS || !positive(marketCap) || !lastDay) return null;
  if (newest.some(row => ![row.foreign, row.institution, row.close].every(isNumber))) return null;
  const flowDay = newest[0].date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  if (Date.parse(lastDay) - Date.parse(flowDay) > MAX_BAR_AGE_DAYS * 86_400_000) return null;
  return newest.reduce((sum, row) => sum + (row.foreign + row.institution) * row.close, 0) / marketCap;
}

// The US lists name some sectors differently for the same thing.
const GICS_NAMES = { Technology: 'Information Technology', Telecommunications: 'Communication Services', 'Basic Materials': 'Materials' };

// True for a company with a loss, false for one without, null when neither the earnings per share nor
// a PER above 0 is known. The sign holds in every currency and for every share class.
function hasLoss({ eps, per }) {
  if (isNumber(eps)) return eps < 0;
  return positive(per) === null ? null : false;
}

/**
 * One row of a market table. bars is the result of barFigures, figures of stockFigures (or null),
 * industries the industry names by number. attention gives { naverPopularity, googleNewsCount },
 * each null when it was not measured. gicsSector is the sector of a US member in the S&P 500 list.
 *
 * The sector of a Korean stock is its industry at Naver. The member lists have a sector for some of
 * them only, with other and broader names, so the two would split an industry: it is used only for a
 * stock without an industry. The sector of a US stock is the one of its member list.
 */
export function memberRow(member, { country, bars, figures, industries = {}, attention = {}, gicsSector = null }) {
  const known = figures ?? {};
  const yieldNow = earningsYield(known, bars.close);
  const own = typeof member.sector === 'string' && member.sector.trim() ? member.sector.trim() : null;
  const sector = (country === 'KR' ? industries[known.industry] ?? own : own ?? gicsSector) ?? null;
  return {
    ...bars,
    ticker: member.symbol,
    name: member.name,
    sector: country === 'US' && Object.hasOwn(GICS_NAMES, sector ?? '') ? GICS_NAMES[sector] : sector,
    figuresAt: known.fetchedAt ?? null,
    marketCap: positive(known.marketCap),
    earningsYield: yieldNow,
    loss: hasLoss(known),
    // A PER that belongs to a fault in the earnings is no figure to show either.
    per: yieldNow === null ? null : positive(known.per),
    forwardPer: positive(known.forwardPer),
    pbr: positive(known.pbr),
    dividendYield: isNumber(known.dividendYield) && known.dividendYield >= 0 ? known.dividendYield : null,
    targetUpside: positive(known.target) && bars.close !== null ? (known.target / bars.close - 1) * 100 : null,
    flow: country === 'KR' ? buyingFlow(known, bars.day) : null,
    naverPopularity: country === 'KR' && isNumber(attention.naverPopularity) ? attention.naverPopularity : null,
    // Only for Korea too: the pools have no count for a US stock, and the page says that US stocks have none.
    googleNewsCount: country === 'KR' ? positive(attention.googleNewsCount) : null,
  };
}

// ---------- Tables ----------

/**
 * The members of every market from the index lists in dir: { market: [{ symbol, name, sector }] }.
 * A list that cannot be read gives no members, so its market counts as not measured.
 */
export async function loadMembers(dir) {
  return Object.fromEntries(await Promise.all(Object.entries(MARKETS).map(async ([market, { list }]) => {
    let rows = [];
    try {
      rows = JSON.parse(await fs.readFile(path.join(dir, `${list}.json`), 'utf8'));
    } catch (err) {
      console.warn(`[TABLE] ${market}: the member list ${list}.json cannot be read (${err.message})`);
    }
    return [market, (Array.isArray(rows) ? rows : []).filter(row => typeof row?.symbol === 'string' && row.symbol && typeof row.name === 'string')];
  })));
}

/**
 * The table of every market: { market: rows }. The markets are measured one after the other, in the
 * order of MARKETS: a slow Naver then leaves the last ones unknown, not a part of each. A stock that is
 * in two indexes is asked for once. Within a market the bars come before the figures, because figures
 * of earlier days can stand in for them.
 * attentionOf(market, member) gives { naverPopularity, googleNewsCount }.
 */
export async function buildMarketTables(members, { client, cache, attentionOf = () => ({}), log = message => console.log(message) }) {
  const startMs = windowStart(client.now());
  const industriesByNumber = industryNames(client, cache); // one request, made along with the first market's
  const gics = new Map((members['S&P 500'] ?? []).map(member => [member.symbol, member.sector]));
  const codes = new Map();
  const bars = new Map();
  const figures = new Map();
  const tables = {};
  for (const [market, { country }] of Object.entries(MARKETS)) {
    const list = members[market] ?? [];
    const symbols = [...new Set(list.map(member => member.symbol))].filter(symbol => !codes.has(symbol));
    const each = (answers, ask) => Promise.all(symbols.map(async symbol => answers.set(symbol, await ask(symbol))));
    await each(codes, symbol => stockCode(client, symbol, cache));
    await each(bars, symbol => stockBars(client, symbol, codes.get(symbol), cache, { startMs }));
    await each(figures, symbol => stockFigures(client, symbol, codes.get(symbol), cache));
    const industries = await industriesByNumber;

    const now = client.now();
    tables[market] = list.map(member => {
      const series = bars.get(member.symbol);
      return memberRow(member, {
        country,
        bars: barFigures(series && alignSeries(series), { now, country }),
        figures: figures.get(member.symbol),
        industries,
        attention: attentionOf(market, member),
        gicsSector: gics.get(member.symbol) ?? null,
      });
    });
    log(describeTable(market, tables[market], now));
  }
  return tables;
}

// One log line per table, with the members that have no figures from the bars and why.
function describeTable(market, rows, now) {
  const unknown = rows.filter(row => row.ret20 === null);
  const reasons = unknown.slice(0, 8).map(row => `${row.ticker} (${row.unknownReason})`).join(', ');
  const old = rows.filter(row => row.figuresAt !== null && now - Date.parse(row.figuresAt) > FIGURES_FRESH_MS).length;
  return `[TABLE] ${market}: ${rows.length} members, ${rows.length - unknown.length} measured, ${rows.filter(row => row.marketCap !== null).length} with a market cap`
    + (old ? `, ${old} with older stored figures` : '')
    + (unknown.length ? `; unknown: ${reasons}${unknown.length > 8 ? ', ...' : ''}` : '');
}

// ---------- Market trends ----------

const round = value => (isNumber(value) ? Math.round(value * 100) / 100 : null);

/**
 * The entry of a market in data/market-trends.json, from the rows of scoreMembers: how many members
 * rose over 20 days, the median returns by sector (best first) and the leaders by trend, one per
 * company. Returns are in percent. nameOf(row) and companyKey(row) name a company.
 */
export function marketTrends(rows, { companyKey = row => row.ticker, nameOf = row => row.name } = {}) {
  const measured = rows.filter(row => row.ret20 !== null);
  const leaders = new Map(); // company -> its best row
  for (const row of rows.filter(entry => entry.trend !== null).sort((a, b) => b.trend - a.trend || a.ticker.localeCompare(b.ticker))) {
    if (leaders.size === LEADERS) break;
    if (!leaders.has(companyKey(row))) leaders.set(companyKey(row), row);
  }
  return {
    session: measured.map(row => row.day).sort().at(-1) ?? null,
    members: rows.length,
    measured: measured.length,
    up20: measured.filter(row => row.ret20 > 0).length,
    medianRet20: round(median(measured.map(row => row.ret20))),
    sectors: [...sectorMedians(rows)]
      .sort(([a, x], [b, y]) => y.ret20 - x.ret20 || a.localeCompare(b))
      .map(([name, sector]) => ({ name, members: sector.members, ret20: round(sector.ret20), ret60: round(sector.ret60) })),
    leaders: [...leaders.values()].map(row => ({
      name: nameOf(row),
      ticker: row.ticker,
      sector: row.sector,
      score: row.score,
      trend: Math.round(row.trend * 100),
      ret5: round(row.ret5),
      ret20: round(row.ret20),
      ret60: round(row.ret60),
      fromHigh: round(row.fromHigh),
      per: row.per,
      flags: row.flags,
    })),
  };
}
