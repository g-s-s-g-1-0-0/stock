import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import handler from '../api/app-data.js'

afterEach(() => mock.restoreAll())

function response() {
  return {
    headers: {},
    setHeader(key, value) { this.headers[key] = value },
    end(body) { this.body = JSON.parse(body) },
  }
}

test('each reload resolves the current head and reads all six files at that revision', async () => {
  let revision = 'a'.repeat(40)
  const reads = []
  mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/commits/')) return Response.json({ sha: revision })
    reads.push(url)
    return Response.json({ rows: [], meta: { updatedAt: revision } })
  })
  for (const sha of ['a'.repeat(40), 'b'.repeat(40)]) {
    revision = sha
    const res = response()
    await handler({ method: 'GET' }, res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.body.sourceRevision, sha)
    assert.equal(Object.keys(res.body).length, 7)
    for (const payload of Object.values(res.body).filter((value) => typeof value === 'object')) {
      assert.equal(payload.meta.updatedAt, sha)
    }
    assert.ok(reads.slice(-6).every((url) => url.includes(`/${sha}/web/public/api/`)))
  }
})

test('a failed file returns an error instead of a partial or previous snapshot', async () => {
  mock.method(console, 'error', () => {})
  mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40) })
    if (url.includes('technical.json')) return new Response('', { status: 503 })
    return Response.json({ rows: [] })
  })
  const res = response()
  await handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 502)
  assert.deepEqual(Object.keys(res.body), ['error'])
})

test('the authenticated fallback keeps the same immutable revision', async () => {
  const sha = 'c'.repeat(40)
  const fallbackUrls = []
  mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/commits/')) return Response.json({ sha })
    if (url.includes('raw.githubusercontent.com')) return new Response('', { status: 429 })
    fallbackUrls.push(url)
    return Response.json({ rows: [] })
  })
  const res = response()
  await handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(fallbackUrls.length, 6)
  assert.ok(fallbackUrls.every((url) => url.endsWith(`?ref=${sha}`)))
})

test('reuse is allowed only after checking that the head is still current', async () => {
  const sha = 'd'.repeat(40)
  let headReads = 0
  let fileReads = 0
  mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/commits/')) {
      headReads += 1
      return Response.json({ sha })
    }
    fileReads += 1
    return Response.json({ rows: [] })
  })
  for (let reload = 0; reload < 2; reload += 1) {
    const res = response()
    await handler({ method: 'GET' }, res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.sourceRevision, sha)
  }
  assert.equal(headReads, 2)
  assert.equal(fileReads, 6)
})

test('a raw network failure reaches the fallback at the same revision', async () => {
  const sha = 'e'.repeat(40)
  let fallbackReads = 0
  mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/commits/')) return Response.json({ sha })
    if (url.includes('raw.githubusercontent.com')) throw new TypeError('fetch failed')
    fallbackReads += 1
    assert.ok(url.endsWith(`?ref=${sha}`))
    return Response.json({ rows: [] })
  })
  const res = response()
  await handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(fallbackReads, 6)
})

test('a temporary head failure recovers without returning a loading error', async () => {
  const sha = 'f'.repeat(40)
  let attempts = 0
  mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/commits/')) {
      attempts += 1
      return attempts === 1 ? new Response('', { status: 503 }) : Response.json({ sha })
    }
    return Response.json({ rows: [] })
  })
  const res = response()
  await handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(attempts, 2)
})

test('head lookup retries a body connection failure after successful headers', async () => {
  const sha = '1'.repeat(40)
  let heads=0
  mock.method(globalThis,'fetch',async(url)=>{
    if(url.includes('/commits/')) {
      if (++heads===1) return new Response(new ReadableStream({start(c){c.error(new TypeError('terminated'))}}))
      return Response.json({sha})
    }
    return Response.json({rows:[]})
  })
  const res=response()
  await handler({method:'GET'},res)
  assert.equal(res.statusCode,200)
  assert.equal(res.body.sourceRevision,sha)
  assert.equal(heads,2)
})

test('update displayed prices on the same revision without changing candles or caching failed quotes', async () => {
  const sha = '7'.repeat(40)
  const prices = [
    { ticker: '005930', market: 'KR', currentPrice: '₩100' },
    { ticker: 'AAPL', market: 'US', currentPrice: '$10.00' },
  ]
  let offline = false
  mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/commits/')) return Response.json({ sha })
    if (url.endsWith('/stocks.json')) return Response.json({ rows: prices })
    if (url.endsWith('/technical.json')) return Response.json({ rows: { AAPL: { 'C - Close': '$10.00' } } })
    if (!url.includes('naver.com')) return Response.json({ rows: [] })
    if (offline) throw Error('offline')
    const kr = url.includes('domestic')
    return Response.json({ datas: [{
      itemCode: '005930', symbolCode: 'AAPL', reutersCode: 'AAPL.O',
      stockExchangeType: { nationType: kr ? 'KOR' : 'USA' }, currencyType: { code: 'USD' },
      localTradedAt: '2025-12-18T16:00:00-05:00', closePrice: kr ? '1,234' : '13.55',
      overMarketPriceInfo: { tradingSessionType: 'OVERNIGHT', overPrice: '14.22', localTradedAt: '2025-12-18T23:00:00-05:00' },
    }] })
  })
  const res = response()
  await handler({ method: 'GET' }, res)
  assert.deepEqual(res.body.stocks.rows.map(r => r.currentPrice), ['₩1,234', '$14.22'])
  assert.equal(res.body.stocks.rows[1].quoteSession, '야간')
  assert.equal(res.body.technical.rows.AAPL.현재가, '$14.22')
  assert.equal(res.body.technical.rows.AAPL['C - Close'], '$10.00')
  offline = true
  await handler({ method: 'GET' }, res)
  assert.deepEqual(res.body.stocks.rows, prices)
  assert.equal(res.body.technical.rows.AAPL.현재가, undefined)
})
