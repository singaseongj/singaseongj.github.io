// Tests for the data-time header and the stale-data notice of stocks.html.
//
// The page's main inline script is evaluated in a node:vm context with a small
// stand-in for document, and its freshness helpers are called directly. No
// browser and no network. "Now" is passed in or set inside the context, so the
// results do not depend on the clock or the time zone of the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const template = readFileSync(new URL('../src/template.html', import.meta.url), 'utf8');
const mainScript = template.match(/<script>\s*(const translations[\s\S]*?)<\/script>/)[1];

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
// 2026-12-18 19:40 in Korea.
const DATA_TIME = Date.parse('2026-12-18T10:40:00Z');
const DATA_ISO = '2026-12-18T19:40:00+09:00';

// A fresh page: the script is evaluated, nothing is loaded and init has not run.
function loadPage() {
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, { id, textContent: '', hidden: true });
    return elements.get(id);
  };
  const context = vm.createContext({ URL, console, document: { addEventListener() {}, getElementById } });
  vm.runInContext(mainScript, context);
  const run = (code, values = {}) => {
    context.args = values;
    return vm.runInContext(code, context);
  };
  return { run, element: getElementById };
}

test('the header markup has the data-time line, the notice element and no visitor date', () => {
  assert.match(template, /<span id="datePrefix" data-i18n="dataAsOf">데이터 기준:<\/span>/);
  assert.match(template, /<p id="staleNotice" class="stale-notice" role="status" hidden><\/p>/);
  assert.doesNotMatch(template, /updateCurrentDate|data-i18n="today"/);
});

test('dataTimes gives the newest and the oldest lastUpdated of the files on screen', () => {
  const { run } = loadPage();
  const times = run('dataTimes(args.pageData)', {
    pageData: {
      recommendations: { data: { lastUpdated: '2026-12-18T19:29:54+09:00' }, fromCache: false },
      indexes: { lastUpdated: DATA_ISO },
      news: { lastUpdated: '2026-12-18T19:30:29+09:00' },
    },
  });
  assert.equal(times.newest, DATA_TIME);
  assert.equal(times.oldest, Date.parse('2026-12-18T19:29:54+09:00'));
});

test('dataTimes ignores files that are missing or have no valid lastUpdated', () => {
  const { run } = loadPage();
  const one = run('dataTimes(args.pageData)', {
    pageData: { recommendations: null, indexes: { lastUpdated: DATA_ISO }, news: { lastUpdated: 'not a date' } },
  });
  assert.equal(one.newest, DATA_TIME);
  assert.equal(one.oldest, DATA_TIME);

  for (const pageData of [
    { recommendations: null, indexes: null, news: null },
    { recommendations: { data: {} }, indexes: { lastUpdated: null }, news: { lastUpdated: 12345 } },
    {},
    null,
    undefined,
  ]) {
    const none = run('dataTimes(args.pageData)', { pageData });
    assert.equal(none.newest, null);
    assert.equal(none.oldest, null);
  }
});

test('formatKstDateTime shows Korean time with the zone named, whatever the machine zone is', () => {
  const { run } = loadPage();
  assert.equal(run('formatKstDateTime(args.ms)', { ms: DATA_TIME }), '12월 18일 19:40 KST');
  // 15:05 UTC on the 17th is 00:05 on the 18th in Korea.
  assert.equal(run('formatKstDateTime(args.ms)', { ms: Date.parse('2026-12-17T15:05:00Z') }), '12월 18일 00:05 KST');
});

test('formatDataAge counts in minutes, then hours, then days', () => {
  const { run } = loadPage();
  const age = ms => run('formatDataAge(args.ms)', { ms });
  assert.equal(age(0), '방금');
  assert.equal(age(59 * 1000), '방금');
  assert.equal(age(-5 * MINUTE), '방금');
  assert.equal(age(MINUTE), '1분 전');
  assert.equal(age(35 * MINUTE), '35분 전');
  assert.equal(age(59 * MINUTE + 59 * 1000), '59분 전');
  assert.equal(age(HOUR), '1시간 전');
  assert.equal(age(17 * HOUR + 40 * MINUTE), '17시간 전');
  assert.equal(age(47 * HOUR + 59 * MINUTE), '47시간 전');
  assert.equal(age(48 * HOUR), '2일 전');
  assert.equal(age(5 * 24 * HOUR + HOUR), '5일 전');
});

test('fresh data gives the time and its age, and no notice', () => {
  const { run } = loadPage();
  const state = run('describeDataFreshness(args.times, args.now)', {
    times: { newest: DATA_TIME, oldest: DATA_TIME - 10 * MINUTE },
    now: DATA_TIME + 3 * HOUR,
  });
  assert.equal(state.text, '12월 18일 19:40 KST (3시간 전)');
  assert.equal(state.notice, '');
});

test('the notice starts after 12 hours, not at 12 hours', () => {
  const { run } = loadPage();
  const at = ageMs => run('describeDataFreshness(args.times, args.now)', {
    times: { newest: DATA_TIME, oldest: DATA_TIME },
    now: DATA_TIME + ageMs,
  });
  assert.equal(at(12 * HOUR).notice, '');
  assert.equal(at(12 * HOUR + 1).notice, '데이터가 12시간 전 기준입니다. 자동 업데이트가 지연되고 있습니다.');
  assert.equal(at(17 * HOUR + 40 * MINUTE).notice, '데이터가 17시간 전 기준입니다. 자동 업데이트가 지연되고 있습니다.');
  assert.equal(at(3 * 24 * HOUR).notice, '데이터가 3일 전 기준입니다. 자동 업데이트가 지연되고 있습니다.');
});

test('when only some files are old, the notice says so and gives the age of the oldest', () => {
  const { run } = loadPage();
  const state = run('describeDataFreshness(args.times, args.now)', {
    times: { newest: DATA_TIME, oldest: DATA_TIME - 19 * HOUR },
    now: DATA_TIME + HOUR,
  });
  assert.equal(state.text, '12월 18일 19:40 KST (1시간 전)');
  assert.equal(state.notice, '일부 데이터가 20시간 전 기준입니다. 자동 업데이트가 지연되고 있습니다.');
});

test('with no data time the header says so and shows no notice', () => {
  const { run } = loadPage();
  for (const times of [{ newest: null, oldest: null }, null, undefined]) {
    const state = run('describeDataFreshness(args.times, args.now)', { times, now: DATA_TIME });
    assert.equal(state.text, '확인할 수 없음');
    assert.equal(state.notice, '');
  }
});

test('updateDataAsOf writes the header and shows the notice only for old data', () => {
  const { run, element } = loadPage();
  // The value is captured, because args is replaced on every run() call.
  const setNow = now => run('Date.now = (value => () => value)(args.now)', { now });
  setNow(DATA_TIME + 2 * HOUR);
  run('loadedPageData.indexes = args.indexes', { indexes: { lastUpdated: DATA_ISO, items: [] } });
  run('updateDataAsOf()');
  assert.equal(element('currentDateValue').textContent, '12월 18일 19:40 KST (2시간 전)');
  assert.equal(element('staleNotice').textContent, '');
  assert.equal(element('staleNotice').hidden, true);

  setNow(DATA_TIME + 18 * HOUR);
  run('updateDataAsOf()');
  assert.equal(element('currentDateValue').textContent, '12월 18일 19:40 KST (18시간 전)');
  assert.equal(element('staleNotice').textContent, '데이터가 18시간 전 기준입니다. 자동 업데이트가 지연되고 있습니다.');
  assert.equal(element('staleNotice').hidden, false);

  // A later load with fresh data hides the notice again.
  run('loadedPageData.indexes = args.indexes', { indexes: { lastUpdated: '2026-12-19T13:30:00+09:00', items: [] } });
  run('updateDataAsOf()');
  assert.equal(element('staleNotice').hidden, true);
  assert.equal(element('staleNotice').textContent, '');
});

test('updateDataAsOf with nothing loaded says the time is unknown', () => {
  const { run, element } = loadPage();
  run('updateDataAsOf()');
  assert.equal(element('currentDateValue').textContent, '확인할 수 없음');
  assert.equal(element('staleNotice').hidden, true);
});

// The AI list can be older than the rest of the page: a publish that could not make a new one keeps the last one.
test('the AI list shows its own update time under its heading, and nothing when its file has none', () => {
  assert.match(template, /<h2 id="aiSelectedTitle"[^>]*>[^<]*<\/h2>\s*<p id="aiSelectedUpdated" class="last-updated" aria-live="polite" hidden><\/p>\s*<div id="aiSelectedList">/);
  const { run, element } = loadPage();
  const list = { korean_market: [{ rank: 1, company_name: '삼성E&A', ticker: '028050', exchange: 'KOSPI', reason_trendy: '20일 +23.2%' }], new_york_market: [] };
  const show = data => run('renderAiSelected(args.data)', { data });
  const expected = `AI 목록 업데이트: ${new Date('2026-12-17T09:12:00+09:00').toLocaleString('ko-KR')}`;
  show({ lastUpdated: '2026-12-17T09:12:00+09:00', basis: 'market-data', ...list });
  assert.equal(element('aiSelectedUpdated').textContent, expected);
  assert.equal(element('aiSelectedUpdated').hidden, false);
  // The time is no group of picks.
  assert.equal((element('aiSelectedList').innerHTML.match(/<h3>/g) || []).length, 2);
  for (const lastUpdated of [undefined, null, '', 'yesterday']) {
    show({ lastUpdated: '2026-12-17T09:12:00+09:00', ...list });
    show({ lastUpdated, ...list });
    assert.equal(element('aiSelectedUpdated').textContent, '', String(lastUpdated));
    assert.equal(element('aiSelectedUpdated').hidden, true, String(lastUpdated));
  }
  // An unusable file shows the error, not a time.
  show({ lastUpdated: '2026-12-17T09:12:00+09:00', ...list });
  show({ lastUpdated: '2026-12-17T09:12:00+09:00' });
  assert.equal(element('aiSelectedUpdated').hidden, true);
  assert.equal(element('aiSelectedError').hidden, false);
});
