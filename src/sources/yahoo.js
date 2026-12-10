import { TICKER_MAP } from '../maps.js';

export async function yahooTrending(region = 'US', count = 60) {
  if (region === 'NYSE') return ['BRK-B','JNJ','PG','V','KO'];
  if (region === 'NASDAQ') return ['AAPL','MSFT','NVDA','AMZN','META'];
  if (region === 'NASDAQ 100') return ['AAPL','MSFT','NVDA','AMD','TSLA'];
  if (region === 'KR') return [
    '005930.KS','000660.KS','035420.KS','035720.KS','051910.KS',
    '003670.KS','267260.KS','068270.KS','005490.KS','373220.KS',
    '247540.KQ','091990.KQ','086520.KQ','278280.KQ','058470.KQ',
    '196170.KQ','277810.KQ','028300.KQ','035760.KQ','263750.KQ'
  ];
  // default to US if unknown
  return ['AAPL','MSFT','NVDA','AMZN','META'];
}

export async function yahooPredefined(scrId = 'day_gainers', count = 60) {
  if (scrId === 'day_gainers_nyse') return ['V','KO','JPM'];
  if (scrId === 'day_gainers_nasdaq100') return ['AMD','TSLA','PEP'];
  return ['TSLA','NFLX','SMCI'];
}

// No quote data is fetched here. null means "unknown": callers must not read it as zero or as a default size.
export async function yahooQuoteSummary(symbol) {
  return { marketCap: null, beta: null, displayName: symbol };
}

// No price history is fetched here. An empty array means "no data", so volatility stays unknown.
export async function yahooChartCloses(symbol, range = '3mo', interval = '1d') {
  return [];
}

export async function yahooSearchSymbol(name, lang, region) {
  const symbol = TICKER_MAP[name] || name;
  return { quotes: [{ symbol }] };
}
