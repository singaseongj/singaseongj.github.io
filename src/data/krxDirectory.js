// Company names for news searches.
//
// getCompanyNameByYahooSymbol(symbol) answers from files in the repository first:
// the index member lists in src/maps.indexes.json, then the current picks in
// recommendations.json. Only a symbol found in neither is looked up in the KRX
// listed-company directory on data.go.kr.
//
// The directory request has a timeout and is tried once per process. Some runners
// cannot reach that host, and without a timeout the three earlier attempts took
// about 135 seconds each, twice per run.
import fs from "fs/promises";
import path from "path";

const KRX_BASE = "https://apis.data.go.kr/1160100/service/GetKrxListedInfoService/getItemInfo";
const UA = "Mozilla/5.0 (compatible; SingaseongKRX/1.0; +https://singaseong.uk/)";
const CACHE_PATH = path.join("cache", "krx-directory.json");
const REQUEST_TIMEOUT_MS = 8000;

// Index lists in src/maps.indexes.json whose names are used. nasdaqTrader is left
// out: its names are long security names such as "... Inc. Common Stock".
const INDEX_LISTS = ["kospi200", "kosdaq100", "sp500", "nasdaq100"];
const LOCAL_FILES = {
  indexMaps: path.join("src", "maps.indexes.json"),
  recommendations: "recommendations.json",
};

function portalKeyRaw() {
  const k = process.env.DATA_API_KEY;
  if (!k) throw new Error("DATA_API_KEY missing");
  return k; // RAW decoded key (no manual encode)
}

function portalKeyDecoded() {
  const raw = portalKeyRaw();
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function readCacheFallback() {
  try {
    const txt = await fs.readFile(CACHE_PATH, "utf8");
    const parsed = JSON.parse(txt);
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

async function writeCacheFallback(items) {
  try {
    await fs.mkdir(path.dirname(CACHE_PATH), { recursive: true });
    await fs.writeFile(CACHE_PATH, JSON.stringify(items, null, 2));
  } catch {}
}

/**
 * One row of the directory as { code, name }, or null when the row has no usable
 * code or name. The short code is read from srtnCd (it can carry a leading letter,
 * as in "A005930"), ISU_SRT_CD or itmsCd. A row without a code is dropped: padding
 * an empty code would give "000000" for every such row.
 */
export function mapKrxRow(row) {
  const rawCode = String(row?.srtnCd ?? row?.ISU_SRT_CD ?? row?.itmsCd ?? "").trim().replace(/^[A-Za-z]/, "");
  const name = String(row?.itmsNm ?? row?.ITM_NM ?? "").trim();
  if (!/^\d{1,6}$/.test(rawCode) || !name) return null;
  return { code: rawCode.padStart(6, "0"), name };
}

async function fetchKrxPage(pageNo = 1, numOfRows = 1000) {
  const qs = new URLSearchParams({
    serviceKey: portalKeyDecoded(),
    resultType: "json",
    pageNo: String(pageNo),
    numOfRows: String(numOfRows),
  });
  const url = `${KRX_BASE}?${qs.toString()}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": UA },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); }
  catch {
    throw new Error(`KRX non-JSON response (first 60 chars): ${text.slice(0,60)}`);
  }
  const body = j?.response?.body || {};
  const items = body?.items?.item || [];
  return Array.isArray(items) ? items : (items ? [items] : []);
}

let _dirCachePromise;
/**
 * The KRX directory as [{ code, name }]. One request per process: the result,
 * or the failure, is reused by every later call. After a failed request the last
 * saved copy is used when there is one.
 */
export async function getKrxDirectory() {
  if (_dirCachePromise) return _dirCachePromise;
  _dirCachePromise = (async () => {
    try {
      const page1 = await fetchKrxPage(1, 1000);
      const mapped = page1.map(mapKrxRow).filter(Boolean);
      if (mapped.length) await writeCacheFallback(mapped);
      return mapped;
    } catch (e) {
      const reason = e?.name === "TimeoutError" ? `no answer within ${REQUEST_TIMEOUT_MS} ms` : (e?.message || String(e));
      console.error(`[KRX] directory request failed: ${reason}`);
      const cached = await readCacheFallback();
      if (cached?.length) {
        console.warn("[KRX] using the saved directory");
        return cached;
      }
      throw e;
    }
  })();
  return _dirCachePromise;
}

/**
 * Build the symbol -> name map from the repository's own files.
 * indexMaps is the parsed src/maps.indexes.json and recommendations the parsed
 * recommendations.json; either may be null. Index names win over pick names.
 * A Korean symbol is also stored under its six-digit code, so "005930.KS" and
 * "005930.KQ" both resolve.
 */
export function buildLocalNameMap({ indexMaps = null, recommendations = null } = {}) {
  const names = new Map();
  const add = (symbol, name) => {
    const sym = typeof symbol === "string" ? symbol.trim() : "";
    const nm = typeof name === "string" ? name.trim() : "";
    if (!sym || !nm) return;
    if (!names.has(sym)) names.set(sym, nm);
    const krx = sym.match(/^(\d{6})\.K[QS]$/);
    if (krx && !names.has(krx[1])) names.set(krx[1], nm);
  };

  for (const list of INDEX_LISTS) {
    const rows = Array.isArray(indexMaps?.[list]) ? indexMaps[list] : [];
    for (const row of rows) add(row?.symbol, row?.name);
  }

  for (const [market, buckets] of Object.entries(recommendations && typeof recommendations === "object" ? recommendations : {})) {
    if (market === "lastUpdated" || !buckets || typeof buckets !== "object") continue;
    for (const bucket of ["safe", "aggressive"]) {
      const items = Array.isArray(buckets[bucket]) ? buckets[bucket] : [];
      for (const item of items) add(item?.ticker, item?.name);
    }
  }
  return names;
}

/** Name of a symbol in a map from buildLocalNameMap, or null. */
export function lookupLocalName(names, symbol) {
  const sym = typeof symbol === "string" ? symbol.trim() : "";
  if (!sym) return null;
  if (names.has(sym)) return names.get(sym);
  const krx = sym.match(/^(\d{6})\.K[QS]$/);
  return krx && names.has(krx[1]) ? names.get(krx[1]) : null;
}

async function readJsonOrNull(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

let _localNamesPromise;
// The files are read once per process, relative to the working directory.
function localNames() {
  if (!_localNamesPromise) {
    _localNamesPromise = (async () => buildLocalNameMap({
      indexMaps: await readJsonOrNull(LOCAL_FILES.indexMaps),
      recommendations: await readJsonOrNull(LOCAL_FILES.recommendations),
    }))();
  }
  return _localNamesPromise;
}

export async function getCompanyNameByYahooSymbol(symbol) {
  const local = lookupLocalName(await localNames(), symbol);
  if (local) return local;
  // Only Korean symbols are in the KRX directory.
  const code6 = String(symbol || "").match(/^(\d{6})(?:\.K[QS])?$/)?.[1];
  if (!code6) return null;
  const dir = await getKrxDirectory();
  return dir.find(x => x.code === code6)?.name || null;
}
