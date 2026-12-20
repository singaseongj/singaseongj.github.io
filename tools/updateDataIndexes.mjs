// tools/updateDataIndexes.mjs
// Refreshes the index member lists under data/indexes from public sources, writes the
// symbol-only copies of the two US lists under data/index-constituents, and records in
// data/indexes/status.json when each list was last refreshed. A list that cannot be
// read, or that would change too much at once, keeps its stored rows. Nothing is invented.
//
//   S&P 500, NASDAQ 100   en.wikipedia.org member tables
//   KOSPI 200             m.stock.naver.com member list; sectors from ko.wikipedia.org
//   KOSDAQ                the 100 largest KOSDAQ stocks by market value, m.stock.naver.com
//   nasdaq-trader         nasdaqtrader.com symbol directory (names for other US symbols)
//
// Environment: OFFLINE=1 makes no request and keeps every stored list.
// INDEX_ALLOW_LARGE_CHANGE=1 accepts a list that changes by more than a quarter, for one
// run, after the source has been checked by hand. DATA_INDEX_DIR and INDEX_CONSTITUENTS_DIR
// change the output folders (for tests).
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { SOURCES, LIST_SOURCES, buildLists, listStatus, constituentSymbols } from '../src/data/indexSources.js';

const OFFLINE = process.env.OFFLINE === '1' || process.env.NO_NET === '1';
const OUT_DIR = process.env.DATA_INDEX_DIR || 'data/indexes';
// The pool builder reads the US universe from these files (src/universe/index.js).
const CONSTITUENTS_DIR = process.env.INDEX_CONSTITUENTS_DIR || 'data/index-constituents';
const STATUS_FILE = path.join(OUT_DIR, 'status.json');
const UA = 'Mozilla/5.0 (compatible; stock-recs/1.0; +https://singaseong.uk)';
const FETCH_TIMEOUT_MS = 20000;
const IN_ACTIONS = process.env.GITHUB_ACTIONS === 'true';
const ALLOW_LARGE_CHANGE = process.env.INDEX_ALLOW_LARGE_CHANGE === '1';
// Stored list names, and the key of the same list in src/maps.indexes.json.
const MAP_KEYS = { sp500: 'sp500', nasdaq100: 'nasdaq100', 'nasdaq-trader': 'nasdaqTrader', kospi200: 'kospi200', kosdaq100: 'kosdaq100' };

function execFileText(cmd, args) {
  return new Promise(resolve => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

async function fetchText(url) {
  if (OFFLINE) return null;
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.ok) return await res.text();
    console.warn(`[data-indexes] ${url} returned HTTP ${res.status}`);
  } catch (err) {
    console.warn(`[data-indexes] ${url} fetch failed: ${err.message}`);
  }
  const curled = await execFileText('curl', ['-L', '-s', '-f', '--max-time', String(FETCH_TIMEOUT_MS / 1000), '-A', UA, url]);
  if (curled) return curled;
  console.warn(`[data-indexes] ${url} curl fallback failed`);
  return null;
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}

// The stored list: data/indexes/<name>.json, or the same list in src/maps.indexes.json.
async function readStored(name) {
  const raw = await readJson(path.join(OUT_DIR, `${name}.json`), null);
  if (Array.isArray(raw) && raw.length) return raw;
  const map = await readJson('src/maps.indexes.json', null);
  const rows = Array.isArray(map?.[MAP_KEYS[name]]) ? map[MAP_KEYS[name]] : [];
  return rows.map(row => ({ symbol: row.symbol, name: row.name, sector: row.sector ?? null }));
}

function warn(message) {
  console.warn(`[data-indexes] ${message}`);
  // Shown on the run's summary page in GitHub Actions.
  if (IN_ACTIONS) console.log(`::warning title=Index member list not refreshed::${message}`);
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const texts = Object.fromEntries(await Promise.all(
    Object.entries(SOURCES).map(async ([key, urls]) => [key, await Promise.all(urls.map(fetchText))]),
  ));
  const stored = Object.fromEntries(await Promise.all(Object.keys(MAP_KEYS).map(async name => [name, await readStored(name)])));
  const { lists, skipped } = buildLists(texts, stored, ALLOW_LARGE_CHANGE ? { maxChangedShare: Infinity } : {});

  const previous = await readJson(STATUS_FILE, {});
  const now = Date.now();
  const status = {};
  for (const [name, choice] of Object.entries(lists)) {
    const file = path.join(OUT_DIR, `${name}.json`);
    if (!choice.refreshed) warn(`${name}: ${choice.problem}; kept the stored list (${choice.rows.length} rows)`);
    await fs.writeFile(file, `${JSON.stringify(choice.rows, null, 2)}\n`);
    console.log(`[data-indexes] ${choice.refreshed ? 'refreshed' : 'kept'} ${file} (${choice.rows.length})`);
    status[name] = listStatus(previous?.[name], { ...choice, source: LIST_SOURCES[name], now });
  }

  // The symbol-only copies of the two US lists always match the lists above.
  await fs.mkdir(CONSTITUENTS_DIR, { recursive: true });
  for (const name of ['sp500', 'nasdaq100']) {
    const file = path.join(CONSTITUENTS_DIR, `${name}.json`);
    await fs.writeFile(file, `${JSON.stringify(constituentSymbols(lists[name].rows), null, 2)}\n`);
    console.log(`[data-indexes] wrote ${file} (${lists[name].rows.length})`);
  }

  if (skipped.length) {
    console.log(`[data-indexes] left out ${skipped.length} members whose code is not six digits: ${skipped.map(row => `${row.code} ${row.name}`).join(', ')}`);
  }
  await fs.writeFile(STATUS_FILE, `${JSON.stringify(status, null, 2)}\n`);
  console.log(`[data-indexes] wrote ${STATUS_FILE}`);
}

main().catch(err => { console.error('[data-indexes] failed:', err); process.exit(1); });
