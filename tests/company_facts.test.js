// Tests for fetchCompanyFacts.js: which companies are asked for, what stands in for a source that fails, and what the file
// and the log hold. No network: fetch is replaced by the real answers in tests/fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { companiesOf, createAsk, writeCompanyFacts } from '../fetchCompanyFacts.js';
import { dartAnswer, secAnswer } from './helpers/reportServices.js';
import { stockFile } from './helpers/stockFiles.js';

const NOW = Date.parse('2026-12-24T08:05:12Z'); // 17:05:12 in Seoul
const KEY = 'k'.repeat(40);
const CONTACT = 'owner@example.com';
const KEYS = { DART_API_KEY: `${KEY}\n`, SEC_CONTACT: ` ${CONTACT} ` };

const pick = (ticker, name, sector = '자동차') => ({ ticker, name, sector, score: 95 });
const RECOMMENDATIONS = {
  KOSPI: { safe: [pick('000270.KS', '기아'), pick('138040.KS', '메리츠금융지주', '증권')], aggressive: [] },
  KOSDAQ: { safe: [pick('140410.KQ', '메지온', '제약')], aggressive: [] },
  'S&P 500': { safe: [pick('BRK.B', 'Berkshire Hathaway', 'Financials')], aggressive: [] },
  'NASDAQ 100': { safe: [], aggressive: [pick('NVDA', 'Nvidia')] },
  scoreVersion: 2,
  lastUpdated: '2026-12-24T13:56:55+09:00',
};
const selected = (ticker, exchange, name) => ({ rank: 1, company_name: name, ticker, exchange, reason_trendy: '20일 +1.0%' });
const SELECTION = {
  lastUpdated: '2026-12-24T13:56:55+09:00',
  basis: 'market-data',
  korean_market: [selected('140410', 'KOSDAQ', '메지온'), selected('131290', 'KOSDAQ', '티에스이')],
  new_york_market: [selected('BRK.B', 'S&P 500', 'Berkshire Hathaway'), selected('OXY', 'S&P 500', 'Occidental')],
};

const reply = answer => {
  if (answer instanceof Error) throw answer;
  if (typeof answer === 'number') return new Response('refused', { status: answer });
  return new Response(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer));
};
// Every source as it answered on 2026-12-24.
function sources(url) {
  const { host, pathname } = new URL(url);
  if (host === 'new.real.download.dws.co.kr') return stockFile(pathname.includes('kospi') ? 'KOSPI' : 'KOSDAQ');
  if (host === 'opendart.fss.or.kr') return dartAnswer(url);
  if (host.endsWith('.sec.gov')) return secAnswer(url) ?? 404;
  throw new Error(`an unexpected request to ${host}`);
}
// A fetch that gives up at once: requests.js waits between its tries.
const without = (...hosts) => url => (hosts.some(host => new URL(url).host.includes(host)) ? 403 : sources(url));

async function run({ answers = sources, env = {}, stored = null, now = NOW, files = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'company-facts-'));
  const inputs = { 'recommendations.json': RECOMMENDATIONS, 'aiselected.json': SELECTION, ...files };
  const logs = [];
  const asked = [];
  try {
    await mkdir(path.join(root, 'data'));
    for (const [name, content] of Object.entries(inputs)) {
      if (content !== null) await writeFile(path.join(root, name), typeof content === 'string' ? content : JSON.stringify(content));
    }
    const outFile = path.join(root, 'data', 'company-facts.json');
    if (stored) await writeFile(outFile, JSON.stringify(stored));
    const before = await Promise.all(Object.keys(inputs).map(name => readFile(path.join(root, name), 'utf8').catch(() => null)));
    const started = performance.now();
    const facts = await writeCompanyFacts({
      root, env, now: () => now, log: line => logs.push(line),
      fetchImpl: async (url, init) => { asked.push({ url, headers: init.headers, redirect: init.redirect }); return reply(await answers(url, init)); },
    }).catch(error => error);
    const seconds = (performance.now() - started) / 1000;
    const text = await readFile(outFile, 'utf8').catch(() => null);
    const after = await Promise.all(Object.keys(inputs).map(name => readFile(path.join(root, name), 'utf8').catch(() => null)));
    assert.deepEqual(after, before, 'the lists of picks are only read');
    assert.ok((await readdir(path.join(root, 'data'))).every(name => !name.endsWith('.tmp')), 'no temporary file is left');
    return { facts, text, logs, asked, seconds };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// --- The companies --------------------------------------------------------------------------------

test('every pick of both files is a company, under the ticker of recommendations.json', () => {
  assert.deepEqual([...companiesOf(RECOMMENDATIONS, SELECTION)], [
    ['000270.KS', { name: '기아', sector: '자동차' }],
    ['138040.KS', { name: '메리츠금융지주', sector: '증권' }],
    ['140410.KQ', { name: '메지온', sector: '제약' }],
    ['BRK.B', { name: 'Berkshire Hathaway', sector: 'Financials' }],
    ['NVDA', { name: 'Nvidia', sector: '자동차' }],
    ['131290.KQ', { name: '티에스이', sector: null }],
    ['OXY', { name: 'Occidental', sector: null }],
  ]);
  // A code as a number, one with a letter, and entries that are no picks.
  const odd = companiesOf({ KOSPI: { safe: 'x', aggressive: [null, {}, pick('0126Z0.KS', 'A'), pick('__proto__', 'B'), pick('nvda', 'C')] }, 'S&P 500': null }, {
    korean_market: [selected(5930, 'KOSPI', '삼성전자')], new_york_market: 'x',
  });
  assert.deepEqual([...odd.keys()], ['0126Z0.KS', '005930.KS']);
  assert.equal(companiesOf(null, undefined).size, 0);
});

// --- The file -------------------------------------------------------------------------------------

test('without a key and a contact only the marks are read, and the rest is unknown', async () => {
  const { facts, text, logs, asked } = await run();
  const none = { results: null, filings: null };
  assert.deepEqual(facts, {
    lastUpdated: '2026-12-24T17:05:12+09:00',
    marksDate: '2026-12-24',
    companies: {
      '000270.KS': { marks: [], ...none },
      '138040.KS': { marks: null, ...none }, // not in the short file of the tests
      '140410.KQ': { marks: ['투자주의환기종목'], ...none },
      'BRK.B': { marks: null, ...none },
      NVDA: { marks: null, ...none },
      '131290.KQ': { marks: ['투자경고종목'], ...none },
      OXY: { marks: null, ...none },
    },
  });
  assert.deepEqual(JSON.parse(text), facts);
  assert.deepEqual(logs, [
    '[marks] KOSPI 2026-12-24, KOSDAQ 2026-12-24, 4 Korean companies, 2 with a warning (메지온 140410.KQ 투자주의환기종목; 티에스이 131290.KQ 투자경고종목), 1 not known (메리츠금융지주 138040.KS)',
    '[DART] left out: DART_API_KEY is not set',
    '[SEC] left out: SEC_CONTACT is not set',
    'Wrote company-facts.json with 7 companies.',
  ]);
  assert.deepEqual(asked.map(({ url }) => new URL(url).host), ['new.real.download.dws.co.kr', 'new.real.download.dws.co.kr']);
  const wrong = await run({ env: { DART_API_KEY: '  ', SEC_CONTACT: 'the owner' } });
  assert.ok(wrong.logs.includes('[DART] left out: DART_API_KEY is not set'));
  assert.ok(wrong.logs.includes('[SEC] left out: SEC_CONTACT is no e-mail address'));
});

test('with a key and a contact the results and filings are there, and neither is in the log or the file', async () => {
  const { facts, text, logs, asked } = await run({ env: KEYS });
  const { companies } = facts;
  assert.equal(companies['000270.KS'].results.operatingIncome, 1818286000000);
  assert.deepEqual(companies['000270.KS'].filings, []);
  assert.deepEqual([companies['138040.KS'].results.revenue, companies['138040.KS'].results.debtRatio], [null, null]);
  assert.deepEqual(companies['140410.KQ'].filings, [
    { date: '2026-12-16', title: '자기전환사채매도결정', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261216000436' },
  ]);
  assert.equal(companies.NVDA.results.netIncome, 65287000000);
  assert.deepEqual(companies.NVDA.filings.map(({ title }) => title), ['분기 보고서(10-Q)', '실적 발표(8-K)']);
  assert.equal(companies['BRK.B'].results.revenue, null);
  assert.equal(companies.OXY.results.revenue, 6567000000);
  // 티에스이 has no company number in the test's list.
  assert.deepEqual(companies['131290.KQ'], { marks: ['투자경고종목'], results: null, filings: null });

  assert.equal(logs.length, 4);
  assert.ok(logs.some(line => line === '[DART] 4 companies, 3 with results, 1 filings; no company number (131290.KQ)'), logs.join('\n'));
  assert.ok(logs.some(line => line === '[SEC] 3 companies, 3 with results, 6 filings'), logs.join('\n'));
  assert.ok(asked.some(({ url }) => url.includes(`crtfc_key=${KEY}&`)));
  assert.ok(asked.filter(({ url }) => url.includes('sec.gov')).every(({ headers }) => headers['User-Agent'] === `singaseong-stocks ${CONTACT}`));
  assert.ok(![text, ...logs].some(part => part.includes(KEY) || part.includes(CONTACT)));
  // Neither one goes to a host that it is not for.
  assert.ok(asked.every(({ url, headers }) => (url.includes(KEY) ? url.startsWith('https://opendart.fss.or.kr/api/') : true)
    && (JSON.stringify(headers).includes(CONTACT) ? new URL(url).host.endsWith('.sec.gov') : true)));
  assert.ok(asked.every(({ headers, redirect }) => (JSON.stringify(headers).includes(CONTACT) ? redirect === 'error' : true)));
});

// --- When a source fails ---------------------------------------------------------------------------

const oldResult = (end, months, extra) => ({ start: '2026-04-01', end, months, currency: 'KRW', revenue: 1, revenueYearAgo: 1, operatingIncome: 5, operatingIncomeYearAgo: 4, netIncome: 3, netIncomeYearAgo: 2, debtRatio: 50, filed: '2026-08-14', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260814000001', ...extra });
const oldFiling = date => ({ date, title: '유상증자결정', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261120000001' });
const STORED = {
  lastUpdated: '2026-12-23T17:05:12+09:00',
  marksDate: '2026-12-23',
  companies: {
    '000270.KS': { marks: ['거래정지'], results: oldResult('2026-06-30', 3), filings: [oldFiling('2026-12-20'), oldFiling('2026-11-24'), oldFiling('2026-11-23')] },
    '138040.KS': { marks: [], results: oldResult('2026-06-06', 3), filings: [oldFiling('2026-11-01')] },
    '140410.KQ': { marks: [], results: null, filings: [] },
    NVDA: { marks: null, results: oldResult('2025-12-31', 12, { currency: 'USD' }), filings: [oldFiling('2026-11-09'), oldFiling('2026-11-08')] },
    'BRK.B': { marks: null, results: { end: '2026-09-30', months: 3 }, filings: 'x' },
  },
};

test('what a source could not be asked for keeps the stored values as long as they would be shown', async () => {
  const { facts, logs } = await run({ env: KEYS, stored: STORED, answers: without('opendart', 'sec.gov', 'dws.co.kr') });
  const { companies } = facts;
  assert.equal(facts.marksDate, '2026-12-23');
  assert.deepEqual(companies['000270.KS'], {
    marks: ['거래정지'], results: STORED.companies['000270.KS'].results, filings: [oldFiling('2026-12-20'), oldFiling('2026-11-24')],
  });
  // 201 days after the quarter, and a filing that has left the window: nothing is known any more.
  assert.deepEqual(companies['138040.KS'], { marks: [], results: null, filings: null });
  // An empty list from yesterday does not say that there is no filing today.
  assert.deepEqual(companies['140410.KQ'], { marks: [], results: null, filings: null });
  // Filings of the SEC are shown for 45 days, and an annual report for 460.
  assert.deepEqual([companies.NVDA.results, companies.NVDA.filings], [STORED.companies.NVDA.results, [oldFiling('2026-11-09')]]);
  // A stored part that is broken is not passed on.
  assert.deepEqual(companies['BRK.B'], { marks: null, results: null, filings: null });
  assert.deepEqual(companies['131290.KQ'], { marks: null, results: null, filings: null }); // a new pick
  assert.ok(logs.some(line => line.startsWith('[marks] KOSPI not read, KOSDAQ not read, 4 Korean companies, 1 with a warning (기아 000270.KS 거래정지), 1 not known (티에스이 131290.KQ), the KOSPI file could not be used: new.real.download.dws.co.kr: HTTP 403, ')), logs.join('\n'));
  assert.ok(logs.includes('[DART] left out: opendart.fss.or.kr: HTTP 403'), logs.join('\n'));
});

test('the stored values stay without a key too, and give way to every answer', async () => {
  const kept = await run({ stored: STORED });
  assert.deepEqual(kept.facts.companies['000270.KS'], { marks: [], results: STORED.companies['000270.KS'].results, filings: [oldFiling('2026-12-20'), oldFiling('2026-11-24')] });
  assert.equal(kept.facts.marksDate, '2026-12-24');
  const { companies } = (await run({ env: KEYS, stored: STORED })).facts;
  assert.equal(companies['000270.KS'].results.end, '2026-09-30');
  assert.deepEqual(companies['000270.KS'].filings, []); // there is none, and that is an answer
  assert.deepEqual(companies['140410.KQ'].marks, ['투자주의환기종목']);
  // The facts of the Southern Company lack its newest report. The quarter before must not stay as if it were the newest.
  const southern = await run({
    env: KEYS, stored: { ...STORED, companies: { SO: { marks: null, results: oldResult('2026-06-30', 3, { currency: 'USD' }), filings: null } } },
    files: { 'aiselected.json': { new_york_market: [selected('SO', 'S&P 500', 'Southern Company')] } },
  });
  assert.deepEqual(southern.facts.companies.SO, { marks: null, results: null, filings: [] });
});

test('one stock file that fails leaves the other market alone, and the older day counts', async () => {
  const answers = url => (url.includes('kosdaq') ? 403 : sources(url));
  const { facts } = await run({ stored: STORED, answers });
  assert.equal(facts.marksDate, '2026-12-23');
  assert.deepEqual([facts.companies['000270.KS'].marks, facts.companies['140410.KQ'].marks], [[], []]);
  const later = await run({ stored: { ...STORED, marksDate: '2026-12-18' }, answers });
  assert.equal(later.facts.marksDate, '2026-12-24');
  assert.deepEqual([later.facts.companies['000270.KS'].marks, later.facts.companies['140410.KQ'].marks], [[], null]);
});

test('a broken stored file does no harm', async () => {
  for (const stored of ['x', [], { companies: [] }, { marksDate: 5, companies: { '000270.KS': null } }]) {
    const { facts } = await run({ stored, answers: without('dws') });
    assert.deepEqual([facts.marksDate, facts.companies['000270.KS']], [null, { marks: null, results: null, filings: null }]);
  }
});

test('all requests end with the time budget, and what is stored stays', async () => {
  // Like a server that takes the connection and never answers. The timer stands for the open connection, which keeps Node running.
  const hanging = (_url, { signal }) => new Promise((_resolve, reject) => {
    const connection = setTimeout(() => reject(new Error('never aborted')), 10_000);
    signal.addEventListener('abort', () => { clearTimeout(connection); reject(signal.reason); });
  });
  const { facts, logs, seconds } = await run({ env: { ...KEYS, COMPANY_FACTS_BUDGET_MS: '60' }, stored: STORED, answers: hanging });
  assert.ok(seconds < 4, `${seconds} s`); // the budget and the pauses of requests.js between its tries
  assert.deepEqual(facts.companies['000270.KS'].marks, ['거래정지']);
  assert.equal(facts.companies['000270.KS'].results.end, '2026-06-30');
  assert.ok(logs.some(line => /^The time for all requests \(0 s\) was used up/.test(line)), logs.join('\n'));
});

test('a budget that is used up lets no request out, and every try waits for its turn', async () => {
  let sent = 0;
  let turns = 0;
  const { ask, isOver } = createAsk({ budgetMs: 40, fetchImpl: async () => { sent += 1; return new Response('busy', { status: 503 }); } });
  await assert.rejects(ask('https://data.sec.gov/x', { waitMs: 1, tries: 2, pace: async () => { turns += 1; } }), { message: 'data.sec.gov: HTTP 503' });
  assert.deepEqual([sent, turns, isOver()], [2, 2, false]);
  await new Promise(resolve => { setTimeout(resolve, 60); });
  const started = performance.now();
  await assert.rejects(ask('https://data.sec.gov/x', { waitMs: 500, pace: async () => { turns += 1; } }), /^Error: data\.sec\.gov: /);
  assert.deepEqual([sent, turns, isOver()], [2, 2, true]); // nothing waits for its turn any more
  assert.ok(performance.now() - started < 400); // nor for another try
});

// --- Without picks ---------------------------------------------------------------------------------

test('without the list of picks nothing is written', async () => {
  for (const [content, message] of [[null, /^recommendations\.json cannot be read: no such file$/], ['{', /^recommendations\.json cannot be read: /], [{ lastUpdated: 'x' }, /has no picks$/]]) {
    const { facts, text, asked } = await run({ files: { 'recommendations.json': content, 'aiselected.json': null }, stored: STORED });
    assert.ok(facts instanceof Error);
    assert.match(facts.message, message);
    assert.deepEqual(JSON.parse(text), STORED);
    assert.equal(asked.length, 0);
  }
});

test('without the AI list the other picks are still there', async () => {
  const { facts, logs } = await run({ files: { 'aiselected.json': '<html>' } });
  assert.deepEqual(Object.keys(facts.companies), ['000270.KS', '138040.KS', '140410.KQ', 'BRK.B', 'NVDA']);
  assert.match(logs[0], /^Without the AI list: aiselected\.json cannot be read/);
});

test('COMPANY_FACTS_OUT names another file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'company-facts-out-'));
  try {
    const { text } = await run({ env: { COMPANY_FACTS_OUT: path.join(dir, 'new', 'facts.json') } });
    assert.equal(text, null);
    assert.equal(JSON.parse(await readFile(path.join(dir, 'new', 'facts.json'), 'utf8')).marksDate, '2026-12-24');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
