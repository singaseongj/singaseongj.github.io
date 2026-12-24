// Tests for what stocks.html shows of data/company-facts.json next to a pick: the warning line of the Korea
// Exchange, the latest results, the filings, and the two notes above the lists that explain them.
// The page's script runs with a stand-in for the DOM (tests/helpers/stocksPage.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadPage, template, textOf } from './helpers/stocksPage.js';

const DART = 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261113000123';
const SEC = 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000101/nvda-20261025.htm';
const NO_RESULTS = { revenue: null, revenueYearAgo: null, operatingIncome: null, operatingIncomeYearAgo: null, netIncome: null, netIncomeYearAgo: null, debtRatio: null };
const KR_RESULTS = {
  start: '2026-07-01', end: '2026-09-30', months: 3, currency: 'KRW', ...NO_RESULTS,
  operatingIncome: 1.8e12, operatingIncomeYearAgo: 1.448e12, netIncome: 1.1e12, netIncomeYearAgo: 0.9e12, debtRatio: 60.4, filed: '2026-11-13', url: DART,
};
const US_RESULTS = {
  start: '2026-07-27', end: '2026-10-25', months: 3, currency: 'USD', ...NO_RESULTS,
  revenue: 115844e6, revenueYearAgo: 57006e6, netIncome: 65287e6, netIncomeYearAgo: 31910e6, filed: '2026-12-09', url: SEC,
};
const FILINGS = [
  { date: '2026-12-22', title: '유상증자결정', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261222000456' },
  { date: '2026-12-08', title: '단일판매ㆍ공급계약체결', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261208000789' },
];
const company = (fields = {}) => ({ marks: [], results: null, filings: null, ...fields });
const factsFile = (companies, marksDate = '2026-12-24') => ({ lastUpdated: '2026-12-24T17:05:12+09:00', marksDate, companies });
const pick = (name, ticker, fields = {}) => ({
  name, ticker, sector: null, score: 90, currentPrice: 1000, price1yAgo: 900, factors: { trend: 73, value: 57, stability: 78, attention: 44 }, figures: {}, flags: [], ...fields,
});

// The row of one pick, with `facts` for its company.
function rowOf(facts, item = pick('회사', '140410.KQ')) {
  const { run } = loadPage();
  return run('(loadedPageData.facts = args.facts, buildRecItemHtml(args.item))', { facts: facts && factsFile({ [item.ticker]: facts }), item });
}
// The row from the line called `name` on, or null without such a line.
const lineOf = (html, name) => {
  const at = html.search(new RegExp(`<span class="(?:pick-detail )?${name}"`));
  return at === -1 ? null : html.slice(at);
};
const resultsOf = (results, ticker = '140410.KQ') => {
  const html = lineOf(rowOf(company({ results }), pick('회사', ticker)), 'pick-results');
  return html === null ? null : textOf(html);
};

// ---------------------------------------------------------------------------
// The warning line
// ---------------------------------------------------------------------------

test('a pick with a designation has a warning line directly under its row, before the small line', () => {
  const html = rowOf(company({ marks: ['투자주의환기종목', '거래정지'] }));
  assert.match(html, /<\/span><\/span><span class="pick-warning"><span><span aria-hidden="true">⚠\uFE0E<\/span> 한국거래소 지정: 투자주의환기종목, 거래정지<\/span><\/span><span class="pick-detail">/);
  // The words carry it: the sign is hidden from a screen reader, and no class of up or down is used.
  assert.equal(textOf(html.replace(/<span aria-hidden="true">[\s\S]*?<\/span>/g, '')).includes('한국거래소 지정: 투자주의환기종목, 거래정지'), true);
  // A pick without factors, as in a market that could not be measured, has it too.
  assert.match(rowOf(company({ marks: ['관리종목'] }), pick('회사', '140410.KQ', { factors: null, score: null })), /한국거래소 지정: 관리종목<\/span><\/span><\/li>$/);
});

test('no designation, an unknown one and a US stock have no warning line, and the row is the row of before', () => {
  const before = rowOf(null);
  assert.doesNotMatch(before, /pick-warning|pick-results|pick-filings/);
  for (const facts of [company(), company({ marks: null }), {}, company({ marks: 'x' }), company({ marks: [null] }), company({ marks: ['관리종목', ''] })]) {
    assert.equal(rowOf(facts), before, JSON.stringify(facts));
  }
  const us = pick('NVIDIA', 'NVDA');
  assert.equal(rowOf(company({ marks: ['관리종목'] }), us), rowOf(null, us));
  // A company is found by its own key only.
  const { run } = loadPage();
  for (const ticker of ['constructor', '__proto__', '140410', '140410.KS', null, undefined]) {
    assert.equal(run('(loadedPageData.facts = args.facts, factsOf(args.ticker))', { facts: factsFile({ '140410.KQ': company() }), ticker }), null, String(ticker));
  }
});

test('the name of a designation is never broken into two lines, in either list', () => {
  const css = readFileSync(new URL('../stocks.css', import.meta.url), 'utf8');
  assert.match(css, /\n\.pick-warning \{[^}]*word-break: keep-all;/);
});

// ---------------------------------------------------------------------------
// The results
// ---------------------------------------------------------------------------

test('a Korean pick shows its operating income since a year before and its debt ratio, a US pick its revenue and net income', () => {
  assert.equal(resultsOf(KR_RESULTS), '7~9월 영업이익 1.8조 원(1년 전보다 +24.3%) · 부채비율 60%');
  assert.equal(resultsOf(US_RESULTS, 'NVDA'), '8~10월 매출 1,158억 달러(1년 전보다 +103.2%) · 순이익 653억 달러(1년 전보다 +104.6%)');
  // Without an operating income the net income stands in, and what is not known is left out.
  assert.equal(resultsOf({ ...KR_RESULTS, operatingIncome: null }), '7~9월 순이익 1.1조 원(1년 전보다 +22.2%) · 부채비율 60%');
  assert.equal(resultsOf({ ...KR_RESULTS, debtRatio: null }), '7~9월 영업이익 1.8조 원(1년 전보다 +24.3%)');
  assert.equal(resultsOf({ ...KR_RESULTS, operatingIncomeYearAgo: null }), '7~9월 영업이익 1.8조 원 · 부채비율 60%');
  assert.equal(resultsOf({ ...US_RESULTS, revenue: null }, 'BRK.B'), '8~10월 순이익 653억 달러(1년 전보다 +104.6%)');
  assert.equal(resultsOf({ ...US_RESULTS, netIncome: null }, 'NVDA'), '8~10월 매출 1,158억 달러(1년 전보다 +103.2%)');
  // The debt ratio is a figure of the last day, so alone it is not said of the months.
  assert.equal(resultsOf({ ...KR_RESULTS, operatingIncome: null, netIncome: null, debtRatio: 412.6 }), '9월 말 부채비율 413%');
  assert.equal(resultsOf({ ...KR_RESULTS, debtRatio: 4.24 }), '7~9월 영업이익 1.8조 원(1년 전보다 +24.3%) · 부채비율 4.2%');
  // A Korean company never shows its revenue, and a US company never a debt ratio.
  assert.equal(resultsOf({ ...KR_RESULTS, ...NO_RESULTS, revenue: 5e12 }), null);
  assert.equal(resultsOf({ ...US_RESULTS, ...NO_RESULTS, debtRatio: 50 }, 'NVDA'), null);
});

test('between a profit and a loss the turn is named, a loss has its own name, and a change above 1,000 % is a multiple', () => {
  const income = (now, before) => resultsOf({ ...KR_RESULTS, operatingIncome: now, operatingIncomeYearAgo: before, debtRatio: null });
  assert.equal(income(-32e8, -51e8), '7~9월 영업손실 32억 원(적자 지속)');
  assert.equal(income(-32e8, 51e8), '7~9월 영업손실 32억 원(적자 전환)');
  assert.equal(income(32e8, -51e8), '7~9월 영업이익 32억 원(흑자 전환)');
  assert.equal(income(123e8, 10e8), '7~9월 영업이익 123억 원(1년 전의 12.3배)');
  assert.equal(income(110e8, 10e8), '7~9월 영업이익 110억 원(1년 전보다 +1,000.0%)');
  assert.equal(income(40e8, 51e8), '7~9월 영업이익 40억 원(1년 전보다 −21.6%)');
  assert.equal(income(51e8, 51e8), '7~9월 영업이익 51억 원(1년 전보다 0.0%)');
  // Nothing is claimed of a year in which it was exactly 0.
  assert.equal(income(32e8, 0), '7~9월 영업이익 32억 원');
  assert.equal(income(-32e8, 0), '7~9월 영업손실 32억 원');
  assert.equal(income(0, -51e8), '7~9월 영업이익 0원');
  assert.equal(resultsOf({ ...US_RESULTS, revenue: null, netIncome: -3.04e8, netIncomeYearAgo: 5e8 }, 'NVDA'), '8~10월 순손실 3.0억 달러(적자 전환)');
  // Revenue is no profit: a negative one keeps its sign and turns into nothing.
  assert.equal(resultsOf({ ...US_RESULTS, revenue: -30e8, netIncome: null }, 'NVDA'), '8~10월 매출 −30억 달러');
});

test('a period is named by its months, whatever day a company ends its quarter on', () => {
  const { run } = loadPage();
  const period = (start, end, months) => run('formatPeriod(args.results)', { results: { start, end, months } });
  assert.equal(period('2026-07-01', '2026-09-30', 3), '7~9월');
  assert.equal(period('2026-07-27', '2026-10-25', 3), '8~10월');
  assert.equal(period('2026-06-28', '2026-10-03', 3), '7~9월'); // 14 weeks
  assert.equal(period('2026-11-02', '2027-01-31', 3), '11~1월');
  assert.equal(period('2025-10-01', '2026-09-30', 12), '2026년 9월까지 1년');
  assert.equal(period('2025-09-28', '2026-09-26', 12), '2026년 9월까지 1년');
  assert.equal(period('2026-01-01', '2026-12-31', 12), '2026년 한 해');
  assert.equal(period('2026-01-04', '2027-01-02', 12), '2026년 한 해'); // the Saturday nearest to the end of the year
  for (const [start, end, months] of [['2026-01-01', '2026-06-30', 6], ['2026-09-30', '2026-07-01', 3], [null, '2026-09-30', 3], ['2026-07-01', '20260930', 3], ['2026-07-01', '2026-09-30', '3']]) {
    assert.equal(period(start, end, months), '', `${start} ${end} ${months}`);
  }
});

test('an amount is given in 조, 억 or 만, with the unit that fits its rounded value', () => {
  const { run } = loadPage();
  const amount = (value, currency = 'KRW') => run('formatAmount(args.value, args.currency)', { value, currency });
  const expected = [
    [1.8e12, '1.8조 원'], [12.66e12, '12.7조 원'], [1e12, '1.0조 원'], [9999.6e8, '1.0조 원'], [9999.4e8, '9,999억 원'], [9800e8, '9,800억 원'], [98e8, '98억 원'],
    [10e8, '10억 원'], [9.96e8, '10억 원'], [9.94e8, '9.9억 원'], [3.2e8, '3.2억 원'], [1e8, '1.0억 원'], [0.99996e8, '1.0억 원'], [0.5e8, '5,000만 원'], [12345, '1만 원'], [900, '900원'], [0, '0원'],
  ];
  for (const [value, text] of expected) assert.equal(amount(value), text, String(value));
  assert.equal(amount(115844e6, 'USD'), '1,158억 달러');
  assert.equal(amount(1.2345e12, 'USD'), '1.2조 달러');
  assert.equal(amount(7.5e9, 'EUR'), '75억 EUR');
  assert.equal(amount(0, 'EUR'), '0 EUR');
});

test('the first figure of the results links to the report, and breaks only between an amount and its brackets', () => {
  const html = lineOf(rowOf(company({ results: KR_RESULTS })), 'pick-results');
  assert.ok(html.startsWith(`<span class="pick-detail pick-results"><a href="${DART}" target="_blank" rel="noopener noreferrer"><span class="nowrap">7~9월</span> <span class="nowrap">영업이익 1.8조 원</span></a><wbr><span class="nowrap">(1년 전보다 +24.3%)</span>&nbsp;· <span class="nowrap">부채비율 60%</span></span>`), html);
});

test('results of the wrong shape show nothing, and never a 0', () => {
  for (const results of [null, [], 'x', {}, { ...KR_RESULTS, months: 6 }, { ...KR_RESULTS, end: null }, { ...KR_RESULTS, currency: null }, { ...KR_RESULTS, currency: '<b>' }, { ...KR_RESULTS, ...NO_RESULTS },
    { ...KR_RESULTS, ...NO_RESULTS, operatingIncome: '5', netIncome: NaN, debtRatio: '60' }, { ...KR_RESULTS, ...NO_RESULTS, debtRatio: -5 }]) {
    assert.equal(resultsOf(results), null, JSON.stringify(results));
  }
});

// ---------------------------------------------------------------------------
// The filings and the links
// ---------------------------------------------------------------------------

test('at most two filings, each with its day and its title as a link to the original', () => {
  const html = lineOf(rowOf(company({ filings: [...FILINGS, FILINGS[0]] })), 'pick-filings');
  assert.equal(textOf(html), '공시 12/22 유상증자결정 · 12/8 단일판매ㆍ공급계약체결');
  assert.equal((html.match(/<a /g) || []).length, 2);
  // The label and the mark belong to their filing, which moves to the next line as a whole.
  assert.ok(html.includes(`<span class="whole">공시&nbsp;<a href="${FILINGS[0].url}" target="_blank" rel="noopener noreferrer">12/22&nbsp;유상증자결정</a>&nbsp;·</span> <span class="whole"><a `), html);
  // One long word may break after its middle dot, and a day that is no date is left out.
  assert.ok(html.includes('단일판매ㆍ<wbr>공급계약체결'), html);
  assert.equal(textOf(lineOf(rowOf(company({ filings: [{ ...FILINGS[0], date: 'x' }] })), 'pick-filings')), '공시 유상증자결정');
  for (const filings of [null, [], 'x', [null, 5, { title: '' }, { date: '2026-12-22' }]]) assert.equal(lineOf(rowOf(company({ filings })), 'pick-filings'), null, JSON.stringify(filings));
});

test('a long title is shown whole, because its end can be what matters', () => {
  // A real title of December 2026: only its last words say that the company is in default.
  const title = '투자판단관련주요경영사항(제7회 회사채 80억원, 신한캐피탈 대출50억원, 제5회 회사채 200억원, 제6회 전환사채 100억원 기한이익의 상실)';
  assert.equal(textOf(lineOf(rowOf(company({ filings: [{ ...FILINGS[0], title }] })), 'pick-filings')), `공시 12/22 ${title}`);
});

test('the lines follow one another: the row, the warning, the small line, the results, the filings', () => {
  const html = rowOf(company({ marks: ['관리종목'], results: KR_RESULTS, filings: FILINGS }));
  const places = ['class="score"', 'class="pick-warning"', 'class="pick-detail">', 'class="pick-detail pick-results"', 'class="pick-detail pick-filings"'].map(part => html.indexOf(part));
  assert.ok(places.every((place, i) => place > 0 && (i === 0 || place > places[i - 1])), String(places));
});

test('only https links to dart.fss.or.kr and www.sec.gov are taken, and everything from the file is escaped', () => {
  const { run } = loadPage();
  const link = url => run('filingUrl(args.url)', { url });
  assert.equal(link(DART), DART);
  assert.equal(link(SEC), SEC);
  for (const url of [
    'http://dart.fss.or.kr/x', 'https://dart.fss.or.kr.example.com/x', 'https://example.com/https://www.sec.gov/', 'https://sec.gov/x', 'https://www.sec.gov:8443/x', 'https://dart.fss.or.kr@example.com/',
    'javascript:alert(1)', 'data:text/html,x', '//www.sec.gov/x', '/x', '', null, undefined, 5,
  ]) assert.equal(link(url), null, String(url));
  const evil = '"><img src=x onerror=alert(1)>';
  const html = rowOf(company({ marks: [evil], results: { ...KR_RESULTS, url: evil }, filings: [{ date: evil, title: evil, url: `https://www.sec.gov/"${evil}` }, { ...FILINGS[0], url: 'javascript:alert(1)' }] }));
  assert.doesNotMatch(html, /<img|javascript:/);
  // A text without a usable link is still shown, as text.
  assert.ok(textOf(html).includes(' · 12/22 유상증자결정'), html);
  assert.ok(textOf(html).includes('7~9월 영업이익 1.8조 원(1년 전보다 +24.3%)'), html);
  assert.equal((html.match(/<a /g) || []).length, 1);
});

// ---------------------------------------------------------------------------
// The AI list
// ---------------------------------------------------------------------------

const aiItem = (company_name, ticker, exchange, rank = 1) => ({ rank, company_name, ticker, exchange, reason_trendy: '20일 +10.1%' });

test('the AI list shows the warnings of its Korean picks, found by code and market, and no results or filings', () => {
  const { run } = loadPage();
  const facts = factsFile({
    '018880.KS': company({ marks: ['단기과열종목'], results: KR_RESULTS, filings: FILINGS }),
    '437730.KQ': company({ marks: ['정리매매', '관리종목'] }),
    NVDA: company({ marks: null, results: US_RESULTS }),
  });
  const row = item => run('(loadedPageData.facts = args.facts, buildAiSelectedItem(args.item, 0))', { facts, item });
  const warning = item => textOf(lineOf(row(item), 'pick-warning') ?? '');
  assert.equal(warning(aiItem('한온시스템', '018880', 'KOSPI')), '⚠ 한국거래소 지정: 단기과열종목');
  assert.equal(warning(aiItem('삼현', '437730', 'KOSDAQ')), '⚠ 한국거래소 지정: 정리매매, 관리종목');
  // The same code in the other market is another key, and a US exchange adds nothing to the ticker.
  for (const item of [aiItem('삼현', '437730', 'KOSPI'), aiItem('NVIDIA', 'NVDA', 'NASDAQ 100'), aiItem('회사', '018880', 'KRX')]) assert.equal(warning(item), '');
  assert.doesNotMatch(row(aiItem('한온시스템', '018880', 'KOSPI')), /pick-results|pick-filings/);
  // It comes last in the row, after the button with the reason.
  assert.match(row(aiItem('한온시스템', '018880', 'KOSPI')), /\?<\/button><span class="pick-warning">[\s\S]*<\/li>$/);
});

// ---------------------------------------------------------------------------
// The notes above the lists, and the order in which the files arrive
// ---------------------------------------------------------------------------

const RECS = {
  scoreVersion: 2, lastUpdated: '2026-12-24T13:56:55+09:00',
  KOSPI: { safe: [pick('가', '000001.KS'), pick('나', '000002.KS')], aggressive: [] },
  KOSDAQ: { safe: [pick('다', '000003.KQ')], aggressive: [] },
  'S&P 500': { safe: [pick('NVIDIA', 'NVDA')], aggressive: [] },
};
const AI = { lastUpdated: '2026-12-24T13:56:55+09:00', korean_market: [aiItem('라', '000004', 'KOSDAQ'), aiItem('가', '000001', 'KOSPI', 2)], new_york_market: [aiItem('NVIDIA', 'NVDA', 'NASDAQ 100')] };
const KNOWN = { '000001.KS': company({ marks: ['관리종목'] }), '000002.KS': company(), '000003.KQ': company(), '000004.KQ': company(), NVDA: company({ marks: null }) };
const ORDERS = [['fetchRecs()', 'loadAiSelectedRecommendations()', 'loadCompanyFacts()'], ['loadCompanyFacts()', 'fetchRecs()', 'loadAiSelectedRecommendations()'], ['loadAiSelectedRecommendations()', 'loadCompanyFacts()', 'fetchRecs()']];

const filesWith = (facts, recs = RECS, ai = AI) => Object.fromEntries(Object.entries({ 'recommendations.json': recs, 'aiselected.json': ai, 'data/company-facts.json': facts }).filter(([, body]) => body !== undefined));
const noteOf = (page, id) => (page.element(id).hidden ? null : textOf(page.element(id === 'marksNote' ? 'marksNoteText' : id).innerHTML || page.element(id).textContent));
async function loadAll(files, order = ORDERS[0]) {
  const page = loadPage(files);
  for (const step of order) await page.run(step);
  return page;
}
// A halt is named apart from the warnings: the exchange also stops a stock for a split or a merger.
const MARKS_NOTE = '⚠는 한국거래소가 경고로 지정했거나 거래를 멈춘 종목입니다(12월 24일 기준). 점수와 순위에는 반영하지 않으며, 이 때문에 목록에서 빼지도 않습니다.';

test('the note on the designations says of which day they are, whichever file arrives last', async () => {
  for (const order of ORDERS) {
    const page = await loadAll(filesWith(factsFile(KNOWN)), order);
    assert.equal(noteOf(page, 'marksNote'), MARKS_NOTE, order.join(', '));
    assert.equal(noteOf(page, 'factsNote'), null);
    // Both lists have the warning of the company that is in both.
    for (const id of ['recommendations', 'aiSelectedList']) assert.equal((page.element(id).innerHTML.match(/한국거래소 지정: 관리종목/g) || []).length, 1, `${id}, ${order.join(', ')}`);
    // A screen reader gets a name for the sign, which would otherwise be skipped in the middle of a sentence.
    assert.match(page.element('marksNoteText').innerHTML, /^<span role="img" aria-label="경고 표시">⚠\uFE0E<\/span>는 /);
  }
});

test('both notes are complete whichever file arrives last', async () => {
  // Only recommendations.json has 나, whose designations are not known and whose results are, and only the AI list has 라.
  const facts = factsFile({ ...KNOWN, '000002.KS': company({ marks: null, results: KR_RESULTS }), '000004.KQ': company({ marks: null }) });
  for (const order of ORDERS) {
    const page = await loadAll(filesWith(facts), order);
    assert.equal(noteOf(page, 'marksNote'), `${MARKS_NOTE} 일부 종목(나, 라)은 지정 여부를 확인하지 못했습니다.`, order.join(', '));
    assert.equal(noteOf(page, 'factsNote'), '실적은 가장 최근 보고서의 값을 1년 전 같은 기간과 비교한 것입니다. 실적의 출처는 금융감독원 OpenDART입니다.', order.join(', '));
  }
});

test('a pick whose designations are not known is named in the note, so that no row passes for a stock that was checked', async () => {
  const note = async (companies, marksDate, recs, ai) => noteOf(await loadAll(filesWith(factsFile(companies, marksDate), recs, ai)), 'marksNote');
  const unknown = company({ marks: null });
  assert.equal(await note({ ...KNOWN, '000003.KQ': unknown }), `${MARKS_NOTE} 일부 종목(다)은 지정 여부를 확인하지 못했습니다.`);
  // A pick that the file does not have is not known either. Each company is named once.
  const { '000001.KS': first, ...others } = KNOWN;
  assert.deepEqual(first.marks, ['관리종목']);
  assert.equal(await note({ ...others, '000004.KQ': unknown }), `${MARKS_NOTE} 일부 종목(가, 라)은 지정 여부를 확인하지 못했습니다.`);
  // Up to three are named, and more of them, as when the file of one market could not be read, are counted.
  const kosdaq = names => ({ ...RECS, KOSDAQ: { safe: names.map((name, i) => pick(name, `00001${i}.KQ`)), aggressive: [] } });
  assert.equal(await note(KNOWN, '2026-12-24', kosdaq(['마', '바', '사'])), `${MARKS_NOTE} 일부 종목(마, 바, 사)은 지정 여부를 확인하지 못했습니다.`);
  assert.equal(await note(KNOWN, '2026-12-24', kosdaq(['마', '바', '사', '아'])), `${MARKS_NOTE} 일부 종목(마, 바 외 2개)은 지정 여부를 확인하지 못했습니다.`);
  // A Korean pick of the AI list with an exchange of another name cannot be looked up, so it is not known either.
  assert.equal(await note(KNOWN, '2026-12-24', RECS, { ...AI, korean_market: [aiItem('차', '000001', 'KRX')] }), `${MARKS_NOTE} 일부 종목(차)은 지정 여부를 확인하지 못했습니다.`);
  // Nothing known at all: it says so, and explains no sign.
  const nothing = '이번에는 한국거래소의 경고 지정을 확인하지 못했습니다.';
  assert.equal(await note(Object.fromEntries(Object.keys(KNOWN).map(key => [key, unknown])), null), nothing);
  assert.equal(await note({ NVDA: unknown }, '2026-12-24'), nothing);
  // Only US picks on screen: there is nothing to say.
  assert.equal(await note(KNOWN, '2026-12-24', { ...RECS, KOSPI: undefined, KOSDAQ: undefined }, { ...AI, korean_market: [] }), null);
  // An old list says so with its own date.
  assert.equal(await note(KNOWN, '2026-12-11'), MARKS_NOTE.replace('24일', '11일'));
});

test('the note on results and filings names what is on screen and the sources of just that', async () => {
  const note = async (companies) => noteOf(await loadAll(filesWith(factsFile({ ...KNOWN, ...companies }))), 'factsNote');
  const RESULTS_NOTE = '실적은 가장 최근 보고서의 값을 1년 전 같은 기간과 비교한 것입니다.';
  const kr = (fields) => ({ '000002.KS': company(fields) });
  const us = (fields) => ({ NVDA: company({ marks: null, ...fields }) });
  assert.equal(await note({ ...kr({ results: KR_RESULTS }), ...us({ filings: FILINGS }) }), `${RESULTS_NOTE} 실적과 공시의 출처는 금융감독원 OpenDART와 미국 SEC EDGAR입니다.`);
  assert.equal(await note(kr({ results: KR_RESULTS })), `${RESULTS_NOTE} 실적의 출처는 금융감독원 OpenDART입니다.`);
  assert.equal(await note(us({ results: US_RESULTS, filings: FILINGS })), `${RESULTS_NOTE} 실적과 공시의 출처는 미국 SEC EDGAR입니다.`);
  assert.equal(await note(kr({ filings: FILINGS })), '공시의 출처는 금융감독원 OpenDART입니다.');
  assert.equal(await note(kr({ results: null, filings: [] })), null);
  // Results of a company that is only in the AI list are not on screen.
  assert.equal(await note({ '000004.KQ': company({ results: KR_RESULTS, filings: FILINGS }) }), null);
});

test('the file is optional: without it no row and no note speaks of it', async () => {
  const page = await loadAll(filesWith(undefined));
  assert.doesNotMatch(page.element('recommendations').innerHTML + page.element('aiSelectedList').innerHTML, /pick-warning|pick-results|pick-filings/);
  assert.deepEqual([noteOf(page, 'marksNote'), noteOf(page, 'factsNote')], [null, null]);
  assert.deepEqual([page.element('recommendationsError').textContent, page.element('aiSelectedError').textContent], ['', '']);
});

test('a file that is there but cannot be read never leaves the picks without a warning and without a word', async () => {
  const without = await loadAll(filesWith(undefined));
  const files = filesWith(factsFile(KNOWN));
  const refreshed = await loadAll(files);
  for (const facts of [new Error('no connection'), '{ not json', 'null', [], { companies: [] }, { lastUpdated: 'x' }]) {
    // On the first load the rows are those of before, and the note says what is not known. No error is shown.
    const page = await loadAll(filesWith(facts));
    for (const id of ['recommendations', 'aiSelectedList']) assert.equal(page.element(id).innerHTML, without.element(id).innerHTML, String(facts));
    assert.deepEqual([noteOf(page, 'marksNote'), noteOf(page, 'factsNote')], ['이번에는 한국거래소의 경고 지정을 확인하지 못했습니다.', null], String(facts));
    assert.deepEqual([page.element('recommendationsError').textContent, page.element('aiSelectedError').textContent], ['', '']);
    // On a refresh, where the picks can come from the browser's storage, the warnings of the last load stay with their day.
    files['data/company-facts.json'] = facts;
    await refreshed.run('loadCompanyFacts()');
    for (const id of ['recommendations', 'aiSelectedList']) assert.match(refreshed.element(id).innerHTML, /한국거래소 지정: 관리종목/, String(facts));
    assert.equal(noteOf(refreshed, 'marksNote'), MARKS_NOTE, String(facts));
  }
});

test('after a refresh without the file the lines and the notes are gone, and without the lists the notes are gone', async () => {
  const files = filesWith(factsFile({ ...KNOWN, '000002.KS': company({ results: KR_RESULTS }) }));
  const page = await loadAll(files);
  assert.notEqual(noteOf(page, 'factsNote'), null);
  const facts = files['data/company-facts.json'];
  delete files['data/company-facts.json'];
  await page.run('loadCompanyFacts()');
  assert.deepEqual([noteOf(page, 'marksNote'), noteOf(page, 'factsNote')], [null, null]);
  for (const id of ['recommendations', 'aiSelectedList']) assert.doesNotMatch(page.element(id).innerHTML, /pick-warning|pick-results/);
  files['data/company-facts.json'] = facts;
  await page.run('loadCompanyFacts()');
  assert.equal(noteOf(page, 'marksNote'), MARKS_NOTE);
  delete files['recommendations.json'];
  await page.run('fetchRecs()');
  assert.equal(noteOf(page, 'factsNote'), null);
  assert.equal(noteOf(page, 'marksNote'), MARKS_NOTE, 'the AI list is still on screen');
  delete files['aiselected.json'];
  await page.run('loadAiSelectedRecommendations()');
  assert.equal(noteOf(page, 'marksNote'), null);
  assert.equal(page.element('aiSelectedList').innerHTML, '');
  assert.equal(page.element('aiSelectedError').textContent, 'AI 선정 추천을 불러오지 못했습니다.');
});

test('the lists are written again only when the file changes a row, so an open reason of the AI list stays open', async () => {
  const quiet = { ...KNOWN, '000001.KS': company() };
  const page = await loadAll(filesWith(factsFile(quiet)));
  assert.deepEqual(['recommendations', 'aiSelectedList'].map(id => page.element(id).writes), [1, 1]);
  await page.run('loadAiSelectedRecommendations()');
  assert.equal(page.element('aiSelectedList').writes, 1, 'the same list after a refresh');
  const marked = await loadAll(filesWith(factsFile(KNOWN)));
  assert.deepEqual(['recommendations', 'aiSelectedList'].map(id => marked.element(id).writes), [2, 2]);
  // The ids of the reasons are unique in the list that is on screen.
  const ids = [...marked.element('aiSelectedList').innerHTML.matchAll(/aria-controls="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, 3);
});

test('the notes stand under the two notes on the lists, hidden until there is something to say, with a link to what each name means', () => {
  assert.match(template, /<p class="pick-note" data-i18n="pickNote">[^<]*<\/p>\s*<p id="marksNote" class="pick-note" hidden><span id="marksNoteText"><\/span> <a href="stocks\/rationale\.html#marks" data-i18n="marksLink">지정의 뜻 보기<\/a><\/p>\s*<p id="factsNote" class="pick-note" hidden><\/p>/);
});

test('a comparison never says "작년": from January on, a quarter of the year before would be compared with the wrong year', () => {
  assert.doesNotMatch(template, /작년|지난해|올해/);
});

test('a refresh asks for both optional files with the others, once', async () => {
  const page = loadPage(filesWith(factsFile(KNOWN)));
  await page.run('refreshAllData()');
  for (const file of ['data/company-facts.json', 'data/market-rates.json', 'recommendations.json', 'aiselected.json']) {
    assert.equal(page.requests.filter(request => request === file).length, 1, file);
  }
  assert.equal(noteOf(page, 'marksNote'), MARKS_NOTE);
});
