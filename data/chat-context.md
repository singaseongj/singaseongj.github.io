# 사이트 참고 자료

저장소 파일에서 자동으로 만든 자료입니다. `node src/build.js`가 다시 만들며 직접 고치지 않습니다. "현재 데이터"는 페이지가 읽는 데이터 파일의 값이고, 그 뒤의 섹션은 사이트 설명입니다.

## 현재 데이터
stocks.html이 읽는 데이터 파일의 값을 이 파일을 만들 때 그대로 옮겼습니다. 값이 없으면 "데이터 없음", 파일이 없거나 읽을 수 없으면 "(자료 없음)"으로 적었고, 추정하거나 만든 값은 없습니다. 시각은 한국 시간(KST)입니다.

### 포트폴리오 추천
출처: recommendations.json, 갱신 2026-12-20 12:42 KST.
형식: 이름 (티커) | 섹터 | 매력점수 | 최근가격 (기준일) | 1년 전 가격 | 5일·20일 수익률. 목록마다 매력점수가 높은 순서이며, 페이지와 같습니다.
#### KOSPI 안전주
- 현대해상 (001450.KS) | 금융 | 매력점수 93 | 최근가격 43,700원 (2026-12-18 기준) | 1년 전 30,300원 | 5일 +18.91%, 20일 +31.23%
- LG에너지솔루션 (373220.KS) | 산업재 | 매력점수 92 | 최근가격 352,500원 (2026-12-18 기준) | 1년 전 379,000원 | 5일 +6.82%, 20일 +17.70%
- SK하이닉스 (000660.KS) | 정보기술 | 매력점수 92 | 최근가격 1,225,000원 (2026-12-18 기준) | 1년 전 547,000원 | 5일 +5.15%, 20일 +10.06%
- 녹십자 (006280.KS) | 헬스케어 | 매력점수 91 | 최근가격 121,500원 (2026-12-18 기준) | 1년 전 167,000원 | 5일 +0.41%, 20일 -6.54%
- 삼성전자 (005930.KS) | 정보기술 | 매력점수 91 | 최근가격 178,100원 (2026-12-18 기준) | 1년 전 106,300원 | 5일 +1.25%, 20일 -2.73%
#### KOSPI 공격주
- 이마트 (139480.KS) | 생활소비재 | 매력점수 89 | 최근가격 68,600원 (2026-12-18 기준) | 1년 전 85,500원 | 5일 -6.41%, 20일 +7.52%
- LS ELECTRIC (010120.KS) | 산업재 | 매력점수 88 | 최근가격 154,900원 (2026-12-18 기준) | 1년 전 94,200원 | 5일 +8.40%, 20일 +41.20%
- 대덕전자 (353200.KS) | 섹터 정보 없음 | 매력점수 88 | 최근가격 84,900원 (2026-12-18 기준) | 1년 전 46,500원 | 5일 +0.35%, 20일 +14.88%
- 한화시스템 (272210.KS) | 산업재 | 매력점수 88 | 최근가격 67,000원 (2026-12-18 기준) | 1년 전 54,300원 | 5일 +2.92%, 20일 +43.62%
- 두산퓨얼셀 (336260.KS) | 섹터 정보 없음 | 매력점수 87 | 최근가격 29,550원 (2026-12-18 기준) | 1년 전 30,100원 | 5일 +6.49%, 20일 +23.13%
#### KOSDAQ 안전주
- 다우데이타 (032190.KQ) | 섹터 정보 없음 | 매력점수 91 | 최근가격 24,750원 (2026-12-18 기준) | 1년 전 19,650원 | 5일 +29.85%, 20일 +60.71%
- 루닛 (328130.KQ) | 헬스케어 | 매력점수 89 | 최근가격 19,850원 (2026-12-18 기준) | 1년 전 18,936원 | 5일 +19.79%, 20일 +22.38%
- 고영 (098460.KQ) | 정보기술 | 매력점수 88 | 최근가격 26,100원 (2026-12-18 기준) | 1년 전 23,700원 | 5일 +9.43%, 20일 +21.11%
- 알테오젠 (196170.KQ) | 헬스케어 | 매력점수 88 | 최근가격 182,400원 (2026-12-18 기준) | 1년 전 344,615원 | 5일 +8.12%, 20일 +4.59%
- 카카오게임즈 (293490.KQ) | 커뮤니케이션서비스 | 매력점수 86 | 최근가격 11,290원 (2026-12-18 기준) | 1년 전 15,430원 | 5일 -12.68%, 20일 -11.93%
#### KOSDAQ 공격주
- 제이앤티씨 (204270.KQ) | 섹터 정보 없음 | 매력점수 89 | 최근가격 21,850원 (2026-12-18 기준) | 1년 전 20,150원 | 5일 +27.11%, 20일 +35.38%
- 프로티나 (468530.KQ) | 섹터 정보 없음 | 매력점수 89 | 최근가격 83,200원 (2026-12-18 기준) | 1년 전 96,300원 | 5일 +23.26%, 20일 +42.22%
- HK이노엔 (195940.KQ) | 섹터 정보 없음 | 매력점수 88 | 최근가격 42,450원 (2026-12-18 기준) | 1년 전 51,900원 | 5일 +5.47%, 20일 +9.97%
- 와이씨 (232140.KQ) | 섹터 정보 없음 | 매력점수 88 | 최근가격 16,420원 (2026-12-18 기준) | 1년 전 13,790원 | 5일 +22.63%, 20일 +11.70%
- 씨젠 (096530.KQ) | 섹터 정보 없음 | 매력점수 87 | 최근가격 25,900원 (2026-12-18 기준) | 1년 전 24,600원 | 5일 +2.98%, 20일 +8.14%
#### S&P 500 안전주
- American Water Works (AWK) | Utilities | 매력점수 91 | 최근가격 153.86달러 (2026-12-20 기준) | 1년 전 130.25달러 | 5일 -2.55%, 20일 +3.76%
- Copart (CPRT) | Industrials | 매력점수 91 | 최근가격 32.31달러 (2026-12-20 기준) | 1년 전 39.07달러 | 5일 +0.91%, 20일 +4.70%
- Coca-Cola Company (The) (KO) | Consumer Staples | 매력점수 90 | 최근가격 93.38달러 (2026-12-20 기준) | 1년 전 70.06달러 | 5일 -0.85%, 20일 -2.82%
- Moody's Corporation (MCO) | Financials | 매력점수 90 | 최근가격 471.27달러 (2026-12-20 기준) | 1년 전 503.08달러 | 5일 -0.78%, 20일 -0.12%
- Thermo Fisher Scientific (TMO) | Healthcare | 매력점수 90 | 최근가격 712.39달러 (2026-12-20 기준) | 1년 전 567.83달러 | 5일 +6.11%, 20일 +3.43%
#### S&P 500 공격주
- Baxter International (BAX) | Healthcare | 매력점수 91 | 최근가격 25.75달러 (2026-12-20 기준) | 1년 전 18.96달러 | 5일 +0.63%, 20일 +1.42%
- Healthpeak Properties (DOC) | Real Estate | 매력점수 91 | 최근가격 20.27달러 (2026-12-20 기준) | 1년 전 15.99달러 | 5일 +1.15%, 20일 +5.63%
- Qnity Electronics (Q) | Information Technology | 매력점수 91 | 최근가격 115.69달러 (2026-12-20 기준) | 1년 전 79.70달러 | 5일 +8.91%, 20일 +1.81%
- Solventum (SOLV) | Health Care | 매력점수 91 | 최근가격 88.56달러 (2026-12-20 기준) | 1년 전 81.59달러 | 5일 +5.87%, 20일 +3.22%
- Bunge Global (BG) | Consumer Staples | 매력점수 90 | 최근가격 87.03달러 (2026-12-20 기준) | 1년 전 91.47달러 | 5일 -0.94%, 20일 -5.14%
#### NASDAQ 100 안전주
- Cadence Design Systems (CDNS) | Information Technology | 매력점수 91 | 최근가격 324.33달러 (2026-12-20 기준) | 1년 전 314.91달러 | 5일 +8.01%, 20일 +6.38%
- Copart (CPRT) | Industrials | 매력점수 91 | 최근가격 32.31달러 (2026-12-20 기준) | 1년 전 39.07달러 | 5일 +0.91%, 20일 +4.70%
- Palo Alto Networks (PANW) | Information Technology | 매력점수 91 | 최근가격 487.45달러 (2026-12-20 기준) | 1년 전 186.88달러 | 5일 +10.83%, 20일 +34.76%
- Intuitive Surgical (ISRG) | Health Care | 매력점수 90 | 최근가격 417.49달러 (2026-12-20 기준) | 1년 전 572.47달러 | 5일 +3.68%, 20일 +2.52%
- Gilead Sciences (GILD) | Health Care | 매력점수 89 | 최근가격 156.56달러 (2026-12-20 기준) | 1년 전 124.29달러 | 5일 -5.82%, 20일 -5.99%
#### NASDAQ 100 공격주
- NXP Semiconductors (NXPI) | Information Technology | 매력점수 91 | 최근가격 273.59달러 (2026-12-20 기준) | 1년 전 226.27달러 | 5일 +8.57%, 20일 +8.67%
- Idexx Laboratories (IDXX) | Health Care | 매력점수 90 | 최근가격 710.73달러 (2026-12-20 기준) | 1년 전 700.34달러 | 5일 +0.02%, 20일 +3.06%
- Old Dominion Freight Line (ODFL) | Industrials | 매력점수 90 | 최근가격 168.94달러 (2026-12-20 기준) | 1년 전 157.39달러 | 5일 -0.11%, 20일 -2.81%
- Amgen (AMGN) | Health Care | 매력점수 89 | 최근가격 475.54달러 (2026-12-20 기준) | 1년 전 327.38달러 | 5일 +0.68%, 20일 +8.37%
- O'Reilly Automotive (ORLY) | Consumer Discretionary | 매력점수 89 | 최근가격 86.23달러 (2026-12-20 기준) | 1년 전 91.00달러 | 5일 -4.81%, 20일 -6.89%

### 주요 지수
출처: data/market-indexes.json, 갱신 2026-12-20 12:43 KST. 전일 대비는 전 거래일 종가와 비교한 등락률입니다.
- KOSPI: 5,150.48 pt, 전일 대비 -0.06% (시세 시각 2026-12-18 20:05 KST)
- KOSDAQ: 746.92 pt, 전일 대비 +0.47% (시세 시각 2026-12-18 20:05 KST)
- S&P 500: 7,301.33 pt, 전일 대비 +1.46% (시세 시각 2026-12-19 06:40 KST)
- NASDAQ 100: 27,826.76 pt, 전일 대비 +1.53% (시세 시각 2026-12-19 07:15 KST)

### 환율
출처: stocks/fx_rates/fx_rates.json, 갱신 2026-12-20 12:42 KST. 페이지 아래쪽 환율 띠에 나오는 값입니다.
- 1 USD = 1,349.9원
- 100 JPY = 835.72원
- 1 EUR = 1,448.31원
- 1 CNY = 200.64원
- 1 GBP = 1,726.52원
- 1 HKD = 172.3원
- Gold (1 g) = 159,048.43원
- Bitcoin (1 BTC) = 62,423,486.78원
- S&P 500 (USD index) = 7,301.33 pt
- KOSPI (KR index) = 5,150.48 pt

### AI 선정 트렌드 추천
출처: aiselected.json. AI 모델에게 요즘 화제인 종목을 물어 받은 목록입니다(airecommendations.js). 사이트의 시세나 매력점수로 계산한 것이 아니고, 파일에 만든 시각이 없어 언제 만든 목록인지 알 수 없습니다.
#### 국내 증시
1. 삼성전자 (005930, KRX): 반도체 및 스마트폰 시장의 리더십 강화
2. 카카오 (035720, KRX): 디지털 플랫폼 및 메신저 서비스의 성장
3. 네이버 (035420, KRX): 검색 엔진 및 광고 사업의 확장
4. 셀트리온 (068270, KRX): 바이오 의약품의 글로벌 시장 진출
5. LG화학 (051910, KRX): 전기차 배터리 및 화학 산업의 혁신
6. 포스코홀딩스 (005490, KRX): 친환경 철강 생산 및 지속 가능성
7. 신한금융지주 (055550, KRX): 금융 서비스의 디지털 혁신
8. 하이닉스 (000660, KRX): 메모리 반도체 시장의 수요 증가
9. 아모레퍼시픽 (090430, KRX): 뷰티 및 화장품 시장의 글로벌 확장
10. LG유플러스 (032640, KRX): 5G 네트워크 및 통신 서비스의 발전
#### 미국 증시
1. Nvidia Corporation (NVDA, NASDAQ): AI 및 그래픽 처리 기술의 선두주자
2. Tesla, Inc. (TSLA, NASDAQ): 전기차 및 지속 가능한 에너지의 혁신
3. Meta Platforms, Inc. (META, NASDAQ): 소셜 미디어 및 메타버스의 성장
4. Microsoft Corporation (MSFT, NASDAQ): 클라우드 컴퓨팅 및 AI 솔루션의 발전
5. Amazon.com, Inc. (AMZN, NASDAQ): 전자상거래 및 클라우드 서비스의 성장
6. Alphabet Inc. (GOOGL, NASDAQ): 검색 엔진 및 광고 시장의 지배력
7. Salesforce, Inc. (CRM, NYSE): 클라우드 기반 CRM 솔루션의 수요 증가
8. Adobe Inc. (ADBE, NASDAQ): 디지털 콘텐츠 제작 및 소프트웨어의 혁신
9. Ford Motor Company (F, NYSE): 전기차 및 자율주행 기술의 발전
10. Unity Software Inc. (U, NYSE): 게임 및 AR/VR 기술의 성장

### 최신 마켓 뉴스
출처: data/market-news.json, 수집 2026-12-20 12:42 KST. 페이지에 나오는 순서대로 전체 12개 중 앞의 8개입니다. 기사별 발행 시각은 파일에 없고, 괄호 안은 기사 링크의 도메인입니다. 제목은 외부 기사 제목을 그대로 옮긴 것입니다.
1. Hyperliquid SOXL Contract Trades Below Cash Close at $45.01 (econotimes.com)
2. Anthropic Shares Close at $155.07 Before Nasdaq 100 Addition (econotimes.com)
3. Binance Schedules Gold, Silver and Equity-Linked Perpetuals for Dec. 21 (econotimes.com)
4. [분석] 세레브라스, 클라우드 매출 3.7배 늘었지만…주가는 공모가보다... (thefairnews.co.kr)
5. [뉴욕증시 주간결산] AI주 사흘 반등에 나스닥 5.5%↑…엔비디아 10.7%·오... (thefairnews.co.kr)
6. 美, 주식↔토큰주식 실시간 전환 허용…불리시 내년초부터 24시간 바뀌... (n.news.naver.com)
7. 이재명 대통령 "한은 지방이전, 이제 와서 '나만 빼고'?" 연일 압박 (n.news.naver.com)
8. [SEOUL NOW] 한은 이전 논란 속 싱가포르 제친 ‘세계 5위’ 서울…금융... (n.news.naver.com)

### 오늘의 키워드
출처: keyword.json, 생성 2026-12-20 12:43 KST. 페이지 "오늘의 키워드"에서 가중치가 큰 순서로 10개입니다.
- 나스닥100 편입 수급, 앤트로픽 편입 전 매수세, AI 대형주 반등 트레이드, 토큰화 주식 24시간 거래, 주식↔토큰 실시간 전환, 금 무기한선물 상장, 은 무기한선물 상장, 주식 연계 무기한선물 확대, 한국은행 이전 리스크, 원달러 환율 변동성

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
- `data/chat-context.md` — 사용: `stocks.html`, `singaseong-chat`; 생성: `node src/build.js`
- `stocks/fx_rates/fx_rates.json`, `stocks/fx_rates/fx_history*.json` — 사용: `stocks.html`, `stocks/fx_rates/index.html`; 생성: `node fetchFxRates.js`
- `summary.json`, `summary.md`, `data/articles/<TICKER>.json` — 사용: `stocks/index.html`; 생성: `node summarize-news.js`, `node build-articles.js`
- `pools.json` — 사용: `fetchStockInfo.js`; 생성: `node tools/buildPoolsTrendy.js`
- `pools-metrics.json` — 사용: `fetchStockInfo.js`, `summarize-news.js`, `stocks/rationale.html`; 생성: `node tools/buildPoolsTrendy.js`, `node fetchReturns.js`
- `data/finance_keywords.json` — 사용: `stocks/stockKeywords.cjs`; 생성: `node stocks/generateFinanceKeywords.cjs`, `node stocks/trimFinanceKeywords.cjs`
- `data/keyword_trends.csv` — 사용: `stocks/keywords.html`; 생성: 이 저장소에 생성 스크립트 없음
- `data/trend_log.json` — 사용: `stocks/keywords.html`, `stocks/stockKeywords.cjs`; 생성: 이 저장소에 생성 스크립트 없음

## 갱신 주기
- 워크플로: `.github/workflows/stock-recs.yml` ("Stocks: build and publish recommendations")
- `0 */6 * * *` (UTC, 6시간마다 00분)
- `30 23 * * *` (UTC, 매일 23:30)
- 일일 실행은 UTC 23:30, 한국 시간 다음 날 08:30입니다.

## 용어
- 포트폴리오 추천 안내문(페이지에 표시되는 글): 종목은 검색 인기도, 뉴스 반응, 거래량과 20일 수익률로 고릅니다. 미국 시장에서는 시가총액이 클수록 안전주에 유리하고, 공격주는 최근 상승세를 더 반영하며 시가총액 2,000억 달러 이상인 종목은 제외합니다.
- 안전주: 시장마다 주로 pools.json의 안전주 후보에서, 검색 인기도·뉴스 반응·거래량·20일 수익률로 순위를 매겨 위에서부터 고릅니다. 미국(S&P 500·NASDAQ 100) 목록에서는 시가총액이 클수록 순위가 올라가고, 시가총액 1,000억 달러 이상인 대형주도 후보에 들어갑니다. 국내(KOSPI·KOSDAQ) 목록의 순위에는 시가총액이 반영되지 않습니다.
- 공격주: 주로 pools.json의 공격주 후보에서 같은 기준으로 고르며, 같은 시장의 안전주에 뽑힌 종목은 빠집니다. 미국 목록에서는 시가총액이 클수록 순위가 내려가고 최근 상승세(20일 수익률 등)를 더 반영하며, 시가총액 2,000억 달러 이상인 종목은 제외합니다. 국내 목록의 순위에는 시가총액이 반영되지 않습니다.
- 안전주·공격주 참고: 두 목록 모두 변동성(가격이 오르내리는 폭)으로 고르지 않으므로, 안전주라도 손실 위험이 작다는 뜻은 아닙니다. 공격주 후보가 안전주 기준 점수에서 안전주 목록의 가장 낮은 종목보다 높으면 둘의 자리를 바꾸기도 합니다.
- 매력점수: 화면에 표시되는 종목 점수로, 80~100점 범위입니다. 네이버 검색 인기도, 수익률·변동성·거래 규모, 뉴스를 합친 종합점수(0~1)를 80~100점 구간으로 옮긴 값이며, 종목 이름이나 난수에 따른 가감은 없습니다. 값이 없으면 점수를 알 수 없다는 뜻입니다. 계산식은 `stocks/rationale.html`에 있습니다.
- 5일·20일 수익률: 추천 종목마다 같은 갱신에서 받은 일봉으로, 최근 종가를 5거래일·20거래일 전 종가와 비교한 변동률(%)입니다. 페이지에서는 종목에 마우스를 올리면 보입니다.
- 시장 지수 (4개): KOSPI, KOSDAQ, S&P 500, NASDAQ 100. 값은 data/market-indexes.json에 있습니다.
- 현재가(최근가격): 가장 최근에 가져온 가격입니다. 추천 종목 옆에는 매력점수 / 최근가격 / 1년 전 가격 순서로 표시됩니다. 시장 지수 값 뒤에 '(이전 값)'이 붙으면 이번 갱신에서 실시간 값을 얻지 못해 마지막으로 얻은 값을 보여준다는 뜻입니다.

## 데이터 출처 주의
- 시가총액: S&P 500·NASDAQ 100 종목은 Yahoo 시세를 먼저 쓰고, 없으면 Finnhub 기업 프로필(profile2)을 씁니다. 어떤 출처에도 없으면 비워 두며 값을 만들지 않습니다.
- BTC 시세: Yahoo BTC-USD 일봉을 원화로 환산한 값이 기본이고, 빠진 날은 Upbit KRW-BTC 일봉 종가로 채웁니다. 최근 값이 2일 넘게 없으면 Coindesk, 그래도 오래되었으면 Naver 시세로 보충합니다. 어떤 출처에도 없는 날은 보간한 추정값입니다.
- 환율: 네이버 금융 환전 고시 환율이 기본입니다. 빈 값은 Korea Eximbank(USE_EXIM_FX_BACKUP=1이고 인증키가 있을 때), Frankfurter, exchangerate.host 순서로 채웁니다.
