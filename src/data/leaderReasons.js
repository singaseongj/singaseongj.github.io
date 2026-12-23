// src/data/leaderReasons.js
// The leading companies in data/market-trends.json, and the line of figures that aiselected.json gives as
// the reason of each. airecommendations.js shows an AI model the facts about them, and the model chooses
// and ranks. The reasons are written here and never by the model: its text could hold a cause, advice, a
// forecast or a figure in the wrong place, and no check finds every way to say one.
// Pure helpers: no network, no file access and no clock.

// Korean names of the US sectors, as on the page (SECTOR_NAMES in src/template.html).
const SECTOR_NAMES = new Map([
  ['Information Technology', '정보기술'],
  ['Health Care', '헬스케어'],
  ['Financials', '금융'],
  ['Consumer Discretionary', '경기소비재'],
  ['Consumer Staples', '필수소비재'],
  ['Communication Services', '커뮤니케이션'],
  ['Industrials', '산업재'],
  ['Energy', '에너지'],
  ['Materials', '소재'],
  ['Real Estate', '부동산'],
  ['Utilities', '유틸리티'],
  ['Technology', '기술'],
  ['Telecommunications', '통신'],
  ['Basic Materials', '기초소재'],
]);
const sectorName = name => SECTOR_NAMES.get(name) ?? name;

const text = value => (typeof value === 'string' ? value.trim() : '');
const numberOrNull = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// ---------------------------------------------------------------------------
// Companies
// ---------------------------------------------------------------------------

/** A ticker in the form of the published list: 005930 for 005930.KS and for the number 5930, and upper case. */
export function plainTicker(ticker) {
  const code = typeof ticker === 'number' ? String(ticker).padStart(6, '0') : text(ticker);
  return code.toUpperCase().replace(/\.K[SQ]$/, '');
}

const LEGAL_SUFFIX = /[,.]?\s+(?:Inc|Incorporated|Corp|Corporation|Company|Co|Ltd|Limited|plc|Group|Holdings?)\.?$/i;

// A company name without "(The)", "Inc." and the like.
function shortName(name) {
  let short = name.replace(/\s*\([^)]*\)/g, '').trim();
  while (LEGAL_SUFFIX.test(short)) short = short.replace(LEGAL_SUFFIX, '').trim();
  return short || name;
}

// One leader with what can be said about it, or null when it has no name, ticker or 20-day return.
// market is the name of its market, and median the 20-day return in the middle of that market.
function companyFrom(leader, market, sectors, median) {
  const name = text(leader?.name);
  const ticker = plainTicker(leader?.ticker);
  const ret20 = numberOrNull(leader?.ret20);
  if (!name || !ticker || ret20 === null) return null;
  const sector = sectors.find(entry => text(entry?.name) !== '' && entry.name === leader.sector && numberOrNull(entry.ret20) !== null);
  const per = numberOrNull(leader.per);
  return {
    name,
    ticker,
    market,
    markets: [market],
    returns: { 5: numberOrNull(leader.ret5), 20: ret20, 60: numberOrNull(leader.ret60) },
    fromHigh: numberOrNull(leader.fromHigh),
    per: per !== null && per > 0 ? per : null,
    // The move of the company's sector in the same market. Null when the file has none for it.
    // A sector is strong when it rose at least as much as the middle of its market.
    sector: sector ? {
      name: sectorName(sector.name),
      returns: { 20: sector.ret20, 60: numberOrNull(sector.ret60) },
      strong: median !== null && sector.ret20 > 0 && sector.ret20 >= median,
    } : null,
    flags: Array.isArray(leader.flags) ? leader.flags : [],
  };
}

/**
 * The leaders of several markets as one list without doubles: the first of each market, then
 * the second of each, and so on. markets is the `markets` object of data/market-trends.json.
 * A company that leads in two markets, or with two share classes, is one entry with the
 * figures of its first place, and its `markets` name both.
 */
export function leadersOf(markets, marketNames) {
  const lists = marketNames.map(market => {
    const { leaders, sectors, medianRet20 } = markets[market];
    return leaders.map(leader => companyFrom(leader, market, Array.isArray(sectors) ? sectors : [], numberOrNull(medianRet20))).filter(Boolean);
  });
  const companies = [];
  for (let place = 0; place < Math.max(...lists.map(list => list.length)); place += 1) {
    for (const company of lists.map(list => list[place]).filter(Boolean)) {
      const same = companies.find(({ ticker, name }) => ticker === company.ticker || shortName(name) === shortName(company.name));
      if (!same) companies.push(company);
      else if (!same.markets.includes(company.market)) same.markets.push(company.market);
    }
  }
  return companies;
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

// "+12.3%", "-3.1%" or "0.0%".
function percent(value) {
  const rounded = Math.round(value * 10) / 10 || 0; // "|| 0" turns -0 into 0
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}%`;
}

/** "조선 업종 20일 +8.8%", or "조선 업종 강세(20일 +8.8%)" for a strong sector. */
export const sectorFact = ({ name, returns, strong }) => (
  strong ? `${name} 업종 강세(20일 ${percent(returns[20])})` : `${name} 업종 20일 ${percent(returns[20])}`
);

/** A sector of data/market-trends.json as a fact, or null without a name or a 20-day return. */
export function sectorEntryFact(entry) {
  const name = text(entry?.name);
  return name && numberOrNull(entry.ret20) !== null ? sectorFact({ name: sectorName(name), returns: { 20: entry.ret20 } }) : null;
}

// The page's label of a stock that rose very fast (flag "hot").
const SURGE = '단기 급등';
// The label of a stock with less than a year of trading data, as on the page. Such a stock was listed
// recently or moved to another exchange, so no text says that it is newly listed.
const SHORT_HISTORY = '거래 자료 1년 미만';

/** What is known about a company, as short Korean phrases for the model. Unknown figures are left out. */
export function factsOf({ returns, fromHigh, per, sector, flags }) {
  const facts = [5, 20, 60].filter(days => returns[days] !== null).map(days => `${days}일 ${percent(returns[days])}`);
  if (fromHigh !== null) facts.push(`52주 최고가 대비 ${percent(fromHigh)}`);
  if (per !== null) facts.push(`PER ${per.toFixed(1)}배`);
  if (sector) facts.push(sectorFact(sector));
  if (flags.includes('hot')) facts.push(SURGE);
  if (flags.includes('new')) facts.push(SHORT_HISTORY);
  return facts;
}

/** The reason in the file: "20일 +12.3%, 60일 +30.1%, 조선 업종 강세(20일 +8.8%)". */
export function reasonOf({ returns, sector, flags }) {
  const parts = [20, 60].filter(days => returns[days] !== null).map(days => `${days}일 ${percent(returns[days])}`);
  if (sector) parts.push(sectorFact(sector));
  if (flags.includes('hot')) parts.push(SURGE);
  return parts.join(', ');
}
