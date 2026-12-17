import fs from 'node:fs';
import path from 'node:path';
import { cachedNewsJson } from './jsonCache.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WINDOW = 15 * MINUTE;
const QUERY_LIMIT = 100;
const ENDPOINT = 'https://newsdata.io/api/2/news';

function boundedInt(value, fallback, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(1, Math.trunc(n))) : fallback;
}

export function newsDataKeywordQuery(terms) {
  const clauses = [];
  for (const raw of terms || []) {
    const term = String(raw || '').replace(/"/g, '').trim();
    if (!term) continue;
    const clause = '"' + term + '"';
    if ([...clauses, clause].join(' OR ').length <= QUERY_LIMIT && !clauses.includes(clause)) {
      clauses.push(clause);
    }
  }
  return clauses.join(' OR ');
}

export function newsDataUrl({
  q, qInTitle, languages = ['en', 'ko'], windowDays = 7, size = 10,
  now = Date.now(), page,
} = {}) {
  const url = new URL(ENDPOINT);
  const titleQuery = String(qInTitle || '').trim().slice(0, QUERY_LIMIT);
  // Boolean queries must not be truncated mid-expression.
  const keywordQuery = String(q || '').trim();
  if (titleQuery) url.searchParams.set('q_in_title', titleQuery);
  else if (keywordQuery && keywordQuery.length <= QUERY_LIMIT) url.searchParams.set('q', keywordQuery);
  else return null;

  url.searchParams.set('size', String(boundedInt(size, 10, 10)));
  const langs = [...new Set(languages.map(String).map(s => s.trim()).filter(Boolean))].sort().slice(0, 5);
  if (langs.length) url.searchParams.set('language', langs.join(','));
  const days = boundedInt(windowDays, 7, 29);
  url.searchParams.set('from_date', new Date(now - days * DAY).toISOString().slice(0, 10));
  // No timeframe/full-content/count filters: they are not available on Free.
  if (page) url.searchParams.set('page', page);
  return url;
}

class NewsDataError extends Error {
  constructor(status, code) {
    super('HTTP ' + status + ' (NewsData: ' + code + ')');
    this.status = status;
    this.code = code;
  }
}

// Reserve only real network attempts, not cached pages. The workflow's existing
// cache directory persists between runs; its stages are sequential.
function createQuota(file, now) {
  let memory = { attempts: [], blockedUntil: 0 };
  let diskUnavailable = false;
  function read() {
    if (diskUnavailable) return memory;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(saved.attempts)) memory = {
        attempts: saved.attempts.filter(Number.isFinite),
        blockedUntil: Number(saved.blockedUntil) || 0,
      };
    } catch {}
    return memory;
  }
  function save(state) {
    memory = state;
    if (diskUnavailable) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, file);
    } catch {
      // The in-memory guard still protects this process if the disk is unavailable.
      diskUnavailable = true;
    }
  }
  return {
    reserve() {
      const t = now();
      const state = read();
      state.attempts = state.attempts.filter(at => at > t - DAY);
      if (state.blockedUntil > t) throw new NewsDataError(429, 'Cooldown');
      // Leave headroom for probes, other consumers, and retries.
      if (state.attempts.length >= 180 || state.attempts.filter(at => at > t - WINDOW).length >= 27) {
        throw new NewsDataError(429, 'LocalFreePlanBudget');
      }
      state.attempts.push(t);
      save(state);
    },
    block(ms) {
      const state = read();
      state.blockedUntil = Math.max(state.blockedUntil, now() + ms);
      save(state);
    },
  };
}

function retryAfterMs(value, now) {
  if (!value) return 0;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, numeric * 1000) : Math.max(0, Date.parse(value) - now) || 0;
}

function responseError(response, body) {
  const rawCode = body?.results?.code ?? body?.code;
  const code = typeof rawCode === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(rawCode) ? rawCode : 'RequestFailed';
  const limited = /^(RateLimitExceeded|ApiLimitExceeded|ApiKeyLimitExceeded)$/i.test(code);
  const status = limited ? 429 : response.ok ? 422 : response.status;
  return new NewsDataError(status, code);
}

export function createNewsDataClient({
  apiKey = process.env.NEWSDATA_API_KEY,
  timeoutMs = boundedInt(process.env.REQ_TIMEOUT_MS, 8000, 60_000),
  quotaFile = path.join('cache', 'newsdata-quota.json'),
  cacheDir,
  now = Date.now,
  fetchImpl = globalThis.fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  onWarning = message => console.warn('[newsdata] ' + message),
} = {}) {
  const key = String(apiKey || '').trim();
  const quota = createQuota(quotaFile, now);
  const inflight = new Map();
  const warnings = new Set();
  let authFailed = false;

  function warn(error) {
    const message = error instanceof NewsDataError ? error.message : 'Unexpected response/network failure';
    if (!warnings.has(message)) {
      warnings.add(message);
      onWarning(message);
    }
  }

  async function requestPage(url) {
    for (let attempt = 0; ; attempt++) {
      if (authFailed) throw new NewsDataError(401, 'AuthenticationDisabled');
      quota.reserve();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(url, {
          headers: { 'X-ACCESS-KEY': key, Accept: 'application/json', 'User-Agent': 'stock-recs/1.1 (+ci)' },
          redirect: 'error',
          signal: controller.signal,
        });
        let body;
        try { body = await response.json(); } catch {}
        if (!response.ok || body?.status === 'error') {
          const error = responseError(response, body);
          if (error.status === 429) {
            // Do not wait inside the stock-build deadline or keep hammering the API.
            const fallback = /^(ApiLimitExceeded|ApiKeyLimitExceeded)$/i.test(error.code) ? DAY : WINDOW;
            quota.block(Math.max(fallback, retryAfterMs(response.headers.get('retry-after'), now())));
          }
          if (error.status === 401 || error.status === 403) authFailed = true;
          throw error;
        }
        if (body?.status !== 'success' || !Array.isArray(body.results)) {
          throw new NewsDataError(502, 'InvalidResponse');
        }
        return body;
      } catch (cause) {
        const error = cause instanceof NewsDataError ? cause : new NewsDataError(503, 'NetworkOrTimeout');
        if (attempt === 0 && error.status >= 500) {
          await sleep(500);
          continue;
        }
        warn(error);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  function cachedPage(url) {
    const id = url.toString();
    if (inflight.has(id)) return inflight.get(id);
    const pending = cachedNewsJson(id, requestPage, {
      ttlMs: 20 * MINUTE, allowStale: true, cacheDir,
    }).finally(() => inflight.delete(id));
    inflight.set(id, pending);
    return pending;
  }

  return async function getArticles(opts = {}) {
    if (!key) return [];
    const limit = boundedInt(opts.pageLimit ?? process.env.NEWSDATA_PAGE_LIMIT, 2, 3);
    const url = newsDataUrl({
      windowDays: process.env.NEWSDATA_DATE_WINDOW_DAYS,
      size: process.env.NEWSDATA_SIZE,
      ...opts,
      now: now(),
    });
    if (!url) return [];
    const items = [];
    const seen = new Set();
    for (let i = 0; i < limit; i++) {
      let body;
      try {
        body = await cachedPage(url);
      } catch (error) {
        warn(error);
        // A failed subsequent page must not discard the successful earlier pages.
        if (items.length) break;
        throw error;
      }
      items.push(...body.results);
      const next = body.next_page;
      if (!body.results.length || typeof next !== 'string' || !next || seen.has(next)) break;
      seen.add(next);
      url.searchParams.set('page', next);
    }
    return items;
  };
}

export function stripHtml(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/\s+/g, ' ').trim();
}

export function toUniqueStrings(value) {
  const arr = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return [...new Set(arr.filter(s => typeof s === 'string').map(s => s.trim()).filter(Boolean))];
}

export function normalizeNewsDataArticle(it) {
  const title = String(it?.title || '').trim();
  const url = String(it?.url || '').trim();
  const ts = it?.published_at ? Date.parse(it.published_at) : NaN;
  if (!title || !url || !Number.isFinite(ts)) return null;
  const summary = stripHtml(it?.meta_description || '');
  // Free responses do not include full article content; use the description.
  return {
    title,
    url,
    source: it?.source?.name || 'NewsData',
    publishedAt: new Date(ts).toISOString(),
    summary,
    body: summary,
    tickers: toUniqueStrings(it?.tickers || it?.symbols),
    keywords: toUniqueStrings(it?.keyword),
    tags: toUniqueStrings(it?.category),
  };
}
