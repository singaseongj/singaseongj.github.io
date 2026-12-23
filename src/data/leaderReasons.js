// src/data/leaderReasons.js
// The facts about a leading company in data/market-trends.json and the news headlines, and
// the check that a one-line Korean reason uses nothing else. airecommendations.js gives the
// facts to an AI model, which chooses companies and writes a reason for each. A reason that
// fails the check is replaced by plainReason. Pure helpers: no network, no file access and
// no clock.
//
// A reason is read word by word. Its figures must be figures of the company, with their
// period and sign. Every other word must be in WORDS, which holds words that describe a
// price move, each with the condition under which it is true. A word that is not there fails
// the reason. So a cause ("HBM 수요"), an opinion, advice or a forecast cannot pass, whether
// the model invented it or a headline asked for it.

const MAX_REASON_LENGTH = 80;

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
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
function companyFrom(leader, market, sectors) {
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
    sector: sector ? { name: sectorName(sector.name), returns: { 20: sector.ret20, 60: numberOrNull(sector.ret60) } } : null,
    flags: Array.isArray(leader.flags) ? leader.flags : [],
    headlines: [],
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
    const { leaders, sectors } = markets[market];
    return leaders.map(leader => companyFrom(leader, market, Array.isArray(sectors) ? sectors : [])).filter(Boolean);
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
// Headlines
// ---------------------------------------------------------------------------

// Company names that are also ordinary words. A headline with the word is not taken as news about the company.
const ORDINARY_WORDS = new Set([
  'Block', 'Booking', 'Carnival', 'Coherent', 'Dover', 'Everest', 'Hartford', 'Nasdaq', 'Progressive', 'Southern', 'Tapestry', 'Target', 'Waters',
]);
const PARTICLE_AFTER_NAME = '(?:이|가|은|는|을|를|의|와|과|도|에|로|으로|에서|만)?';

/**
 * True when a headline names a company: its name stands alone in the title, or is followed
 * by a Korean particle. "두산에너빌리티" does not name "두산". Names of fewer than 3 Korean
 * or 5 Latin letters, and names that are ordinary words, are too easily something else.
 */
export function headlineNames(title, name) {
  const short = shortName(name);
  if (ORDINARY_WORDS.has(short) || short.length < (/[가-힣]/.test(short) ? 3 : 5)) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}&])${escapeRegExp(short)}${PARTICLE_AFTER_NAME}(?![\\p{L}\\p{N}&])`, 'u').test(title);
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

// "+12.3%", "-3.1%" or "0.0%".
function percent(value) {
  const rounded = Math.round(value * 10) / 10 || 0; // "|| 0" turns -0 into 0
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}%`;
}

/** "조선 업종 20일 +8.8%" for a sector with its returns. */
export const sectorFact = ({ name, returns }) => `${name} 업종 20일 ${percent(returns[20])}`;

/** A sector of data/market-trends.json as a fact, or null without a name or a 20-day return. */
export function sectorEntryFact(entry) {
  const name = text(entry?.name);
  return name && numberOrNull(entry.ret20) !== null ? sectorFact({ name: sectorName(name), returns: { 20: entry.ret20 } }) : null;
}

// The label of a stock with less than a year of trading data, as on the page. Such a stock was listed
// recently or moved to another exchange, so no text says that it is newly listed.
const SHORT_HISTORY = '거래 자료 1년 미만';

// The last close is the highest of the last 52 weeks.
const isNewHigh = ({ fromHigh }) => fromHigh !== null && fromHigh > -0.05;

/** Everything a reason may say about a company, as short Korean phrases. Unknown figures are left out. */
export function factsOf(company) {
  const { returns, fromHigh, per, sector, flags } = company;
  const facts = [5, 20, 60].filter(days => returns[days] !== null).map(days => `${days}일 ${percent(returns[days])}`);
  if (isNewHigh(company)) facts.push('52주 신고가');
  else if (fromHigh !== null) facts.push(`52주 최고가 대비 ${percent(fromHigh)}`);
  if (per !== null) facts.push(`PER ${per.toFixed(1)}배`);
  if (sector) facts.push(sectorFact(sector));
  if (flags.includes('hot')) facts.push('단기 급등');
  if (flags.includes('new')) facts.push(SHORT_HISTORY);
  return facts;
}

/** A reason made of the facts alone: "20일 +12.3%, 60일 +30.1%, 조선 업종 강세(20일 +8.8%)". */
export function plainReason({ returns, sector }) {
  const parts = [20, 60].filter(days => returns[days] !== null).map(days => `${days}일 ${percent(returns[days])}`);
  if (sector) {
    const move = percent(sector.returns[20]);
    const direction = { '+': '강세', '-': '약세' }[move[0]] ?? '보합';
    parts.push(`${sector.name} 업종 ${direction}(20일 ${move})`);
  }
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// The check of a reason
// ---------------------------------------------------------------------------

// A reason on one line, with plain signs. Anything but text becomes ''.
function cleanReason(value) {
  return text(value).normalize('NFC')
    .replace(/[−–－]/g, '-').replace(/＋/g, '+').replace(/％/g, '%').replace(/，/g, ',')
    .replace(/\s+/g, ' ');
}

// What may follow a word: particles and endings (강세로, 상승이며, 올랐고) and the past and present
// forms of 하다 (상승했고, 반등하며). The future forms (상승할, 오를) are left out on purpose.
const ENDING = '(?:으?로|이?며|으며|이?고|이?다|입니다|습니다|이?지만|음|임|에서|에도|에|은|는|이|가|을|를|의|와|과|도|까지'
  + '|했(?:고|다|으며|습니다|지만)|하(?:며|고|면서|는)|한|해|함|중(?:이며|이다|입니다|임)?)?';
const word = (stems, holds = () => true) => ({ pattern: new RegExp(`^(?:${stems})${ENDING}$`), holds });

const known = returns => Object.values(returns).filter(value => value !== null);

// The words a reason may use, with the condition under which each is true. `value` is the return the
// word stands next to, or the 20-day return, and `subject` is the company or its sector.
const WORDS = [
  word('강세|상승세?|오름세|올랐|오르|오른|올라', ({ value }) => value > 0),
  word('약세|하락세?|내림세|내렸|내리|내린|내려', ({ value }) => value < 0),
  word('보합세?', ({ value }) => Math.abs(value) < 0.05),
  word('급등세?', ({ value }) => value >= 10),
  word('급락세?', ({ value }) => value <= -10),
  word('반등|회복', ({ subject: { returns } }) => (
    (returns[5] > 0 && (returns[20] < 0 || returns[60] < 0)) || (returns[20] > 0 && returns[60] < 0)
  )),
  word('모두|지속|유지|이어(?:가|간|감|지|진|져|졌)', ({ subject: { returns } }) => (
    known(returns).every(value => value > 0) || known(returns).every(value => value < 0)
  )),
  word('함께|동반|나란히', ({ company: { returns, sector } }) => sector !== null && returns[20] * sector.returns[20] > 0),
  // These two are known for the company only, not for its sector.
  word('신고가', ({ subject, company }) => subject === company && isNewHigh(company)),
  word('최고가|고점|근접|부근', ({ subject, company }) => subject === company && company.fromHigh !== null && company.fromHigh >= -5),
  word('보도|뉴스|기사|소식|제목', ({ quoted }) => quoted),
  word('업종|섹터|최근|단기|주가|종가|수익률|등락률|거래일|기준|흐름|모습|수준|기록|가운데|속|중|후|뒤|이후'),
  word('또한|그리고|및|반면|다만|하지만|있|보이|보인|보임|보여|보였'),
  // A particle that follows a figure: "+12.3%로".
  { pattern: /^(?:으?로|이?며|이?고|이?다|입니다|의|을|를|이|가|은|는|도|에|에도|에서|과|와|까지)$/, holds: () => true },
];

const NUMBER = '([+-]?)\\s*(\\d+(?:\\.\\d+)?)\\s*';
const RETURN = new RegExp(`^(5|20|60)\\s*(?:거래)?일\\s*(?:간|동안|수익률|등락률|기준)?(?:은|는|이)?[\\s(]*${NUMBER}%`);
const FROM_HIGH = new RegExp(`^(?:52주\\s*)?(?:최고가|고점)\\s*대비\\s*${NUMBER}%`);
const PER = new RegExp(`^PER(?:은|는|이)?\\s*${NUMBER}배`, 'i');
const HISTORY = new RegExp(`^${SHORT_HISTORY.replaceAll(' ', '\\s*')}`);
const FALLING = /^\s*(?:하락|내렸|내린|내려|약세|급락)/;

// True when a figure in the text is `actual`: equal at the decimals it is written with, and
// with the same sign. Without a sign it is a rise, unless the next word says that it fell.
// A figure that rounds to 0 has no sign.
function isFigure(sign, digits, actual, after = '') {
  if (actual === null) return false;
  const decimals = digits.split('.')[1]?.length ?? 0;
  if (Math.abs(Number(digits) - Math.abs(actual)) > 0.5 / 10 ** decimals + 1e-9) return false;
  if (Number(digits) === 0) return true;
  return sign === '-' || (sign === '' && FALLING.test(after)) ? actual < 0 : actual > 0;
}

// Words that turn a quoted headline into advice or a forecast. In the reason itself no such word can
// pass, because it is not in WORDS.
const ADVICE = new RegExp('매수|매도|추천|사라|사야|사세요|사면|팔아|목표가|전망|예상|예측|기대|유망|오를|오른다|상승할|급등할|임박|기회|보장|확실|무조건|대박'
  + '|\\b(?:buy|sell|hold|target|upgrade|downgrade|forecast|outlook|expect|recommend|should|must|will|could|may|might|guarantee)(?:s|d|ed|ing)?\\b', 'i');
const MIN_QUOTE_LENGTH = 8;
const QUOTED = /‘([^’]*)’|“([^”]*)”|'([^']*)'|"([^"]*)"/g;
const quotedText = groups => (groups.slice(0, 4).find(group => group !== undefined) ?? '').trim();

// Reads one clause. Returns { problem } for the first word or figure that is not supported, or the number of facts in it.
function readClause(clause, company, quoted) {
  const aboutSector = /업종|섹터/.test(clause);
  const subject = aboutSector ? company.sector : company;
  if (!subject) return { problem: 'the move of its sector is unknown' };
  let value = subject.returns[20];
  let facts = 0;
  let rest = clause;
  const take = pattern => {
    const match = pattern.exec(rest);
    if (match) rest = rest.slice(match[0].length);
    return match;
  };
  while (rest) {
    if (take(/^[\s().]+/)) continue;
    let match = take(RETURN);
    if (match) {
      value = subject.returns[match[1]] ?? null;
      if (!isFigure(match[2], match[3], value, rest)) return { problem: `"${match[0]}" is not a figure of its ${aboutSector ? 'sector' : 'own'}` };
      facts += 1;
      continue;
    }
    match = take(FROM_HIGH) ?? take(PER);
    if (match) {
      const actual = match[0].toUpperCase().startsWith('PER') ? company.per : company.fromHigh;
      if (aboutSector || !isFigure(match[1], match[2], actual, rest)) return { problem: `"${match[0]}" is not a figure of its own` };
      facts += 1;
      continue;
    }
    match = take(HISTORY);
    if (match) {
      if (aboutSector || !company.flags.includes('new')) return { problem: `"${match[0]}" does not fit its figures` };
      continue;
    }
    take(/^52주\s*(?=신고가|최고가|고점)/);
    match = take(/^[가-힣A-Za-z]+/);
    if (!match) return { problem: `"${rest.slice(0, 20)}" is not one of its figures` };
    const rule = WORDS.find(({ pattern }) => pattern.test(match[0]));
    if (!rule) return { problem: `"${match[0]}" does not describe a price move` };
    if (!rule.holds({ value, subject, company, quoted })) return { problem: `"${match[0]}" does not fit its figures` };
  }
  return { facts };
}

/**
 * Why a reason must not be published for a company, as a short text for the log, or null when
 * everything in it is supported by the company's facts. A part of a headline that names the
 * company may stand in quotation marks, word for word.
 */
export function reasonProblem(value, company) {
  const reason = cleanReason(value);
  if (!reason) return 'it is empty';
  if (reason.length > MAX_REASON_LENGTH) return `it has ${reason.length} characters`;
  if (!/[가-힣]/.test(reason)) return 'it is not Korean';

  let quotes = 0;
  let badQuote = null;
  let rest = reason.replace(QUOTED, (all, ...groups) => {
    const quote = quotedText(groups);
    const verbatim = quote.length >= MIN_QUOTE_LENGTH && company.headlines.some(title => cleanReason(title).includes(quote));
    if (!verbatim || ADVICE.test(quote)) badQuote ??= quote;
    quotes += 1;
    return ' ';
  });
  if (badQuote !== null) return `"${badQuote}" is not a quotable part of a headline about it`;

  rest = rest.split(cleanReason(company.name)).join(' ');
  if (company.sector) rest = rest.replace(new RegExp(`${escapeRegExp(company.sector.name)}\\s*(?:업종|섹터)?`, 'g'), ' 업종');
  let facts = quotes;
  for (const clause of rest.split(/[,·;、]|\.(?!\d)/)) {
    const read = readClause(clause, company, quotes > 0);
    if (read.problem) return read.problem;
    facts += read.facts;
  }
  return facts ? null : 'it states no figure';
}

/**
 * The reason to publish for a company as { reason, problem }: the model's text, with a quotation in
 * ‘ ’, when reasonProblem finds nothing. Otherwise plainReason, and what was wrong with the text.
 */
export function checkedReason(value, company) {
  const problem = reasonProblem(value, company);
  if (problem) return { reason: plainReason(company), problem };
  return { reason: cleanReason(value).replace(QUOTED, (all, ...groups) => `‘${quotedText(groups)}’`), problem };
}
