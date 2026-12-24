// OpenDART and the SEC for the tests of the company reports: real answers of 2026-12-24 by address, without network.
import { readFileSync } from 'node:fs';
import { zipOf } from './zip.js';

const fixture = name => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

// ---------- OpenDART ----------

/** 182 rows of fnlttMultiAcnt.json for 기아, 메지온, 메리츠금융지주 and 신영증권. */
export const DART_ROWS = fixture('dart/accounts.json');

/** Company numbers by stock code. All but the last are real. */
export const LISTED = Object.freeze({
  '000270': '00106641', '140410': '00808022', '138040': '00860332', '001720': '00136721', '005930': '00126380', '0126Z0': '01900001',
});

// The log of the real answers left out the rows of the balance sheet that are no totals. 기아 and 메지온 divide their assets
// into current and other ones, like every company that is no bank, insurer or broker.
const DIVIDES_ASSETS = ['000270', '140410'];

/** The rows of a company, of all reports or of one: { year, code }. */
export const accountRows = (stock, { year, code } = {}) => DART_ROWS
  .filter(row => row.stock_code === stock && (!code || (row.bsns_year === year && row.reprt_code === code)))
  .flatMap(row => (DIVIDES_ASSETS.includes(stock) && row.account_nm === '자산총계' ? [{ ...row, account_nm: '유동자산', ord: '1' }, row] : [row]));

/** A row of list.json for 메지온. */
export const filingRow = (rcept_dt, report_nm, rcept_no, rm = '') => ({
  corp_code: LISTED['140410'], corp_name: '메지온', stock_code: '140410', corp_cls: 'K', rcept_dt, report_nm, rcept_no, rm, flr_nm: '메지온',
});
/** The real filings of 메지온 from 24 November to 24 December 2026. */
export const FILINGS = Object.freeze({
  B: [
    filingRow('20261216', '주요사항보고서(자기전환사채매도결정)', '20261216000436'),
    filingRow('20261216', '주요사항보고서(자기전환사채매도결정)', '20261216000426'),
  ],
  I: [
    filingRow('20261215', '주주명부폐쇄기간또는기준일설정              ', '20261215901748', '코'),
    filingRow('20261214', '전환가액의조정              (제6회차)', '20261214900125', '코'),
    filingRow('20261202', '기업설명회(IR)개최              ', '20261202900612', '코'),
  ],
});

export const codeEntry = (corp, name, stock, changed = '20260709') => `    <list>
        <corp_code>${corp}</corp_code>
        <corp_name>${name}</corp_name>
        <corp_eng_name>${name} &amp; Co.</corp_eng_name>
        <stock_code>${stock}</stock_code>
        <modify_date>${changed}</modify_date>
    </list>
`;
/** The file in the archive of corpCode.xml, in its real shape: unlisted companies have a blank stock code. */
export const codesXml = (extra = '', count = 3000) => `<?xml version="1.0" encoding="UTF-8"?>
<result>
${Object.entries(LISTED).map(([stock, corp]) => codeEntry(corp, stock, stock)).join('')}${extra}${Array.from({ length: count }, (_, i) => (
  codeEntry(String(2_000_000 + i).padStart(8, '0'), `다코${i}`, ' ') + codeEntry(String(3_000_000 + i).padStart(8, '0'), `코${i}`, `7${String(i).padStart(5, '0')}`)
)).join('')}</result>`;
export const codesArchive = (xml = codesXml()) => zipOf([{ name: 'CORPCODE.xml', data: xml, modified: '1980-01-04T05:41:52' }]);

/** What OpenDART answers: an archive or an object, with status 013 where nothing is found. */
export function dartAnswer(url) {
  const { pathname, searchParams } = new URL(url);
  if (pathname.endsWith('corpCode.xml')) return codesArchive();
  const corps = searchParams.get('corp_code').split(',');
  const list = pathname.endsWith('list.json')
    ? (corps[0] === LISTED['140410'] ? FILINGS[searchParams.get('pblntf_ty')] : [])
    : Object.keys(LISTED).filter(stock => corps.includes(LISTED[stock]))
      .flatMap(stock => accountRows(stock, { year: searchParams.get('bsns_year'), code: searchParams.get('reprt_code') }));
  return list.length ? { status: '000', message: '정상', list: structuredClone(list) } : { status: '013', message: '조회된 데이타가 없습니다.' };
}

// ---------- SEC ----------

/** Real answers by ticker: { submissions, facts }, cut down to the filings and facts that matter. */
export const SEC = fixture('sec_edgar.json');
const secTicker = ticker => ticker.replace('.', '-');

/** company_tickers.json with enough companies to be complete. */
export const tickerList = () => Object.fromEntries([
  ...Array.from({ length: 3000 }, (_, i) => ({ cik_str: 5_000_000 + i, ticker: `X${i}`, title: 'X' })),
  ...Object.entries(SEC).map(([ticker, { submissions }]) => ({ cik_str: Number(submissions.cik), ticker: secTicker(ticker), title: submissions.name })),
].map((entry, i) => [i, entry]));

/** What the SEC answers, or null for a company that is not in the fixtures. */
export function secAnswer(url) {
  if (url.endsWith('/company_tickers.json')) return tickerList();
  const number = Number(/CIK(\d{10})\.json$/.exec(url)?.[1]);
  const company = Object.values(SEC).find(({ submissions }) => Number(submissions.cik) === number);
  return structuredClone((url.includes('/submissions/') ? company?.submissions : company?.facts) ?? null);
}
