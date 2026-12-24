// Tests for 금리·환율·수출, the block between the index table and 업종 흐름 of stocks.html
// (data/market-rates.json). The page's script runs with a stand-in for the DOM (tests/helpers/stocksPage.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, template, textOf } from './helpers/stocksPage.js';

const RATES = {
  krBase: { value: 3.25, date: '2026-12-22', since: '2026-10-16', before: 3, source: 'ecos' },
  kr3y: { value: 3.463, change: -0.012, date: '2026-12-23', prevDate: '2026-12-22', source: 'ecos' },
  kr10y: { value: 3.66, change: 0.013, date: '2026-12-23', prevDate: '2026-12-22', source: 'ecos' },
  usdkrw: { value: 1338.9, change: 4.3, date: '2026-12-23', prevDate: '2026-12-22', source: 'ecos' },
  chipExports: { month: '2026-11', value: 765.8, yearAgo: 206.7, changePct: 270.49, source: 'ecos' },
  usTarget: { low: 4, high: 4.25, date: '2026-12-22', since: '2026-10-29', before: { low: 4.25, high: 4.5 }, source: 'nyfed' },
  us2y: { value: 4.86, change: 0.01, date: '2026-12-23', prevDate: '2026-12-22', source: 'treasury' },
  us10y: { value: 5.03, change: 0.01, date: '2026-12-23', prevDate: '2026-12-22', source: 'treasury' },
};
const NOTHING = Object.fromEntries(Object.keys(RATES).map(key => [key, null]));
const file = rates => ({ lastUpdated: '2026-12-24T17:05:12+09:00', rates });

// What the block shows for `rates`: { hidden, title, lines, note, html }.
function show(rates, page = loadPage()) {
  page.run('renderMarketRates(args.data)', { data: rates === undefined ? null : file(rates) });
  const html = page.element('marketRatesList').innerHTML;
  return {
    hidden: page.element('marketRates').hidden,
    title: page.element('marketRatesTitle').textContent,
    lines: (html.match(/<li>[\s\S]*?<\/li>/g) ?? []).map(textOf),
    note: page.element('marketRatesNote').textContent,
    html,
  };
}

test('with every value the block has one line for Korea and one for the US, each with the day of its newest value', () => {
  const block = show(RATES);
  assert.equal(block.hidden, false);
  assert.equal(block.title, '금리·환율·수출');
  assert.deepEqual(block.lines, [
    '한국 (12월 23일) 기준금리 3.25% · 국고채 3년 3.46%(−0.01%p) · 국고채 10년 3.66%(+0.01%p) · 원/달러 1,338.9원(+4.3원) · 11월 반도체 수출 1년 전보다 +270.5%',
    '미국 (12월 23일) 기준금리 4.00~4.25% · 국채 2년 4.86%(+0.01%p) · 국채 10년 5.03%(+0.01%p)',
  ]);
  assert.equal(block.note, '괄호 안은 전 거래일과의 차이입니다. 출처: 한국은행 ECOS, 미국 재무부, 뉴욕 연방준비은행.');
  // Red for up and blue for down, as in the index table, next to the sign.
  assert.match(block.html, /3\.46%\(<span class="negative">−0\.01%p<\/span>\)/);
  assert.match(block.html, /1,338\.9원\(<span class="positive">\+4\.3원<\/span>\)/);
  // Each item goes to the next line as a whole with its mark, so a phone wraps the line between two items.
  assert.equal((block.html.match(/<span class="whole">/g) || []).length, 8);
  assert.match(block.html, /<span class="whole">기준금리 3\.25%&nbsp;·<\/span> <span class="whole">국고채 3년 /);
});

test('without the Bank of Korea the block is about the US rates only, and names only the sources on screen', () => {
  const { krBase, kr3y, kr10y, usdkrw, chipExports, ...us } = { ...RATES, ...Object.fromEntries(['krBase', 'kr3y', 'kr10y', 'usdkrw', 'chipExports'].map(key => [key, null])) };
  const block = show({ krBase, kr3y, kr10y, usdkrw, chipExports, ...us });
  assert.equal(block.title, '금리');
  assert.deepEqual(block.lines, ['미국 (12월 23일) 기준금리 4.00~4.25% · 국채 2년 4.86%(+0.01%p) · 국채 10년 5.03%(+0.01%p)']);
  assert.equal(block.note, '괄호 안은 전 거래일과의 차이입니다. 출처: 미국 재무부, 뉴욕 연방준비은행.');
});

test('the title, the note and the lines follow what is known', () => {
  assert.equal(show({ ...NOTHING, usdkrw: RATES.usdkrw }).title, '환율');
  assert.equal(show({ ...NOTHING, usdkrw: RATES.usdkrw, us2y: RATES.us2y }).title, '금리·환율');
  const base = show({ ...NOTHING, usTarget: RATES.usTarget });
  assert.deepEqual(base.lines, ['미국 (12월 22일) 기준금리 4.00~4.25%']);
  // Nothing in brackets, so the note does not speak of brackets.
  assert.equal(base.note, '출처: 뉴욕 연방준비은행.');
  // The exports are of a month: they have no day, and alone they give the line none.
  const chips = show({ ...NOTHING, chipExports: RATES.chipExports });
  assert.deepEqual([chips.title, ...chips.lines, chips.note], ['수출', '한국 11월 반도체 수출 1년 전보다 +270.5%', '출처: 한국은행 ECOS.']);
  // A change of unknown size is left out, one that rounds to zero has no sign and no colour.
  assert.deepEqual(show({ ...NOTHING, us2y: { ...RATES.us2y, change: null } }).lines, ['미국 (12월 23일) 국채 2년 4.86%']);
  const flat = show({ ...NOTHING, us2y: { ...RATES.us2y, change: -0.004 }, usdkrw: { ...RATES.usdkrw, change: -1200.04 } });
  assert.deepEqual(flat.lines, ['한국 (12월 23일) 원/달러 1,338.9원(−1,200.0원)', '미국 (12월 23일) 국채 2년 4.86%(0.00%p)']);
  assert.equal((flat.html.match(/class="(?:positive|negative)"/g) || []).length, 1);
});

test('a value that is more than a week older than the newest one of its line shows its own day', () => {
  const day = (date, change = 0.013) => show({ ...NOTHING, usdkrw: RATES.usdkrw, kr10y: { ...RATES.kr10y, date, change } }).lines[0];
  assert.equal(day('2026-12-16'), '한국 (12월 23일) 국고채 10년 3.66%(+0.01%p) · 원/달러 1,338.9원(+4.3원)');
  assert.equal(day('2026-12-15'), '한국 (12월 23일) 국고채 10년 3.66%(+0.01%p, 12월 15일) · 원/달러 1,338.9원(+4.3원)');
  assert.equal(day('2026-12-15', null), '한국 (12월 23일) 국고채 10년 3.66%(12월 15일) · 원/달러 1,338.9원(+4.3원)');
  assert.equal(show({ ...NOTHING, usdkrw: RATES.usdkrw, krBase: { ...RATES.krBase, date: '2026-12-10' } }).lines[0], '한국 (12월 23일) 기준금리 3.25%(12월 10일) · 원/달러 1,338.9원(+4.3원)');
});

test('a value of the wrong type or without its day is left out, never shown as 0', () => {
  const broken = [
    { krBase: { ...RATES.krBase, value: null } }, { krBase: { ...RATES.krBase, value: '3.25' } }, { krBase: { ...RATES.krBase, date: null } }, { krBase: { ...RATES.krBase, date: '12/22' } }, { krBase: 3.25 },
    { usTarget: { ...RATES.usTarget, low: null } }, { usTarget: { ...RATES.usTarget, high: NaN } }, { usTarget: [] },
    { chipExports: { ...RATES.chipExports, changePct: null } }, { chipExports: { ...RATES.chipExports, month: '11' } }, { chipExports: { ...RATES.chipExports, month: null } },
  ];
  for (const rates of broken) {
    const block = show({ ...NOTHING, ...rates });
    assert.equal(block.hidden, true, JSON.stringify(rates));
    assert.equal(block.html, '', JSON.stringify(rates));
  }
  const evil = show({ ...NOTHING, us2y: { ...RATES.us2y, source: '<img src=x>', change: '<img src=x>' } });
  assert.deepEqual(evil.lines, ['미국 (12월 23일) 국채 2년 4.86%']);
  assert.equal(evil.note, '');
});

test('the block is hidden in the markup, below the index table and above 업종 흐름, with a link to the page that explains the data', () => {
  assert.match(template, /<\/table>[\s\S]*?<div id="marketRates" class="sector-trends market-rates" hidden>\s*<h3 id="marketRatesTitle">금리·환율·수출<\/h3>[\s\S]*?<div id="sectorTrends"/);
  // The New York Fed wants its notice with the data: it is on that page.
  assert.match(template, /<p class="sector-note"><span id="marketRatesNote"><\/span> <a href="stocks\/rationale\.html#rates" data-i18n="ratesLink">자료 설명 보기<\/a><\/p>/);
});

test('the file is optional: without it, or with a broken one, the block is hidden and no error is shown', async () => {
  const files = { 'data/market-rates.json': file(RATES) };
  const page = loadPage(files);
  await page.run('loadMarketRates()');
  assert.deepEqual(page.requests, ['data/market-rates.json']);
  assert.equal(page.element('marketRates').hidden, false);
  // The same page after a refresh.
  for (const body of [undefined, '{ not json', 'null', '[]', { rates: [] }, { lastUpdated: 'x' }, file(NOTHING), file({ other: RATES.us2y })]) {
    files['data/market-rates.json'] = file(RATES);
    await page.run('loadMarketRates()');
    files['data/market-rates.json'] = body;
    await page.run('loadMarketRates()');
    assert.equal(page.element('marketRates').hidden, true, JSON.stringify(body));
    assert.equal(page.element('marketRatesList').innerHTML, '', JSON.stringify(body));
    assert.equal(page.element('marketError').textContent, '');
  }
});
