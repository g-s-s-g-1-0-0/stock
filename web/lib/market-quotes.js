// Display quotes only. Leave the published candles and strategy inputs untouched.
const endpoint = 'https://polling.finance.naver.com/api/realtime'
const sessions = { OVERNIGHT: '야간', PRE_MARKET: '장전', AFTER_MARKET: '장후', POST_MARKET: '장후' }

function readQuote(row, market) {
  const us = market === 'US'
  if (row.stockExchangeType?.nationType !== (us ? 'USA' : 'KOR')) return
  if (us && row.currencyType?.code !== 'USD') return
  const ticker = us ? row.symbolCode : row.itemCode
  if (us && ![ticker, ticker + '.O', ticker + '.K'].includes(row.reutersCode)) return
  const candidates = [[row.closePrice, row.localTradedAt, '정규장']]
  const extended = row.overMarketPriceInfo
  if (us && extended) {
    candidates.push([extended.overPrice, extended.localTradedAt, sessions[extended.tradingSessionType] ?? '시간외'])
  }
  let latest
  for (const [raw, at, session] of candidates) {
    const price = Number(String(raw).replaceAll(',', ''))
    const time = Date.parse(at)
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(time) || time > Date.now() + 60000) continue
    if (latest && latest.time >= time) continue
    const currentPrice = us ? '$' + price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '₩' + price.toLocaleString('en-US')
    latest = { ticker, time, currentPrice, quoteAt: at, quoteSession: session, closed: row.marketStatus === 'CLOSE' }
  }
  return latest
}

async function fetchBatch(market, codes) {
  const path = market === 'KR' ? 'domestic' : 'worldstock'
  const response = await fetch(`${endpoint}/${path}/stock/${codes.join(',')}`, {
    signal: AbortSignal.timeout(3000), cache: 'no-store',
  })
  if (!response.ok) throw new Error(`Quote source returned ${response.status}`)
  const { datas } = await response.json()
  return datas.filter(row => codes.includes(market === 'KR' ? row.itemCode : row.reutersCode))
    .map(row => readQuote(row, market)).filter(Boolean)
}

export async function withMarketQuotes(snapshot) {
  const rows = snapshot.stocks?.rows
  if (!Array.isArray(rows) || !rows.length) return snapshot
  const batches = []
  for (const market of ['KR', 'US']) {
    const valid = market === 'KR' ? /^\d[0-9A-Z]{5}$/ : /^[A-Z][A-Z0-9.-]{0,11}$/
    const tickers = rows.filter(r => r.market === market && valid.test(r.ticker)).map(r => r.ticker)
    // US Reuters codes vary by listing venue. Only accept an exact symbol and USD.
    const codes = market === 'KR' ? tickers : tickers.flatMap(t => [t, t + '.O', t + '.K'])
    for (let i = 0; i < codes.length; i += 48) batches.push(fetchBatch(market, codes.slice(i, i + 48)))
  }
  const quotes = new Map()
  for (const result of await Promise.allSettled(batches)) {
    if (result.status !== 'fulfilled') continue
    for (const quote of result.value) {
      if (!quotes.has(quote.ticker) || quotes.get(quote.ticker).time < quote.time) quotes.set(quote.ticker, quote)
    }
  }
  const technical = { ...snapshot.technical.rows }
  const updated = rows.map(stock => {
    const quote = quotes.get(stock.ticker)
    if (!quote) return stock
    // A US regular close must not replace a later Yahoo extended-hours snapshot.
    if (stock.market === 'US' && quote.closed && quote.quoteSession === '정규장'
      && Date.parse(stock.updatedAt) > quote.time && stock.currentPrice !== '-' && stock.currentPrice !== quote.currentPrice) return stock
    const { currentPrice, quoteAt, quoteSession } = quote
    if (technical[stock.ticker]) {
      technical[stock.ticker] = { ...technical[stock.ticker], currentPrice, 현재가: currentPrice }
    }
    return { ...stock, currentPrice, quoteAt, quoteSession }
  })
  const quoteRevision = updated.map(r => r.quoteAt ? [r.ticker, r.quoteAt, r.currentPrice].join('/') : '').join('|')
  return {
    ...snapshot,
    stocks: { ...snapshot.stocks, rows: updated, meta: { ...snapshot.stocks.meta, quoteRevision } },
    technical: { ...snapshot.technical, rows: technical },
  }
}
