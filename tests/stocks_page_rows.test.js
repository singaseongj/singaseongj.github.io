// Tests for the pick rows of stocks.html: the hover text with a pick's own returns and figures,
// the small line with the four parts of 매력점수, the labels, the notes above the lists, and the
// price date that a list prints once when all its rows share it.
//
// The page's main inline script is evaluated in a node:vm context with a small
// stand-in for document, and its row helpers are called directly. No browser and
// no network. "Now" is set inside the context.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const template = readFileSync(new URL('../src/template.html', import.meta.url), 'utf8');
const mainScript = template.match(/<script>\s*(const translations[\s\S]*?)<\/script>/)[1];

const HOUR = 60 * 60 * 1000;
// Korean daily prices are stamped at 00:00 UTC of the bar date, which is 09:00 in Korea.
const BAR_DEC_17 = '2026-12-17T00:00:00.000Z';
const BAR_DEC_18 = '2026-12-18T00:00:00.000Z';
// 2026-12-19 10:00 in Korea: both bars above are more than a day old.
const NEXT_MORNING = Date.parse('2026-12-19T01:00:00Z');

function loadPage(nowMs) {
  const context = vm.createContext({ URL, console, document: { addEventListener() {}, getElementById: () => null } });
  vm.runInContext(mainScript, context);
  const run = (code, values = {}) => {
    context.args = values;
    return vm.runInContext(code, context);
  };
  // The value is captured, because args is replaced on every run() call.
  run('Date.now = (value => () => value)(args.now)', { now: nowMs });
  return run;
}

const pick = (name, overrides = {}) => ({
  name,
  ticker: '005930.KS',
  sector: null,
  score: 90,
  currentPrice: 179000,
  price1yAgo: 107600,
  priceAsOf: BAR_DEC_18,
  ...overrides,
});

test('the page no longer downloads the pool metrics file for its hover text', () => {
  assert.doesNotMatch(template, /pools-metrics\.json|data-metric-name|attachTooltips/);
});

test('formatReturnsTitle gives the 5-day and 20-day change of the pick itself', () => {
  const run = loadPage(NEXT_MORNING);
  const title = item => run('formatReturnsTitle(args.item)', { item });
  assert.equal(title({ ret5: 1.94, ret20: 3.53 }), '5일 +1.94% · 20일 +3.53%');
  assert.equal(title({ ret5: -2.48, ret20: -0.89 }), '5일 -2.48% · 20일 -0.89%');
  assert.equal(title({ ret5: 0, ret20: 12.165 }), '5일 0.00% · 20일 +12.17%');
  assert.equal(title({ ret5: 4.65, ret20: null }), '5일 +4.65%');
  assert.equal(title({ ret20: -11.93 }), '20일 -11.93%');
  for (const item of [{}, { ret5: null, ret20: null }, { ret5: '1.9', ret20: NaN }]) assert.equal(title(item), '');
});

test('a row carries its returns as hover text, and no title when it has none', () => {
  const run = loadPage(NEXT_MORNING);
  const withReturns = run('buildRecItemHtml(args.item)', { item: pick('삼성전자', { ret5: 1.25, ret20: -2.73 }) });
  assert.match(withReturns, /^<li title="5일 \+1\.25% · 20일 -2\.73%">/);
  const without = run('buildRecItemHtml(args.item)', { item: pick('삼성전자') });
  assert.match(without, /^<li>/);
  assert.doesNotMatch(without, /title=/);
});

// ---------------------------------------------------------------------------
// 매력점수 v2: figures in the hover text, the small line and the labels
// ---------------------------------------------------------------------------

const FACTORS = { trend: 73, value: 57, stability: 78, attention: 44 };
const FIGURES = { ret60: 12.3, fromHigh: -3.1, vol60: 40.2, marketCap: 2.1e13, per: 9.2, forwardPer: 8.1, pbr: 0.9, dividendYield: 3.1, targetUpside: 12.5, sectorRet20: 8.8 };
const v2Pick = (name, overrides = {}) => pick(name, { ret5: 1.94, ret20: 10.13, factors: FACTORS, figures: FIGURES, flags: [], ...overrides });
// The text a visitor reads in a piece of HTML.
const textOf = html => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const detailOf = html => /<span class="pick-detail">([\s\S]*)<\/span><\/li>$/.exec(html)?.[1] ?? null;

test('the hover text adds PER, PBR, 배당수익률 and 변동성 to the returns when they are known', () => {
  const run = loadPage(NEXT_MORNING);
  const title = item => run('formatPickTitle(args.item)', { item });
  assert.equal(title(v2Pick('A')), '5일 +1.94% · 20일 +10.13% · PER 9.2배 · PBR 0.9배 · 배당수익률 3.1% · 연환산 변동성 40.2%');
  assert.equal(title({ figures: { per: 1234.567, pbr: 0.35, dividendYield: 0, vol60: 97.63 } }), 'PER 1,234.57배 · PBR 0.35배 · 배당수익률 0% · 연환산 변동성 97.63%');
  // A missing figure is left out, and a PER or PBR of 0 or less is not a multiple anyone can use.
  assert.equal(title({ ret5: 4.65, figures: { per: null, pbr: 0.9 } }), '5일 +4.65% · PBR 0.9배');
  assert.equal(title({ figures: { per: -12.4, pbr: -0.3, dividendYield: -1, vol60: NaN } }), '');
  assert.equal(title({ figures: { per: '9.2', pbr: Infinity, dividendYield: null } }), '');
  // Without figures it is the hover text of before.
  for (const figures of [undefined, null, [], 'x']) assert.equal(title({ ret5: 1.94, ret20: 3.53, figures }), '5일 +1.94% · 20일 +3.53%');
  const row = run('buildRecItemHtml(args.item)', { item: v2Pick('A') });
  assert.match(row, /^<li title="5일 \+1\.94% · 20일 \+10\.13% · PER 9\.2배 · PBR 0\.9배 · 배당수익률 3\.1% · 연환산 변동성 40\.2%">/);
});

test('a pick with factors gets one small line under its row: the four parts, the 20-day change and the distance from the 52-week high', () => {
  const run = loadPage(NEXT_MORNING);
  const row = run('buildRecItemHtml(args.item)', { item: v2Pick('삼성전자') });
  assert.equal(textOf(detailOf(row)), '추세 73 · 가치 57 · 안정성 78 · 관심도 44 · 20일 +10.1% · 52주 최고가 대비 −3.1%');
  // The row itself is unchanged, and the line comes after it.
  const plain = run('buildRecItemHtml(args.item)', { item: pick('삼성전자') });
  assert.equal(row.replace(/ title="[^"]*"/, '').replace(/<span class="pick-detail">[\s\S]*(?=<\/li>$)/, ''), plain);
  // Each figure is one piece that never breaks inside, so a phone wraps the line between figures.
  assert.equal((detailOf(row).match(/<span class="nowrap">/g) || []).length, 6);
  assert.match(detailOf(row), /<span class="nowrap">52주 최고가 대비 −3\.1%<\/span>$/);
});

test('the small line leaves out what is unknown, and rounds to one decimal without a "-0.0"', () => {
  const run = loadPage(NEXT_MORNING);
  const line = overrides => {
    const detail = detailOf(run('buildRecItemHtml(args.item)', { item: v2Pick('A', overrides) }));
    return detail === null ? null : textOf(detail);
  };
  assert.equal(line({ factors: { ...FACTORS, value: null } }), '추세 73 · 안정성 78 · 관심도 44 · 20일 +10.1% · 52주 최고가 대비 −3.1%');
  assert.equal(line({ factors: { ...FACTORS, trend: 0, attention: 100 }, ret20: null }), '추세 0 · 가치 57 · 안정성 78 · 관심도 100 · 52주 최고가 대비 −3.1%');
  assert.equal(line({ figures: { ...FIGURES, fromHigh: null } }), '추세 73 · 가치 57 · 안정성 78 · 관심도 44 · 20일 +10.1%');
  assert.equal(line({ figures: null, ret20: -0.04 }), '추세 73 · 가치 57 · 안정성 78 · 관심도 44 · 20일 0.0%');
  assert.equal(line({ figures: { fromHigh: 0 }, ret20: -12.96 }), '추세 73 · 가치 57 · 안정성 78 · 관심도 44 · 20일 −13.0% · 52주 최고가 대비 0.0%');
  // Values of the wrong type or outside 0 to 100 count as unknown.
  assert.equal(line({ factors: { trend: '73', value: -1, stability: 101, attention: NaN }, ret20: 5 }), '20일 +5.0% · 52주 최고가 대비 −3.1%');
  // Nothing known at all: no line.
  assert.equal(line({ factors: { trend: null, value: null, stability: null, attention: null }, figures: null, ret20: null }), null);
});

test('a pick without factors looks exactly as before: an old or cached file, or a market that could not be measured', () => {
  const run = loadPage(NEXT_MORNING);
  const html = item => run('buildRecItemHtml(args.item)', { item });
  const before = '<li title="5일 +1.25% · 20일 -2.73%"><a href="https://www.google.com/search?q=1" target="_blank" rel="noopener noreferrer">삼성전자</a>'
    + '<span class="sector">정보기술</span><span class="score">92 / <span class="price">₩179,000 (2026. 12. 18. 기준) / ₩107,600</span></span></li>';
  const old = pick('삼성전자', { sector: '정보기술', score: 92, ret5: 1.25, ret20: -2.73, searchUrl: 'https://www.google.com/search?q=1' });
  assert.equal(html(old), before);
  // A market that was not measured keeps its picks with score, factors and figures null.
  assert.equal(html({ ...old, score: null, factors: null, figures: null, flags: [] }), before.replace('>92 / <', '>— / <'));
  for (const factors of [undefined, null, [], 'x', 5]) assert.equal(detailOf(html(v2Pick('A', { factors, flags: ['hot'] }))), null);
});

test('단기 급등 and 신규 상장 are labels in words after the figures; other flags are ignored', () => {
  const run = loadPage(NEXT_MORNING);
  const detail = flags => detailOf(run('buildRecItemHtml(args.item)', { item: v2Pick('A', { flags }) }));
  const figures = '추세 73 · 가치 57 · 안정성 78 · 관심도 44 · 20일 +10.1% · 52주 최고가 대비 −3.1%';
  assert.equal(textOf(detail(['hot'])), `${figures} 단기 급등`);
  assert.ok(detail(['hot']).endsWith(' <span class="pick-flag">단기 급등</span>'));
  assert.equal(textOf(detail(['new', 'hot', 'hot'])), `${figures} 단기 급등 신규 상장`);
  for (const flags of [[], undefined, null, 'hot', ['HOT', '<b>x</b>', 5]]) assert.equal(textOf(detail(flags)), figures);
});

test('everything a row prints is escaped, whatever the file holds', () => {
  const run = loadPage(NEXT_MORNING);
  const evil = '"><img src=x onerror=alert(1)>';
  const html = run('buildRecItemHtml(args.item)', {
    item: v2Pick(evil, {
      sector: evil, ticker: evil, flags: [evil, 'new'], factors: { ...FACTORS, trend: evil }, figures: { ...FIGURES, per: evil, fromHigh: evil },
      searchUrl: 'javascript:alert(1)', priceCurrency: evil,
    }),
  });
  assert.doesNotMatch(html, /<img|javascript:|alert\(1\)>/);
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.deepEqual([...html.matchAll(/<([a-z]+)/g)].map(match => match[1]).filter(tag => !['li', 'span'].includes(tag)), []);
});

test('the notes above the lists say what the number and the small line mean, how the lists are picked and that 안전주 can lose money', () => {
  const run = loadPage(NEXT_MORNING);
  const score = run('copy.scoreNote');
  const picks = run('copy.pickNote');
  for (const part of ['매력점수(80~100점) / 최근가격 / 1년 전 가격', '작은 줄', '네 항목(각 0~100)', '같은 시장', '앞으로의 수익을 예측하지 않습니다']) assert.ok(score.includes(part), part);
  for (const part of ['안전주는 큰 회사 가운데', '최근 급등한 종목', '상장한 지 얼마 안 된 종목', '크게 출렁이는 종목', '52주 최고가보다 60% 넘게 떨어진 종목', '공격주는 상승 추세가 강하고 가격 움직임이 큰 종목', '안전주도 손실이 날 수 있습니다.']) {
    assert.ok(picks.includes(part), part);
  }
  // A few short sentences: two and three.
  assert.equal((score.match(/니다\./g) || []).length, 2);
  assert.equal((picks.match(/니다\./g) || []).length, 3);
  // The markup holds the same texts, so the page reads the same before its script runs, and the 계산식 page is linked.
  assert.ok(template.includes(`<span data-i18n="scoreNote">${score}</span> <a href="stocks/rationale.html" data-i18n="formulaLink">계산식 보기</a>`));
  assert.ok(template.includes(`<p class="pick-note" data-i18n="pickNote">${picks}</p>`));
  // The rules and formula of before are gone.
  assert.doesNotMatch(template, /2,000억 달러|뉴스 반응, 거래량과 20일 수익률/);
});

test('stalePriceDay gives the Korean date of a price older than a day, and nothing for a fresh one', () => {
  const run = loadPage(NEXT_MORNING);
  const day = iso => run('stalePriceDay(args.iso)', { iso });
  assert.equal(day(BAR_DEC_17), '2026. 12. 17.');
  assert.equal(day(BAR_DEC_18), '2026. 12. 18.');
  // 23 hours old: not dated.
  assert.equal(day(new Date(NEXT_MORNING - 23 * HOUR).toISOString()), '');
  for (const iso of [null, undefined, '', 'not a date']) assert.equal(day(iso), '');
});

test('sharedPriceDay is the date that every priced row of a list shares, when each is older than a day', () => {
  const run = loadPage(NEXT_MORNING);
  const shared = items => run('sharedPriceDay(args.items)', { items });
  assert.equal(shared([pick('A'), pick('B'), pick('C')]), '2026. 12. 18.');
  // A row without a price does not count.
  assert.equal(shared([pick('A'), pick('B'), pick('C', { currentPrice: null })]), '2026. 12. 18.');
  // Two different dates: no shared date.
  assert.equal(shared([pick('A'), pick('B', { priceAsOf: BAR_DEC_17 })]), '');
  // One fresh price among dated ones: no shared date.
  assert.equal(shared([pick('A'), pick('B', { priceAsOf: new Date(NEXT_MORNING - HOUR).toISOString() })]), '');
  // Fewer than two priced rows: the date stays on the row.
  assert.equal(shared([pick('A')]), '');
  assert.equal(shared([]), '');
});

test('a list prints a shared price date once under its heading, and its rows leave it out', () => {
  const run = loadPage(NEXT_MORNING);
  const html = run('buildBucketHtml(args.market, args.bucket, args.items)', {
    market: 'KOSPI',
    bucket: 'safe',
    items: [pick('A'), pick('B'), pick('C')],
  });
  assert.match(html, /<h3>KOSPI 안전주<\/h3><p class="bucket-note price-day">최근가격 기준일: 2026\. 12\. 18\.<\/p><ul>/);
  assert.equal((html.match(/기준일/g) || []).length, 1);
  assert.doesNotMatch(html, /기준\)/);
});

test('rows keep their own date when the list does not share one', () => {
  const run = loadPage(NEXT_MORNING);
  const html = run('buildBucketHtml(args.market, args.bucket, args.items)', {
    market: 'KOSPI',
    bucket: 'aggressive',
    items: [pick('A'), pick('B', { priceAsOf: BAR_DEC_17 })],
  });
  assert.doesNotMatch(html, /price-day/);
  assert.match(html, /\(2026\. 12\. 18\. 기준\)/);
  assert.match(html, /\(2026\. 12\. 17\. 기준\)/);
  assert.match(html, /<h3>KOSPI 공격주<\/h3><ul>/);
});
