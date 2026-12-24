// src/chatContext.js
// Builds data/chat-context.md, the Korean reference file for the stock page's AI 도우미. The chat Worker
// fetches it from GitHub Pages (https://singaseongj.github.io/data/chat-context.md; a fetch to singaseong.uk
// from that Worker would skip the route that serves the site) and puts its text into the system prompt,
// so it is the bot's only source of site facts and current data.
//
// The file has two parts:
// - "현재 데이터": the values the page shows, read at build time from the data files that stocks.html loads
//   (recommendations.json, data/market-indexes.json, data/market-trends.json, stocks/fx_rates/fx_rates.json,
//   aiselected.json, data/market-news.json and keyword.json). Nothing is fetched. A value the files do not
//   hold is written as "데이터 없음" or left out as the text says, and never estimated. The one figure this
//   file computes is a pick's 1-year change, and only from its two prices in recommendations.json.
//   data/sample_market_news.json is never read, so sample headlines are never presented as news.
// - Reference sections. 용어 comes first, because the bot takes the formula of 매력점수, its weights and the
//   rules of the lists from here and from nowhere else. Those lines and 데이터 출처 주의 are written by hand
//   and were checked against the scripts named next to them. So were the descriptions of the AI 선정 list and
//   the keywords in the current data. Update them when those scripts change. The schedule and the page map
//   are read from the stock-recs workflow and README.md. Repository file names, commands and cron lines are
//   left out: visitors never see them.
//
// - buildChatContext(root) returns the Markdown as a string. It only reads files and never throws.
//   The result is at most MAX_CHARS characters.
// - writeChatContext(root) writes data/chat-context.md atomically (temporary file, then rename) and
//   returns the number of characters it wrote.
//
// A missing or invalid source file shows "(자료 없음)" under its heading. A part over its budget keeps its
// first lines and ends with CUT_NOTE. If the whole file is still too long, the "|" marks and then the commas
// between the figures of a pick lose their spaces, and if that is not enough, whole lines are cut from the end
// and TOTAL_CUT_NOTE marks the cut. The current data and 용어 come first, so the sections about the site itself
// are cut first.
//
// Importing this module has no side effects. Nothing is read or written until a function is called.
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const CHAT_CONTEXT_FILE = path.join('data', 'chat-context.md');
// The Worker reads at most 20,000 characters (SITE_DATA_MAX_CHARS in workers/singaseong-chat/stocks-chat.js).
export const MAX_CHARS = 19000;

const MISSING = '(자료 없음)';
const NO_DATA = '데이터 없음';
const CUT_NOTE = '- (분량 제한으로 일부 생략)';
const TOTAL_CUT_NOTE = '(분량 제한으로 뒷부분 생략)';
const HEADER = [
  '# 사이트 참고 자료',
  '',
  '사이트를 갱신할 때마다 자동으로 다시 만드는 자료입니다. "현재 데이터" 뒤의 섹션은 점수와 사이트 설명입니다.',
].join('\n');
const DATA_TITLE = '현재 데이터';
const DATA_INTRO = 'stocks.html이 읽는 데이터 파일의 값을 그대로 옮겼고, 여기서 계산한 값은 추천 종목의 1년 변동률뿐입니다. 값이 없으면 "데이터 없음", 파일을 읽을 수 없으면 "(자료 없음)"으로 적었고, 추정하거나 만든 값은 없습니다. 시각은 한국 시간(KST)입니다.';

// Character budget per reference section. The current data and 용어 come first in the file, so when
// everything together is over MAX_CHARS, the last sections are cut before them.
const BUDGET = { terms: 2800, caveats: 900, schedule: 600, site: 600 };

// Used when README.md exists but its page map table cannot be read.
const FALLBACK_PAGES = [
  '- `stocks.html` (메인 리포트)',
  '- `stocks/index.html` (요약 대시보드)',
  '- `stocks/rationale.html` (매력점수 계산식)',
  '- `stocks/fx_rates/index.html` (환율)',
  '- `stocks/keywords.html` (키워드 추이)',
];

// 매력점수 (version 2) and the rules of the two lists, hand-written from src/scoring/attractiveness.js (the
// weights, the scale, the limits and the order in which they are given up) and src/data/marketTable.js (how
// each figure is measured). The bot's prompt sends it here for the exact formula, so every weight and limit
// is stated. [term, text]
// The first line is for a bot that still runs with the prompt of before version 2, which states the old formula
// as fact (workers/singaseong-chat/README.md): it names the old statements, so that this file wins over them.
const SCORE_TERMS = [
  ['바뀐 점(2026년 12월)', '매력점수 계산식과 두 목록을 고르는 규칙이 2026년 12월에 바뀌었고, 이 자료의 설명이 지금 방식입니다. 네이버 검색이 점수의 절반이고, 검색 인기와 뉴스로 종목을 고르고, 변동성은 보지 않고, 아주 큰 회사는 공격주에서 빼고, 시가총액 자료는 없다는 설명은 이전 방식이라 지금은 맞지 않습니다. AI 선정 목록을 만든 방법은 그 목록의 첫 줄에 있습니다.'],
  ['매력점수', '같은 지수의 종목끼리 지금 상태를 비교한 점수로 80~100점입니다. 지수 종목의 절반쯤이 90점 이상이므로 90점은 중간 수준입니다. 종합점수(0~1) = 추세 45% + 가치 15% + 안정성 20% + 관심도 20%이고, 매력점수 = 80 + 20 × (종합점수 - 0.2) ÷ 0.6을 반올림한 값입니다(종합점수 0.2 이하는 80점, 0.8 이상은 100점). 추세나 안정성을 알 수 없으면 점수가 없습니다. 지난 자료로 확인했을 때 이후 수익률을 예측하지 못했으므로, 전망이 아니라 현재 상태의 설명입니다.'],
  ['네 항목(추세·가치·안정성·관심도)', '각 0~100입니다. 재료마다 같은 지수 안의 순위(가장 낮으면 0, 가장 높으면 100)를 매겨 아래 비중으로 평균합니다. 모르는 재료는 0으로 보지 않고 빼고 계산합니다. 다만 배당 정보만 없으면 배당이 없는 회사로 봅니다.'],
  ['추세', '60일 수익률 30%, 20일 수익률 20%, 52주 최고가 대비 20%, 같은 업종의 20일 수익률 중간값 20%(지수 종목이 3개 이상인 업종만), 외국인·기관의 최근 5일 순매수 10%(국내만). 20일 수익률이 급등 기준(국내 30%, 미국 20%)을 넘으면 정도에 따라 최대 절반까지 깎습니다. 최근 20일 변동성이 5%보다 작아 가격이 거의 멈춘 종목(인수 가격에 묶인 종목 등)은 추세를 계산하지 않아 점수도 없습니다.'],
  ['가치', '주가 대비 이익 35%(PER이 낮을수록 높고 적자는 낮음), 주가 대비 예상 이익 15%(국내만), PBR 25%(낮을수록 높음), 배당수익률 10%, 증권사 평균 목표주가와의 차이 15%(국내만).'],
  ['안정성', '최근 60일 변동성 65%(작을수록 높음), 시가총액 35%(클수록 높음).'],
  ['관심도', '최근 5일 거래대금이 60일 평균보다 늘어난 정도 60%, 네이버 검색 관심도 25%(국내만), 구글 뉴스 기사 수 15%(국내의 확인된 종목만). 미국 종목은 거래대금만 봅니다.'],
];
const LIST_TERMS = [
  ['안전주', '시가총액이 큰 종목(KOSPI 40위, KOSDAQ 45위 이내, 미국 1,000억 달러 이상) 가운데 20일 수익률이 급등 기준 이하이고, 최근 13개월 동안 240거래일 이상 거래됐고, 변동성이 그 시장 상위 25%에 들지 않고, 52주 최고가(종가 기준)보다 60% 넘게 떨어지지 않은 종목이 후보입니다. 종합점수 + 0.25 × 안정성(둘 다 0~1로 계산)이 높은 순서로 5개를 고릅니다.'],
  ['공격주', '안전주 후보가 아닌 종목 가운데 변동성이 그 시장의 중간값 이상이고 추세가 50 이상인 종목이 후보입니다. 종합점수 + 0.25 × 추세(둘 다 0~1로 계산)가 높은 순서로 5개를 고릅니다. 급등했거나 거래 자료가 1년이 안 되는 큰 회사도 들어갈 수 있습니다.'],
  ['두 목록 공통', '한 목록에 같은 업종은 2개, 같은 회사는 1개까지입니다. 직전 목록에 있던 종목은 후보 12위 안에 있는 동안 남습니다. 5개가 안 되면 조건을 하나씩 풉니다(안전주는 변동성, 하락 폭, 규모 순, 공격주는 추세, 변동성 순). 가격이나 시가총액을 확인한 종목이 지수의 60%보다 적은 시장은 직전 종목을 점수 없이 그대로 둡니다.'],
  ['안전주의 뜻', '사이트가 붙인 이름이며, 손실이 나지 않는다는 뜻이 아닙니다. 안전주도 크게 떨어질 수 있고, 특히 KOSDAQ 안전주는 크게 출렁일 수 있습니다.'],
  ['단기 급등·거래 자료 1년 미만', '단기 급등은 20일 수익률이 급등 기준을 넘은 종목, 거래 자료 1년 미만은 최근 13개월 동안 거래일이 240일보다 적은 종목에 붙입니다. 새로 상장했거나 다른 거래소로 옮긴 종목이 여기에 듭니다.'],
  ['수익률과 52주 최고가 대비', '5일·20일·60일은 거래일 수이며, 최근 종가를 그만큼 전 종가와 비교합니다. 52주 최고가 대비는 최근 250거래일의 가장 높은 종가와 비교합니다. 장중에는 그때까지의 가격을 씁니다.'],
  ['변동성', '최근 60거래일 하루 등락의 표준편차를 1년 기준으로 바꾼 값입니다. 클수록 가격이 크게 오르내립니다.'],
];

// What each designation of the Korea Exchange that the page shows means, in the order in which
// fetchCompanyFacts.js lists them. stocks/rationale.html explains them in the same words.
export const EXCHANGE_MARKS = new Map([
  ['정리매매', '상장폐지가 정해져 마지막으로 거래하는 종목'],
  ['거래정지', '거래소가 매매를 멈춘 종목'],
  ['관리종목', '상장폐지 기준에 해당할 우려가 있어 거래소가 따로 관리하는 종목'],
  ['투자주의환기종목', '경영 상태나 투명성에 주의가 필요하다고 거래소가 알리는 코스닥 종목'],
  ['투자위험종목', '주가가 비정상적으로 급등해 거래소가 경고한 종목(투자경고종목보다 위험이 더 높은 단계)'],
  ['투자경고종목', '주가가 비정상적으로 급등해 거래소가 경고한 종목'],
  ['불성실공시법인', '공시 의무를 지키지 않아 지정된 회사'],
  ['단기과열종목', '단기간에 과열돼 며칠 동안 30분마다 한 번씩만 거래되는 종목'],
]);

// The pick lists in the current data. The page shows at most LIST_LIMIT picks of a list, highest 매력점수
// first (src/template.html, TOP_LIMIT). The rules that choose the picks are in LIST_TERMS.
const PICK_FORMAT = '형식: 이름 (티커) | 섹터 | 매력점수 (네 항목, 각 0~100) | 최근가격 | 1년 전 가격 (1년 변동률, 페이지에는 없는 값) | 수익률과 52주 최고가 대비 | 연환산 변동성, 시가총액, PER(적자인 회사는 "적자"), PBR, 배당수익률 | 단기 급등·거래 자료 1년 미만 표시. 적지 않은 값은 모르는 값입니다. 최근가격의 기준일이나 받은 시각은 목록 제목에 한 번 적었고, 그와 다른 종목만 가격 옆에 적었습니다.';
const PICK_RULES = '아래 용어의 안전주·공격주 규칙으로 골랐습니다.';
const PICK_ORDER = '목록 안에서는 페이지처럼 매력점수가 높은 순서로 적었습니다.';
// Said of a list that these rules did not choose in the last update, as on the page (notByRules in
// src/template.html): fetchStockInfo.js keeps the earlier picks of a market that it could not rank, all without a
// score, or takes some from the pools, and a file from before SCORE_VERSION was made by other rules.
const SCORE_VERSION = 2;
const NOT_BY_RULES = '아래 용어의 규칙으로 새로 고르고 점수를 매긴 것이 아니라, 이전 목록이나 임시 목록입니다.';

// A pick's priceAsOf, as fetchStockInfo.js (attachPrices) writes it, is one of two kinds:
// - The stamp of a daily bar, which names its trading session. Yahoo dates its Korean bars, and utils/kis.js
//   (parseYmd) dates every KIS row, at midnight UTC of the session day (UTC_BAR_STAMP; 09:00 KST, so the UTC
//   date is the Korean session date). Yahoo dates its US bars at the 09:30 New York open (14:30 UTC, or 13:30
//   UTC in summer), which is how a US pick without a quote gets its price. The last close of Naver's bars, which
//   stands in when no price as new was found, is dated in these two ways too. A bar stamp is a market date
//   however close it is to lastUpdated: a run that ends between 09:00 and 10:00 KST gets the bar of the
//   Korean session in progress.
// - Any other time is when a run fetched the price: a quote without a time of its own (the US quotes, or a
//   KIS answer without a date) is stamped with the time it was fetched. The run that writes the file fetches
//   it within FETCH_TIME_WINDOW_MS of lastUpdated, or later when it could not rank the Korean markets: lastUpdated
//   is the time of their lists, and such a run keeps the old one with the old picks. A fetch time more than that before lastUpdated belongs to a price
//   kept from an earlier update: lastGoodPriceFields carries the previous price with its own priceAsOf when
//   a run finds no price for a pick.
const FETCH_TIME_WINDOW_MS = 60 * 60 * 1000;
const UTC_BAR_STAMP = /T00:00:00(?:\.0+)?Z$/;
const US_OPEN_STAMP = /T1[34]:30:00(?:\.0+)?Z$/;

// The AI 선정 list, checked against airecommendations.js and stock-recs.yml. The file says how it was made:
// - basis "market-data": the model chooses from the leaders of data/market-trends.json and gets the newest
//   headlines. The reasons are not its text: the script writes them from the measured figures (reasonOf in
//   src/data/leaderReasons.js).
// - no basis (files up to December 2026): the model was asked through plain chat/completions, with no web
//   search, prices, news or scores, for "currently trendy" companies.
const aiMemoryIntro = (model) => `출처: aiselected.json. 갱신 때마다 AI 모델${model}에게 인터넷 검색이나 시세 없이 '요즘 화제인 종목'을 물어 받은 목록입니다. 이름과 이유는 모델의 학습 지식이라 지금 상황과 다를 수 있고(옛 회사명이 나오기도 함), 갱신마다 크게 바뀝니다. 사이트의 시세·뉴스·매력점수로 고른 것이 아닙니다.`;
const aiMarketIntro = (model, updatedAt) => `출처: aiselected.json, 갱신 ${stampText(updatedAt)}. 사이트가 잰 추세 상위 종목 가운데 AI 모델${model}이 고른 목록입니다(AI가 고른 종목이 10개보다 적으면 나머지는 추세 순서로 채움). 이유는 AI가 쓴 글이 아니라 사이트가 잰 수치입니다. 안전주·공격주 규칙으로 고른 것이 아니며, 단기 급등한 종목이 있을 수 있습니다.`;

// The keywords, checked against src/news/marketKeywords.cjs and src/keywordCloud.js: an AI model writes
// theme phrases from recent headlines (the newest run's first) and stores them without weights, so the
// cloud weighs each phrase by its place in the list: 30, 29, ... 1. Said only when keyword.json has those
// weights; a hand-made data/tags.json (stocks/stockKeywords.cjs) carries scores of its own instead.
const KEYWORD_TEXT = 'AI 모델이 최근 뉴스 제목을 보고 쓴 테마 문구이며, 순서는 모델이 정했습니다(새로 쓴 문구가 앞). 페이지의 글자 크기(가중치)는 이 순서로 매긴 값이라, 단어가 뉴스에 나온 횟수와는 관계가 없습니다.';
const KEYWORD_OTHER_TEXT = '페이지의 글자 크기는 파일에 적힌 가중치를 따릅니다.';

// Hand-written facts about where the figures of the picks, BTC history and FX rates come from. Each fact
// names the script that implements it (`source`). When that script is missing, its line shows MISSING.
// The first one follows src/data/naverStock.js, which fetchStockInfo.js reads.
const CAVEATS = [
  {
    label: '매력점수의 자료',
    source: 'fetchStockInfo.js',
    text: '일별 종가와 거래량, 시가총액, PER, PBR, 배당수익률, 목표주가, 외국인·기관 순매수와 국내 종목의 업종은 네이버 증권 자료입니다. 종가는 실행마다, 재무 수치는 하루에 한 번쯤 새로 받습니다. 재무 수치를 받지 못하면 길게는 14일 전에 받은 값을 쓰고, 그것도 없으면 비워 두며 만들지 않습니다. 네이버의 국내 종가에는 시간 외 거래가 들어 있어, 국내 수익률이 공식 종가로 구한 값과 조금 다를 수 있습니다.',
  },
  {
    label: 'BTC 시세',
    source: 'fetchFxRates.js',
    text: 'Yahoo BTC-USD 일봉을 원화로 환산한 값이 기본이고, 빠진 날은 Upbit 종가로 채웁니다. 최근 값이 2일 넘게 없으면 Coindesk, 그다음 네이버 시세를 씁니다. 어떤 출처에도 없는 날은 보간한 추정값입니다.',
  },
  {
    label: '환율',
    source: 'fetchFxRates.js',
    text: '네이버 금융 환전 고시 환율이 기본이고, 빈 값은 한국수출입은행(쓸 수 있을 때), Frankfurter, exchangerate.host 순서로 채웁니다.',
  },
];

// Values that follow the page (src/template.html): market order, list labels, the top 10 of each list,
// up to 30 keywords, the AI category labels and the entries of the FX file that are indexes.
const MARKET_ORDER = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];
const BUCKETS = [['safe', '안전주'], ['aggressive', '공격주']];
const LIST_LIMIT = 10;
const PAGE_KEYWORD_LIMIT = 30;
const AI_CATEGORY_LABELS = new Map([['korean_market', '국내 증시'], ['new_york_market', '미국 증시']]);
const FX_INDEX_CODES = new Set(['SP500', 'KOSPI', 'KOSDAQ', 'NASDAQ100']);
const HANGUL = /[가-힣]/;
// Limits of this file.
const NEWS_LIMIT = 8;
const KEYWORD_LIMIT = 10;
const INDEX_LIMIT = 10;
const SECTOR_LIMIT = 3; // sectors on each side of a 업종 흐름 line, as on the page
const FX_LIMIT = 20;
const TEXT_LIMIT = 200; // longest data text (a name, title or reason) kept on one line

// ---------------------------------------------------------------------------
// Reading sources
// ---------------------------------------------------------------------------

// Text of a repository file, or null when it is missing or unreadable.
function readSource(root, rel) {
  try {
    return readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return null;
  }
}

// Parsed JSON of a repository file, or undefined when it is missing, unreadable or not valid JSON.
function readJson(root, rel) {
  const text = readSource(root, rel);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const code = (text) => `\`${text}\``;
const stripTicks = (text) => text.replace(/`/g, '').trim();
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPositive = (value) => isNumber(value) && value > 0;

// Lines under "## heading", up to the next heading of any level.
function sectionBody(markdown, heading) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === `## ${heading}`);
  if (start === -1) return [];
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    body.push(line);
  }
  return body;
}

// Data rows of the first Markdown table under "## heading". The header and separator rows are skipped.
function tableRows(markdown, heading) {
  const rows = [];
  let inTable = false;
  for (const line of sectionBody(markdown, heading)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
    if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) continue;
    rows.push(cells);
  }
  return rows.slice(1); // the first row is the header
}

// The string value of a key in the page's translation table, for example staleValue: '...'.
function templateString(template, key) {
  const match = new RegExp(`\\b${key}:\\s*'([^']*)'`).exec(template);
  return match ? match[1] : null;
}

// The page's Korean names of the US sectors (SECTOR_NAMES in src/template.html), as a Map.
function sectorNames(root) {
  const template = readSource(root, path.join('src', 'template.html')) ?? '';
  const block = /\bSECTOR_NAMES = new Map\(\[([\s\S]*?)\]\);/.exec(template)?.[1] ?? '';
  return new Map([...block.matchAll(/\['([^']+)', '([^']+)'\]/g)].map(match => [match[1], match[2]]));
}

// UTC and Korean (UTC+9) clock times for a fixed daily cron such as "30 23 * * *".
function dailyTime(expr) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(expr);
  if (!match) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const minute = pad(Number(match[1]));
  const hour = Number(match[2]);
  return {
    utc: `${pad(hour)}:${minute}`,
    kst: `${pad((hour + 9) % 24)}:${minute}`,
    nextDay: hour + 9 >= 24,
  };
}

// UTC and Korean (UTC+9) clock times of an every-N-hours cron such as "0 */6 * * *", in order:
// { step: 6, utc: '00:00·06:00·12:00·18:00', kst: '03:00·09:00·15:00·21:00' }, or null for another shape.
function everyHoursTimes(expr) {
  const match = /^(\d{1,2}) \*\/(\d{1,2}) \* \* \*$/.exec(expr);
  if (!match) return null;
  const minute = Number(match[1]);
  const step = Number(match[2]);
  if (minute > 59 || step < 1 || step > 23) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const hours = Array.from({ length: Math.ceil(24 / step) }, (_, i) => i * step);
  const clock = (list) => list.map(hour => `${pad(hour)}:${pad(minute)}`).join('·');
  return { step, utc: clock(hours), kst: clock(hours.map(hour => (hour + 9) % 24).sort((a, b) => a - b)) };
}

// ---------------------------------------------------------------------------
// Formatting data values. Each helper takes a value from a data file and never invents one.
// ---------------------------------------------------------------------------

// Data text as one line: strings only, whitespace (newlines too) collapsed, at most TEXT_LIMIT characters.
function oneLine(value) {
  if (typeof value !== 'string') return '';
  const chars = [...value.replace(/\s+/g, ' ').trim()];
  return chars.length > TEXT_LIMIT ? `${chars.slice(0, TEXT_LIMIT - 1).join('')}…` : chars.join('');
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

// Feed titles sometimes arrive HTML-encoded ("S&amp;P"). The page decodes them, so this does too.
function decodeEntities(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const value = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : match;
    }
    const key = body.toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
  });
}

// Number with thousands separators and between minDigits and maxDigits decimals, e.g. 1,349.9.
function formatNumber(value, maxDigits, minDigits = maxDigits) {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
  }).format(value);
}

// Signed percent with `digits` decimals (two by default, as on the page): "+1.23%", "-0.06%", "0.00%".
// A rise always shows its "+"; a value that rounds to zero shows no sign.
function signedPercent(value, digits = 2) {
  const factor = 10 ** digits;
  // "|| 0" turns -0 into 0, so a tiny fall never shows as "-0.00%".
  const rounded = Math.round(value * factor) / factor || 0;
  return `${rounded > 0 ? '+' : ''}${formatNumber(rounded, digits)}%`;
}

// Milliseconds since the epoch of a date string, or null when it is not a valid date.
function timeOf(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

// Korean time of a date string as "2026-12-20 12:42", or null. Korea has no daylight saving time, so UTC+9 is exact.
function kstTime(value) {
  const at = timeOf(value);
  if (at === null) return null;
  const shifted = new Date(at + 9 * 60 * 60 * 1000); // invalid past the end of the Date range
  return Number.isNaN(shifted.getTime()) ? null : shifted.toISOString().slice(0, 16).replace('T', ' ');
}

const kstStamp = (value) => {
  const time = kstTime(value);
  return time ? `${time} KST` : null;
};
const stampText = (value) => kstStamp(value) ?? '시각 정보 없음';

// Host of an http(s) link without "www.", or ''.
function linkHost(link) {
  if (typeof link !== 'string') return '';
  try {
    const url = new URL(link.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Current data. Each part returns an array of Markdown lines, or null when its file is missing or invalid.
// ---------------------------------------------------------------------------

// Currency of a pick, as on the page: priceCurrency when it is a 3-letter code, otherwise KRW for a
// Korean ticker (.KS or .KQ) and USD for any other.
function pickCurrency(item) {
  const currency = typeof item.priceCurrency === 'string' ? item.priceCurrency.trim().toUpperCase() : '';
  if (/^[A-Z]{3}$/.test(currency)) return currency;
  return /\.K[QS]$/i.test(oneLine(item.ticker)) ? 'KRW' : 'USD';
}

function moneyText(value, currency) {
  const amount = formatNumber(value, currency === 'KRW' ? 0 : 2);
  if (currency === 'KRW') return `${amount}원`;
  if (currency === 'USD') return `${amount}달러`;
  return `${amount} ${currency}`;
}

// True when a time is Yahoo's stamp of a US daily bar: 09:30:00 in New York, the open of the session.
function isUsBarStamp(value, at) {
  if (!US_OPEN_STAMP.test(value)) return false;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at);
    const part = (type) => parts.find(entry => entry.type === type)?.value;
    return part('hour') === '09' && part('minute') === '30';
  } catch {
    return false;
  }
}

// The session date of a daily bar's stamp: its UTC date, "2026-12-18". It equals the Korean session date of
// a midnight-UTC stamp and the New York session date of a 09:30 New York stamp.
function barDay(at) {
  const iso = new Date(at).toISOString();
  return /^\d{4}-\d{2}-\d{2}/.exec(iso)?.[0] ?? null;
}

// The date note of a pick's price (see FETCH_TIME_WINDOW_MS for the two kinds of priceAsOf):
// - a daily bar: its session date, "(2026-12-18 기준)";
// - a fetch time within FETCH_TIME_WINDOW_MS of lastUpdated (either way): "(가격 받은 시각 2026-12-20 12:42 KST,
//   직전 거래일 가격일 수 있음)", because a quote fetched while the market is closed is the last session's price;
// - a fetch time more than that before lastUpdated: "(가격 받은 시각 2026-12-20 06:42 KST, 이전 갱신 때 받은 가격)";
// - a fetch time without a valid lastUpdated, or more than FETCH_TIME_WINDOW_MS after it (new prices for old
//   picks): "(가격 받은 시각 2026-12-20 12:42 KST)" alone.
// Without a valid time there is no note.
function priceDateNote(priceAsOf, updatedAt) {
  const at = timeOf(priceAsOf);
  if (at === null) return '';
  const value = priceAsOf.trim();
  if (UTC_BAR_STAMP.test(value) || isUsBarStamp(value, at)) {
    const day = barDay(at);
    return day ? ` (${day} 기준)` : '';
  }
  const stamp = kstStamp(priceAsOf);
  if (!stamp) return '';
  const updated = timeOf(updatedAt);
  if (updated !== null && Math.abs(at - updated) <= FETCH_TIME_WINDOW_MS) {
    return ` (가격 받은 시각 ${stamp}, 직전 거래일 가격일 수 있음)`;
  }
  if (updated !== null && at < updated) return ` (가격 받은 시각 ${stamp}, 이전 갱신 때 받은 가격)`;
  return ` (가격 받은 시각 ${stamp})`;
}

// A market cap in 조 or 억: "26.7조원", "8,540억원", "2.95조달러", "2,257억달러". '' for any other currency.
function marketCapText(value, currency) {
  const unit = { KRW: '원', USD: '달러' }[currency];
  if (!unit) return '';
  if (value < 1e12) return `${formatNumber(value / 1e8, 0)}억${unit}`;
  return `${formatNumber(value / 1e12, currency === 'KRW' ? 1 : 2, 0)}조${unit}`;
}

// Keys of an item's factors (the four parts of 매력점수) and flags, with their names on the page.
const FACTOR_NAMES = [['trend', '추세'], ['value', '가치'], ['stability', '안정성'], ['attention', '관심도']];
const FLAG_NAMES = [['hot', '단기 급등'], ['new', '거래 자료 1년 미만']];

// " (추세 73, 가치 57, 안정성 78, 관심도 44)" with the known parts only, or '' when none is known.
function factorsText(factors) {
  if (!isPlainObject(factors)) return '';
  const known = FACTOR_NAMES
    .filter(([key]) => isNumber(factors[key]) && factors[key] >= 0 && factors[key] <= 100)
    .map(([key, name]) => `${name} ${Math.round(factors[key])}`);
  return known.length ? ` (${known.join(', ')})` : '';
}

// The note that says when the prices of a list are from: the one that most of its priced picks have, when at
// least two share it, or ''. It is given once in the list's heading.
function sharedPriceNote(items, updatedAt) {
  const counts = new Map();
  for (const item of items) {
    const note = isPositive(item.currentPrice) ? priceDateNote(item.priceAsOf, updatedAt) : '';
    if (note) counts.set(note, (counts.get(note) ?? 0) + 1);
  }
  const [note, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
  return count >= 2 ? note : '';
}

// One pick, in the form that PICK_FORMAT describes. The 1-year change is computed only when both prices are
// there, with one decimal and its sign: "1년 전 106,300원 (1년 +67.5%)". A price that is not a positive number
// counts as missing. `sharedNote` is the price note of the list's heading: a pick with another note carries it
// next to its price, and one whose price has no time says so. The figures after the 20-day return are given
// only when they are known.
function pickLine(item, { updatedAt, sharedNote = '', sectors = new Map() }) {
  const ticker = oneLine(item.ticker);
  const currency = pickCurrency(item);
  const sector = oneLine(item.sector);
  const figures = isPlainObject(item.figures) ? item.figures : {};
  let price = `최근가격 ${NO_DATA}`;
  if (isPositive(item.currentPrice)) {
    const note = priceDateNote(item.priceAsOf, updatedAt);
    price = `최근가격 ${moneyText(item.currentPrice, currency)}`;
    if (note !== sharedNote) price += note || ' (가격 시각 정보 없음)';
  }
  const yearChange = isPositive(item.currentPrice) && isPositive(item.price1yAgo)
    ? ` (1년 ${signedPercent((item.currentPrice / item.price1yAgo - 1) * 100, 1)})`
    : '';
  const pastPrice = isPositive(item.price1yAgo)
    ? `1년 전 ${moneyText(item.price1yAgo, currency)}${yearChange}`
    : `1년 전 가격 ${NO_DATA}`;
  // One decimal, as in the small line under a pick on the page.
  const change = (label, value) => `${label} ${isNumber(value) ? signedPercent(value, 1) : NO_DATA}`;
  const returns = [change('5일', item.ret5), change('20일', item.ret20)];
  if (isNumber(figures.ret60)) returns.push(`60일 ${signedPercent(figures.ret60, 1)}`);
  if (isNumber(figures.fromHigh)) returns.push(`52주 최고가 대비 ${signedPercent(figures.fromHigh, 1)}`);
  // A PER or PBR of 0 or less is not a usable multiple, so it counts as unknown, as on the page. A company with a
  // loss has no PER, and that is known.
  const measures = [];
  if (isPositive(figures.vol60)) measures.push(`변동성 ${formatNumber(figures.vol60, 1)}%`);
  const cap = isPositive(figures.marketCap) ? marketCapText(figures.marketCap, currency) : '';
  if (cap) measures.push(`시총 ${cap}`);
  if (figures.loss === true) measures.push('적자');
  else if (isPositive(figures.per)) measures.push(`PER ${formatNumber(figures.per, 2, 0)}`);
  if (isPositive(figures.pbr)) measures.push(`PBR ${formatNumber(figures.pbr, 2, 0)}`);
  if (isNumber(figures.dividendYield) && figures.dividendYield >= 0) measures.push(`배당 ${formatNumber(figures.dividendYield, 2, 0)}%`);
  const flags = Array.isArray(item.flags) ? item.flags : [];
  const labels = FLAG_NAMES.filter(([flag]) => flags.includes(flag)).map(([, name]) => name);
  return [
    `- ${oneLine(item.name)} (${ticker || '티커 없음'})`,
    sectors.get(sector) ?? (sector || '섹터 정보 없음'),
    `${isNumber(item.score) ? `매력점수 ${item.score}` : '점수 없음'}${factorsText(item.factors)}`,
    price,
    pastPrice,
    returns.join(', '),
    measures.join(', '),
    labels.join(', '),
  ].filter(Boolean).join(' | ');
}

// The picks the page shows for one list: named items, highest 매력점수 first (unknown last, file order kept
// for ties), at most LIST_LIMIT.
function shownPicks(items) {
  const named = (Array.isArray(items) ? items : []).filter(item => isPlainObject(item) && oneLine(item.name));
  const score = (item) => (isNumber(item.score) ? item.score : Number.NEGATIVE_INFINITY);
  const sorted = [...named].sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa === sb) return 0;
    return sa > sb ? -1 : 1;
  });
  return { total: named.length, shown: sorted.slice(0, LIST_LIMIT) };
}

const isDay = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

// The session date of the returns of a market's picks, or '' when it is not known. recommendations.json does
// not give it, but data/market-trends.json does: the same run measures both and stamps them with one time.
function returnsDay(trends, market, updatedAt) {
  if (!isPlainObject(trends) || !isPlainObject(trends.markets) || typeof updatedAt !== 'string' || trends.lastUpdated !== updatedAt) return '';
  const entry = trends.markets[market];
  return isPlainObject(entry) && entry.stale !== true && isDay(entry.session) ? entry.session : '';
}

function recommendationLines(root) {
  const data = readJson(root, 'recommendations.json');
  if (!isPlainObject(data)) return null;
  const isMarket = (key) => key !== 'lastUpdated' && isPlainObject(data[key]);
  const extraMarkets = Object.keys(data).filter(key => isMarket(key) && !MARKET_ORDER.includes(key));
  const present = [...MARKET_ORDER.filter(isMarket), ...extraMarkets];
  if (!present.some(market => BUCKETS.some(([bucket]) => Array.isArray(data[market][bucket])))) return null;
  const sectors = sectorNames(root);
  const trends = readJson(root, path.join('data', 'market-trends.json'));
  const lists = present.flatMap(market => BUCKETS.map(([bucket, label]) => {
    const { total, shown } = shownPicks(data[market][bucket]);
    // Whether the rules in LIST_TERMS chose the list: a market that could not be ranked has no scores.
    const byRules = data.scoreVersion === SCORE_VERSION && shown.some(item => isNumber(item.score));
    return { market, label, total, shown, byRules };
  }));
  const others = lists.filter(({ shown, byRules }) => shown.length && !byRules);
  const allOthers = others.length > 0 && !lists.some(({ byRules }) => byRules);
  const lines = [];
  for (const market of [...MARKET_ORDER, ...extraMarkets]) {
    // The page shows nothing for a market the file does not have. The bot is told so.
    if (!isMarket(market)) {
      lines.push(`#### ${market}`, `- 이번 데이터에 ${market} 추천 목록이 없습니다.`);
      continue;
    }
    const day = returnsDay(trends, market, data.lastUpdated);
    for (const list of lists.filter(entry => entry.market === market)) {
      const { label, total, shown } = list;
      const sharedNote = sharedPriceNote(shown, data.lastUpdated);
      // The date of the returns is given when it is not the date of the prices.
      const returnsNote = day && shown.length && sharedNote !== ` (${day} 기준)` ? ` | 수익률 (${day} 기준)` : '';
      lines.push(`#### ${oneLine(market)} ${label}${sharedNote ? ` | 최근가격${sharedNote}` : ''}${returnsNote}`);
      if (!shown.length) lines.push('- 추천 종목이 없습니다');
      if (others.includes(list) && !allOthers) lines.push(`이 목록은 ${NOT_BY_RULES}`);
      lines.push(...shown.map(item => pickLine(item, { updatedAt: data.lastUpdated, sharedNote, sectors })));
      if (total > shown.length) lines.push(`- (전체 ${total}개 중 상위 ${shown.length}개)`);
    }
  }
  // The number of picks is said only when every list of the file has the same number.
  const sizes = lists.map(({ total }) => total);
  const sameSize = sizes[0] > 0 && sizes.every(size => size === sizes[0]);
  const size = sameSize
    ? `페이지는 목록마다 최대 ${LIST_LIMIT}개를 보여 주며, 이번 데이터는 목록마다 ${sizes[0]}개입니다.`
    : `페이지는 목록마다 최대 ${LIST_LIMIT}개를 보여 줍니다.`;
  const rules = allOthers ? `이번 목록은 모두 ${NOT_BY_RULES}` : `종목은 ${others.length ? '따로 적은 목록을 빼고 ' : ''}${PICK_RULES}`;
  return [
    `출처: recommendations.json, 갱신 ${stampText(data.lastUpdated)}.`,
    PICK_FORMAT,
    `${size} ${rules} ${PICK_ORDER}`,
    ...lines,
  ];
}

// ", 20일 +11.2%, 60일 -24.2%, 52주 최고가 9,114.55(2026-06-22) 대비 -42.7%" with the known figures only, or ''.
function indexTrend(item) {
  const parts = [['20일', item.ret20], ['60일', item.ret60]]
    .filter(([, value]) => isNumber(value))
    .map(([label, value]) => `${label} ${signedPercent(value, 1)}`);
  if (isNumber(item.fromHigh)) {
    const day = isDay(item.high52Date) ? `(${item.high52Date})` : '';
    const high = isPositive(item.high52) ? ` ${formatNumber(item.high52, 2)}${day}` : '';
    parts.push(`52주 최고가${high} 대비 ${signedPercent(item.fromHigh, 1)}`);
  }
  return parts.map(part => `, ${part}`).join('');
}

function indexLines(root) {
  const data = readJson(root, path.join('data', 'market-indexes.json'));
  // A file of sample values (fetchMarketIndexes.js --offline) is not market data.
  if (!isPlainObject(data) || !Array.isArray(data.items) || data.sample === true) return null;
  const items = data.items.filter(isPlainObject).slice(0, INDEX_LIMIT);
  const basis = data.prevCloseBasis === 'previous-session' ? ' 전일 대비는 전 거래일 종가와 비교한 등락률입니다.' : '';
  const trend = items.some(item => indexTrend(item)) ? ' 20일·60일 등락률과 52주 최고가는 일별 종가로 계산한 값입니다.' : '';
  const lines = [`출처: data/market-indexes.json, 갱신 ${stampText(data.lastUpdated)}.${basis}${trend}`];
  if (!items.length) lines.push('- 지수 데이터가 없습니다.');
  for (const item of items) {
    const label = oneLine(item.label) || oneLine(item.key) || '이름 없음';
    const real = item.source !== 'sample';
    const unit = oneLine(item.unit);
    let value = NO_DATA;
    if (real && isNumber(item.price)) {
      value = `${formatNumber(item.price, 2)}${unit ? ` ${unit}` : ''}`;
      if (item.stale === true) value += ' (이전 값: 이번 갱신에서 새 값을 얻지 못해 마지막으로 얻은 값)';
    }
    const change = real && isNumber(item.changePct) ? `전일 대비 ${signedPercent(item.changePct)}` : '변동 정보 없음';
    const asOf = real && value !== NO_DATA ? kstStamp(item.asOf) : null;
    lines.push(`- ${label}: ${value}, ${change}${asOf ? ` (시세 시각 ${asOf})` : ''}${real ? indexTrend(item) : ''}`);
  }
  return lines;
}

// 업종 흐름: for each market of the page, its session date, how many members rose over 20 days, and the
// sectors with the highest and the lowest median 20-day change, SECTOR_LIMIT on each side and none twice.
// A market that the last update could not measure (stale) says that its figures are earlier ones.
function sectorLines(root) {
  const data = readJson(root, path.join('data', 'market-trends.json'));
  if (!isPlainObject(data) || !isPlainObject(data.markets)) return null;
  const names = sectorNames(root);
  const lines = [];
  for (const market of MARKET_ORDER) {
    const entry = data.markets[market];
    const sectors = (isPlainObject(entry) && Array.isArray(entry.sectors) ? entry.sectors : [])
      .filter(sector => isPlainObject(sector) && oneLine(sector.name) && isNumber(sector.ret20))
      .sort((a, b) => b.ret20 - a.ret20);
    if (!sectors.length) continue;
    const top = sectors.slice(0, SECTOR_LIMIT);
    const bottom = sectors.slice(top.length).slice(-SECTOR_LIMIT).reverse();
    const list = (items) => items.map(({ name, ret20 }) => `${names.get(oneLine(name)) ?? oneLine(name)} ${signedPercent(ret20, 1)}`).join(', ');
    const day = isDay(entry.session) ? `${entry.session} 기준` : '기준일 정보 없음';
    const stale = entry.stale === true ? ', 이전 값: 이번 갱신에서 새로 계산하지 못함' : '';
    const breadth = isNumber(entry.up20) && isNumber(entry.measured) ? `, 종목 ${entry.measured}개 중 ${entry.up20}개가 20일 전보다 오름` : '';
    const middle = isNumber(entry.medianRet20) ? `, 전체 중간값 ${signedPercent(entry.medianRet20, 1)}` : '';
    lines.push(`- ${market} (${day}${stale})${breadth}${middle} | 상위 ${list(top)}${bottom.length ? ` | 하위 ${list(bottom)}` : ''}`);
  }
  if (!lines.length) return null;
  return [
    `출처: data/market-trends.json, 갱신 ${stampText(data.lastUpdated)}. 업종별 지수 종목의 20거래일 등락률 중간값(3종목 이상인 업종만)이며, 시장마다 높은 업종과 낮은 업종을 ${SECTOR_LIMIT}개씩 적었습니다.`,
    ...lines,
  ];
}

function fxLines(root) {
  const data = readJson(root, path.join('stocks', 'fx_rates', 'fx_rates.json'));
  if (!isPlainObject(data) || !Array.isArray(data.items)) return null;
  const codeOf = (item) => oneLine(item.from).toUpperCase();
  const all = data.items.filter(isPlainObject);
  // The file has its own values of some indexes, which can be of another session than 주요 지수. They are left out,
  // so that the bot never has two values for one index. The page's ticker shows the ones of 주요 지수 too.
  const items = all.filter(item => !FX_INDEX_CODES.has(codeOf(item))).slice(0, FX_LIMIT);
  const lines = [`출처: stocks/fx_rates/fx_rates.json, 갱신 ${stampText(data.lastUpdated)}. 페이지 아래쪽 환율 띠에 나오는 값입니다.`
    + (all.some(item => FX_INDEX_CODES.has(codeOf(item))) ? ' 띠에 함께 나오는 지수는 위 주요 지수의 값입니다.' : '')];
  if (!items.length) lines.push('- 환율 데이터가 없습니다.');
  for (const item of items) {
    const label = oneLine(item.label) || codeOf(item) || '이름 없음';
    lines.push(`- ${label} = ${isNumber(item.krw) ? `${formatNumber(item.krw, 2, 0)}원` : NO_DATA}`);
  }
  return lines;
}

// The model that writes aiselected.json, only when that is certain: the default model of
// airecommendations.js, while stock-recs.yml (the only workflow that runs it) runs it and sets neither
// GPT_MODEL nor GPT_API_ENDPOINT. Otherwise null, and the AI list is said to come from "an AI model".
function aiListModel(root) {
  const workflow = readSource(root, path.join('.github', 'workflows', 'stock-recs.yml'));
  if (workflow === null || !/\bnode airecommendations\.js\b/.test(workflow) || /GPT_MODEL|GPT_API_ENDPOINT/.test(workflow)) {
    return null;
  }
  const script = readSource(root, 'airecommendations.js');
  return (script && /\bprocess\.env\.GPT_MODEL\s*\|\|\s*'([\w.:-]+)'/.exec(script)?.[1]) || null;
}

function aiSelectedLines(root) {
  const data = readJson(root, 'aiselected.json');
  const groups = isPlainObject(data) ? Object.entries(data).filter(([, items]) => Array.isArray(items)) : [];
  if (!groups.length) return null;
  const model = aiListModel(root);
  const named = model ? `(${model})` : '';
  const lines = [data.basis === 'market-data' ? aiMarketIntro(named, data.lastUpdated) : aiMemoryIntro(named)];
  for (const [category, items] of groups) {
    lines.push(`#### ${AI_CATEGORY_LABELS.get(category) ?? oneLine(category)}`);
    const shown = items.filter(item => isPlainObject(item) && oneLine(item.company_name)).slice(0, LIST_LIMIT);
    if (!shown.length) lines.push('- 추천 종목이 없습니다');
    shown.forEach((item, index) => {
      const rankValue = Number(item.rank);
      const rank = Number.isInteger(rankValue) && rankValue > 0 ? rankValue : index + 1;
      const ticker = typeof item.ticker === 'number' ? String(item.ticker) : oneLine(item.ticker);
      const codes = [ticker, oneLine(item.exchange)].filter(Boolean).join(', ');
      const reason = oneLine(item.reason_trendy) || '이유 없음';
      lines.push(`${rank}. ${oneLine(item.company_name)}${codes ? ` (${codes})` : ''}: ${reason}`);
    });
  }
  return lines;
}

// Only data/market-news.json is read. The page's fallback, data/sample_market_news.json, holds sample
// headlines, which must never be presented as news.
function newsLines(root) {
  const data = readJson(root, path.join('data', 'market-news.json'));
  let source = null;
  if (Array.isArray(data)) source = data;
  else if (isPlainObject(data) && Array.isArray(data.items)) source = data.items;
  if (!source) return null;
  const items = source
    .map(entry => {
      if (typeof entry === 'string') return { title: oneLine(decodeEntities(entry)), link: '' };
      if (isPlainObject(entry) && typeof entry.title === 'string') {
        return { title: oneLine(decodeEntities(entry.title)), link: entry.link };
      }
      return null;
    })
    .filter(item => item && item.title);
  const shown = items.slice(0, NEWS_LIMIT);
  const stamp = stampText(isPlainObject(data) ? data.lastUpdated : null);
  const count = items.length > shown.length ? `전체 ${items.length}개 중 앞의 ${shown.length}개` : `${shown.length}개`;
  const lines = [`출처: data/market-news.json, 수집 ${stamp}. 페이지에 나오는 순서대로 ${count}입니다. 기사별 발행 시각은 파일에 없고, 괄호 안은 기사 링크의 도메인입니다. 제목은 외부 기사 제목을 그대로 옮긴 것입니다.`];
  if (!shown.length) lines.push('- 표시할 뉴스가 없습니다.');
  shown.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.title} (${linkHost(item.link) || '출처 정보 없음'})`);
  });
  return lines;
}

// The page shows up to 30 Korean keywords, sized by weight. The top ones are those with the largest weight.
// KEYWORD_TEXT says what the keywords are only when every weight is the one src/keywordCloud.js gives by
// place in the list (30, 29, ... 1), as it does for the keywords the publish workflow writes.
function keywordLines(root) {
  const data = readJson(root, 'keyword.json');
  if (!isPlainObject(data) || !Array.isArray(data.keywords)) return null;
  const entries = data.keywords
    .filter(entry => isPlainObject(entry) && HANGUL.test(oneLine(entry.term_ko)))
    .slice(0, PAGE_KEYWORD_LIMIT)
    .map((entry, index) => {
      const weight = Number(entry.weight);
      return { term: oneLine(entry.term_ko), weight: Number.isFinite(weight) && weight > 0 ? weight : 1, index };
    });
  const top = [...entries].sort((a, b) => b.weight - a.weight || a.index - b.index).slice(0, KEYWORD_LIMIT);
  const byPlace = data.keywords.length > 0 && data.keywords
    .slice(0, PAGE_KEYWORD_LIMIT)
    .every((entry, index) => isPlainObject(entry) && entry.weight === Math.max(1, PAGE_KEYWORD_LIMIT - index));
  return [
    `출처: keyword.json, 생성 ${stampText(data.generatedAt)}. ${byPlace ? KEYWORD_TEXT : KEYWORD_OTHER_TEXT} 아래는 페이지 "오늘의 키워드"에서 글자가 큰 순서로 ${top.length}개입니다.`,
    top.length ? `- ${top.map(entry => entry.term).join(', ')}` : '- 표시할 키워드가 없습니다.',
  ];
}

const DATA_PARTS = [
  { title: '포트폴리오 추천', budget: 12600, lines: recommendationLines },
  { title: '주요 지수', budget: 1300, lines: indexLines },
  { title: '업종 흐름', budget: 1300, lines: sectorLines },
  { title: '환율', budget: 1500, lines: fxLines },
  { title: 'AI 선정 트렌드 추천', budget: 2600, lines: aiSelectedLines },
  { title: '최신 마켓 뉴스', budget: 2200, lines: newsLines },
  { title: '오늘의 키워드', budget: 800, lines: keywordLines },
];

// ---------------------------------------------------------------------------
// Reference sections. Each returns an array of Markdown lines, or null when its source is missing.
// ---------------------------------------------------------------------------

// The pages of the site by path and Korean title, and the order of the sections on stocks.html. README's
// notes on the pages are left out: they are for developers.
function siteLines(root) {
  const readme = readSource(root, 'README.md');
  if (readme === null) return null;
  const rows = tableRows(readme, 'Page map');
  const lines = rows.length ? rows.map(([page = '', title = '']) => `- ${code(stripTicks(page))} (${title})`) : [...FALLBACK_PAGES];
  const order = sectionBody(readme, 'What the page shows')
    .filter(line => /^\s*-\s/.test(line))
    .map(line => /\*\*([^*]+)\*\*/.exec(line)?.[1].trim())
    .filter(Boolean);
  if (order.length) lines.push(`- stocks.html 화면 순서: ${order.join(' → ')}`);
  return lines;
}

function scheduleLines(root) {
  const workflow = readSource(root, path.join('.github', 'workflows', 'stock-recs.yml'));
  if (workflow === null) return null;
  const crons = [...workflow.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map(match => match[1].trim());
  if (!crons.length) return null;
  const lines = crons.map((expr) => {
    const every = everyHoursTimes(expr);
    if (every) return `- ${every.step}시간마다 실행은 UTC ${every.utc}, 한국 시간 ${every.kst}입니다.`;
    const daily = dailyTime(expr);
    if (daily) return `- 일일 실행은 UTC ${daily.utc}, 한국 시간 ${daily.nextDay ? '다음 날 ' : ''}${daily.kst}입니다.`;
    return `- 실행 일정 ${code(expr)} (UTC)`;
  });
  // Checked against stock-recs.yml: each run runs every generator of the page's data, then src/build.js.
  lines.push(`- 실행마다 "${DATA_TITLE}"의 모든 항목을 다시 만듭니다. 실행이 예약 시각보다 늦어지거나 일부 값을 새로 받지 못할 수 있으니, 실제 시각은 항목마다 적힌 출처 줄을 따릅니다.`);
  return lines;
}

function termLines(root) {
  // The formula and the list rules describe what fetchStockInfo.js writes; without it they show MISSING.
  // The page's stale marker is quoted from the template.
  const scored = readSource(root, 'fetchStockInfo.js') !== null;
  const staleValue = templateString(readSource(root, path.join('src', 'template.html')) ?? '', 'staleValue') ?? '(이전 값)';
  return [
    ...[...SCORE_TERMS, ...LIST_TERMS].map(([term, text]) => `- ${term}: ${scored ? text : MISSING}`),
    `- 최근가격: 가장 최근에 가져온 가격입니다. 페이지에서 지수 값 뒤에 붙는 '${staleValue}'은 이번 갱신에서 새 값을 얻지 못해 마지막으로 얻은 값이라는 뜻입니다.`,
  ];
}

function caveatLines(root) {
  return CAVEATS.map(({ label, source, text }) => (
    readSource(root, source) === null ? `- ${label}: ${MISSING}` : `- ${label}: ${text}`
  ));
}

// 용어 comes first: the bot takes the formula and the list rules from it, so it must never be cut for length.
// What visitors ask about least comes last.
const SECTIONS = [
  { title: '용어', budget: BUDGET.terms, lines: termLines },
  { title: '갱신 주기', budget: BUDGET.schedule, lines: scheduleLines },
  { title: '데이터 출처 주의', budget: BUDGET.caveats, lines: caveatLines },
  { title: '사이트 구성', budget: BUDGET.site, lines: siteLines },
];

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

// After a cut, a heading or blank line left at the end has nothing under it, so it goes too.
function dropOpenEnd(kept) {
  while (kept.length && (kept.at(-1) === '' || /^#{1,6} /.test(kept.at(-1)))) kept.pop();
  return kept;
}

// Keeps lines in order while they fit the budget. If the part is cut, CUT_NOTE is
// added at the end, so the reader can see that lines were left out.
function fitLines(lines, budget) {
  const size = (line) => line.length + 1; // +1 for the newline
  if (lines.reduce((sum, line) => sum + size(line), 0) <= budget) return lines.join('\n');
  const room = budget - size(CUT_NOTE);
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + size(line) > room) break;
    kept.push(line);
    used += size(line);
  }
  return [...dropOpenEnd(kept), CUT_NOTE].join('\n');
}

// The body of a section or part: its lines fitted to the budget, or MISSING when its source is
// missing or invalid. A builder that throws counts as a missing source.
function bodyOf(part, root) {
  let lines = null;
  try {
    lines = part.lines(root);
  } catch {
    lines = null;
  }
  return Array.isArray(lines) && lines.length ? fitLines(lines, part.budget) : MISSING;
}

function currentDataBlock(root) {
  const parts = DATA_PARTS.map(part => `### ${part.title}\n${bodyOf(part, root)}`);
  return [`## ${DATA_TITLE}\n${DATA_INTRO}`, ...parts].join('\n\n');
}

// A pick's line without the spaces after the commas of its figures. Its name and its sector stay as they are.
function tightPickLine(line) {
  const parts = line.split('|');
  return [...parts.slice(0, 2), ...parts.slice(2).map(part => part.replaceAll(', ', ','))].join('|');
}

// Makes the text fit MAX_CHARS. Spaces that carry nothing go first: those around the "|" marks (more than 500
// characters with 40 picks), then those between the figures of a pick (about 400). If that is not enough, whole
// lines are kept from the start while they fit, and TOTAL_CUT_NOTE follows after a blank line.
function fitTotal(text) {
  if (text.length <= MAX_CHARS) return text;
  let tight = text.replaceAll(' | ', '|');
  if (tight.length <= MAX_CHARS) return tight;
  tight = tight.replace(/^- .*\|(?:매력점수|점수 없음).*$/gm, tightPickLine);
  if (tight.length <= MAX_CHARS) return tight;
  const room = MAX_CHARS - TOTAL_CUT_NOTE.length - 2; // the note and the newlines around it
  const kept = [];
  let used = 0;
  for (const line of tight.split('\n')) {
    if (used + line.length + 1 > room) break;
    kept.push(line);
    used += line.length + 1;
  }
  return `${dropOpenEnd(kept).join('\n')}\n\n${TOTAL_CUT_NOTE}\n`;
}

/**
 * Markdown for data/chat-context.md, at most MAX_CHARS characters. Never throws.
 * The current data comes first, then the reference sections. A part over its budget is cut to its first
 * lines, and the text says so with CUT_NOTE. A missing or invalid source shows "(자료 없음)".
 * @param {string} [root] repository root (defaults to this checkout)
 * @returns {string}
 */
export function buildChatContext(root = ROOT) {
  try {
    const blocks = [HEADER, currentDataBlock(root)];
    for (const section of SECTIONS) blocks.push(`## ${section.title}\n${bodyOf(section, root)}`);
    return fitTotal(`${blocks.join('\n\n')}\n`);
  } catch {
    const titles = [DATA_TITLE, ...SECTIONS.map(section => section.title)];
    return `${HEADER}\n\n${titles.map(title => `## ${title}\n${MISSING}`).join('\n\n')}\n`;
  }
}

/**
 * Writes data/chat-context.md under `root`, atomically (temporary file, then rename).
 * The file is UTF-8, so its size in bytes is larger than the returned length.
 * @param {string} [root] repository root (defaults to this checkout)
 * @returns {Promise<number>} the number of characters written
 */
export async function writeChatContext(root = ROOT) {
  const text = buildChatContext(root);
  const file = path.join(root, CHAT_CONTEXT_FILE);
  const tmp = `${file}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return text.length;
}
