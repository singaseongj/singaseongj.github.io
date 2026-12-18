// src/chatContext.js
// Builds data/chat-context.md, the Korean context file that the stock page's
// chat assistant sends with each question. Most sections are read from files in
// the repository (README.md, AGENTS.md, the stock-recs workflow, src/template.html,
// fetchMarketIndexes.js), so the file follows them. The wording of the 데이터 출처 주의
// lines and of the 매력점수 and 현재가 descriptions is written by hand, and it was
// checked against the scripts named in CAVEATS. Update it when those scripts change.
//
// - buildChatContext(root) returns the Markdown as a string. It only reads files
//   and never throws. The result is at most MAX_CHARS characters.
// - writeChatContext(root) writes data/chat-context.md atomically (temporary file,
//   then rename) and returns the number of characters it wrote.
//
// A missing source file shows "(자료 없음)" under its heading. A section that is
// over its budget keeps its first lines and ends with CUT_NOTE, so the cut is visible.
//
// Importing this module has no side effects. Nothing is read or written until a
// function is called.
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const CHAT_CONTEXT_FILE = path.join('data', 'chat-context.md');
export const MAX_CHARS = 8000;

const MISSING = '(자료 없음)';
const CUT_NOTE = '- (분량 제한으로 일부 생략)';
const TOTAL_CUT_NOTE = '(분량 제한으로 뒷부분 생략)';
const HEADER = [
  '# 사이트 참고 자료',
  '',
  '저장소 파일에서 자동으로 만든 요약입니다. `node src/build.js`가 다시 만들며 직접 고치지 않습니다.',
].join('\n');

// Character budget per section. The budgets add up to 7000, so with the header and the
// headings the file stays under MAX_CHARS. The check at the end of buildChatContext is
// only a last resort.
const BUDGET = { site: 1400, files: 3000, schedule: 400, terms: 1400, caveats: 800 };

// Used when README.md exists but its page map table cannot be read.
const FALLBACK_PAGES = [
  '- `stocks.html` (메인 리포트)',
  '- `stocks/index.html` (요약 대시보드)',
  '- `stocks/rationale.html` (매력점수 계산식)',
  '- `stocks/fx_rates/index.html` (환율)',
  '- `stocks/keywords.html` (키워드 추이)',
];

// Hand-written facts about where market caps, BTC history and FX rates come from. Each fact
// names the script that implements it (`source`). When that script is missing, its line shows MISSING.
const CAVEATS = [
  {
    label: '시가총액',
    source: 'fetchStockInfo.js',
    text: 'S&P 500·NASDAQ 100 종목은 Yahoo 시세를 먼저 쓰고, 없으면 Finnhub 기업 프로필(profile2)을 씁니다. 어떤 출처에도 없으면 비워 두며 값을 만들지 않습니다.',
  },
  {
    label: 'BTC 시세',
    source: 'fetchFxRates.js',
    text: 'Yahoo BTC-USD 일봉을 원화로 환산한 값이 기본이고, 빠진 날은 Upbit KRW-BTC 일봉 종가로 채웁니다. 최근 값이 2일 넘게 없으면 Coindesk, 그래도 오래되었으면 Naver 시세로 보충합니다. 어떤 출처에도 없는 날은 보간한 추정값입니다.',
  },
  {
    label: '환율',
    source: 'fetchFxRates.js',
    text: '네이버 금융 환전 고시 환율이 기본입니다. 빈 값은 Korea Eximbank(USE_EXIM_FX_BACKUP=1이고 인증키가 있을 때), Frankfurter, exchangerate.host 순서로 채웁니다.',
  },
];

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

const code = (text) => `\`${text}\``;
const stripTicks = (text) => text.replace(/`/g, '').trim();
const withoutParens = (text) => text.replace(/\([^()]*\)/g, ' ');
const codeSpans = (text) => [...text.matchAll(/`([^`]+)`/g)].map(match => match[1].trim()).filter(Boolean);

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

// The string value of a key in the page's translation table, for example pickNote: '...'.
function templateString(template, key) {
  const match = new RegExp(`\\b${key}:\\s*'([^']*)'`).exec(template);
  return match ? match[1] : null;
}

// Splits the page's pickNote into the 안전주 and 공격주 descriptions. Returns null if the text has another shape.
function splitPickNote(note) {
  const at = note.indexOf('공격주는');
  if (at <= 0) return null;
  const safe = note.slice(0, at).replace(/^안전주는\s*/, '').replace(/[,\s]+$/, '');
  const aggressive = note.slice(at).replace(/^공격주는\s*/, '').replace(/입니다\.?\s*$/, '').trim();
  return safe && aggressive ? { safe, aggressive } : null;
}

// The four index keys, read from the INDEXES list in fetchMarketIndexes.js.
function indexKeys(root) {
  const source = readSource(root, 'fetchMarketIndexes.js');
  if (source === null) return null;
  const keys = [...source.matchAll(/\{\s*key:\s*'([^']+)'\s*,\s*symbol:/g)].map(match => match[1]);
  return keys.length ? keys : null;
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

// "6시간마다 00분" for "0 */6 * * *", "매일 23:30" for a fixed daily cron. Other shapes are shown as written.
function describeCron(expr) {
  const every = /^(\d{1,2}) \*\/(\d{1,2}) \* \* \*$/.exec(expr);
  if (every) return `${every[2]}시간마다 ${every[1].padStart(2, '0')}분`;
  const daily = dailyTime(expr);
  return daily ? `매일 ${daily.utc}` : '';
}

// ---------------------------------------------------------------------------
// Sections. Each returns an array of Markdown lines, or null when its source is missing.
// ---------------------------------------------------------------------------

function siteLines(root) {
  const readme = readSource(root, 'README.md');
  if (readme === null) return null;
  const rows = tableRows(readme, 'Page map');
  const lines = rows.length
    ? rows.map(([page = '', title = '', note = '']) => `- ${code(stripTicks(page))} (${title})${note ? `: ${note}` : ''}`)
    : [...FALLBACK_PAGES];
  const order = sectionBody(readme, 'What the page shows')
    .filter(line => /^\s*-\s/.test(line))
    .map(line => /\*\*([^*]+)\*\*/.exec(line)?.[1].trim())
    .filter(Boolean);
  if (order.length) lines.push(`- stocks.html 화면 순서: ${order.join(' → ')}`);
  const home = readme.split(/\r?\n/).find(line => line.startsWith('The root `index.html`'));
  if (home) lines.push(`- ${home.trim()}`);
  return lines;
}

function fileLines(root) {
  const agents = readSource(root, 'AGENTS.md');
  if (agents === null) return null;
  const lines = [];
  for (const [files = '', readers = '', generator = ''] of tableRows(agents, 'Updating data')) {
    const names = codeSpans(files);
    if (!names.length) continue;
    const users = codeSpans(withoutParens(readers));
    const usedBy = users.length ? users.map(code).join(', ') : stripTicks(withoutParens(readers)).slice(0, 60);
    const commands = codeSpans(withoutParens(generator)).filter(span => span.startsWith('node '));
    const madeBy = commands.length ? commands.map(code).join(', ') : '이 저장소에 생성 스크립트 없음';
    lines.push(`- ${names.map(code).join(', ')} — 사용: ${usedBy}; 생성: ${madeBy}`);
  }
  if (!lines.length) return null;
  return ['출처: AGENTS.md의 Updating data 표입니다. 생성 스크립트 대부분은 stock-recs.yml 워크플로가 실행합니다.', ...lines];
}

function scheduleLines(root) {
  const workflow = readSource(root, path.join('.github', 'workflows', 'stock-recs.yml'));
  if (workflow === null) return null;
  const crons = [...workflow.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map(match => match[1].trim());
  if (!crons.length) return null;
  const name = /^name:\s*["']?(.+?)["']?\s*$/m.exec(workflow)?.[1];
  const lines = [`- 워크플로: ${code('.github/workflows/stock-recs.yml')}${name ? ` ("${name}")` : ''}`];
  for (const expr of crons) {
    const described = describeCron(expr);
    lines.push(`- ${code(expr)} (UTC${described ? `, ${described}` : ''})`);
  }
  const daily = crons.map(expr => dailyTime(expr)).find(Boolean);
  if (daily) {
    lines.push(`- 일일 실행은 UTC ${daily.utc}, 한국 시간 ${daily.nextDay ? '다음 날 ' : ''}${daily.kst}입니다.`);
  }
  return lines;
}

function termLines(root) {
  // The page's own wording is used for 안전주, 공격주 and the stale marker. Without the template, plain descriptions are used.
  const template = readSource(root, path.join('src', 'template.html')) ?? '';
  const pickNote = templateString(template, 'pickNote');
  const buckets = pickNote ? splitPickNote(pickNote) : null;
  const staleValue = templateString(template, 'staleValue') ?? '(이전 값)';
  const keys = indexKeys(root);
  const rationale = readSource(root, path.join('stocks', 'rationale.html'));
  return [
    buckets
      ? `- 안전주: ${buckets.safe}.`
      : '- 안전주: 시가총액 점수를 함께 반영한 대형주 쪽의 추천 종목입니다.',
    buckets
      ? `- 공격주: ${buckets.aggressive}.`
      : '- 공격주: 시가총액을 빼고 키워드와 인기도로 고른 추천 종목입니다.',
    rationale === null
      ? `- 매력점수: ${MISSING}`
      : '- 매력점수: 화면에 표시되는 종목 점수로, 80~100점 범위입니다. 네이버 검색 인기도, 수익률·변동성·거래 규모, 뉴스를 합친 종합점수(0~1)를 80~100점 구간으로 옮긴 값이며, 종목 이름이나 난수에 따른 가감은 없습니다. 값이 없으면 점수를 알 수 없다는 뜻입니다. 계산식은 `stocks/rationale.html`에 있습니다.',
    keys
      ? `- 시장 지수 (${keys.length}개): ${keys.join(', ')}. 값은 data/market-indexes.json에 있습니다.`
      : `- 시장 지수: ${MISSING}`,
    `- 현재가(최근가격): 가장 최근에 가져온 가격입니다. 시장 지수 값 뒤에 '${staleValue}'이 붙으면 이번 갱신에서 실시간 값을 얻지 못해 마지막으로 얻은 값을 보여준다는 뜻입니다.`,
  ];
}

function caveatLines(root) {
  return CAVEATS.map(({ label, source, text }) => (
    readSource(root, source) === null ? `- ${label}: ${MISSING}` : `- ${label}: ${text}`
  ));
}

const SECTIONS = [
  { title: '사이트 구성', budget: BUDGET.site, lines: siteLines },
  { title: '데이터 파일과 출처', budget: BUDGET.files, lines: fileLines },
  { title: '갱신 주기', budget: BUDGET.schedule, lines: scheduleLines },
  { title: '용어', budget: BUDGET.terms, lines: termLines },
  { title: '데이터 출처 주의', budget: BUDGET.caveats, lines: caveatLines },
];

// Keeps lines in order while they fit the budget. If the section is cut, CUT_NOTE is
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
  return [...kept, CUT_NOTE].join('\n');
}

/**
 * Markdown for data/chat-context.md, at most MAX_CHARS characters. Never throws.
 * A section over its budget is cut to its first lines, and the text says so with CUT_NOTE.
 * A missing source shows "(자료 없음)" under its heading.
 * @param {string} [root] repository root (defaults to this checkout)
 * @returns {string}
 */
export function buildChatContext(root = ROOT) {
  try {
    const blocks = [HEADER];
    for (const section of SECTIONS) {
      let lines = null;
      try {
        lines = section.lines(root);
      } catch {
        lines = null;
      }
      const body = Array.isArray(lines) && lines.length ? fitLines(lines, section.budget) : MISSING;
      blocks.push(`## ${section.title}\n${body}`);
    }
    let text = `${blocks.join('\n\n')}\n`;
    if (text.length > MAX_CHARS) {
      // Last resort. The section budgets keep the normal output well under the limit.
      const keep = MAX_CHARS - TOTAL_CUT_NOTE.length - 2;
      text = `${text.slice(0, keep)}\n\n${TOTAL_CUT_NOTE}`;
    }
    return text;
  } catch {
    return `${HEADER}\n\n${SECTIONS.map(section => `## ${section.title}\n${MISSING}`).join('\n\n')}\n`;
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
