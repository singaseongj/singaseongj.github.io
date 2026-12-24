// Tests for src/data/dart.js: which filings are shown and under which title, what the accounts of a report say, and the
// requests. No network. tests/fixtures/dart holds real answers of OpenDART of 2026-12-24:
//   titles.tsv     all 476 titles of 주요사항보고 (B) and 거래소공시 (I) of two weeks, each with the group it is shown in ("-": not shown)
//   accounts.json  182 rows of fnlttMultiAcnt for 기아, 메지온, 메리츠금융지주 and 신영증권
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanTitle, dartFilings, dartKey, filingGroup, newestResult, parseCorpCodes, readCorpCodeAnswer, readDart, reportRounds, startOf,
} from '../src/data/dart.js';
import { accountRows as rowsOf, codeEntry, codesArchive, codesXml, dartAnswer, filingRow as row, FILINGS, LISTED } from './helpers/reportServices.js';
import { zipOf } from './helpers/zip.js';

const TODAY = '2026-12-24';
const NOW = Date.parse('2026-12-24T08:00:00Z');
const TITLES = readFileSync(new URL('./fixtures/dart/titles.tsv', import.meta.url), 'utf8').split('\n').filter(Boolean).map(line => line.split('\t'));

const KIA = '000270';
const MEZZION = '140410';
const MERITZ = '138040';
const SHINYOUNG = '001720';
const THIRD_QUARTER = { year: '2026', code: '11014' };
const resultOf = (rows, options = {}) => newestResult(rows, { today: TODAY, ...options });
// The rows with some fields of one account changed.
const change = (rows, account, fields) => rows.map(row => (row.account_nm === account ? { ...row, ...fields } : row));

// --- Titles ---------------------------------------------------------------------------------------

test('every one of the 476 real titles is in the group that was decided for it', () => {
  assert.equal(TITLES.length, 476);
  for (const [group, , name] of TITLES) assert.equal(String(filingGroup(name) ?? '-'), group, name);
});

test('what can hurt a shareholder is in the first group, routine is not shown', () => {
  const groupOf = name => filingGroup(name);
  for (const name of [
    '주요사항보고서(유상증자결정)', '[기재정정]주요사항보고서(전환사채권발행결정)', '횡령ㆍ배임혐의발생              ', '사채원리금미지급발생', '주요사항보고서(채권은행등의관리절차개시)',
    '기타시장안내(관리종목지정우려종목)              (시가총액 200억원 미달)', '기타시장안내              (주권 상장폐지 우려 예고)', '경영권변경등에관한계약체결', '최대주주변경',
    '불성실공시법인지정예고              (공시번복)', '주요사항보고서(회생절차개시신청)', '소송등의제기ㆍ신청(경영권분쟁소송)', '해산사유발생',
    '주권매매거래정지해제              (상장폐지에 따른 정리매매 개시)', '조회공시요구(풍문또는보도)              (대표이사 등 현직 임원의 횡령·배임 피소설)',
  ]) assert.equal(groupOf(name), 1, name);
  for (const name of [
    '주주명부폐쇄기간또는기준일설정', '기타경영사항(자율공시)              (배당기준일 변경 안내)', '주주총회소집결의', '기업설명회(IR)개최', '전환가액의조정              (제6회차)',
    '증권발행결과(자율공시)              (제3자배정 유상증자)', '최대주주등소유주식변동신고서(최대주주변경시)', '대표이사변경', '유동성공급계약의체결',
    '기업가치제고계획(자율공시)              (PBR 개선 계획 제출 기업)', '권리락              (유상증자)',
  ]) assert.equal(groupOf(name), null, name);
  // A word of the first group that means less.
  for (const name of [
    '주권매매거래정지해제              (액면병합 주권 변경상장)', '주권매매거래정지              (주식의 병합, 분할 등 전자등록 변경, 말소)', '불성실공시법인미지정              (지정유예)',
    '관리종목지정해제', '투자주의환기종목지정해제', '조회공시요구(감사의견비적정설)에대한답변', '파산신청기각', '유상증자결정(종속회사의주요경영사항)',
    '전환사채(해외전환사채포함)발행후만기전사채취득', '투자유의안내              (동양1우선주 관리종목지정 우려 예고)', '기타주요경영사항              (주주배정 유상증자 결정 철회)',
  ]) assert.equal(groupOf(name), 2, name);
  // A cancelled contract is no lifted warning.
  assert.equal(groupOf('최대주주변경을수반하는주식양수도계약해제ㆍ취소등'), 1);
  // The part of a subsidiary and a correction come last.
  assert.equal(groupOf('단일판매ㆍ공급계약체결'), 2);
  assert.equal(groupOf('[기재정정]단일판매ㆍ공급계약체결'), 3);
  assert.equal(groupOf('단일판매ㆍ공급계약체결(자회사의 주요경영사항)'), 3);
});

test('a title is shown without the name of the form, with its mark at the end and its detail right behind', () => {
  const cases = {
    '주요사항보고서(유상증자결정)': '유상증자결정',
    '[기재정정]유상증자결정': '유상증자결정(정정)',
    '[기재정정]주요사항보고서(유상증자결정)': '유상증자결정(정정)',
    '[첨부정정]주요사항보고서(회사합병결정)': '회사합병결정(첨부정정)',
    '유상증자결정              ': '유상증자결정',
    '투자판단관련주요경영사항              (유데나필의 호주 특허권 양도 계약 체결)': '투자판단관련주요경영사항(유데나필의 호주 특허권 양도 계약 체결)',
    '주요사항보고서(유상증자결정)(자회사의 주요경영사항)': '유상증자결정(자회사의 주요경영사항)',
    '[기재정정]주요사항보고서(유상증자결정)(자회사의 주요경영사항)              (제3자배정)': '유상증자결정(자회사의 주요경영사항)(제3자배정)(정정)',
    '[기재정정]주요사항보고서(중요한자산양수도결정(기타))': '중요한자산양수도결정(기타)(정정)',
    '기타시장안내              (개선계획서 제출 )': '기타시장안내(개선계획서 제출)',
    '투자판단관련주요경영사항(임상시험계획승인신청)              (BCMA 항체약물 접합체 (ADC) LCB43의 제 1a/1b상)': '투자판단관련주요경영사항(임상시험계획승인신청)(BCMA 항체약물 접합체 (ADC) LCB43의 제 1a/1b상)',
    '주요사항보고서': '주요사항보고서',
    '주요사항보고서(유상증자결정': '주요사항보고서(유상증자결정',
  };
  for (const [name, title] of Object.entries(cases)) assert.equal(cleanTitle(name), title, name);
  for (const [, , name] of TITLES) {
    const title = cleanTitle(name);
    assert.ok(title.length > 0 && title.length <= 100 && !/^\[기재정정\]|주요사항보고서|\s{2}|\s\)|\s$/.test(title), title);
  }
  // Only the longest real title is cut. What matters often stands at the end.
  assert.equal(TITLES.filter(([, , name]) => cleanTitle(name).endsWith('…')).length, 1);
  assert.ok(TITLES.some(([, , name]) => cleanTitle(name).endsWith('기한이익의 상실)')));
});

// --- The filings of a company ---------------------------------------------------------------------

const filings = rows => dartFilings(rows, '00808022', TODAY);
const brief = rows => filings(rows).map(({ date, title }) => `${date} ${title}`);

test('the real filings of 메지온: two of one kind on a day are shown once, and routine is left out', () => {
  assert.deepEqual(filings([...FILINGS.B, ...FILINGS.I]), [
    { date: '2026-12-16', title: '자기전환사채매도결정', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261216000436' },
  ]);
});

test('at most two filings are shown, the first group before the second, then the newest', () => {
  const contract = row('20261223', '단일판매ㆍ공급계약체결', '20261223900001', '코');
  const dividend = row('20261222', '현금ㆍ현물배당결정', '20261222900001', '코');
  const issue = row('20261201', '주요사항보고서(유상증자결정)', '20261201000001');
  const suit = row('20261205', '소송등의제기ㆍ신청(경영권분쟁소송)', '20261205900001', '코');
  assert.deepEqual(brief([contract, dividend]), ['2026-12-23 단일판매ㆍ공급계약체결', '2026-12-22 현금ㆍ현물배당결정']);
  assert.deepEqual(brief([issue, contract, dividend]), ['2026-12-23 단일판매ㆍ공급계약체결', '2026-12-01 유상증자결정']);
  assert.deepEqual(brief([issue, contract, dividend, suit]), ['2026-12-05 소송등의제기ㆍ신청(경영권분쟁소송)', '2026-12-01 유상증자결정']);
  const correction = row('20261224', '[기재정정]단일판매ㆍ공급계약체결', '20261224900001', '코');
  assert.deepEqual(brief([correction, contract, dividend]), ['2026-12-23 단일판매ㆍ공급계약체결', '2026-12-22 현금ㆍ현물배당결정']);
});

test('one event in both lists is one filing, and withdrawn, old and foreign rows are left out', () => {
  const both = [row('20261222', '주요사항보고서(유상증자결정)', '20261222000456'), row('20261222', '유상증자 결정              ', '20261222900456', '코')];
  assert.deepEqual(filings(both).map(({ url }) => url.slice(-14)), ['20261222000456']);
  assert.deepEqual(brief([row('20261222', '주요사항보고서(유상증자결정)', '20261222000456', '철')]), []);
  assert.deepEqual(brief([row('20261124', '감자결정', '20261124900001'), row('20261224', '감자결정', '20261224900001')]), ['2026-12-24 감자결정', '2026-11-24 감자결정']); // 30 days, today too
  assert.deepEqual(brief([row('20261123', '감자결정', '20261123900001'), row('20261225', '감자결정', '20261225900001')]), []);
  assert.deepEqual(brief([{ ...row('20261222', '감자결정', '20261222900001'), corp_code: '00106641' }, row('20261222', '감자결정', '1'), row('x', '감자결정', '20261222900001'), row('20261222', null, '20261222900001'), null]), []);
});

// --- The results of real companies ----------------------------------------------------------------

test('기아: the third quarter with the one a year before, as it was published', () => {
  assert.deepEqual(resultOf(rowsOf(KIA)).result, {
    start: '2026-07-01', end: '2026-09-30', months: 3, currency: 'KRW',
    revenue: 31597447000000, revenueYearAgo: 28686037000000,
    operatingIncome: 1818286000000, operatingIncomeYearAgo: 1462251000000,
    netIncome: 1285538000000, netIncomeYearAgo: 1422460000000,
    debtRatio: 59.9,
    filed: '2026-11-16',
    url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261116001529',
  });
});

test('기아: the half-year, first quarter and annual reports', () => {
  const income = (year, code, today) => {
    const { result } = resultOf(rowsOf(KIA, { year, code }), { today });
    return [result.start, result.end, result.months, result.operatingIncome / 1e6, result.operatingIncomeYearAgo / 1e6, result.debtRatio];
  };
  assert.deepEqual(income('2026', '11012', '2026-10-01'), ['2026-04-01', '2026-06-30', 3, 2628559, 2764766, 65.1]);
  assert.deepEqual(income('2026', '11013', '2026-06-01'), ['2026-01-01', '2026-03-31', 3, 2205091, 3008588, 70.9]);
  assert.deepEqual(income('2025', '11011', '2026-04-01'), ['2025-01-01', '2025-12-31', 12, 9078148, 12667139, 61.8]);
});

test('메지온: a loss, without the accounts that its report does not have', () => {
  const { result } = resultOf(rowsOf(MEZZION));
  assert.deepEqual([result.revenue, result.netIncome, result.netIncomeYearAgo], [null, null, null]);
  assert.deepEqual([result.operatingIncome, result.operatingIncomeYearAgo, result.debtRatio], [-4208946383, -4651587291, 134.9]);
});

test('a financial company has neither revenue nor debt ratio', () => {
  const { result } = resultOf(rowsOf(MERITZ));
  assert.deepEqual([result.operatingIncome, result.operatingIncomeYearAgo, result.netIncome], [519945603420, 862313205452, 490467578970]);
  assert.deepEqual([result.revenue, result.revenueYearAgo, result.debtRatio], [null, null, null]);
  // 신영증권 has a line 매출액 of 1.25 trillion won.
  const { result: shinyoung } = resultOf(rowsOf(SHINYOUNG));
  assert.deepEqual([shinyoung.revenue, shinyoung.revenueYearAgo, shinyoung.debtRatio], [null, null, null]);
  // The industry says it too, whatever the balance sheet looks like.
  const { result: broker } = resultOf(rowsOf(KIA), { sector: '증권' });
  assert.deepEqual([broker.revenue, broker.debtRatio, broker.operatingIncome], [null, null, 1818286000000]);
});

test('the latest balance sheet tells the newest report, not the year and the code', () => {
  // The business year of 신영증권 begins in April: the annual report "2025" ends in March 2025.
  const { result } = resultOf(rowsOf(SHINYOUNG));
  assert.deepEqual([result.start, result.end, result.months, result.operatingIncome, result.operatingIncomeYearAgo], ['2026-07-01', '2026-09-30', 3, 54202570582, 36034611208]);
  assert.deepEqual(resultOf([...rowsOf(SHINYOUNG)].reverse()).result, result);
});

// --- Rows that contradict themselves ---------------------------------------------------------------

test('a quarter counts only with the amount since the start of the year', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  const { result } = resultOf(change(rows, '영업이익', { thstrm_add_amount: '' }));
  assert.deepEqual([result.operatingIncome, result.operatingIncomeYearAgo, result.revenue], [null, null, 31597447000000]);
  // The amounts of the year before are checked by themselves.
  const { result: other } = resultOf(change(rows, '영업이익', { frmtrm_add_amount: undefined }));
  assert.deepEqual([other.operatingIncome, other.operatingIncomeYearAgo, other.revenueYearAgo], [1818286000000, null, 28686037000000]);
});

test('an amount can have blanks around it, and anything that is no number is unknown', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  const income = thstrm_amount => resultOf(change(rows, '영업이익', { thstrm_amount })).result.operatingIncome;
  for (const text of [' 1,818,286,000,000 ', '1818286000000']) assert.equal(income(text), 1818286000000, text);
  assert.equal(income('-1,818,286,000,000'), -1818286000000);
  for (const text of ['-', '', ' ', null, undefined, '(1,818,286,000,000)', '1,818,286.5', '1,81', 'x']) assert.equal(income(text), null, String(text));
});

test('the revenue can have other names, and the statement can be one of comprehensive income', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  for (const account_nm of ['영업수익', '수익(매출액)', '매 출 액']) assert.equal(resultOf(change(rows, '매출액', { account_nm })).result.revenue, 31597447000000, account_nm);
  assert.equal(resultOf(change(rows, '매출액', { account_nm: '매출원가' })).result.revenue, null);
  assert.deepEqual(resultOf(rows.map(item => (item.sj_div === 'IS' ? { ...item, sj_div: 'CIS' } : item))), resultOf(rows));
});

test('amounts that contradict each other are unknown', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  // The whole time in the column of the quarter.
  const swapped = rows.map(item => ({ ...item, thstrm_amount: item.thstrm_add_amount ?? item.thstrm_amount, thstrm_add_amount: item.thstrm_add_amount && item.thstrm_amount }));
  assert.deepEqual(resultOf(swapped), { end: '2026-09-30', filed: '2026-11-16', problem: 'the quarter contradicts the amount since the start of the year' });
  const twice = rows.map(item => ({ ...item, thstrm_amount: item.thstrm_add_amount ?? item.thstrm_amount }));
  assert.equal(resultOf(twice).problem, 'the quarter is not given by itself');
  // The whole last year in the column of the quarter a year before.
  const lastYear = change(rows, '매출액', { frmtrm_amount: '114,140,919,000,000' });
  const { result } = resultOf(lastYear);
  assert.deepEqual([result.operatingIncome, result.operatingIncomeYearAgo, result.revenueYearAgo, result.netIncomeYearAgo], [1818286000000, null, null, null]);
  // 당기순이익(손실) comes twice. Two different amounts leave it open.
  let seen = 0;
  const unequal = rows.map(item => (item.account_nm === '당기순이익(손실)' && item.fs_div === 'CFS' && (seen += 1) === 2 ? { ...item, thstrm_amount: '1' } : item));
  assert.deepEqual([resultOf(unequal).result.netIncome, resultOf(unequal).result.operatingIncome], [null, 1818286000000]);
  // One account with the nine months in both columns is unknown, and the others stay. Without any revenue both are zero.
  const withIncome = fields => { const { result: one } = resultOf(change(rows, '영업이익', fields)); return [one.operatingIncome, one.operatingIncomeYearAgo, one.netIncome, one.netIncomeYearAgo]; };
  assert.deepEqual(withIncome({ thstrm_amount: '6,651,936,000,000' }), [null, null, 1285538000000, 1422460000000]);
  assert.deepEqual(withIncome({ frmtrm_amount: '7,235,605,000,000' }), [1818286000000, null, 1285538000000, 1422460000000]);
  assert.equal(resultOf(change(rows, '매출액', { thstrm_amount: '0', thstrm_add_amount: '0' })).result.revenue, 0);
  // A first quarter with two amounts for the same three months.
  const first = change(rowsOf(KIA, { year: '2026', code: '11013' }), '영업이익', { thstrm_add_amount: '1' });
  assert.deepEqual(resultOf(first, { today: '2026-06-01' }).problem, 'two different amounts for one time');
});

test('the dates of the income statement have to fit the balance sheet', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  const dated = fields => resultOf(rows.map(item => (item.sj_div === 'IS' ? { ...item, ...fields } : item)));
  for (const thstrm_dt of ['2026.01.01 ~ 2026.06.30', '2026.05.15 ~ 2026.09.30', '', undefined, '2026.09.30 현재', '2026.01.01 ~ 2026.09.31']) {
    assert.equal(dated({ thstrm_dt }).problem, 'the income statement is for another time', thstrm_dt);
  }
  const { result } = dated({ frmtrm_dt: '2025.01.01 ~ 2025.12.31' }); // the last year, not its third quarter
  assert.deepEqual([result.revenueYearAgo, result.operatingIncomeYearAgo, result.netIncomeYearAgo, result.operatingIncome], [null, null, null, 1818286000000]);
  // A row without a date, or one that is not used, does not matter. Two dates that differ do.
  const partly = (account, thstrm_dt) => resultOf(change(rows, account, { thstrm_dt }));
  assert.equal(partly('매출액', '').result.revenue, 31597447000000);
  assert.equal(partly('총포괄손익', '2025.01.01 ~ 2025.12.31').result.revenue, 31597447000000);
  assert.equal(partly('매출액', '2026.01.01 ~ 2026.06.30').problem, 'the income statement is for another time');
  assert.equal(partly('부채총계', '').result.debtRatio, 59.9);
  assert.equal(partly('부채총계', '2026.06.30 현재').problem, 'the day of the balance sheet is not clear');
  // A company that began in July has no longer time: its quarter is everything since the start.
  const young = rows.map(item => (item.sj_div === 'IS' ? { ...item, thstrm_dt: '2026.07.01 ~ 2026.09.30', thstrm_add_amount: item.thstrm_amount, frmtrm_dt: '' } : item));
  assert.deepEqual([resultOf(young).result.operatingIncome, resultOf(young).result.operatingIncomeYearAgo], [1818286000000, null]);
});

test('a report that cannot be read does not give way to an older one', () => {
  const rows = rowsOf(KIA);
  const broken = rows.map(item => (item.reprt_code === '11014' && item.sj_div === 'IS' ? { ...item, thstrm_dt: '' } : item));
  assert.equal(resultOf(broken).result, undefined);
  const undated = rows.map(item => (item.reprt_code === '11014' ? { ...item, thstrm_dt: '' } : item));
  assert.equal(resultOf(undated).problem, 'the day of the balance sheet is not clear');
  // The half-year report was filed on 16 September, so it cannot be about a time that ended later.
  const olderUndated = rows.map(item => (item.reprt_code === '11012' ? { ...item, thstrm_dt: '' } : item));
  assert.equal(resultOf(olderUndated).result.end, '2026-09-30');
});

test('the consolidated statements are never mixed with the separate ones', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  const without = rows.filter(item => !(item.fs_div === 'CFS' && item.account_nm === '영업이익'));
  assert.deepEqual([resultOf(without).result.operatingIncome, resultOf(without).result.netIncome], [null, 1285538000000]);
  // A company without subsidiaries has separate ones only.
  const separate = resultOf(rows.filter(item => item.fs_div === 'OFS')).result;
  assert.deepEqual([separate.operatingIncome, separate.debtRatio], [892042000000, 44.5]);
});

test('the debt ratio needs a positive equity and totals that add up', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  const ratio = (account, thstrm_amount) => resultOf(change(rows, account, { thstrm_amount })).result.debtRatio;
  assert.equal(ratio('자본총계', '0'), null);
  assert.equal(ratio('자본총계', '-62,271,502,000,000'), null);
  assert.equal(ratio('부채총계', '3,732,799,600,000'), null); // a digit is missing
  assert.equal(ratio('자산총계', ''), null);
  // Debts of 12 and an equity of -2 make assets of 10. That is no debt ratio of -600 %.
  const totals = { 자산총계: '10,000,000,000', 부채총계: '12,000,000,000', 자본총계: '-2,000,000,000' };
  const eaten = rows.map(item => (totals[item.account_nm] ? { ...item, thstrm_amount: totals[item.account_nm] } : item));
  assert.deepEqual([resultOf(eaten).result.debtRatio, resultOf(eaten).result.operatingIncome], [null, 1818286000000]);
  // Nothing left at all is no ratio either, and totals that are rounded can differ a little.
  const nothing = { 자산총계: '12,000,000,000', 부채총계: '12,000,000,000', 자본총계: '0' };
  assert.equal(resultOf(rows.map(item => (nothing[item.account_nm] ? { ...item, thstrm_amount: nothing[item.account_nm] } : item))).result.debtRatio, null);
  assert.equal(ratio('자산총계', '99,599,498,000,001'), 59.9);
});

test('a result needs a receipt, a currency, an amount and a recent end', () => {
  const rows = rowsOf(KIA, THIRD_QUARTER);
  const all = fields => resultOf(rows.map(item => ({ ...item, ...fields })));
  assert.equal(all({ rcept_no: '2026' }).problem, 'no usable receipt number');
  assert.equal(all({ rcept_no: '20260930001529' }).problem, 'no usable receipt number'); // filed before the quarter was over
  assert.equal(all({ rcept_no: '20261225001529' }).problem, 'no usable receipt number'); // tomorrow
  assert.equal(all({ rcept_no: '20261224001529' }).result.filed, TODAY);
  assert.equal(all({ currency: '' }).problem, 'no currency');
  assert.equal(all({ currency: 'USD' }).result.currency, 'USD');
  assert.equal(resultOf(rows.filter(item => item.sj_div === 'BS')).problem, 'neither revenue nor profit is given');
  assert.ok(resultOf(rows, { today: '2027-04-18' }).result);
  assert.equal(resultOf(rows, { today: '2027-04-19' }).problem, 'too old, or no amount is known');
});

test('the start of a period is worked out from its end', () => {
  assert.equal(startOf('2026-09-30', 3), '2026-07-01');
  assert.equal(startOf('2027-03-31', 3), '2027-01-01');
  assert.equal(startOf('2027-01-31', 3), '2026-11-01');
  assert.equal(startOf('2028-02-29', 3), '2027-12-01');
  assert.equal(startOf('2026-12-31', 12), '2026-01-01');
  assert.equal(startOf('2027-03-31', 12), '2026-04-01');
});

test('the last two quarters are asked for first, in the report of a December year, then every other report', () => {
  const rounds = today => reportRounds(today).map(({ end, reports }) => [end, reports.map(({ year, code }) => `${year} ${code}`)]);
  assert.deepEqual(rounds('2026-12-24'), [
    ['2026-09-30', ['2026 11014']],
    ['2026-06-30', ['2026 11012']],
    [null, ['2026 11011', '2026 11013', '2025 11011', '2025 11012', '2025 11013', '2025 11014']],
  ]);
  assert.deepEqual(rounds('2027-01-02').slice(0, 2), [['2026-12-31', ['2026 11011']], ['2026-09-30', ['2026 11014']]]);
  assert.deepEqual(rounds('2027-04-20').slice(0, 2), [['2027-03-31', ['2027 11013']], ['2026-12-31', ['2026 11011']]]);
  assert.deepEqual(rounds('2026-09-30').slice(0, 2), [['2026-06-30', ['2026 11012']], ['2026-03-31', ['2026 11013']]]); // the quarter is not over
  for (const today of ['2026-12-24', '2027-01-02', '2027-04-20', '2027-07-31']) {
    const all = rounds(today).flatMap(([, reports]) => reports);
    assert.equal(all.length, 8);
    assert.equal(new Set(all).size, 8);
  }
});

// --- Key and company numbers ----------------------------------------------------------------------

test('an empty key is no key', () => {
  assert.equal(dartKey({ DART_API_KEY: ' abc \n' }), 'abc');
  for (const DART_API_KEY of [undefined, '', '  \n']) assert.equal(dartKey({ DART_API_KEY }), null);
});

test('company numbers are read for listed companies, letters in the code too', () => {
  const codes = parseCorpCodes(codesXml());
  for (const [stock, corp] of Object.entries(LISTED)) assert.equal(codes[stock], corp);
  assert.equal(codes[''], undefined);
  assert.equal(parseCorpCodes(codesXml('', 100)), null); // not complete
  assert.equal(parseCorpCodes(codesXml().replaceAll('005930', '      ')), null);
  assert.equal(parseCorpCodes(''), null);
  // Of two companies with one code the living one was changed last.
  assert.equal(parseCorpCodes(codesXml(codeEntry('09999999', '옛 회사', KIA, '20150101')))[KIA], LISTED[KIA]);
  assert.equal(parseCorpCodes(codesXml(codeEntry('09999999', '새 회사', KIA, '20261201')))[KIA], '09999999');
});

test('an answer that is no archive tells its status', () => {
  const codes = readCorpCodeAnswer(codesArchive());
  assert.equal(codes[KIA], LISTED[KIA]);
  assert.throws(() => readCorpCodeAnswer(Buffer.from('<?xml version="1.0"?><result><status>010</status><message>등록되지 않은 키입니다.</message></result>')), /does not know the key/);
  assert.throws(() => readCorpCodeAnswer(Buffer.from('{"status":"020","message":"요청 제한을 초과하였습니다."}')), /limit of requests/);
  assert.throws(() => readCorpCodeAnswer(Buffer.from('<html>')), /the list of company numbers: not a ZIP archive/);
  assert.throws(() => readCorpCodeAnswer(codesArchive().subarray(0, 5000)), /the list of company numbers: not a ZIP archive/); // cut off
  assert.throws(() => readCorpCodeAnswer(zipOf([{ name: 'CORPCODE.xml', data: '<result></result>' }])), /not complete/);
});

// --- The requests ---------------------------------------------------------------------------------

const KEY = 'k'.repeat(40);
const TICKERS = [`${KIA}.KS`, `${MEZZION}.KQ`, `${MERITZ}.KS`];

async function run(answers = dartAnswer, { tickers = TICKERS, cache = null, sectors } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dart-'));
  const codesFile = path.join(dir, 'data', 'cache', 'codes.json');
  const asked = [];
  const logs = [];
  try {
    if (cache) {
      await mkdir(path.dirname(codesFile), { recursive: true });
      await writeFile(codesFile, JSON.stringify(cache));
    }
    const result = await readDart({
      tickers, sectors, key: KEY, today: TODAY, nowMs: NOW, codesFile, log: line => logs.push(line),
      ask: async (url, options) => {
        asked.push({ url, options });
        const answer = await answers(url);
        if (answer instanceof Error) throw answer;
        return Buffer.isBuffer(answer) ? answer : structuredClone(answer);
      },
    });
    const stored = await readFile(codesFile, 'utf8').then(JSON.parse, () => null);
    return { result, asked, logs, stored };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const cacheOf = (days, numbers = LISTED) => ({ version: 1, fetchedAt: new Date(NOW - days * 86_400_000).toISOString(), numbers });
const network = () => new Error('opendart.fss.or.kr: timeout');

const callsOf = asked => asked.map(({ url }) => { const u = new URL(url); return [u.pathname.split('/').at(-1), Object.fromEntries(u.searchParams)]; });
const accountCalls = asked => callsOf(asked).filter(([call]) => call === 'fnlttMultiAcnt.json').map(([, params]) => params);
const reportsAsked = asked => accountCalls(asked).map(params => `${params.bsns_year} ${params.reprt_code} ${params.corp_code}`);

test('readDart asks for the newest quarter and for two lists of each company', async () => {
  const { result, asked, logs, stored } = await run();
  const calls = callsOf(asked);
  assert.deepEqual(calls[0], ['corpCode.xml', { crtfc_key: KEY }]);
  assert.deepEqual(accountCalls(asked), [{ crtfc_key: KEY, corp_code: '00106641,00808022,00860332', bsns_year: '2026', reprt_code: '11014' }]);
  const lists = calls.filter(([call]) => call === 'list.json').map(([, params]) => params);
  assert.equal(lists.length, 6);
  assert.deepEqual(lists.find(({ corp_code: corp, pblntf_ty: type }) => corp === '00808022' && type === 'I'), {
    crtfc_key: KEY, corp_code: '00808022', bgn_de: '20261124', end_de: '20261224', last_reprt_at: 'Y', page_count: '100', pblntf_ty: 'I',
  });
  assert.ok(asked.every(({ options }) => options.headers['User-Agent']));
  assert.equal(result['000270.KS'].results.operatingIncome, 1818286000000);
  assert.deepEqual(result['000270.KS'].filings, []);
  assert.deepEqual(result['140410.KQ'].filings.map(({ title }) => title), ['자기전환사채매도결정']);
  assert.deepEqual(logs, ['[DART] 3 companies, 3 with results, 1 filings']);
  assert.equal(stored.numbers[KIA], '00106641');
  assert.ok(!JSON.stringify([result, logs, stored]).includes(KEY));
});

test('only the companies that are still open are asked for older and unusual reports', async () => {
  const [kia, , , shinyoung] = [LISTED[KIA], LISTED[MEZZION], LISTED[MERITZ], LISTED[SHINYOUNG]];
  const four = [...TICKERS, `${SHINYOUNG}.KS`];
  // The business year of 신영증권 begins in April, so its quarter to September is in the half-year report.
  const april = await run(dartAnswer, { tickers: four });
  assert.deepEqual(reportsAsked(april.asked), [`2026 11014 ${kia},${LISTED[MEZZION]},${LISTED[MERITZ]},${shinyoung}`, `2026 11012 ${shinyoung}`]);
  assert.equal(april.result['001720.KS'].results.end, '2026-09-30');
  // Without that report the others are looked through, and the latest one counts.
  const isHalfYear = url => url.includes('reprt_code=11012') && url.includes('bsns_year=2026');
  const late = await run(url => (isHalfYear(url) ? { status: '013', message: 'x' } : dartAnswer(url)), { tickers: four });
  assert.equal(late.asked.filter(({ url }) => url.includes('fnlttMultiAcnt')).length, 8);
  assert.ok(reportsAsked(late.asked).slice(1).every(text => text.endsWith(` ${shinyoung}`)));
  assert.equal(late.result['001720.KS'].results.end, '2026-06-30');
  // Before the newest reports are out, one round more is enough for a December year.
  const waiting = await run(url => (url.includes('reprt_code=11014') ? { status: '013', message: 'x' } : dartAnswer(url)), { tickers: [`${KIA}.KS`] });
  assert.deepEqual(reportsAsked(waiting.asked), [`2026 11014 ${kia}`, `2026 11012 ${kia}`]);
  assert.equal(waiting.result['000270.KS'].results.end, '2026-06-30');
});

test('a business year that ends in September: the nine months to June do not pass for the newest report', async () => {
  // The rows of 기아 under the dates of such a year.
  const moved = (report, code, receipt, day, from) => rowsOf(KIA, report).map(item => ({
    ...item, bsns_year: '2026', reprt_code: code, rcept_no: receipt,
    ...(item.sj_div === 'BS' ? { thstrm_dt: `${day} 현재` } : { thstrm_dt: `2025.${from} ~ ${day}`, frmtrm_dt: `2024.${from} ~ ${day.replace('2026', '2025')}` }),
  }));
  const reports = { '2026 11014': moved(THIRD_QUARTER, '11014', '20260814000001', '2026.06.30', '10.01') };
  const newest = async () => (await run(url => {
    if (!url.includes('fnlttMultiAcnt')) return dartAnswer(url);
    const { searchParams: params } = new URL(url);
    const list = reports[`${params.get('bsns_year')} ${params.get('reprt_code')}`];
    return list ? { status: '000', list } : { status: '013', message: 'x' };
  }, { tickers: [`${KIA}.KS`] })).result['000270.KS'].results;
  assert.deepEqual([(await newest()).end, (await newest()).months], ['2026-06-30', 3]);
  reports['2026 11011'] = moved({ year: '2025', code: '11011' }, '11011', '20261222000001', '2026.09.30', '10.01');
  assert.deepEqual([(await newest()).start, (await newest()).end, (await newest()).months], ['2025-10-01', '2026-09-30', 12]);
});

test('the accounts come in small groups, and a failed answer costs only the companies in it', async () => {
  const numbers = { ...LISTED, ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`8${String(i).padStart(5, '0')}`, String(4_000_000 + i).padStart(8, '0')])) };
  const others = Object.keys(numbers).filter(code => code.startsWith('8')).map(code => `${code}.KQ`);
  const tickers = [`${KIA}.KS`, ...others.slice(0, 7), `${MEZZION}.KQ`, ...others.slice(7)];
  const { result, asked, logs } = await run(url => (url.includes('fnlttMultiAcnt') && url.includes(LISTED[MEZZION]) ? network() : dartAnswer(url)), { tickers, cache: cacheOf(1, numbers) });
  const first = accountCalls(asked).filter(({ bsns_year: year, reprt_code: code }) => `${year} ${code}` === '2026 11014').map(({ corp_code: corps }) => corps.split(','));
  assert.deepEqual(first.map(group => group.length), [8, 8, 6]);
  assert.ok(asked.filter(({ url }) => url.includes('fnlttMultiAcnt')).every(({ options }) => options.timeoutMs >= 20_000));
  assert.equal(result['000270.KS'].results.end, '2026-09-30');
  // The eight of the failed group are not asked again and not known, and the others have no report.
  const failed = tickers.slice(8, 16);
  assert.ok(failed.every(ticker => !Object.hasOwn(result[ticker], 'results')));
  assert.ok(tickers.slice(16).every(ticker => result[ticker].results === null));
  assert.equal(accountCalls(asked).filter(({ corp_code: corps }) => corps.includes(LISTED[MEZZION])).length, 1);
  assert.match(logs[0], new RegExp(`; no results, opendart\\.fss\\.or\\.kr: timeout \\(${failed.join(' ').replaceAll('.', '\\.')}\\)`));
});

test('the stored company numbers serve for good, and a pick that is missing is looked up at most once a day', async () => {
  const asksForCodes = async options => (await run(dartAnswer, options)).asked.some(({ url }) => url.includes('corpCode'));
  assert.equal(await asksForCodes({ cache: cacheOf(1000) }), false);
  const without = { ...LISTED };
  delete without[KIA];
  assert.equal(await asksForCodes({ cache: cacheOf(0.9, without) }), false);
  assert.equal(await asksForCodes({ cache: cacheOf(1.1, without) }), true);
  for (const odd of [{ numbers: [] }, { version: 0 }, { fetchedAt: 'x' }, { fetchedAt: new Date(NOW + 1).toISOString() }]) assert.equal(await asksForCodes({ cache: { ...cacheOf(1), ...odd } }), true);
  // When the list does not come, the other companies are still read.
  const slow = await run(url => (url.includes('corpCode') ? network() : dartAnswer(url)), { cache: cacheOf(40, without) });
  assert.ok(slow.result['140410.KQ'].results);
  assert.equal(slow.result['000270.KS'], undefined);
  assert.match(slow.logs[0], /; no company number \(000270\.KS\)$/);
  // A pick that is in no list is named in the log.
  const unknown = await run(dartAnswer, { tickers: [...TICKERS, '999999.KQ'] });
  assert.equal(unknown.result['999999.KQ'], undefined);
  assert.match(unknown.logs[0], /; no company number \(999999\.KQ\)$/);
});

test('the list of company numbers in the repository is complete and written as the script writes it', async () => {
  const text = readFileSync(new URL('../data/indexes/dart-codes.json', import.meta.url), 'utf8');
  const list = JSON.parse(text);
  assert.equal(list.version, 1);
  assert.ok(Object.keys(list.numbers).length >= 3000);
  assert.deepEqual([KIA, MEZZION, '005930'].map(code => list.numbers[code]), [LISTED[KIA], LISTED[MEZZION], LISTED['005930']]);
  assert.ok(Object.entries(list.numbers).every(([code, number]) => /^[0-9A-Z]{6}$/.test(code) && /^\d{8}$/.test(number)));
  assert.equal(text, `${JSON.stringify(list, null, 1)}\n`);
  // The same companies in another order give the same text.
  const { stored } = await run(url => (url.includes('corpCode') ? codesArchive(codesXml(codeEntry('09999999', '끝에 온 회사', '000010'))) : dartAnswer(url)));
  assert.equal(stored.numbers['000010'], '09999999');
  assert.deepEqual(Object.keys(stored.numbers), Object.keys(Object.fromEntries(Object.entries(stored.numbers).sort(([a], [b]) => (a < b ? -1 : 1)))));
});

test('a refused key ends the part, and the log says why once and without the key', async () => {
  for (const [status, words] of [['010', /does not know the key.*DART_API_KEY/], ['011', /suspended/], ['012', /from this server/], ['020', /limit of requests/], ['901', /expired.*opendart@fss\.or\.kr/], ['800', /maintenance/]]) {
    const refused = await run(() => Buffer.from(`<result><status>${status}</status><message>x</message></result>`));
    assert.deepEqual([refused.result, refused.asked.length, refused.logs.length], [{}, 1, 1], status);
    assert.match(refused.logs[0], new RegExp(`^\\[DART\\] left out: .*${words.source}`));
    // A stored list that lacks a pick does not hide it.
    const { [KIA]: _missing, ...others } = LISTED;
    const due = await run(() => Buffer.from(`{"status":"${status}","message":"x"}`), { cache: cacheOf(8, others) });
    assert.deepEqual([due.result, due.asked.length], [{}, 1], status);
    // The key can run out in the middle too.
    const later = await run(url => (url.includes('corpCode') ? dartAnswer(url) : { status, message: KEY }), { cache: cacheOf(1) });
    assert.deepEqual(later.result, { '000270.KS': {}, '140410.KQ': {}, '138040.KS': {} });
    assert.ok(later.asked.length <= 8, `${later.asked.length} requests`);
    assert.equal(later.logs.length, 1);
    assert.match(later.logs[0], new RegExp(`stopped: .*${words.source}`));
    assert.ok(!later.logs[0].includes(KEY));
  }
  // Of many companies only those that were under way are asked for: four calls for the results and four for the filings.
  const numbers = { ...LISTED, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`8${String(i).padStart(5, '0')}`, String(4_000_000 + i).padStart(8, '0')])) };
  const many = await run(() => ({ status: '020', message: 'x' }), { tickers: Object.keys(numbers).map(code => `${code}.KQ`), cache: cacheOf(1, numbers) });
  assert.ok(many.asked.length <= 8, `${many.asked.length} requests`);
});

test('results and filings fail by themselves', async () => {
  const { result, logs } = await run(url => (url.includes('fnlttMultiAcnt') ? network() : dartAnswer(url)));
  assert.deepEqual(Object.values(result).map(answer => Object.keys(answer)), [['filings'], ['filings'], ['filings']]);
  assert.deepEqual(logs, ['[DART] 3 companies, 0 with results, 1 filings; no results, opendart.fss.or.kr: timeout (000270.KS 140410.KQ 138040.KS)']);
  const lists = await run(url => (url.includes('corp_code=00808022&') && url.includes('pblntf_ty=I') ? { status: '900', message: 'x' } : dartAnswer(url)));
  assert.equal(lists.result['140410.KQ'].filings, undefined); // half of an answer is none
  assert.ok(lists.result['140410.KQ'].results);
  assert.deepEqual(lists.result['000270.KS'].filings, []);
  assert.match(lists.logs[0], /; no filings, OpenDART answered with status 900 \(140410\.KQ\)$/);
});

test('a wrong company number brings neither the results nor the filings of the other company', async () => {
  const { result, logs } = await run(dartAnswer, { tickers: [`${KIA}.KS`], cache: cacheOf(1, { ...LISTED, [KIA]: LISTED[MEZZION] }) });
  assert.deepEqual(result, { '000270.KS': { results: null } });
  for (const part of ['no report (000270.KS)', 'no filings, the answer is about another company (000270.KS)']) assert.ok(logs[0].includes(part), logs[0]);
});

test('rows of another company are not used, and a company without a report has null', async () => {
  const { result, logs } = await run(url => {
    const answer = dartAnswer(url);
    if (url.includes('fnlttMultiAcnt') && answer.list) answer.list = answer.list.map(item => (item.stock_code === KIA ? { ...item, corp_code: '00000001' } : item));
    return answer;
  });
  assert.equal(result['000270.KS'].results, null);
  assert.ok(result['138040.KS'].results);
  assert.deepEqual(logs, ['[DART] 3 companies, 2 with results, 1 filings; no report (000270.KS)']);
});
