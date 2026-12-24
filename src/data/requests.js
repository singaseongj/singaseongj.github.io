// One HTTP request with a time limit and a few tries, for the services that fetchMarketRates.js and
// fetchCompanyFacts.js ask.
//
// The address of a request can hold a key: ECOS has it in the path and OpenDART in crtfc_key. An error from here
// therefore names only the host and what went wrong, never the address or the answer.

const RETRY_STATUS = status => status === 429 || status >= 500;
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/** The host of an address, for messages. '' when it is not an address. */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * The body of an answer with a 2xx status: a parsed object (as 'json'), a string ('text') or a Buffer ('buffer').
 * Network errors, timeouts, 429 and 5xx are tried again, `tries` times in all, with a longer pause each time.
 * Throws an Error with `status` (0 when there was no answer) whose message holds the host and the reason only.
 */
export async function request(url, {
  as = 'json', headers = {}, timeoutMs = 12000, tries = 3, waitMs = 600, fetchImpl = fetch,
} = {}) {
  const host = hostOf(url);
  const failure = (reason, status) => Object.assign(new Error(`${host}: ${reason}`), { status });
  let last = failure('no answer', 0);
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    if (attempt > 1) await pause(waitMs * 2 ** (attempt - 2));
    let body;
    try {
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        last = failure(`HTTP ${res.status}`, res.status);
        await res.body?.cancel?.().catch(() => {});
        if (RETRY_STATUS(res.status)) continue;
        throw last;
      }
      body = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (err === last) throw err;
      last = failure(err?.name === 'TimeoutError' ? 'timeout' : 'network error', 0);
      continue;
    }
    if (as === 'buffer') return body;
    const text = body.toString('utf8');
    if (as === 'text') return text;
    try {
      return JSON.parse(text);
    } catch {
      throw failure('the answer is not JSON', 200);
    }
  }
  throw last;
}
