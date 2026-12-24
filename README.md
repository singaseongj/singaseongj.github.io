# stocks

`stocks` is a daily Korean stock report. Scheduled scripts collect stock recommendations, market indexes, news, FX rates and keyword data. `src/build.js` renders them into `stocks.html`, the main page. The page reads its JSON data files from the same site. Each page load makes one request to the visit counter and loads the AdSense script.

The site is served at singaseong.uk. The project is called `stocks`.

## What the page shows

`stocks.html` shows these sections, in page order:

- **주요 지수** (market indexes): KOSPI, KOSDAQ, S&P 500 and NASDAQ 100 with the daily change, the 20-day change and the distance from the 52-week high, from `data/market-indexes.json`.
- **금리·환율·수출** (rates, the won and exports), between the indexes and the sector moves: the policy rate, the 3-year and 10-year government bond yields, the won and the growth of chip exports for Korea, and the target range, the 2-year and the 10-year yields for the US, from `data/market-rates.json`. What is not known is left out.
- **업종 흐름** (sector moves), under the indexes: for each market the three strongest and the three weakest sectors of the last 20 sessions, from `data/market-trends.json`. It is hidden when the file is missing.
- **최신 마켓 뉴스** (latest market news), from `data/market-news.json`.
- **오늘의 키워드** (today's keywords): a Korean keyword cloud, from `keyword.json`.
- **포트폴리오 추천** (portfolio recommendations): for each market, the picks of **안전주** (safe) and **공격주** (aggressive) by score, from `recommendations.json`. A small line under each pick gives the four parts of its score (추세, 가치, 안정성, 관심도), its 20-day change, its distance from the 52-week high and its PER, or 적자 for a company that makes a loss. A pick that the Korea Exchange has marked, for example as 투자주의환기종목, has a warning line; it stays in the list. Another line gives the latest results and filings with links to the originals. These lines come from `data/company-facts.json`.
- **AI 선정 트렌드 추천** (AI-selected trend picks), from `aiselected.json`: 10 Korean and 10 US companies that an AI model chooses from the leaders of the measured markets; when it names fewer than 10 of a side, the next leaders fill the list. The reason shown for each is a line of its measured figures, not a text of the model. The list shows its own update time.
- **AI 도우미** (AI assistant): a chat panel that analyses the page's picks and data and answers with direct recommendations. Questions go to `POST /stocks/api/chat` on singaseong.uk, a route of the `singaseong-chat` Cloudflare Worker, which holds the OpenAI key and reads `data/chat-context.md`. Visitors need no key, 100 questions a day are allowed per internet connection (IPv4 address or IPv6 /64), and the page stores nothing. It works only at `https://singaseong.uk` and `https://www.singaseong.uk`.
- A **환율** (FX) ticker, from `stocks/fx_rates/fx_rates.json`. Its S&P 500 and KOSPI values are those of `data/market-indexes.json`, and are left out when that file is not loaded.

## Page map

| Page | Korean title | Notes |
| --- | --- | --- |
| `stocks.html` | 데일리 주식 리포트 자동화 | Main page. Generated from `src/template.html`. Do not edit by hand. |
| `stocks/rationale.html` | 매력점수 계산식 | Formula for the attractiveness score (매력점수), the rules of the two lists and what past data showed. |
| `stocks/index.html` | 주식 시장 요약 대시보드 | Summary dashboard for the markets. |
| `stocks/fx_rates/index.html` | 환율 대시보드 | FX rate detail. |
| `stocks/keywords.html` | 키워드 트렌드 | Keyword trend page. `stock-recs.yml` creates it if missing and commits it. `stocks.html` does not link to it. |

The root `index.html` is the site's front page (app guides and downloads). It links to `stocks.html`, but it is not part of the stock report.

## Data flow

The table lists each data file that the build or a page reads, the script that produces it, and the workflow that runs that script. The workflow `.github/workflows/stock-recs.yml` runs the generators and commits the results every 6 hours and once daily at 23:30 UTC. The daily run also passes --refresh-pools to fetchStockInfo.js. Two files, `data/keyword_trends.csv` and `data/trend_log.json`, are tracked in git but have no generator in this repo.

| Data file | Produced by | Workflow | Read by |
| --- | --- | --- | --- |
| `recommendations.json` | `node fetchStockInfo.js` | `stock-recs.yml` | `stocks.html`, `stocks/rationale.html`, `src/build.js` (chat context), other programs |
| `data/market-trends.json` | `node fetchStockInfo.js`, in the same run | `stock-recs.yml` | `stocks.html`, `airecommendations.js` |
| `aiselected.json` | `node airecommendations.js` (uses `GPT_API`), from `data/market-trends.json` and `data/market-news.json` | `stock-recs.yml` | `stocks.html` |
| `data/tags.json` | `node src/news/fetchByTicker.js --build-keywords` (uses `GPT_API`) | `stock-recs.yml` | `src/build.js` |
| `keyword.json` | `node src/build.js`, from `data/tags.json` | `stock-recs.yml` | `stocks.html` |
| `data/market-news.json` | `node fetchNews.js` | `stock-recs.yml` | `stocks.html` |
| `data/market-indexes.json` | `node fetchMarketIndexes.js` | `stock-recs.yml` | `stocks.html` |
| `data/market-rates.json` | `node fetchMarketRates.js` (Korean part: `ECOS_API_KEY`) | `stock-recs.yml` | `stocks.html`, `src/build.js` (chat context) |
| `data/company-facts.json` | `node fetchCompanyFacts.js` (results and filings: `DART_API_KEY`, `SEC_CONTACT`) | `stock-recs.yml` | `stocks.html`, `src/build.js` (chat context) |
| `stocks/fx_rates/fx_rates.json` | `node fetchFxRates.js` | `stock-recs.yml` | `stocks.html` |
| `stocks/fx_rates/fx_history*.json` | `node fetchFxRates.js` | `stock-recs.yml` | `stocks/fx_rates/index.html` |
| `summary.json`, `summary.md` | `node summarize-news.js` | `stock-recs.yml` | `stocks/index.html` (`summary.json`) |
| `data/articles/<TICKER>.json` | `node build-articles.js` | `stock-recs.yml` | `stocks/index.html` |
| `pools.json` | `node tools/buildPoolsTrendy.js` (`stock-recs.yml`) | `stock-recs.yml` | `fetchStockInfo.js` (fallback only) |
| `pools-metrics.json` | `node tools/buildPoolsTrendy.js`, then `node fetchReturns.js` | `stock-recs.yml` | `fetchStockInfo.js` (news counts), `summarize-news.js` |
| `data/finance_keywords.json` | `node stocks/generateFinanceKeywords.cjs`, then `node stocks/trimFinanceKeywords.cjs` | `stock-recs.yml` | `stocks/stockKeywords.cjs` |
| `data/keyword_trends.csv` | No generator in this repo | None. `stock-recs.yml` stages it only if it already exists. | `stocks/keywords.html` |
| `data/trend_log.json` | No generator in this repo | None | `stocks/keywords.html`, `stocks/stockKeywords.cjs` |
| `stocks.html` | `node src/build.js`, from `src/template.html` | `stock-recs.yml` | the published site |

Notes:

- `stock-recs.yml` also commits cache and helper files that are not listed here: `cache/`, `ticker-cache.json`, `pools-cache.json`, `data/news-features.json`, `data/naver-trends.json`, `src/maps.indexes.json`, and the index member lists in `data/indexes` and `data/index-constituents`.
- The index member lists come from `node tools/updateDataIndexes.mjs`: S&P 500 and NASDAQ 100 from English Wikipedia, KOSPI 200 and the 100 largest KOSDAQ stocks by market value from Naver. A list that cannot be read completely, has an implausible size, or would change by more than a quarter at once (added and removed members both count) keeps its stored rows, and `data/indexes/status.json` says when each list was last refreshed. The pool builder keeps only index members as S&P 500 and NASDAQ 100 candidates.

## Common commands

```bash
npm ci                                            # install dependencies (Node.js 20.18.1 or newer)
npm test                                          # run every test in tests/
npm run build                                     # regenerate stocks.html (no network calls)
OFFLINE=1 node src/build.js                       # same build; reuses keyword.json if data/tags.json is missing
node fetchMarketIndexes.js                        # refresh data/market-indexes.json
MARKET_INDEXES_OUT=/tmp/market-indexes.sample.json node fetchMarketIndexes.js --offline   # sample values, for layout checks only
node fetchStockInfo.js                            # refresh recommendations.json and data/market-trends.json
node tools/backtestAttractiveness.mjs             # replay the pick rules on past days (needs the network, about a minute)
node fetchNews.js                                 # refresh data/market-news.json
node tools/validate-recs.js recommendations.json  # check the shape of recommendations.json
```

## Voice to Keys Demo / 음성으로 단축키 데모

### English
`voice-hotkey/` is a small demo that listens for phrases like "ctrl w" or "close the tab" and shows the matching keyboard shortcut.
Open `voice-hotkey/index.html` directly to run it locally. To deploy on GitHub Pages, commit the folder and visit `/voice-hotkey/`.
The app first tries the browser's Web Speech API for speech‑to‑text. A placeholder `transcribeAudio` function exists to wire up Whisper or another API later.
If you provide an OpenAI‑compatible API key and model in the **Settings** dialog, the app will use it to interpret natural language. Keys are stored in `localStorage`; avoid using real secrets on shared devices.
Shortcuts default to Windows mappings, with macOS overrides when the OS selector is set to macOS.

### 한국어
`voice-hotkey/` 폴더에는 "ctrl w", "탭 닫아" 같은 말을 인식해 해당 키 조합을 보여주는 데모가 있습니다.
로컬에서는 `voice-hotkey/index.html` 파일을 직접 열면 되고, GitHub Pages에 배포하려면 폴더를 커밋한 뒤 `/voice-hotkey/` 주소로 접속하면 됩니다.
브라우저의 Web Speech API를 기본 음성 인식으로 사용하며, Whisper 등 외부 STT API를 연결할 수 있도록 `transcribeAudio` 함수를 비워 두었습니다.
**Settings** 창에 OpenAI 호환 API 키와 모델을 입력하면 자연어 명령을 해석합니다. 정보는 `localStorage`에 저장되므로 공용 기기에서는 실제 키 사용을 피하세요.
단축키는 기본적으로 Windows 기준이며, OS 선택을 macOS로 바꾸면 맵핑이 달라집니다.

## Running tests

```bash
npm ci
npm test
```

`npm test` runs `node --test tests/*.test.js`, so it runs every test file in `tests/`. The suite covers the build, the market index fetcher, the committed data-file contracts, the recommendations validator, the keyword cloud, and the Apple app-site-association file. `tests/apple_association.test.js` prints `All tests passed` when that file is valid. `npm test` exits with a non-zero code if any test fails.

`npm run lint` runs ESLint with one rule as an error: `no-undef`, a name that is used but never declared or imported. CI runs it on every pull request.

Node.js 20.18.1 or newer is required (see `engines` in `package.json`; the HTML parser cheerio needs it). CI uses Node 24.

## Updating recommendation data

`fetchStockInfo.js` writes `recommendations.json` in the repository root and `data/market-trends.json`. In each run it measures every member of the four index lists in `data/indexes` (KOSPI 200, the 100 largest KOSDAQ stocks, S&P 500 and NASDAQ 100) from Naver, scores them and picks the lists. The prices of the picks then come from the Yahoo Finance chart API, from the Korea Investment & Securities (KIS) API when its credentials are set, and from the measured closes when neither has a price of the last session. The sector of a Korean stock is its industry at Naver, and that of a US stock comes from its index list.

Other programs read `recommendations.json` too. Fields can be added, but none may be renamed, removed or given another meaning.

```bash
node fetchStockInfo.js                 # rebuild recommendations.json
node fetchStockInfo.js --force         # rebuild now
node fetchStockInfo.js --skip-fresh    # exit early if the file was modified less than 6 hours ago
```

Without `--skip-fresh`, the script rebuilds on every run. The scheduled workflows depend on their cron schedule, not on this check.

`npm run build:recs` runs `src/index.js`, which also writes `recommendations.json`. The scheduled workflows use `fetchStockInfo.js` instead.

### 매력점수 and the two lists

The score (`src/scoring/attractiveness.js`, `"scoreVersion": 2` in the file) says how a stock stands today against the other members of its own index. Each ingredient is turned into its percentile rank in the index:

| Part | Weight | Ingredients |
| --- | --- | --- |
| 추세 (trend) | 45 % | returns over 60 and 20 sessions, distance from the 52-week high (the highest close), the 20-day move of its sector, buying by foreigners and institutions (Korea). A surge (more than 30 % in Korea or 20 % in the US over 20 sessions) is damped. A price that stands still, as after a takeover offer, gets no trend and so no score. |
| 가치 (value) | 15 % | earnings, expected earnings (Korea), book value, dividend yield and the analysts' target price (Korea) against the price |
| 안정성 (stability) | 20 % | low volatility over 60 sessions, market cap |
| 관심도 (attention) | 20 % | trading value of the last 5 sessions against its average; in Korea also Naver searches and Google News counts |

What is unknown is left out and never counts as zero; only a company without a dividend figure is taken as one that pays none. The weighted sum (0 to 1) is shown on a scale from 80 to 100. About half of the members have 90 or more, so 90 is the middle of the scale.

- **안전주** are the largest companies of the index after leaving out surges, stocks with less than about a year of trading data, the quarter with the heaviest swings and falls of more than 60 % from the 52-week high.
- **공격주** are the other members with a trend of at least 50 and at least the median swings. When a list is not full, the trend limit is given up first.
- A list has 5 picks, at most 2 of a sector. A pick keeps its place while it ranks among the best 12 candidates, so the lists change slowly.

The score describes, it does not predict: replayed on 2026, neither this score nor the earlier one said which stocks would do better. What improved is that 안전주 swing less than before (except on KOSDAQ) and that the lists change far less from day to day. `node tools/backtestAttractiveness.mjs` repeats the comparison, and `stocks/rationale.html` shows its result, which a test compares with the output saved in `tests/fixtures/backtest_attractiveness.txt`.

## Trend-Aware Pools & Learning

Ticker pools are stored in `pools.json`. `fetchStockInfo.js` takes picks from them only for a market that it could not rank and that has no earlier picks; such picks have no score. When `POOLS_URL` is set, `fetchStockInfo.js` downloads the remote pools and caches them in `pools-cache.json`. The cache stays fresh for `POOLS_TTL_MS` (default 24 hours). `--refresh-pools` forces a new download. If the download fails or no usable cache exists, the loader falls back to the cached copy, then to `pools.json`, and finally to a small embedded list.

`tools/buildPoolsTrendy.js` refreshes the pools using lightweight signals. It writes diagnostics to `pools-metrics.json`. It counts headlines from Google News, Yahoo Finance, Investing.com, Hanwha and FMP to give popular large-cap names higher scores. Each candidate gets an integer score from 0 to 100 (capped), with a small deterministic jitter so close matches sort apart. Pools are sorted by this score. Missing API keys or failed endpoints are logged as warnings, and the existing pools are left unchanged.

Key files:

- `pools.json` – current editable pools
- `pools-cache.json` – last successful remote download
- `pools-metrics.json` – scoring diagnostics from the generator
- `feedback.json` – learned weights. The builder applies them during pool scoring and decays them with a 14-day half-life by default. Adjust one by hand with `node tools/feedback.js --market=KOSPI --name=삼성전자 --delta=0.05`

Environment variables:

- `POOLS_URL` – remote JSON endpoint for pools (read by `fetchStockInfo.js`)
- `POOLS_TTL_MS` – how long a cached remote download stays fresh (default 24 hours)
- `FINNHUB_API_KEY`, `TWELVEDATA_API_KEY`, `FMP_KEY` (or `FMP_API_KEY`) – optional market data keys for `buildPoolsTrendy.js`
- `GLOBAL_BUDGET_MS`, `MAX_CONCURRENCY` – time budget and parallelism for `buildPoolsTrendy.js` (config defaults: 90000 ms and 3)
- `OFFLINE=1` or `--offline` – make no network calls

Run the generator manually:

```bash
node tools/buildPoolsTrendy.js
```

Examples:

```bash
# Full online
FINNHUB_API_KEY=... TWELVEDATA_API_KEY=... node tools/buildPoolsTrendy.js

# Demo / slow networks
FINNHUB_API_KEY=demo TWELVEDATA_API_KEY=demo GLOBAL_BUDGET_MS=60000 MAX_CONCURRENCY=2 node tools/buildPoolsTrendy.js

# Offline but still complete run
node tools/buildPoolsTrendy.js --offline
```

Then rebuild recommendations with a remote pools refresh:

```bash
node fetchStockInfo.js --refresh-pools --force
```

## Updating market news

`fetchNews.js` writes `data/market-news.json` with up to 12 headlines, normally six US and six Korean. It tries sources in this order:

1. The Naver news search API, which needs `NAVER_CLIENT_ID` and `NAVER_CLIENT_SECRET`. It runs two US queries (`NASDAQ`, `"S&P 500"`) and two Korean queries (`한국 금리`, `한국 증시 전망`).
2. If Naver fails or returns fewer than 8 items, RSS feeds: MarketWatch, WSJ Markets and Investing.com for US news, and two Google News Korean queries (`증시`, `코스피`).

The script fails if it gets fewer than `MIN_NEWS` items (default 8), unless `ALLOW_EMPTY_NEWS=1` is set. `SKIP_NAVER=1` skips the Naver step.

The script has no freshness check of its own. `stock-recs.yml` runs it every six hours.

```bash
node fetchNews.js
```

## Bars and valuation figures

The daily bars, market caps, PER, PBR, dividend yields, target prices and the trades of foreigners and institutions come from Naver without a key (`src/data/naverStock.js`). Bars are fetched in every run. Valuation figures are kept in `data/cache/fundamentals.json` (not committed): they are asked for again after 20 hours, and stand in for at most 14 days when Naver does not answer. `NAVER_BUDGET_MS` (default 150000) limits the time of all requests of a run, and `PRICE_BUDGET_MS` (default 120000) that of the price lookups at Yahoo and KIS after them. No figure is invented: what no answer gives is `null`. A market in which fewer than 60 % of the members could be measured keeps its previous picks without a score, and the page says so above the list. `lastUpdated` is new only when KOSPI and KOSDAQ were both ranked. Otherwise it keeps the time of the previous lists.

## Alerts

A scheduled publish that does not succeed opens a GitHub issue labelled `publish-failure` (job `report-failure` in `.github/workflows/stock-recs.yml`). Later failures add a comment to the same issue, and the next publish that succeeds closes it.

`.github/workflows/publish-watchdog.yml` runs four times a day. It opens the same issue when `lastUpdated` in `recommendations.json` is 13 hours old or more. This covers scheduled runs that never start, and runs that could not rank the Korean markets: they keep the old lists with their old time, and such an issue stays open although the publish itself succeeds. When only the AI list could not be made, the publish succeeds with the last one; an issue labelled `ai-list-old` is opened once that list is 3 days old, and closed when it is new again.

The page itself shows the data time in its header, and a notice when the data is more than 12 hours old.

## Market indexes

`fetchMarketIndexes.js` writes `data/market-indexes.json` for KOSPI, KOSDAQ, S&P 500 and NASDAQ 100. It reads the Yahoo Finance chart API and Naver's list of daily closes. Naver's list names the session of every value, so it shows when a Yahoo server answers with an older session, and it gives the price when Yahoo has none.

Values are never invented. A symbol with no live value, or only one that is older than the stored value, keeps its last good value, marked `stale: true` and `source: "cache"`. A symbol with no good value is written with `null` numbers and `source: "none"`.

Each item also carries `ret20` and `ret60` (change over 20 and 60 sessions, in percent), `high52` and `high52Date` (the highest close of the year) and `fromHigh` (distance from it, 0 or less), all from Naver's daily closes, or `null` when the closes do not settle them.

The daily change compares the price with the close of the previous session. The fetcher requests each symbol from Yahoo with `range=1d` and `range=5d` and derives that close four times: from the `range=1d` chart meta, from the daily bars of the `range=5d` chart, from Yahoo's own daily change (`regularMarketChangePercent`) in the response that gives the price, and from Naver's daily closes. The value that most of them give is written when at least two agree, or when only one has an answer. Otherwise a previous close that an earlier run settled for the same session is kept, and without one `prevClose`, `change` and `changePct` are written as `null` and the page shows no change. The file carries `prevCloseBasis: "previous-session"`. A cached `prevClose` from a file without that marker is not reused.

```bash
node fetchMarketIndexes.js            # live fetch
MARKET_INDEXES_OUT=/tmp/market-indexes.sample.json node fetchMarketIndexes.js --offline  # sample values, for layout checks only
```

`--offline` reads `data/sample_market_data.json`, and every item is marked `source: "sample"`. Set `MARKET_INDEXES_OUT` to a scratch path so the real file is not overwritten.

The S&P 500 tracks 500 large companies listed on U.S. exchanges, while the NASDAQ 100 focuses on major non‑financial companies trading on the Nasdaq exchange. Many technology giants such as Apple and Microsoft are members of both indices, so an individual stock may appear in each section of the recommendations.

## Building `stocks.html`

```bash
node src/build.js
```

The build makes no network requests. It reads and checks the data files, renders `src/template.html`, and writes `stocks.html`. A missing or invalid optional data file produces a warning. A missing `data/tags.json` fails the build unless `OFFLINE=1` is set, and a broken `data/tags.json` always fails it. Do not edit `stocks.html` by hand. Edit the template and rebuild.

For an offline build:

```bash
OFFLINE=1 node src/build.js
```

`OFFLINE=1` changes one case only. If `data/tags.json` is missing, the build reuses the existing `keyword.json` with a warning. Every other failure still exits with code 1. To get sample index values offline, run `MARKET_INDEXES_OUT=<scratch path> node fetchMarketIndexes.js --offline` instead (see "Market indexes").

The HTML layout is defined in `src/template.html`. This template represents our preferred design for `stocks.html`. Update the template and rebuild if you wish to change the page.

## Keyword cloud

The stock page shows a Korean keyword cloud. Each word opens the same Korean Google News search (or the supplied `search.ko` link) in a new tab. The page uses Korean without a language selector. `node src/build.js` writes `keyword.json` from `data/tags.json`, and `node src/keywordCloud.js` regenerates only that snapshot.

`stock-recs.yml` generates the tags with its `GPT_API` secret before the build, then commits `keyword.json` and `stocks.html`. Local builds reuse the cached Korean tags and make no GPT request. The snapshot includes up to 30 distinct Korean keywords. Sizes use positive weights, scores, or counts when available. Otherwise they follow source order, rather than claiming measured frequencies. Verify snapshot generation and clickable word rendering with `node tests/keyword_cloud.test.js`.

## Visit counting

Page visits are tracked by a Google Apps Script endpoint. `stocks.html` calls it with `?page=stocks`, and the root `index.html` with `?page=index`. Every request counts as a visit, so call it only on purpose. The response JSON contains `daily` and `total` fields.

```bash
# <exec-url> is the /exec URL in VISIT_COUNT_URL (src/template.html), without its ?page= part
curl -s "<exec-url>?page=stocks"
curl -s "<exec-url>?page=index"
```

## Ideas for improvement

- Add a dark mode toggle for better readability at night
- Provide filters to sort recommendations by sector
- Show small charts next to each index for quick visual trends
