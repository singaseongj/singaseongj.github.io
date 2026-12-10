import { readFile, writeFile, rename } from 'node:fs/promises';

const OUTPUT_FILE = 'aiselected.json';
const API_KEY = process.env.GPT_API;
const MODEL = process.env.GPT_MODEL || 'gpt-4o-mini';
const ENDPOINT = process.env.GPT_API_ENDPOINT || 'https://api.openai.com/v1/chat/completions';

const BASE_PROMPT = `Fetch 20 currently trendy publicly traded companies: 10 from the Korean stock market and 10 from the New York stock market.

Use recent market attention, news momentum, trading interest, sector trend, or investor discussion as the basis for “trendy.” Rank each market from 1 to 10, where 1 is the trendiest company in that market.

Put Korean market company names in Korean. For both Korean market and New York market entries, write every reason_trendy value in Korean.

Return only valid JSON. Do not include markdown, explanations, or comments.

If existing selections are provided, prioritize companies whose tickers are not already listed there. If there are not enough genuinely trendy alternatives, include the best current picks and keep the JSON format unchanged.

JSON format:
{
  "korean_market": [
    {
      "rank": 1,
      "company_name": "",
      "ticker": "",
      "exchange": "",
      "reason_trendy": ""
    }
  ],
  "new_york_market": [
    {
      "rank": 1,
      "company_name": "",
      "ticker": "",
      "exchange": "",
      "reason_trendy": ""
    }
  ]
}`;

function buildPrompt(existingSelection) {
  if (!existingSelection) return BASE_PROMPT;

  return `${BASE_PROMPT}\n\nExisting selections to avoid repeating when similarly trendy alternatives are available:\n${JSON.stringify(existingSelection, null, 2)}`;
}

function requireApiKey() {
  if (!API_KEY || !API_KEY.trim()) {
    throw new Error('GPT_API environment secret is required to generate aiselected.json');
  }
}

function stripCodeFence(text) {
  return text.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function assertMarketItems(items, marketName, { allowPartial = false } = {}) {
  const validLength = allowPartial
    ? Array.isArray(items) && items.length > 0 && items.length <= 10
    : Array.isArray(items) && items.length === 10;
  if (!validLength) {
    throw new Error(`${marketName} must contain ${allowPartial ? '1 to 10' : 'exactly 10'} companies`);
  }

  for (const [index, item] of items.entries()) {
    if (item?.rank !== undefined) {
      const rank = Number(item.rank);
      if (!Number.isInteger(rank) || rank !== index + 1) {
        throw new Error(`${marketName}[${index}].rank must be ${index + 1}`);
      }
    }
    for (const key of ['company_name', 'ticker', 'exchange', 'reason_trendy']) {
      if (typeof item?.[key] !== 'string' || !item[key].trim()) {
        throw new Error(`${marketName}[${index}].${key} must be a non-empty string`);
      }
    }
  }
}

function validateSelection(selection, options = {}) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
    throw new Error('AI response must be a JSON object');
  }

  assertMarketItems(selection.korean_market, 'korean_market', options);
  assertMarketItems(selection.new_york_market, 'new_york_market', options);

  return {
    korean_market: selection.korean_market.map(({ company_name, ticker, exchange, reason_trendy }, index) => ({
      rank: index + 1,
      company_name: company_name.trim(),
      ticker: ticker.trim(),
      exchange: exchange.trim(),
      reason_trendy: reason_trendy.trim(),
    })),
    new_york_market: selection.new_york_market.map(({ company_name, ticker, exchange, reason_trendy }, index) => ({
      rank: index + 1,
      company_name: company_name.trim(),
      ticker: ticker.trim(),
      exchange: exchange.trim(),
      reason_trendy: reason_trendy.trim(),
    })),
  };
}

async function readExistingSelection() {
  try {
    return validateSelection(JSON.parse(await readFile(OUTPUT_FILE, 'utf8')), { allowPartial: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`Could not read existing ${OUTPUT_FILE}: ${error.message || error}`);
  }
}

function normalizeTicker(ticker) {
  return ticker.trim().toUpperCase();
}

function mergeMarketSelections(freshItems, existingItems) {
  const merged = [];
  const seen = new Set();

  for (const item of [...freshItems, ...existingItems]) {
    const tickerKey = normalizeTicker(item.ticker);
    if (seen.has(tickerKey)) continue;
    seen.add(tickerKey);
    merged.push(item);
    if (merged.length === 10) break;
  }

  return merged.map((item, index) => ({ ...item, rank: index + 1 }));
}

function mergeSelections(freshSelection, existingSelection) {
  const existing = existingSelection ?? { korean_market: [], new_york_market: [] };
  const selection = {
    korean_market: mergeMarketSelections(freshSelection.korean_market, existing.korean_market),
    new_york_market: mergeMarketSelections(freshSelection.new_york_market, existing.new_york_market),
  };

  // The page and its tests expect exactly 10 unique companies per market. Refuse to write a
  // short or duplicated list so the previous aiselected.json stays in place.
  for (const market of ['korean_market', 'new_york_market']) {
    if (selection[market].length !== 10) {
      throw new Error(`${market} has ${selection[market].length} unique companies after merging; need 10`);
    }
  }
  return selection;
}

// Write to a temp file and rename it, so a crash mid-write never leaves half-written JSON.
async function writeJsonAtomic(dest, text) {
  const tmp = `${dest}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, dest);
}

async function requestAiSelection(existingSelection) {
  // The API key is sent as a bearer token, so only an encrypted endpoint is accepted.
  if (!/^https:\/\//i.test(ENDPOINT)) {
    throw new Error('GPT_API_ENDPOINT must be an https:// URL');
  }
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    signal: AbortSignal.timeout(120_000),
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'You return current market-trend stock selections as strict JSON only.',
        },
        { role: 'user', content: buildPrompt(existingSelection) },
      ],
    }),
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`GPT API request failed with HTTP ${response.status}: ${body.slice(0, 500)}`);
  }

  const parsed = JSON.parse(body);
  const content = parsed.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('GPT API response did not include message content');
  }

  return validateSelection(JSON.parse(stripCodeFence(content)));
}

async function main() {
  requireApiKey();
  const existingSelection = await readExistingSelection();
  const freshSelection = await requestAiSelection(existingSelection);
  const selection = mergeSelections(freshSelection, existingSelection);
  await writeJsonAtomic(OUTPUT_FILE, `${JSON.stringify(selection, null, 2)}\n`);
  console.log(`Wrote ${OUTPUT_FILE} with ${selection.korean_market.length + selection.new_york_market.length} AI-selected companies.`);
}

main().catch(error => {
  console.error(error.message || error);
  process.exitCode = 1;
});
