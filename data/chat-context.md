# 사이트 참고 자료

저장소 파일에서 자동으로 만든 요약입니다. `node src/build.js`가 다시 만들며 직접 고치지 않습니다.

## 사이트 구성
- `stocks.html` (데일리 주식 리포트 자동화): Main page. Generated from `src/template.html`. Do not edit by hand.
- `stocks/rationale.html` (매력점수 계산식): Formula for the attractiveness score (매력점수).
- `stocks/index.html` (주식 시장 요약 대시보드): Summary dashboard for the markets.
- `stocks/fx_rates/index.html` (환율 대시보드): FX rate detail.
- `stocks/keywords.html` (키워드 트렌드): Keyword trend page. `stock-recs.yml` creates it if missing and commits it. `stocks.html` does not link to it.
- stocks.html 화면 순서: 주요 지수 → 최신 마켓 뉴스 → 오늘의 키워드 → 포트폴리오 추천 → AI 선정 트렌드 추천 → AI 도우미 → 환율
- The root `index.html` is the site's front page (app guides and downloads). It links to `stocks.html`, but it is not part of the stock report.

## 데이터 파일과 출처
출처: AGENTS.md의 Updating data 표입니다. 생성 스크립트 대부분은 stock-recs.yml 워크플로가 실행합니다.
- `recommendations.json` — 사용: `stocks.html`, `stocks/rationale.html`; 생성: `node fetchStockInfo.js`
- `aiselected.json` — 사용: `stocks.html`; 생성: `node airecommendations.js`
- `keyword.json` — 사용: `stocks.html`; 생성: `node src/build.js`
- `data/tags.json` — 사용: `src/build.js`; 생성: `node src/news/fetchByTicker.js --build-keywords`, `node stocks/stockKeywords.cjs`
- `data/market-news.json` — 사용: `stocks.html`; 생성: `node fetchNews.js`
- `data/market-indexes.json` — 사용: `stocks.html`; 생성: `node fetchMarketIndexes.js`
- `stocks/fx_rates/fx_rates.json`, `stocks/fx_rates/fx_history*.json` — 사용: `stocks.html`, `stocks/fx_rates/index.html`; 생성: `node fetchFxRates.js`
- `summary.json`, `summary.md`, `data/articles/<TICKER>.json` — 사용: `stocks/index.html`; 생성: `node summarize-news.js`, `node build-articles.js`
- `pools.json` — 사용: `fetchStockInfo.js`; 생성: `node tools/buildPoolsTrendy.js`
- `pools-metrics.json` — 사용: `fetchStockInfo.js`, `summarize-news.js`, `stocks/rationale.html`, `stocks.html`; 생성: `node tools/buildPoolsTrendy.js`, `node fetchReturns.js`
- `data/finance_keywords.json` — 사용: `stocks/stockKeywords.cjs`; 생성: `node stocks/generateFinanceKeywords.cjs`, `node stocks/trimFinanceKeywords.cjs`
- `data/keyword_trends.csv` — 사용: `stocks/keywords.html`; 생성: 이 저장소에 생성 스크립트 없음
- `data/trend_log.json` — 사용: `stocks/keywords.html`, `stocks/stockKeywords.cjs`; 생성: 이 저장소에 생성 스크립트 없음

## 갱신 주기
- 워크플로: `.github/workflows/stock-recs.yml` ("Stocks: build and publish recommendations")
- `0 */6 * * *` (UTC, 6시간마다 00분)
- `30 23 * * *` (UTC, 매일 23:30)
- 일일 실행은 UTC 23:30, 한국 시간 다음 날 08:30입니다.

## 용어
- 안전주: 종목은 검색 인기도, 뉴스 반응, 거래량과 20일 수익률로 고릅니다. 미국 시장에서는 시가총액이 클수록 안전주에 유리하고.
- 공격주: 최근 상승세를 더 반영하며 시가총액 2,000억 달러 이상인 종목은 제외합니다..
- 매력점수: 화면에 표시되는 종목 점수로, 80~100점 범위입니다. 네이버 검색 인기도, 수익률·변동성·거래 규모, 뉴스를 합친 종합점수(0~1)를 80~100점 구간으로 옮긴 값이며, 종목 이름이나 난수에 따른 가감은 없습니다. 값이 없으면 점수를 알 수 없다는 뜻입니다. 계산식은 `stocks/rationale.html`에 있습니다.
- 시장 지수 (4개): KOSPI, KOSDAQ, S&P 500, NASDAQ 100. 값은 data/market-indexes.json에 있습니다.
- 현재가(최근가격): 가장 최근에 가져온 가격입니다. 시장 지수 값 뒤에 '(이전 값)'이 붙으면 이번 갱신에서 실시간 값을 얻지 못해 마지막으로 얻은 값을 보여준다는 뜻입니다.

## 데이터 출처 주의
- 시가총액: S&P 500·NASDAQ 100 종목은 Yahoo 시세를 먼저 쓰고, 없으면 Finnhub 기업 프로필(profile2)을 씁니다. 어떤 출처에도 없으면 비워 두며 값을 만들지 않습니다.
- BTC 시세: Yahoo BTC-USD 일봉을 원화로 환산한 값이 기본이고, 빠진 날은 Upbit KRW-BTC 일봉 종가로 채웁니다. 최근 값이 2일 넘게 없으면 Coindesk, 그래도 오래되었으면 Naver 시세로 보충합니다. 어떤 출처에도 없는 날은 보간한 추정값입니다.
- 환율: 네이버 금융 환전 고시 환율이 기본입니다. 빈 값은 Korea Eximbank(USE_EXIM_FX_BACKUP=1이고 인증키가 있을 때), Frankfurter, exchangerate.host 순서로 채웁니다.
