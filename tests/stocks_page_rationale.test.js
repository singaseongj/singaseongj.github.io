// Tests for stocks/rationale.html, the page that explains 매력점수.
//
// The page states the formula in three places (the pie, the table of ingredients and the formula blocks),
// works two examples and sums up a table of past figures in words. The tests check that these agree with
// each other, and with 용어 in the chat context, whose numbers tests/chat_context.test.js checks against
// the scoring code. The past figures are compared with the saved output of the tool that measured them,
// tests/fixtures/backtest_attractiveness.txt. The page's script runs in a node:vm context with a small
// stand-in for the DOM. No browser and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { load } from 'cheerio';
import { EXCHANGE_MARKS, buildChatContext } from '../src/chatContext.js';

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
    assert.ok(Math.abs(sum(rows.map(row => row.us ?? 0)) - 100) <= 1, `${part}: the US weights add up to 100 %, but for rounding`);
    const formula = $('.formula').toArray().map(el => $(el).text()).find(block => block.startsWith(`${part} = `));
    assert.deepEqual(numbersIn(formula.split('급등한')[0], /(0\.\d+)×/g).map(weight => Math.round(weight * 100)), rows.map(row => row.kr), part);
    // 용어 lists the ingredients in its own order, so the weights are compared as sets.
    const term = terms.split('\n').find(line => line.startsWith(`- ${part}: `)).split('. 20일 수익률이')[0];
    assert.deepEqual(numbersIn(term, /(\d+)%/g).sort(), rows.map(row => row.kr).sort(), part);
  }
});

test('관심도 of a US stock is its trading value alone: no US stock has searches or a news count', () => {
  const attention = ingredientTable().관심도.rows;
  assert.deepEqual(attention.map(row => [row.name, row.kr, row.us]), [
    ['최근 5일 거래대금 (60일 평균 대비)', 60, 100], ['네이버 검색 관심도', 25, null], ['구글 뉴스 기사 수 (확인된 종목만)', 15, null],
  ]);
  assert.ok(text.includes('관심도는 거래대금만 봅니다'));
  assert.ok(terms.includes('구글 뉴스 기사 수 15%(국내의 확인된 종목만). 미국 종목은 거래대금만 봅니다.'));
});

test('what a reader could take wrongly is said on the page and in 용어: 90 is the middle, no dividend figure counts as none, a price that stands still has no score', () => {
  for (const [onPage, inTerms] of [
    ['지수 종목의 절반쯤이 90점 이상이므로 90점은 중간 수준입니다.', '지수 종목의 절반쯤이 90점 이상이므로 90점은 중간 수준입니다.'],
    ['모르는 재료는 0점으로 보지 않습니다. 빼고, 남은 재료의 비중이 100%가 되게 다시 나눕니다. 다만 배당 정보만 없으면 배당이 없는 회사로 봅니다.', '모르는 재료는 0으로 보지 않고 빼고 계산합니다. 다만 배당 정보만 없으면 배당이 없는 회사로 봅니다.'],
    ['최근 20거래일 변동성이 5%보다 작으면 추세를 계산하지 않습니다', '최근 20일 변동성이 5%보다 작아'],
    ['새로 상장했거나 다른 거래소로 옮긴 종목이 여기에 듭니다', '다른 거래소로 옮긴 종목'],
  ]) {
    assert.ok(text.includes(onPage), `the page: ${onPage}`);
    assert.ok(terms.includes(inTerms), `용어: ${inTerms}`);
  }
  // Nothing measures how steady a rise is, and nobody needs to hear of random numbers. A listing age is not known.
  assert.doesNotMatch(page, /꾸준히|난수|신규 상장/);
  assert.ok(text.includes('가치가 낮다는 것은 이익과 자산에 비해 주가가 비싸다는 뜻이지, 나쁜 회사라는 뜻은 아닙니다'));
});

test('the formula blocks are folded, because they repeat the table above them', () => {
  const fold = $('details');
  assert.equal(fold.length, 1);
  assert.equal(fold.attr('open'), undefined);
  assert.equal(fold.find('summary h2').text(), '2️⃣ 정확한 계산식');
  assert.equal(fold.find('.formula').length, 5);
  assert.equal($('.formula').length, 7, 'the two worked examples stay open');
});

test('the rules of the lists are those of 용어 in the chat context', () => {
  for (const [onPage, inTerms] of [
    ['KOSPI는 시가총액 40위, KOSDAQ은 45위 이내, 미국은 1,000억 달러 이상', 'KOSPI 40위, KOSDAQ 45위 이내, 미국 1,000억 달러 이상'],
    ['국내 30%, 미국 20% 이하', '급등 기준(국내 30%, 미국 20%)'],
    ['최근 13개월 동안 240거래일 이상 거래', '최근 13개월 동안 240거래일 이상'],
    ['큰 쪽 25%에 들지 않음', '상위 25%에 들지 않고'],
    ['52주 최고가(종가 기준)보다 60% 넘게 떨어지지 않음', '52주 최고가(종가 기준)보다 60% 넘게 떨어지지 않은'],
    ['종합점수 + 0.25×안정성(둘 다 0~1로 계산)이 높은 순서', '종합점수 + 0.25 × 안정성(둘 다 0~1로 계산)이 높은 순서'],
    ['변동성이 그 시장의 중간값 이상', '변동성이 그 시장의 중간값 이상'],
    ['추세가 중간 이상: 추세 50 이상', '추세가 50 이상'],
    ['거래 자료가 1년이 안 되는 큰 회사는 안전주가 될 수 없고', '거래 자료가 1년이 안 되는 큰 회사도 들어갈 수 있습니다'],
    ['거래일이 240일보다 적은 종목', '거래일이 240일보다 적은 종목'],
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
  assert.deepEqual(numbersIn(full.split('\n')[0], /0\.(\d\d)(?= |$)/g).slice(0, 4), numbersIn(/추세 79, 가치 50, 안정성 69, 관심도 72/.exec(inText)[0], /(\d+)/g));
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
  const compared = [['높아진', count(d => d > 0)], ['낮아진', count(d => d < 0)], ['같은', count(d => d === 0)]].filter(([, number]) => number);
  assert.ok(words.includes(`${compared.map(([name, number]) => `${name} 것이 ${number}`).join(', ')}입니다`), words);
  // "약 3분의 1": 안전주 of the three markets named fell by 25 to 42 %, and KOSDAQ did not fall.
  for (const { name, swing: [before, after] } of safe) {
    if (name.startsWith('KOSDAQ')) assert.ok(after >= before, name);
    else assert.ok(1 - after / before >= 0.25 && 1 - after / before <= 0.42, `${name}: ${before} -> ${after}`);
  }
  for (const { name, swing: [before, after] } of aggressive) assert.ok(after > before, name);
});

test('the figures of the past are those of the backtest tool, the correlations included', () => {
  const output = readFileSync(new URL('./fixtures/backtest_attractiveness.txt', import.meta.url), 'utf8');
  assert.match(page, /<!-- [^>]*tools\/backtestAttractiveness\.mjs/);
  const section = $('#checked');
  const words = section.text().replace(/\s+/g, ' ');
  const cellsOf = name => section.find('tbody tr').toArray().map(row => $(row).find('td').toArray().map(cell => $(cell).text().trim())).find(cells => cells[0] === name).slice(1);

  // "KOSPI: 198 sessions, ..." and under it, for each list, a line of the rules and one of the published picks.
  const markets = output.split(/\n(?=(?:KOSPI|KOSDAQ|NASDAQ 100|S&P 500): )/).slice(1);
  assert.equal(markets.length, 4);
  for (const block of markets) {
    const market = block.split(':')[0];
    for (const list of ['안전주', '공격주']) {
      const [now, before] = block.slice(block.indexOf(`  ${list}  rules`)).split('\n').slice(0, 2).map(line => (
        Object.fromEntries([['beat', /beat the index\s+(\d+) %/], ['swing', /volatility\s+(\d+) %/], ['replaced', /replaced per day\s+(\d+) %/]].map(([key, pattern]) => [key, pattern.exec(line)[1]]))
      ));
      assert.deepEqual(cellsOf(`${market} ${list}`), ['swing', 'replaced', 'beat'].map(key => `${before[key]} → ${now[key]}`), `${market} ${list}`);
    }
  }
  const correlation = (country, kind) => Number(new RegExp(`${country} .*${kind}\\s+([+-]\\d\\.\\d\\d)`).exec(output)[1]);
  const pair = kind => `국내 ${correlation('Korea', kind).toFixed(2)}, 미국 ${correlation('US', kind).toFixed(2)}`;
  assert.ok(words.includes(`상관은 이전 점수가 ${pair('published picks')}이고, 지금 점수가 ${pair('rules, all members')}입니다`), words);
  for (const country of ['Korea', 'US']) {
    for (const kind of ['published picks', 'rules, all members']) assert.ok(Math.abs(correlation(country, kind)) <= 0.1, '"거의 관계가 없었습니다"');
  }
  const [, from, to] = /picks chosen from 2026-(\d\d)-\d\d to 2026-(\d\d)-\d\d/.exec(output);
  assert.ok(words.includes(`2026년 ${Number(from)}월부터 ${Number(to)}월까지`), words);
});

test('the page says in plain words what 안전주, 관심도 and "—" do not mean, and holds nothing of the old formula', () => {
  for (const part of ['안전주도 손실이 날 수 있습니다', '점수가 높다고 앞으로 오른다는 뜻은 아닙니다', '좋은 종목이라는 뜻은 아닙니다', '"—"는 0점이 아니라 모른다는 뜻입니다', '"적자"는 이익이 마이너스라 PER이 없다는 뜻입니다', 'KOSDAQ은 안전주도 크게 출렁입니다', '외국인·기관 매매, 국내 업종: 네이버 증권', '국내 종가에는 시간 외 거래가 들어 있습니다']) {
    assert.ok(text.includes(part), part);
  }
  assert.doesNotMatch(page, /pools-metrics|composite|ASVI|newsScore|hotness|totalScore|82 \+|0\.55×|2,000억/);
});

// ---------------------------------------------------------------------------
// What is shown next to a pick without being part of the score
// ---------------------------------------------------------------------------

test('the sections are numbered from 1 to 8 without a gap, since the page refers to them by number', () => {
  const numbers = $('.card h2').toArray().map(el => $(el).text()).filter(title => !title.startsWith('📊')).map(title => Number(title[0]));
  assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.match($('#checked h2').text(), /^5/, '"아래 5번"');
});

test('each designation of the exchange is explained in the words that the chat context uses', () => {
  const listed = $('#marks').nextAll('ul').first().find('li').toArray().map(li => $(li).text().split(': '));
  assert.deepEqual(listed, [...EXCHANGE_MARKS]);
  const words = $('#beside').text();
  for (const part of ['지정됐다고 목록에서 빼지는 않습니다', '하루만 붙는 투자주의종목과 지정 예고는 적지 않습니다', '한국투자증권이 거래일 아침마다 새로 올리는 종목정보 파일']) assert.ok(words.includes(part), part);
});

test('the section says that none of it is part of the score or a prediction, and names every source', () => {
  const words = $('#beside').text().replace(/\s+/g, ' ');
  for (const part of [
    '매력점수를 계산하거나 종목을 고르는 데에는 쓰지 않으며, 앞으로의 주가를 예측하지도 않습니다', '1년 전 같은 기간과 비교', '부채총계 ÷ 자본총계', '흑자 전환', '적자 전환', '적자 지속', '좋은 소식인지 나쁜 소식인지는 판단하지 않습니다',
    '금융감독원 OpenDART', '미국 증권거래위원회(SEC) EDGAR', '한국은행 ECOS', '미국 재무부', '뉴욕 연방준비은행',
  ]) assert.ok(words.includes(part), part);
  assert.doesNotMatch(words, /작년|지난해/);
});

test("the New York Fed's notice is there in its own words, marked as English", () => {
  const notice = $('#beside p[lang="en"]');
  assert.equal(notice.length, 1);
  assert.equal(notice.text(), "The federal funds target range is taken from the New York Fed's Markets Data API. It is subject to the Terms of Use posted at newyorkfed.org. The New York Fed is not responsible for publication of the data by singaseong.uk, does not sanction or endorse any particular republication, and has no liability for your use.");
});

test('every place of this page that stocks.html links to exists', () => {
  const template = readFileSync(new URL('../src/template.html', import.meta.url), 'utf8');
  const places = [...template.matchAll(/stocks\/rationale\.html#([\w-]+)/g)].map(match => match[1]);
  assert.deepEqual([...new Set(places)].sort(), ['marks', 'rates']);
  for (const id of places) assert.equal($(`#${id}`).length, 1, id);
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
    // An item without the four parts still works.
    KOSDAQ: { safe: [{ name: 'Old', ticker: 'O', score: 88 }], aggressive: [] },
    // A market that could not be ranked keeps its picks without a score.
    'NASDAQ 100': { safe: [pick('H', null, { factors: null })], aggressive: [] },
  });
  assert.deepEqual(requests, ['../recommendations.json']);
  const sections = tables.children;
  assert.deepEqual(sections.map(section => section.children[0].textContent), ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100']);
  const rowsOf = section => section.all('tbody')[0].children.map(row => row.children.map(cell => cell.textContent));
  assert.deepEqual(sections[0].all('th').map(cell => cell.textContent), ['순위·종목', '점수', '추세', '가치', '안정성', '관심도']);
  assert.deepEqual(rowsOf(sections[0]), [
    ['1. <b>D</b><b>D</b>.KS · 공격주 · 단기 급등', '99', '73', '—', '78', '0'],
    ['2. BB.KS · 안전주 · 거래 자료 1년 미만', '95', '73', '—', '78', '0'],
    ['3. FF.KS · 공격주', '92', '73', '—', '78', '0'],
    ['4. EE.KS · 공격주', '91', '73', '—', '78', '0'],
    ['5. AA.KS · 안전주', '90', '73', '—', '78', '0'],
  ]);
  assert.deepEqual(rowsOf(sections[1]), [['1. OldO · 안전주', '88', '—', '—', '—', '—']]);
  assert.deepEqual(rowsOf(sections[2]), [['데이터 없음']]);
  assert.deepEqual(rowsOf(sections[3]), [['이번 갱신에서 점수를 매기지 못했습니다.']]);
  // Text only: the script never writes HTML from the data.
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
});

test('the live table says so when the file is from before version 2', async () => {
  const lists = { KOSPI: { safe: [pick('A', 90)], aggressive: [] } };
  for (const scoreVersion of [undefined, 1, '2']) {
    const { tables } = await runPage({ scoreVersion, ...lists });
    assert.equal(tables.children.length, 5);
    assert.equal(tables.children[0].textContent, '아래 목록과 점수는 이 페이지의 방식으로 고르고 매긴 것이 아니라, 이전 목록이나 임시 목록입니다.');
  }
  assert.equal((await runPage({ scoreVersion: 2, ...lists })).tables.children.length, 4);
});

test('the live table says so when recommendations.json cannot be read', async () => {
  const { tables } = await runPage(null);
  assert.equal(tables.textContent, '데이터를 불러오지 못했습니다. (recommendations.json이 필요합니다)');
});
