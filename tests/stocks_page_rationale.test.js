// Tests for stocks/rationale.html, the page that explains 매력점수.
//
// The page states the formula in three places (the pie, the table of ingredients and the formula blocks),
// works two examples and sums up a table of past figures in words. The tests check that these agree with
// each other, and with 용어 in the chat context, whose numbers tests/chat_context.test.js checks against
// the scoring code. The page's script runs in a node:vm context with a small stand-in for the DOM.
// No browser and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { load } from 'cheerio';
import { buildChatContext } from '../src/chatContext.js';

const page = readFileSync(new URL('../stocks/rationale.html', import.meta.url), 'utf8');
const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
const $ = load(page.replace(script, ''));
const text = $('.container').text().replace(/\s+/g, ' ');
const PARTS = ['추세', '가치', '안정성', '관심도'];
const sum = values => values.reduce((total, value) => total + value, 0);
const numbersIn = (value, pattern) => [...value.matchAll(pattern)].map(match => Number(match[1]));

// 용어 of the chat context, built without any data file: the live ones change with every publish.
const terms = (() => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'stocks-rationale-'));
  try {
    writeFileSync(path.join(root, 'fetchStockInfo.js'), '// stub\n');
    return buildChatContext(root).split('\n## 용어\n')[1].split('\n## ')[0];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();

// ---------------------------------------------------------------------------
// The page's script, with a stand-in for the few DOM calls it makes
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    Object.assign(this, { tag, children: [], style: {}, className: '', own: '' });
  }
  get textContent() {
    return this.own + this.children.map(child => child.textContent).join('');
  }
  set textContent(value) {
    this.own = String(value);
    this.children = [];
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.own = '';
    this.children = nodes;
  }
  all(tag) {
    return this.children.flatMap(child => (child.all ? [...(child.tag === tag ? [child] : []), ...child.all(tag)] : []));
  }
}

// Runs the page's script with recommendations.json holding `recs` (null: the request fails).
async function runPage(recs) {
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, new FakeElement('div'));
    return elements.get(id);
  };
  const requests = [];
  const context = vm.createContext({
    console: { ...console, error() {} },
    document: {
      getElementById,
      createElement: tag => new FakeElement(tag),
      createTextNode: value => ({ textContent: String(value) }),
    },
    fetch: async url => {
      requests.push(url);
      return { ok: recs !== null, status: recs === null ? 404 : 200, json: async () => recs };
    },
  });
  vm.runInContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  return { element: getElementById, requests, tables: getElementById('tables') };
}

// ---------------------------------------------------------------------------
// The formula, stated the same everywhere
// ---------------------------------------------------------------------------

// The rows of the ingredient table: { 추세: [{ name, kr, us }] }, with null where a market lacks the ingredient.
function ingredientTable() {
  const table = $('table').filter((_, el) => $(el).text().includes('60거래일 변동성')).first();
  const parts = {};
  table.find('tbody').each((_, body) => {
    const [, part, weight] = /^(\S+) \((\d+)%\)$/.exec($(body).find('th').text().trim());
    parts[part] = { weight: Number(weight), rows: [] };
    $(body).find('tr').slice(1).each((__, row) => {
      const cells = $(row).find('td').toArray().map(cell => $(cell).text().trim());
      const percent = value => (value === '없음' ? null : Number(/^(\d+)%$/.exec(value)[1]));
      parts[part].rows.push({ name: cells[0], kr: percent(cells[1]), us: percent(cells[2]) });
    });
  });
  return parts;
}

test('the four parts weigh 45, 15, 20 and 20 % in the pie, the table, the formula and 용어 of the chat context', async () => {
  const { element } = await runPage({});
  const legend = element('legend-parts').children.map(li => li.textContent);
  assert.deepEqual(legend.map(line => line.split(':')[0]), ['추세 45%', '가치 15%', '안정성 20%', '관심도 20%']);
  assert.equal(element('pie-parts').style.background, 'conic-gradient(#3b82f6 0.00% 45.00%, #f59e0b 45.00% 60.00%, #10b981 60.00% 80.00%, #8b5cf6 80.00% 100.00%)');
  assert.equal($('#pie-parts').attr('aria-label'), '추세 45%, 가치 15%, 안정성 20%, 관심도 20%');
  assert.deepEqual(Object.entries(ingredientTable()).map(([part, { weight }]) => `${part} ${weight}%`), legend.map(line => line.split(':')[0]));
  assert.ok(text.includes('종합점수 = 0.45×추세 + 0.15×가치 + 0.20×안정성 + 0.20×관심도'));
  assert.ok(text.includes('매력점수 = 반올림(80 + 20 × (종합점수 - 0.2) ÷ 0.6)'));
  assert.ok(text.includes('종합점수가 0.2 이하이면 80점, 0.8 이상이면 100점입니다'));
  assert.ok(terms.includes('추세 45% + 가치 15% + 안정성 20% + 관심도 20%'));
});

test('the ingredients of each part add up to 100 % in both columns, and match the formula blocks and 용어', () => {
  const parts = ingredientTable();
  assert.deepEqual(Object.keys(parts), PARTS);
  for (const [part, { rows }] of Object.entries(parts)) {
    assert.equal(sum(rows.map(row => row.kr)), 100, part);
    // A US stock has no Korean-only ingredients: the others are scaled up to 100 %.
    const shared = sum(rows.filter(row => row.us !== null).map(row => row.kr));
    for (const { name, kr, us } of rows) if (us !== null) assert.equal(us, Math.round(kr / shared * 100), `${part}: ${name}`);
    const formula = $('.formula').toArray().map(el => $(el).text()).find(block => block.startsWith(`${part} = `));
    assert.deepEqual(numbersIn(formula.split('급등한')[0], /(0\.\d+)×/g).map(weight => Math.round(weight * 100)), rows.map(row => row.kr), part);
    // 용어 lists the ingredients in its own order, so the weights are compared as sets.
    const term = terms.split('\n').find(line => line.startsWith(`- ${part}: `)).split('. 20일 수익률이')[0];
    assert.deepEqual(numbersIn(term, /(\d+)%/g).sort(), rows.map(row => row.kr).sort(), part);
  }
});

test('the rules of the lists are those of 용어 in the chat context', () => {
  for (const [onPage, inTerms] of [
    ['KOSPI는 시가총액 40위, KOSDAQ은 45위 이내, 미국은 1,000억 달러 이상', 'KOSPI 40위, KOSDAQ 45위 이내, 미국 1,000억 달러 이상'],
    ['국내 30%, 미국 20% 이하', '급등 기준(국내 30%, 미국 20%)'],
    ['최근 13개월 동안 240거래일 이상 거래', '최근 13개월 동안 240거래일 이상'],
    ['큰 쪽 25%에 들지 않음', '상위 25%에 들지 않고'],
    ['52주 최고가보다 60% 넘게 떨어지지 않음', '52주 최고가보다 60% 넘게 떨어지지 않은'],
    ['종합점수 + 0.25×안정성(둘 다 0~1로 계산)이 높은 순서', '종합점수 + 0.25 × 안정성(둘 다 0~1로 계산)이 높은 순서'],
    ['변동성이 그 시장의 중간값 이상', '변동성이 그 시장의 중간값 이상'],
    ['추세 50 이상', '추세가 50 이상'],
    ['종합점수 + 0.25×추세(둘 다 0~1로 계산)가 높은 순서', '종합점수 + 0.25 × 추세(둘 다 0~1로 계산)가 높은 순서'],
    ['같은 업종은 2개, 같은 회사는 1개까지', '같은 업종은 2개, 같은 회사는 1개까지'],
    ['후보 순위 12위 안에 있는 동안', '후보 12위 안에 있는 동안'],
    ['안전주는 변동성, 하락 폭, 규모(1.5배로 넓힘) 순서이고, 공격주는 추세, 변동성 순서', '안전주는 변동성, 하락 폭, 규모 순, 공격주는 추세, 변동성 순'],
    ['지수의 60%보다 적은 날', '지수의 60%보다 적은 시장'],
  ]) {
    assert.ok(text.includes(onPage), `the page: ${onPage}`);
    assert.ok(terms.includes(inTerms), `용어: ${inTerms}`);
  }
});

// ---------------------------------------------------------------------------
// The worked examples and the figures of the past
// ---------------------------------------------------------------------------

test('the worked examples are calculated right', () => {
  const [full, missing] = $('#example .formula').toArray().map(el => $(el).text());
  const evaluate = expression => vm.runInNewContext(expression.replace(/×/g, '*').replace(/÷/g, '/'));
  for (const block of [full, missing]) {
    const [, sumText, total] = /^종합점수 = (.+) = ([\d.]+)$/m.exec(block);
    assert.equal(Number(evaluate(sumText).toFixed(4)), Number(total), sumText);
    const [, scoreText, exact, rounded] = /^매력점수 = (.+?) = ([\d.]+)(?: → (\d+))?점$/m.exec(block);
    assert.equal(Number(evaluate(scoreText).toFixed(2)), Number(exact), scoreText);
    if (rounded) assert.equal(Math.round(Number(exact)), Number(rounded));
  }
  // The factors in the text are the ones in the sums.
  const inText = $('#example').text();
  assert.deepEqual(numbersIn(full.split('\n')[0], /0\.(\d\d)(?= |$)/g).slice(0, 4), numbersIn(/추세 74, 가치 50, 안정성 69, 관심도 72/.exec(inText)[0], /(\d+)/g));
  assert.match(inText, /추세 64, 안정성 99, 관심도 97/);
  assert.match(missing, /0\.45×0\.64 \+ 0\.20×0\.99 \+ 0\.20×0\.97\) ÷ 0\.85/);
});

test('the section on past data says that the score did not predict returns, and its words match its table', () => {
  const section = $('#checked');
  const words = section.text().replace(/\s+/g, ' ');
  for (const part of [
    '점수는 이후 수익률을 예측하지 못했습니다', '이 점수로 더 벌 수 있다고 말하지 않습니다', '안전주가 덜 출렁입니다', 'KOSDAQ 안전주는 줄지 않았습니다', '목록이 덜 바뀝니다',
    '가치를 넣은 것이 도움이 되는지는 확인하지 못했습니다', '실제보다 좋게 나왔을 수 있습니다', '다른 시기에는 결과가 다를 수 있습니다',
  ]) assert.ok(words.includes(part), part);

  const rows = section.find('tbody tr').toArray().map(row => {
    const [name, ...cells] = $(row).find('td').toArray().map(cell => $(cell).text().trim());
    const [swing, replaced, beat] = cells.map(cell => cell.split(' → ').map(Number));
    return { name, swing, replaced, beat };
  });
  assert.equal(rows.length, 8);
  const safe = rows.filter(row => row.name.endsWith('안전주'));
  const aggressive = rows.filter(row => row.name.endsWith('공격주'));
  const range = (list, field, i) => `${Math.min(...list.map(row => row[field][i]))}~${Math.max(...list.map(row => row[field][i]))}%`;
  assert.ok(words.includes(`지수보다 더 오른 비율은 ${range(rows, 'beat', 1)}`), range(rows, 'beat', 1));
  assert.ok(words.includes(`안전주는 ${range(safe, 'replaced', 0)}에서 ${range(safe, 'replaced', 1)}로, 공격주는 ${range(aggressive, 'replaced', 0)}에서 ${range(aggressive, 'replaced', 1)}로 줄었습니다`));
  const COUNTS = ['', '하나', '둘', '셋', '넷', '다섯', '여섯', '일곱', '여덟'];
  const count = check => COUNTS[rows.filter(({ beat }) => check(beat[1] - beat[0])).length];
  assert.ok(words.includes(`높아진 것이 ${count(d => d > 0)}, 낮아진 것이 ${count(d => d < 0)}, 같은 것이 ${count(d => d === 0)}입니다`), words);
  // "약 3분의 1": 안전주 of the three markets named fell by 25 to 42 %, and KOSDAQ did not fall.
  for (const { name, swing: [before, after] } of safe) {
    if (name.startsWith('KOSDAQ')) assert.ok(after >= before, name);
    else assert.ok(1 - after / before >= 0.25 && 1 - after / before <= 0.42, `${name}: ${before} -> ${after}`);
  }
  for (const { name, swing: [before, after] } of aggressive) assert.ok(after > before, name);
});

test('the page says in plain words what 안전주, 관심도 and "—" do not mean, and holds nothing of the old formula', () => {
  for (const part of ['안전주도 손실이 날 수 있습니다', '점수가 높다고 앞으로 오른다는 뜻은 아닙니다', '좋은 종목이라는 뜻은 아닙니다', '"—"는 0점이 아니라 모른다는 뜻입니다', '네이버 증권', '국내 종가에는 시간 외 거래가 들어 있습니다']) {
    assert.ok(text.includes(part), part);
  }
  assert.doesNotMatch(page, /pools-metrics|composite|ASVI|newsScore|hotness|totalScore|82 \+|0\.55×|2,000억/);
});

// ---------------------------------------------------------------------------
// The live table
// ---------------------------------------------------------------------------

const pick = (name, score, fields = {}) => ({ name, ticker: `${name}.KS`, score, factors: { trend: 73, value: null, stability: 78.4, attention: 0 }, flags: [], ...fields });

test('the live table lists the top 5 of each market with their four parts, "—" for unknown and the labels', async () => {
  const { tables, requests } = await runPage({
    scoreVersion: 2,
    lastUpdated: '2026-12-23T20:43:16+09:00',
    KOSPI: {
      safe: [pick('A', 90), pick('B', 95, { flags: ['new', 'x'] }), pick('C', null, { factors: null })],
      aggressive: [pick('<b>D</b>', 99, { flags: ['hot'] }), pick('E', 91), pick('F', 92), pick('G', 81), null],
    },
    // A file from before the four parts still works.
    KOSDAQ: { safe: [{ name: 'Old', ticker: 'O', score: 88 }], aggressive: [] },
  });
  assert.deepEqual(requests, ['../recommendations.json']);
  const sections = tables.children;
  assert.deepEqual(sections.map(section => section.children[0].textContent), ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100']);
  const rowsOf = section => section.all('tbody')[0].children.map(row => row.children.map(cell => cell.textContent));
  assert.deepEqual(sections[0].all('th').map(cell => cell.textContent), ['순위·종목', '점수', '추세', '가치', '안정성', '관심도']);
  assert.deepEqual(rowsOf(sections[0]), [
    ['1. <b>D</b><b>D</b>.KS · 공격주 · 단기 급등', '99', '73', '—', '78', '0'],
    ['2. BB.KS · 안전주 · 신규 상장', '95', '73', '—', '78', '0'],
    ['3. FF.KS · 공격주', '92', '73', '—', '78', '0'],
    ['4. EE.KS · 공격주', '91', '73', '—', '78', '0'],
    ['5. AA.KS · 안전주', '90', '73', '—', '78', '0'],
  ]);
  assert.deepEqual(rowsOf(sections[1]), [['1. OldO · 안전주', '88', '—', '—', '—', '—']]);
  assert.deepEqual(rowsOf(sections[2]), [['데이터 없음']]);
  // Text only: the script never writes HTML from the data.
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
});

test('the live table says so when recommendations.json cannot be read', async () => {
  const { tables } = await runPage(null);
  assert.equal(tables.textContent, '데이터를 불러오지 못했습니다. (recommendations.json이 필요합니다)');
});
