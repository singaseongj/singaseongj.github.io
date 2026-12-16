// Tests for the chat context file (src/chatContext.js) and its call from the build.
// Run with: node --test tests/chat_context.test.js
// The tests read the repository's own files but never write into the repository.
// Writes go to temporary directories, and the build runs only in a sandbox copy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { CHAT_CONTEXT_FILE, MAX_CHARS, buildChatContext, writeChatContext } from '../src/chatContext.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_CHAT_CONTEXT = path.join(REPO_ROOT, CHAT_CONTEXT_FILE);
const CHILD_TIMEOUT_MS = 120_000;
const MISSING = '(자료 없음)';
const SECTION_TITLES = ['사이트 구성', '데이터 파일과 출처', '갱신 주기', '용어', '데이터 출처 주의'];

const README_FIXTURE = [
  '# stocks',
  '',
  '## What the page shows',
  '',
  '- **주요 지수** (market indexes): KOSPI.',
  '- A **환율** (FX) ticker.',
  '',
  '## Page map',
  '',
  '| Page | Korean title | Notes |',
  '| --- | --- | --- |',
  '| `stocks.html` | 데일리 주식 리포트 자동화 | Main page. |',
  '| `stocks/keywords.html` | 키워드 트렌드 | Keyword trend page. |',
  '',
  '## Data flow',
  '',
].join('\n');

const WORKFLOW_FIXTURE = [
  'name: "Stocks: build and publish recommendations"',
  '',
  'on:',
  '  workflow_dispatch:',
  '  schedule:',
  '    # Every 6 hours (cron is UTC; runs 4 times daily)',
  "    - cron: '0 */6 * * *'",
  '    # Daily run at 23:30 UTC (~08:30 KST next day).',
  "    - cron: '30 23 * * *'",
  '',
].join('\n');

// Writes each file (relative path -> contents) under root, creating folders as needed.
async function writeProjectFiles(root, files) {
  for (const [rel, contents] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
}

// A temporary project root holding the given files.
async function makeRoot(files = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stocks-chat-context-'));
  await writeProjectFiles(root, files);
  return root;
}

async function removeRoot(root) {
  await rm(root, { recursive: true, force: true });
}

async function sha256OrNull(file) {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The repository's own files
// ---------------------------------------------------------------------------

test('buildChatContext on this repository stays under 8000 characters', () => {
  const text = buildChatContext(REPO_ROOT);
  assert.equal(typeof text, 'string');
  assert.equal(MAX_CHARS, 8000);
  assert.ok(text.length > 0 && text.length <= MAX_CHARS, `got ${text.length} characters`);
});

test('the context has the five Korean section headings, in order', () => {
  const headings = buildChatContext(REPO_ROOT).split('\n').filter(line => line.startsWith('## '));
  assert.deepEqual(headings, SECTION_TITLES.map(title => `## ${title}`));
});

test('the context names stocks.html and the four market index keys', () => {
  const text = buildChatContext(REPO_ROOT);
  assert.ok(text.includes('`stocks.html`'), 'stocks.html is named');
  for (const key of ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100']) {
    assert.ok(text.includes(key), `index key ${key} is named`);
  }
});

test('the page map comes from README.md and lists every sub-page', () => {
  const text = buildChatContext(REPO_ROOT);
  const pages = [
    'stocks.html',
    'stocks/rationale.html',
    'stocks/index.html',
    'stocks/fx_rates/index.html',
    'stocks/keywords.html',
  ];
  for (const page of pages) {
    assert.ok(text.includes(`\`${page}\``), `page ${page} is listed`);
  }
});

test('the data file section lists AGENTS.md table rows with their generators', () => {
  const text = buildChatContext(REPO_ROOT);
  assert.ok(text.includes('`recommendations.json`'));
  assert.ok(text.includes('`node fetchStockInfo.js`'));
  assert.ok(text.includes('`data/trend_log.json`'));
});

// ---------------------------------------------------------------------------
// Parsing and sections, on small fixtures
// ---------------------------------------------------------------------------

test('the schedule section reads the cron lines and the daily UTC time from the workflow', async () => {
  const root = await makeRoot({ '.github/workflows/stock-recs.yml': WORKFLOW_FIXTURE });
  try {
    const text = buildChatContext(root);
    assert.ok(text.includes('`0 */6 * * *` (UTC, 6시간마다 00분)'), text);
    assert.ok(text.includes('`30 23 * * *` (UTC, 매일 23:30)'), text);
    assert.ok(text.includes('일일 실행은 UTC 23:30, 한국 시간 다음 날 08:30입니다.'), text);
    assert.ok(text.includes('Stocks: build and publish recommendations'));
  } finally {
    await removeRoot(root);
  }
});

test('README page map rows and the stocks.html section order are written', async () => {
  const root = await makeRoot({ 'README.md': README_FIXTURE });
  try {
    const text = buildChatContext(root);
    assert.ok(text.includes('- `stocks.html` (데일리 주식 리포트 자동화): Main page.'), text);
    assert.ok(text.includes('- `stocks/keywords.html` (키워드 트렌드): Keyword trend page.'), text);
    assert.ok(text.includes('stocks.html 화면 순서: 주요 지수 → 환율'), text);
  } finally {
    await removeRoot(root);
  }
});

test('the built-in page list is used when README.md has no page map table', async () => {
  const root = await makeRoot({ 'README.md': '# stocks\n\nNo table in this file.\n' });
  try {
    const text = buildChatContext(root);
    assert.ok(text.includes('`stocks/fx_rates/index.html` (환율)'), text);
    assert.ok(text.includes('`stocks/keywords.html` (키워드 추이)'), text);
  } finally {
    await removeRoot(root);
  }
});

// ---------------------------------------------------------------------------
// Missing sources and limits
// ---------------------------------------------------------------------------

test('a missing AGENTS.md or README.md still gives a string with the fallback note', async () => {
  const root = await makeRoot({});
  try {
    const text = buildChatContext(root);
    assert.equal(typeof text, 'string');
    assert.ok(text.length <= MAX_CHARS);
    assert.ok(text.startsWith('# 사이트 참고 자료'));
    assert.ok(text.includes(`## 사이트 구성\n${MISSING}`), text);
    assert.ok(text.includes(`## 데이터 파일과 출처\n${MISSING}`), text);
    assert.ok(text.includes(`## 갱신 주기\n${MISSING}`), text);
  } finally {
    await removeRoot(root);
  }
});

test('a missing AGENTS.md leaves the README sections in place', async () => {
  const root = await makeRoot({ 'README.md': README_FIXTURE });
  try {
    const text = buildChatContext(root);
    assert.ok(text.includes('`stocks/keywords.html`'), text);
    assert.ok(text.includes(`## 데이터 파일과 출처\n${MISSING}`), text);
  } finally {
    await removeRoot(root);
  }
});

test('buildChatContext never throws, for a root that does not exist or for a null root', () => {
  const missing = path.join(os.tmpdir(), `stocks-chat-context-missing-${process.pid}`);
  for (const root of [missing, null]) {
    const text = buildChatContext(root);
    assert.equal(typeof text, 'string');
    assert.ok(text.includes(MISSING));
    assert.ok(text.length <= MAX_CHARS);
  }
});

test('a section over its budget is cut, the cut is marked, and the total stays under 8000', async () => {
  const notes = '설명 '.repeat(20).trim();
  const rows = Array.from({ length: 300 }, (_, i) => `| \`stocks/page${i}.html\` | 페이지 ${i} | ${notes} |`);
  const readme = ['## Page map', '', '| Page | Korean title | Notes |', '| --- | --- | --- |', ...rows, ''].join('\n');
  const root = await makeRoot({ 'README.md': readme });
  try {
    const text = buildChatContext(root);
    assert.ok(text.length <= MAX_CHARS, `got ${text.length} characters`);
    assert.ok(text.includes('- (분량 제한으로 일부 생략)'), 'the cut is marked');
    assert.ok(text.includes('`stocks/page0.html`'), 'the first lines are kept');
    assert.ok(!text.includes('`stocks/page299.html`'), 'lines past the budget are dropped');
  } finally {
    await removeRoot(root);
  }
});

// ---------------------------------------------------------------------------
// Writing the file
// ---------------------------------------------------------------------------

test('writeChatContext writes data/chat-context.md, returns its length, and leaves no temp file', async () => {
  const root = await makeRoot({ 'README.md': README_FIXTURE });
  try {
    const length = await writeChatContext(root);
    const written = await readFile(path.join(root, CHAT_CONTEXT_FILE), 'utf8');
    assert.equal(length, written.length);
    assert.equal(written, buildChatContext(root));
    assert.deepEqual(await readdir(path.join(root, 'data')), ['chat-context.md']);
  } finally {
    await removeRoot(root);
  }
});

test('writeChatContext rejects when the target is a directory, and leaves no temp file', async () => {
  const root = await makeRoot({ 'data/chat-context.md/keep.txt': 'x' });
  try {
    await assert.rejects(writeChatContext(root));
    await assert.rejects(access(path.join(root, `${CHAT_CONTEXT_FILE}.tmp`)), { code: 'ENOENT' });
  } finally {
    await removeRoot(root);
  }
});

test('importing src/chatContext.js has no side effects', async () => {
  const cwd = await makeRoot({});
  const before = await sha256OrNull(REPO_CHAT_CONTEXT);
  try {
    const moduleUrl = new URL('../src/chatContext.js', import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(moduleUrl)});`],
      { cwd, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await readdir(cwd), []);
    assert.equal(await sha256OrNull(REPO_CHAT_CONTEXT), before);
  } finally {
    await removeRoot(cwd);
  }
});

// ---------------------------------------------------------------------------
// The build calls the writer, and a failure there only warns.
// src/build.js runs only in temporary copies of the project.
// ---------------------------------------------------------------------------

const TEMPLATE_STUB = '<!doctype html><html><body><p>{{CURRENT_DATE}}</p></body></html>\n';
const TAGS_FIXTURE = JSON.stringify({
  generatedAt: '2026-12-10T00:00:00Z',
  keywords: [{ term: 'rates', term_ko: '금리', score: 5 }],
});

// Copies the build inputs into a temporary project, runs fn(root), then removes it.
// The stub template replaces the real one, so the sandbox never renders the real page.
async function withBuildSandbox(files, fn) {
  const root = await makeRoot({});
  try {
    await cp(path.join(REPO_ROOT, 'src'), path.join(root, 'src'), { recursive: true });
    await cp(path.join(REPO_ROOT, 'tools'), path.join(root, 'tools'), { recursive: true });
    await copyFile(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
    await writeProjectFiles(root, {
      'src/template.html': TEMPLATE_STUB,
      'data/tags.json': TAGS_FIXTURE,
      ...files,
    });
    return await fn(root);
  } finally {
    await removeRoot(root);
  }
}

// Runs `node src/build.js` in the sandbox. OFFLINE is removed, so it cannot leak in from the test runner.
function runBuild(root) {
  const env = { ...process.env };
  delete env.OFFLINE;
  const result = spawnSync(process.execPath, [path.join('src', 'build.js')], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
}

test('the build writes data/chat-context.md and exits 0', async () => {
  await withBuildSandbox({ 'README.md': README_FIXTURE }, async root => {
    const run = runBuild(root);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /\[build\] chat context: data\/chat-context\.md written \(\d+ characters\)/);
    const text = await readFile(path.join(root, CHAT_CONTEXT_FILE), 'utf8');
    assert.ok(text.length <= MAX_CHARS);
    assert.ok(text.startsWith('# 사이트 참고 자료'));
    assert.match(text, /`stocks\.html` \(데일리 주식 리포트 자동화\)/);
  });
});

test('a chat context that cannot be written only warns: the build still exits 0 and renders stocks.html', async () => {
  await withBuildSandbox({ 'data/chat-context.md/blocked.txt': 'x' }, async root => {
    const run = runBuild(root);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /^\[build\] warning: chat context not written: .+$/m);
    assert.match(run.stdout, /Build complete/);
    await access(path.join(root, 'stocks.html'));
    await assert.rejects(access(path.join(root, `${CHAT_CONTEXT_FILE}.tmp`)), { code: 'ENOENT' });
  });
});
