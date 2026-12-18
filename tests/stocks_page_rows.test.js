// Tests for the pick rows of stocks.html: the hover text with a pick's own returns,
// and the price date that a list prints once when all its rows share it.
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
