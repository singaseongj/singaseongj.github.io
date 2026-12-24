// src/data/dart.js
// Results and filings of Korean companies from OpenDART (금융감독원), for fetchCompanyFacts.js. Needs DART_API_KEY.
//
//   company numbers  corpCode.xml           a ZIP with the numbers of about 120,000 companies, asked for only when a pick
//                                           is missing from data/indexes/dart-codes.json
//   filings          list.json              주요사항보고 (B) and 거래소공시 (I) of the last 30 days
//   results          fnlttMultiAcnt.json    the main accounts of up to 100 companies from one periodic report
//
// Written after the official descriptions (opendart.fss.or.kr/guide) and real answers of 2026-12-24, of which the tests hold
// 182 rows of accounts and all 476 titles of two weeks. A figure is used only when the rows around it confirm what it is
// (resultFromRows). Everything else is null.
//
// The key is in the address of every request. It must not get into a log line: errors of ask name the host only.
import path from 'node:path';
import {
  addDays, chooseFilings, companyNumbers, daysBetween, describeProblems, isDay, isInWindow, isShownResult, mapLimit,
} from './companyReports.js';
import { unzip } from './zip.js';

const API = 'https://opendart.fss.or.kr/api/';
// The numbers of the listed companies are part of the repository, because they never change and because corpCode.xml has
// 3.6 MB: on 2026-12-24 runners in the western US had it in 7 to 13 seconds, but those in the eastern US got 15 KB a second.
export const DART_CODES_FILE = path.join('data', 'indexes', 'dart-codes.json');
// Filings are asked for and shown for this many days.
export const DART_WINDOW_DAYS = 30;
// For the results and for the filings each. OpenDART names only a limit for a day, about 20,000 requests.
const MAX_AT_A_TIME = 4;
// The accounts of one company are about 13 KB, and OpenDART does not pack its answers. At 15 KB a second (see
// DART_CODES_FILE) a request for the 100 companies that it allows would take a minute and a half.
const COMPANIES_PER_REQUEST = 8;
const ACCOUNTS_TIMEOUT_MS = 25_000;
// OpenDART can refuse a program that names no client.
const HEADERS = Object.freeze({ 'User-Agent': 'Mozilla/5.0 (compatible; stocks)' });
// 4,032 companies in the list had a stock code on 2026-12-24. A list with fewer than this is not complete.
const MIN_LISTED = 3000;

/** The key in DART_API_KEY, or null when there is none. */
export const dartKey = (env = process.env) => String(env?.DART_API_KEY ?? '').trim() || null;

// ---------- Answers ----------

const NOTHING_FOUND = '013';
// After one of these every other request would be refused too.
const REFUSALS = Object.freeze({
  '010': 'OpenDART does not know the key (등록되지 않은 키). Check the secret DART_API_KEY',
  '011': 'the key is suspended for the moment (일시적으로 사용 중지된 키). See opendart.fss.or.kr',
  '012': 'OpenDART does not accept requests from this server (접근할 수 없는 IP)',
  '020': 'the limit of requests for today is used up (요청 제한 초과)',
  '800': 'OpenDART is closed for maintenance (시스템 점검)',
  901: 'the key has expired, because the consent to keep the account data ran out (개인정보 보유기간 만료). OpenDART asks for a mail to opendart@fss.or.kr',
});

// An error for a status that is not 000. `refused` marks one that holds for the whole run.
function statusError(status) {
  const code = /^\d{3}$/.test(status) ? status : 'unknown';
  return Object.assign(new Error(REFUSALS[code] ?? `OpenDART answered with status ${code}`), { refused: Object.hasOwn(REFUSALS, code) });
}

// ---------- Company numbers ----------

/** The numbers of the listed companies by stock code, from the XML text of corpCode.xml, or null when it is not complete. */
export function parseCorpCodes(xml) {
  const field = name => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`);
  const [number, stock, changed] = ['corp_code', 'stock_code', 'modify_date'].map(field);
  const found = new Map();
  for (const [entry] of xml.matchAll(/<list>[\s\S]*?<\/list>/g)) {
    const stockCode = stock.exec(entry)?.[1] ?? '';
    const corpCode = number.exec(entry)?.[1] ?? '';
    if (!/^[0-9A-Z]{6}$/.test(stockCode) || !/^\d{8}$/.test(corpCode)) continue;
    // No code was in the list twice on 2026-12-24. If one ever is, the living company was changed last.
    const changedOn = changed.exec(entry)?.[1] ?? '';
    if (!(found.get(stockCode)?.changedOn > changedOn)) found.set(stockCode, { corpCode, changedOn });
  }
  return found.size >= MIN_LISTED && found.has('005930')
    ? Object.fromEntries([...found].map(([stockCode, { corpCode }]) => [stockCode, corpCode])) : null;
}

/** The numbers from the answer of corpCode.xml. An error comes as XML or JSON with a status instead of an archive. */
export function readCorpCodeAnswer(buffer) {
  let files;
  try {
    files = unzip(buffer);
  } catch (err) {
    const text = buffer.subarray(0, 2000).toString('utf8');
    const status = /<status>\s*(\d{3})\s*<\/status>|"status"\s*:\s*"(\d{3})"/.exec(text)?.slice(1).find(Boolean);
    throw status ? statusError(status) : new Error(`the list of company numbers: ${err.message}`);
  }
  const file = files.find(({ name }) => /\.xml$/i.test(name));
  const codes = file ? parseCorpCodes(file.data.toString('utf8')) : null;
  if (!codes) throw new Error('the list of company numbers is not complete');
  return codes;
}

// ---------- Filings ----------

// A title without blanks and middle dots, for comparing.
const plain = title => title.replace(/[\sㆍ·・‧•]/g, '');

// What matters to a shareholder is chosen by words in the title. The first group can hurt: new shares, trouble with the
// exchange, a court, an auditor or a lender. (The tests hold the decision for each of the 476 real titles.)
const FIRST_GROUP = new RegExp([
  '유상증자', '유무상증자', '전환사채', '신주인수권부사채', '교환사채', '감자', '횡령', '배임',
  '거래정지', '관리종목', '투자주의환기', '상장폐지', '정리매매', '실질심사', '개선기간', '개선계획', '기업심사위원회', '불성실공시',
  '회생절차', '회생계획', '재산보전처분', '금지명령', '파산', '(?<!일)부도', '해산사유', '채권은행', '압류',
  '원리금미지급', '원리금연체', '기한의?이익의?상실', '잠식', '감사의견', '회계처리기준위반', '제출지연', '미제출',
  '영업정지', '생산중단', '거래중단', '최대주주변경', '경영권변경', '소송',
].join('|'));
const SECOND_GROUP = new RegExp([
  '무상증자', '합병', '분할', '주식병합', '주식교환', '주식이전', '영업양수', '영업양도', '타법인주식', '유형자산', '중요한자산', '신규시설투자',
  '단일판매', '공급계약', '잠정\\)?실적', '매출액또는손익구조', '자기주식', '주식소각', '배당결정', '배당계획', '투자판단', '기술이전', '기술도입',
  '조회공시', '풍문', '중대재해', '벌금', '과징금', '손실발생', '사채권자집회',
].join('|'));
// Never shown, though a word above is in the name: the outcome of an issue, a routine form, the first day without a right,
// a contract with a market maker, a plan for a higher share price.
const ROUTINE = /발행결과|청약결과|소유주식변동신고서|권리락|유동성공급계약|기업가치제고계획/;
// A title with a word of the first group that means less, and must not push out one that means what it says.
const MEANS_LESS = new RegExp([
  // A warning is lifted or was not given, or a stock stays listed. A halt that ends for the last days of trading does not count.
  '(?:정지|지정|종목)해제(?!.*(?:정리매매|상장폐지))', '미지정', '지정유예', '대상제외', '상장유지', '해소', '파산신청기각', '회생절차종결',
  // A short halt for a technical reason or an announcement, or trouble of the preferred shares only.
  '거래정지.*(?:병합|분할|전자등록|무상증자|공급계약|소멸합병)', '우선주.*(?:관리종목|상장폐지|거래정지)',
  // An answer, a later step or the end of an issue, bonds that the company buys back, a small claim.
  '답변', '발행가액', '감자완료', '철회', '만기전', '매수선택권', '소각', '일정금액미만',
].join('|'));
const OF_A_SUBSIDIARY = /(?:자회사|종속회사)의주요경영사항/;

/**
 * The group of a filing by its name in list.json, or null when it is not shown: 1, then 2, then 3 for an event of the
 * second group that is about a subsidiary or a correction. Corrections of contracts alone are a fifth of what could be shown.
 */
export function filingGroup(name) {
  // A detail in brackets follows the name of the form after many blanks.
  if (ROUTINE.test(plain(name.trim().split(/\s{2,}/)[0]))) return null;
  const words = plain(name);
  const isMinor = OF_A_SUBSIDIARY.test(words);
  if (FIRST_GROUP.test(words)) return isMinor || MEANS_LESS.test(words) ? 2 : 1;
  if (!SECOND_GROUP.test(words)) return null;
  return isMinor || words.startsWith('[') ? 3 : 2;
}

// "주요사항보고서(유상증자결정)(자회사의 주요경영사항)" without the name of the form around the first pair of brackets.
function withoutFormName(title) {
  const form = '주요사항보고서(';
  if (!title.startsWith(form)) return title;
  let depth = 1;
  for (let at = form.length; at < title.length; at += 1) {
    if (title[at] === '(') depth += 1;
    if (title[at] === ')') depth -= 1;
    if (!depth) return `${title.slice(form.length, at)}${title.slice(at + 1)}`;
  }
  return title;
}

// Only one of the 476 titles was longer. The end is often what matters: "... 전환사채 100억원 기한이익의 상실)".
const MAX_TITLE_LENGTH = 100;

/**
 * The title as it is shown. "주요사항보고서(유상증자결정)" is 유상증자결정, a mark in front goes to the end, so
 * "[기재정정]유상증자결정" is 유상증자결정(정정), and a detail stands right after the name.
 */
export function cleanTitle(name) {
  let title = name.replace(/\s{2,}\(/g, '(').replace(/[\s\p{Cc}]+/gu, ' ').replaceAll(' )', ')').trim();
  const marks = [];
  for (let mark = /^\[([^\]]+)\]\s*/.exec(title); mark; mark = /^\[([^\]]+)\]\s*/.exec(title)) {
    marks.push(mark[1] === '기재정정' ? '정정' : mark[1].trim());
    title = title.slice(mark[0].length);
  }
  title = `${withoutFormName(title)}${marks.map(mark => `(${mark})`).join('')}`;
  return title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…` : title;
}

export const dartUrl = receipt => `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receipt}`;
const isReceipt = value => /^\d{14}$/.test(value);
const dayOfDigits = value => (/^\d{8}/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}` : null);

/** The filings to show from the rows of list.json (B before I) for one company. */
export function dartFilings(rows, corpCode, today) {
  return chooseFilings(rows
    .filter(row => row?.corp_code === corpCode && typeof row.report_nm === 'string' && isReceipt(row.rcept_no)
      && !String(row.rm ?? '').includes('철')) // withdrawn
    .map(row => {
      const title = cleanTitle(row.report_nm);
      return { date: dayOfDigits(row.rcept_dt), title, url: dartUrl(row.rcept_no), group: filingGroup(row.report_nm), key: plain(title) };
    })
    .filter(filing => filing.group !== null && isInWindow(filing, today, DART_WINDOW_DAYS)));
}

// ---------- Results ----------

// The reports by their code: how many months the amounts are for, and how many the amounts since the start of the year.
const REPORTS = Object.freeze({
  11013: { months: 3, toDate: 3 },
  11012: { months: 3, toDate: 6 },
  11014: { months: 3, toDate: 9 },
  11011: { months: 12, toDate: 12 },
});

// The report that covers a quarter, by the month in which it ends, for a business year that ends in December.
const USUAL_CODES = Object.freeze({ '03': '11013', '06': '11012', '09': '11014', 12: '11011' });

/**
 * The reports to ask for, in three rounds: [{ end, reports: [{ year, code }] }]. The first two are the last two quarters that
 * are over, in the report that most companies have for them, and `end` is their last day. Nothing can be newer than the
 * first, and a company that has the second one has its business year from January to December, so it lacks the first only
 * because it has not reported yet. The third round is for all others, with every other report of this year and the last:
 * the year and the code do not tell which one is newer when a business year ends in another month. The half-year report
 * 2026 of 신영증권 ends on 2026-09-30, and its annual report 2025 on 2025-03-31.
 */
export function reportRounds(today) {
  const year = Number(today.slice(0, 4));
  const firstMonth = Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1;
  const last = addDays(`${year}-${String(firstMonth).padStart(2, '0')}-01`, -1);
  const usual = [last, addDays(startOf(last, 3), -1)]
    .map(end => ({ end, reports: [{ year: end.slice(0, 4), code: USUAL_CODES[end.slice(5, 7)] }] }));
  const isAsked = ({ year: y, code }) => usual.some(({ reports: [first] }) => first.year === y && first.code === code);
  const others = [year, year - 1].flatMap(y => Object.keys(REPORTS).map(code => ({ year: String(y), code })));
  return [...usual, { end: null, reports: others.filter(report => !isAsked(report)) }];
}

// The one value that all entries have, or null.
const common = values => (values.length && values.every(value => value === values[0]) ? values[0] ?? null : null);
// The one text that a field has in all rows, read by `read`, or null. A row without a text says nothing.
const commonField = (rows, field, read = text => text) => common(rows.map(row => String(row[field] ?? '').trim()).filter(Boolean).map(read));

// "9,999,999,999" as a number. Any other text is null.
function amount(field) {
  const text = String(field ?? '').trim();
  return /^-?(?:\d{1,3}(?:,\d{3})+|\d+)$/.test(text) ? Number(text.replaceAll(',', '')) : null;
}

const DATE = '(\\d{4})\\.(\\d{2})\\.(\\d{2})';
const toDay = parts => { const day = parts.join('-'); return isDay(day) ? day : null; };
// "2026.09.30 현재" in the balance sheet.
function sheetDay(text) {
  const match = new RegExp(`^${DATE}\\s*현재$`).exec(text);
  return match && toDay(match.slice(1));
}
// "2026.01.01 ~ 2026.09.30" in the income statement, as "2026-01-01 2026-09-30".
function periodText(text) {
  const match = new RegExp(`^${DATE}\\s*~\\s*${DATE}$`).exec(text);
  return match && `${toDay(match.slice(1, 4))} ${toDay(match.slice(4))}`;
}

/** The first day of the `months` months that end on a day: 2026-07-01 for three months to 2026-09-30. */
export function startOf(end, months) {
  const after = addDays(end, 1);
  const month = Number(after.slice(0, 4)) * 12 + Number(after.slice(5, 7)) - 1 - months;
  return `${Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, '0')}-${after.slice(8)}`;
}

const accountName = row => String(row.account_nm ?? '').replace(/\s/g, '').replace(/\([^()]*\)$/, '');

// The rows of the first of these accounts that the statement has. One can come twice: 당기순이익(손실) does.
function rowsOf(rows, names) {
  const name = names.find(wanted => rows.some(row => accountName(row) === wanted));
  return rows.filter(row => accountName(row) === name);
}

const INCOME_ACCOUNTS = Object.freeze({
  revenue: ['매출액', '영업수익', '수익'], operatingIncome: ['영업이익'], netIncome: ['당기순이익'],
});
const NO_INCOME = Object.freeze({ revenue: null, operatingIncome: null, netIncome: null });

/**
 * The income of the `months` months up to a day from the income statement: { income } or { problem }. `term` names the
 * columns: thstrm for this year, frmtrm for the year before.
 *
 * In a quarterly report _amount is the quarter and _add_amount the time since the start of the business year. The dates of
 * the rows are those of the longer time (2026.01.01 ~ 2026.09.30), so they do not say that the amount is the quarter. The
 * amounts have to: each one comes with the longer one, the two are not the same, and the revenue is not larger than that.
 * An annual report has no _add_amount, and in a first quarter both are equal.
 */
function readIncome(rows, term, { end, months, toDate }) {
  const accounts = Object.entries(INCOME_ACCOUNTS).map(([name, names]) => ({ name, own: rowsOf(rows, names) }));
  if (!accounts.some(({ own }) => own.length)) return { problem: 'neither revenue nor profit is given' };
  const dates = commonField(accounts.flatMap(({ own }) => own), `${term}_dt`, periodText);
  // The quarter itself is right too. A company in its first months has no longer time.
  const isLonger = dates === `${startOf(end, toDate)} ${end}` && toDate > months;
  if (!isLonger && dates !== `${startOf(end, months)} ${end}`) return { problem: 'the income statement is for another time' };

  const column = (own, field) => common(own.map(row => amount(row[`${term}_${field}`])));
  const cells = accounts.map(({ name, own }) => ({ name, now: column(own, 'amount'), toDate: column(own, 'add_amount') }));
  const both = cells.filter(cell => cell.now !== null && cell.toDate !== null);
  if (!isLonger) {
    if (both.some(cell => cell.now !== cell.toDate)) return { problem: 'two different amounts for one time' };
    return { income: Object.fromEntries(cells.map(({ name, now }) => [name, now])) };
  }
  const revenue = both.find(({ name }) => name === 'revenue');
  if (revenue && !(revenue.now >= 0 && revenue.now <= revenue.toDate)) return { problem: 'the quarter contradicts the amount since the start of the year' };
  // The same amount twice is the longer time in both columns, unless nothing was earned at all. The other accounts can be right.
  const quarters = both.filter(cell => cell.now !== cell.toDate || cell.now === 0);
  if (both.length && !quarters.length) return { problem: 'the quarter is not given by itself' };
  return { income: { ...NO_INCOME, ...Object.fromEntries(quarters.map(({ name, now }) => [name, now])) } };
}

// Naver's industries of banks, insurers and other financial companies.
const FINANCIAL_SECTORS = Object.freeze(['은행', '증권', '손해보험', '생명보험', '기타금융', '카드', '창업투자']);

/**
 * The results of one company from its rows of one report: { end, result } or { end, filed, problem }, where end is null when
 * the day of the balance sheet is not clear. The consolidated statements are used when there are any, and never mixed with
 * the separate ones.
 *
 * A financial company has no debt ratio and no revenue here, because both mean something else for it. Its balance sheet
 * does not divide assets and debts into current and other ones, which tells it from the rest.
 */
export function resultFromRows(rows, { code, sector = null, today }) {
  const { months, toDate } = REPORTS[code];
  const scope = rows.some(row => row.fs_div === 'CFS') ? 'CFS' : 'OFS';
  const own = rows.filter(row => row.fs_div === scope);
  const sheet = own.filter(row => row.sj_div === 'BS');
  const end = commonField(sheet, 'thstrm_dt', sheetDay);
  const receipt = commonField(own, 'rcept_no');
  const filed = isReceipt(receipt) ? dayOfDigits(receipt) : null;
  if (!end || !addDays(end, 1).endsWith('-01')) return { end: null, filed, problem: 'the day of the balance sheet is not clear' };
  const problem = text => ({ end, filed, problem: text });
  if (!(daysBetween(end, filed) > 0 && daysBetween(filed, today) >= 0)) return problem('no usable receipt number');
  const currency = commonField(own, 'currency');
  if (!/^[A-Z]{3}$/.test(currency ?? '')) return problem('no currency');

  const statement = own.filter(row => row.sj_div === 'IS' || row.sj_div === 'CIS');
  const now = readIncome(statement, 'thstrm', { end, months, toDate });
  if (now.problem) return problem(now.problem);
  const yearBefore = addDays(startOf(end, 12), -1);
  const before = readIncome(statement, 'frmtrm', { end: yearBefore, months, toDate }).income ?? NO_INCOME;

  const total = name => common(rowsOf(sheet, [name]).map(row => amount(row.thstrm_amount)));
  const [assets, debts, equity] = ['자산총계', '부채총계', '자본총계'].map(total);
  const isFinancial = FINANCIAL_SECTORS.includes(sector) || !rowsOf(sheet, ['유동자산', '유동부채']).length;
  const addsUp = assets !== null && debts !== null && equity !== null && Math.abs(assets - debts - equity) <= 0.001 * assets;
  const debtRatio = !isFinancial && addsUp && debts >= 0 && equity > 0 ? Math.round((debts / equity) * 1000) / 10 : null;

  const { revenue, operatingIncome, netIncome } = now.income;
  const yearAgo = (name, value) => (value === null ? null : before[name]);
  const result = {
    start: startOf(end, months), end, months, currency,
    revenue: isFinancial ? null : revenue, revenueYearAgo: isFinancial ? null : yearAgo('revenue', revenue),
    operatingIncome, operatingIncomeYearAgo: yearAgo('operatingIncome', operatingIncome),
    netIncome, netIncomeYearAgo: yearAgo('netIncome', netIncome),
    debtRatio,
    filed,
    url: dartUrl(receipt),
  };
  return isShownResult(result, today) ? { end, result } : problem('too old, or no amount is known');
}

/**
 * The results of one company from its rows of several reports, as { result } or { problem }. The report with the latest
 * balance sheet counts, also when its amounts cannot be used: an older one must not pass for the newest. A report without a
 * clear day can be the newest, unless it was filed before the period of another one was over.
 */
export function newestResult(rows, { sector, today }) {
  const reports = [...new Set(rows.map(row => `${row.bsns_year} ${row.reprt_code}`))].map(report => (
    resultFromRows(rows.filter(row => `${row.bsns_year} ${row.reprt_code}` === report), { code: report.split(' ')[1], sector, today })));
  const newest = reports.filter(({ end }) => end).sort((a, b) => (a.end < b.end ? 1 : -1))[0];
  return reports.find(({ end, filed }) => !end && !(filed && newest && filed <= newest.end)) ?? newest;
}

// ---------- The run ----------

/**
 * Results and filings of Korean companies by ticker: { '140410.KQ': { results, filings } }. What is left out of the answer
 * could not be asked. `results` is null when there is nothing to show, and `filings` is a list.
 *
 * ask is request() of src/data/requests.js. sectors holds Naver's industry of a ticker where it is known.
 */
export async function readDart({
  tickers, sectors = {}, ask, key, today, nowMs, codesFile = DART_CODES_FILE, log = () => {},
}) {
  if (!tickers.length) return {};
  let refusal = null;
  // The rows of one call, [] when nothing was found. Throws for every other status.
  const rowsFrom = async (call, params, options = {}) => {
    if (refusal) throw refusal;
    const json = await ask(`${API}${call}.json?${new URLSearchParams({ crtfc_key: key, ...params })}`, { headers: HEADERS, ...options });
    if (json?.status === NOTHING_FOUND) return [];
    if (json?.status === '000' && Array.isArray(json.list)) return json.list;
    const err = statusError(json?.status);
    if (err.refused) refusal = err;
    throw err;
  };

  const codeOf = ticker => ticker.slice(0, 6);
  let numbers;
  try {
    numbers = await companyNumbers({
      file: codesFile, codes: tickers.map(codeOf), nowMs, freshDays: Infinity,
      load: async () => readCorpCodeAnswer(await ask(`${API}corpCode.xml?${new URLSearchParams({ crtfc_key: key })}`, {
        as: 'buffer', headers: HEADERS, timeoutMs: 20_000, tries: 2,
      })),
    });
  } catch (err) {
    log(`[DART] left out: ${err.message}`);
    return {};
  }
  const known = tickers.filter(ticker => Object.hasOwn(numbers, codeOf(ticker)));
  const answers = Object.fromEntries(known.map(ticker => [ticker, {}]));
  const problems = {}; // the tickers by what is wrong with them, for the log
  const note = (problem, ticker) => { (problems[problem] ??= []).push(ticker); };
  for (const ticker of tickers) if (!known.includes(ticker)) note('no company number', ticker);

  // The rows of one company, of any report.
  const rows = [];
  const rowsFor = ticker => rows.filter(row => row?.stock_code === codeOf(ticker) && row.corp_code === numbers[codeOf(ticker)]
    && Object.hasOwn(REPORTS, row.reprt_code));
  const readResults = async () => {
    const rounds = reportRounds(today);
    const newestEnd = rounds[0].end;
    let open = known;
    const settled = [];
    for (const { end, reports } of rounds) {
      const groups = Array.from({ length: Math.ceil(open.length / COMPANIES_PER_REQUEST) }, (_, i) => (
        open.slice(i * COMPANIES_PER_REQUEST, (i + 1) * COMPANIES_PER_REQUEST)));
      const failed = new Set();
      await mapLimit(reports.flatMap(report => groups.map(group => ({ ...report, group }))), MAX_AT_A_TIME, async ({ year, code, group }) => {
        const corpCodes = group.map(ticker => numbers[codeOf(ticker)]).join(',');
        try {
          rows.push(...await rowsFrom('fnlttMultiAcnt', { corp_code: corpCodes, bsns_year: year, reprt_code: code }, { timeoutMs: ACCOUNTS_TIMEOUT_MS }));
        } catch (err) {
          // Without this answer it stays open which report is the newest, so these companies get no result at all.
          for (const ticker of group) {
            if (!failed.has(ticker) && !err.refused) note(`no results, ${err.message}`, ticker);
            failed.add(ticker);
          }
        }
      });
      // The day has to stand in the report of this round. When a business year ends in September, the report of the first
      // round ends on the day of the second one, and there can be a newer report.
      const isOfRound = row => reports.some(({ year, code }) => row.bsns_year === year && row.reprt_code === code);
      const isSettled = ticker => {
        const ends = rowsFor(ticker).filter(row => row.sj_div === 'BS' && isOfRound(row)).map(row => sheetDay(String(row.thstrm_dt ?? '').trim()));
        return !end || ends.includes(newestEnd) || ends.includes(end);
      };
      open = open.filter(ticker => !failed.has(ticker));
      settled.push(...open.filter(isSettled));
      open = open.filter(ticker => !isSettled(ticker));
      if (!open.length) break;
    }
    for (const ticker of settled) {
      const own = rowsFor(ticker);
      const { result = null, problem = null } = own.length ? newestResult(own, { sector: sectors[ticker], today }) : { problem: 'no report' };
      answers[ticker].results = result;
      if (problem) note(problem, ticker);
    }
  };
  const readFilings = () => mapLimit(known, MAX_AT_A_TIME, async ticker => {
    const corpCode = numbers[codeOf(ticker)];
    const params = {
      corp_code: corpCode, bgn_de: addDays(today, -DART_WINDOW_DAYS).replaceAll('-', ''), end_de: today.replaceAll('-', ''), last_reprt_at: 'Y', page_count: '100',
    };
    try {
      const reports = await rowsFrom('list', { ...params, pblntf_ty: 'B' });
      const notices = await rowsFrom('list', { ...params, pblntf_ty: 'I' });
      const filings = [...reports, ...notices];
      // A wrong number in the stored list must not bring the news of another company here.
      if (filings.some(row => row?.stock_code && row.stock_code !== codeOf(ticker))) throw new Error('the answer is about another company');
      answers[ticker].filings = dartFilings(filings, corpCode, today);
    } catch (err) {
      if (!err.refused) note(`no filings, ${err.message}`, ticker);
    }
  });
  await Promise.all([readResults(), readFilings()]);

  const list = Object.values(answers);
  const notes = [
    refusal ? `stopped: ${refusal.message}` : '',
    ...describeProblems(problems),
  ].filter(Boolean);
  log([`[DART] ${tickers.length} companies, ${list.filter(({ results }) => results).length} with results, `
    + `${list.reduce((sum, { filings = [] }) => sum + filings.length, 0)} filings`, ...notes].join('; '));
  return answers;
}
