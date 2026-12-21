import test from 'node:test'
import assert from 'node:assert/strict'
import { calculateAccountPortfolio as calculate, combineAccountPortfolios, accountTradeKey } from '../src/accountAllocation.mjs'

const trade = (ticker, overrides = {}) => ({ slotId: ticker, ticker, name: ticker, investmentType: 'swing',
  strategy: '3. 정상장 볼린저 워시아웃', buyDate: '2026.10.15', buyPrice: '$100', currentPrice: '$100',
  status: '보유 중', sellDate: '보유 중', sellPrice: '-', riskGroup: ticker, ...overrides })
const settings = (overrides = {}, allocation = {}) => ({ initialCapital: 10000000, amount: 0,
  allocationByInvestmentType: { swing: {slotCount: 2, slotPercents: [10,10], megaTrendOnly: false, ...allocation}}, ...overrides })
const calc = (rows, config = settings(), stocks = [], trends = []) => calculate(rows, stocks, trends, config, 'swing', undefined, '2026-10-17T00:00:00Z')

test('slot overflow becomes deferred everywhere, including QQQ QLD UBER; replay is idempotent', () => {
  const result = calc(['AAA','BBB','QQQ','QLD','UBER'].map((t) => trade(t)))
  assert.equal(result.trades.filter((t) => t.status === '보유 중').length, 2)
  for (const t of result.trades.filter((t) => ['QQQ','QLD','UBER'].includes(t.ticker))) {
    assert.equal(t.status, '매수 보류'); assert.equal(t.investmentAmount, 0); assert.equal(t.sellDate, '-')
    assert.match(t.allocationReason, /2슬롯/)
  }
  assert.equal(result.openInvestmentAmount, 2000000)
  assert.equal(result.totalAsset, 10000000)
  assert.deepEqual(calc(result.trades).trades, result.trades)
})

test('cash, industry cap, duplicate ticker, zero weight and explicit zero have actionable reasons', () => {
  assert.match(calc([trade('A')], settings({initialCapital:0})).trades[0].allocationReason, /현금/)
  assert.match(calc(['A','B','C'].map((t) => trade(t,{riskGroup:'반도체'})),settings({}, {slotCount:3,slotPercents:[10,10,10]})).trades[2].allocationReason, /산업/)
  const duplicate = calc([trade('A'),trade('A',{slotId:'A2'})]).trades[1]
  assert.equal(duplicate.status, '매수 보류'); assert.match(duplicate.allocationReason, /동일 종목/)
  assert.equal(calc([trade('A')],settings({}, {slotPercents:[0,10]})).trades[0].status, '매수 보류')
  const zero = calc([trade('A',{investmentAmount:0})])
  assert.deepEqual(calc(zero.trades).trades, zero.trades)
  assert.equal(zero.trades[0].investmentAmount, 0)
})

test('mega trend filter and leveraged allocation use the same historical week', () => {
  assert.match(calc([trade('QQQ')],settings({}, {megaTrendOnly:true})).trades[0].allocationReason, /시장 트렌드 데이터 없음/)
  const stocks = [{ticker:'USD',name:'ProShares Ultra Semiconductors',industry:'AI 반도체 ETF'}]
  const trends = [{date:'2026.10.12',availableAt:'2026-10-12T11:00:00Z',ranks:['AI 반도체 | 상승']}]
  const result = calc([trade('USD',{name:'ProShares Ultra Semiconductors'})],settings({}, {megaTrendOnly:true}),stocks,trends)
  assert.equal(result.trades[0].investmentAmount,500000)
  assert.equal(result.trades[0].recommendedAllocationPercent,5)
})

test('deferred signals consume no cash or slots, and closed trades never reopen on replay', () => {
  const pending = trade('A',{status:'매수 보류',sellDate:'-',allocationReason:'서버 한도'})
  const result = calc([pending,trade('B')])
  assert.equal(result.trades[0].investmentAmount,0)
  assert.equal(result.trades[1].investmentAmount,1000000)
  const closed = {...result.trades[1],status:'익절',sellDate:'2026.10.16',returnPct:10}
  const replay = calc([closed])
  assert.equal(replay.trades[0].status,'익절')
  assert.equal(replay.cash,10100000)
  assert.equal(replay.realizedProfitAmount,100000)
  assert.deepEqual(calc(replay.trades).trades,replay.trades)
})

test('manual requested amount survives save/reload and scheduled cash respects UTC dates', () => {
  const first=calc([trade('A',{manualEntry:true,investmentAmount:200000})])
  assert.equal(first.trades[0].allocationRequestedAmount,200000)
  assert.deepEqual(calc(first.trades).trades,first.trades)
  const result=calc([trade('A',{buyDate:'2026.09.30'})],settings({initialCapital:0,amount:1000000,dayOfMonth:1}))
  assert.equal(result.trades[0].status,'매수 보류')
  assert.equal(result.cash,1000000)
})

test('closing a deferred signal never invents an investment or releases another position', () => {
  const pending = calc([trade('A',{status:'매수 보류',sellDate:'-'})]).trades[0]
  const closed = {...pending,status:'손절',sellDate:'2026.10.16',returnPct:-10}
  const result = calc([trade('A',{slotId:'actual',buyDate:'2026.10.14'}),closed,
    trade('A',{slotId:'later',buyDate:'2026.10.17'})])
  assert.equal(result.trades[1].investmentAmount,0)
  assert.equal(result.trades[2].status,'매수 보류')
  assert.match(result.trades[2].allocationReason,/동일 종목/)
  assert.equal(result.realizedProfitAmount,0)
})

test('legacy and strategy-free records share the exact display amount key', () => {
  for (const strategy of ['B. 기존 전략', '직접 기입: 전략과 무관', '3. 정상장 볼린저 워시아웃']) {
    const row = trade('A',{slotId:undefined,strategy})
    const summary = calc([row])
    assert.equal(summary.amountByTradeKey.get(accountTradeKey(row)),1000000)
    assert.equal(accountTradeKey(row).split('-').at(-2),strategy.startsWith('B') ? '1' : strategy.slice(0,1))
  }
})

test('latest quotes value restored and manual investing records consistently', () => {
  for (const flag of ['collectingEntry', 'collectingSystemEntry']) {
    const row = trade('VOO', { investmentType: 'long_term', [flag]: true,
      investmentAmount: 900000, buyPrice: '$100', currentPrice: '$100' })
    for (const [quote, expected] of [['$110',90000], ['$90',-90000]]) {
      const result = calculate([row], [{ticker:'VOO',currentPrice:quote}], [], settings(), 'long_term', undefined, '2026-10-17T00:00:00Z')
      assert.equal(result.unrealizedProfitAmount, expected)
      assert.equal(result.profitAmount, expected)
      assert.equal(result.positionValue, 900000 + expected)
    }
  }
})

test('missing current quotes fall back to a valid stored quote; closed returns stay realized', () => {
  const row = trade('VOO', { investmentAmount: 1000000, currentPrice: '$110' })
  for (const quote of [undefined, '-', '', '$0', 'Infinity']) {
    assert.equal(calc([row], settings(), [{ticker:'VOO',currentPrice:quote}]).profitAmount, 100000)
  }
  const closed = {...row,status:'익절',sellDate:'2026.10.16',returnPct:10}
  assert.equal(calc([closed],settings(),[{ticker:'VOO',currentPrice:'$150'}]).realizedProfitAmount,100000)
})


test('combined accounts preserve independent allocations and weight returns by invested principal', () => {
  const first = calc([trade('A', {investmentAccountId: 'default', currentPrice: '$110'})])
  const second = calc([trade('A', {investmentAccountId: 'isa', currentPrice: '$90'})], settings({initialCapital:20000000}))
  const combined = combineAccountPortfolios([first, second])
  assert.equal(combined.trades.length, 2)
  assert.equal(combined.amountByTradeKey.size, 2)
  assert.equal(combined.amountByTradeKey.get(accountTradeKey(first.trades[0])), 1000000)
  assert.equal(combined.amountByTradeKey.get(accountTradeKey(second.trades[0])), 2000000)
  assert.equal(combined.cash, first.cash + second.cash)
  assert.equal(combined.totalAsset, first.totalAsset + second.totalAsset)
  assert.equal(combined.profitAmount, first.profitAmount + second.profitAmount)
  assert.ok(Math.abs(combined.profitRate - combined.profitAmount / combined.cumulativeInvestmentAmount * 100) < 1e-10)
  assert.notEqual(accountTradeKey(first.trades[0]), accountTradeKey(second.trades[0]))
  assert.deepEqual(combineAccountPortfolios([]).trades, [])
  assert.equal(combineAccountPortfolios([]).profitRate, 0)
})

test('system collecting signals cannot overdraw cash, but recorded purchases keep their amount', () => {
  const config = settings({ initialCapital: 1000000 })
  const first = trade('A', { collectingSystemEntry: true, investmentAmount: 600000 })
  const second = trade('B', { collectingSystemEntry: true, investmentAmount: 600000, buyDate: '2026.10.16' })
  const summarize = (rows) => calculate(rows, [], [], config, 'long_term', undefined, '2026-10-17T00:00:00Z')
  const result = summarize([first, second])

  assert.equal(result.cash, 400000)
  assert.equal(result.openInvestmentAmount, 600000)
  assert.equal(result.trades[1].status, '매수 보류')
  assert.match(result.trades[1].allocationReason, /현금 부족/)
  assert.deepEqual(summarize(result.trades).trades, result.trades)

  const recorded = summarize([first, { ...second, collectingSystemEntry: false, collectingEntry: true }])
  assert.equal(recorded.cash, -200000)
  assert.equal(recorded.trades[1].investmentAmount, 600000)
})

test('same-day exits settle once and free the slot by the next trading date', () => {
  const first = trade('A', {sellDate:'2026-10-15', status:'익절', returnPct:10})
  const second = trade('B', {buyDate:'2026.10.16'})
  const summary = calc([first, second], settings({}, {slotCount:1, slotPercents:[10]}))
  assert.equal(summary.realizedProfitAmount, 100000)
  assert.equal(summary.trades[1].investmentAmount, 1010000)
  assert.equal(summary.cash, 9090000)
  assert.equal(summary.totalAsset, 10100000)
})

test('public preview preserves published amounts and deferrals while repricing open trades', () => {
  const rows = [trade('A',{investmentAmount:750000}), trade('B',{investmentAmount:0,status:'매수 보류',sellDate:'-'})]
    .map(row=>({...row,allocationSource:'account',allocationSignalStatus:'보유 중'}))
  const summary = calculate(rows, [{ticker:'A',currentPrice:'$110'}], [], settings(), 'swing', undefined, '2026-10-17', true)
  assert.deepEqual(summary.trades, rows)
  assert.equal(summary.cash,9250000)
  assert.equal(summary.totalAsset,10075000)
  assert.equal(calc(rows).trades[1].investmentAmount,1000000)
})

test('the morning signal cannot use the afternoon report, even after a replay', () => {
  const config = settings({}, {megaTrendOnly:true})
  const stocks = [{ticker:'005380',industry:'전기차'}]
  const morning = trade('005380',{buyDate:'2026.12.21',buyTimestamp:'2026-12-21T09:57:25+09:00'})
  const report = {date:'2026.12.21',availableAt:'2026-12-21T06:38:43Z',ranks:['전기차·배터리']}
  for (const availableAt of [report.availableAt,undefined,'invalid']) {
    const held = calc([morning],config,stocks,[{...report,availableAt}]).trades[0]
    assert.equal(held.status,'매수 보류')
    assert.equal(held.investmentAmount,0)
    assert.equal(calc([held],config,stocks,[{...report,availableAt:'2026-12-21T00:01:00Z'}]).trades[0].investmentAmount,0)
  }
  const after = {...morning,buyTimestamp:report.availableAt}
  const row = calc([after],config,stocks,[report]).trades[0]
  assert.equal(row.investmentAmount,1000000)
  assert.deepEqual(calc([row],config,[{ticker:'005380',industry:'다른 업종'}],[]).trades[0],row)
})

test('later entries and later sales cannot change an earlier allocation', () => {
  const config = settings({}, {slotCount:1,slotPercents:[10]})
  const earlier = trade('Z',{buyTimestamp:'2026-10-15T01:00:00Z'})
  const later = trade('A',{buyTimestamp:'2026-10-15T03:00:00Z'})
  const previous = trade('X',{buyDate:'2026.10.14',sellDate:'2026.10.15',status:'익절',
    sellTimestamp:'2026-10-15T02:00:00Z',returnPct:10})
  assert.deepEqual(calc([later,earlier],config).trades.map(t=>t.investmentAmount),[0,1000000])
  assert.deepEqual(calc([later,earlier,previous],config).trades.map(t=>t.investmentAmount),[1010000,0,1000000])
})

test('AMAT matches semiconductor equipment and shares AMD exposure even with a stale label', () => {
  const config = settings({}, {slotCount:8,slotPercents:Array(8).fill(12.5),megaTrendOnly:true})
  const reports = [{date:'2026.10.12',availableAt:'2026-10-12T01:00:00Z',
    ranks:['AI 인프라 | 데이터센터, GPU 클러스터', 'AI 반도체 | HBM', '로봇·자동화 | 장비']}]
  const rows = calc([trade('AMD',{buyDate:'2026.10.13'}),trade('AMAT',{riskGroup:'산업재·건설'})],
    config,[{ticker:'AMAT',industry:'원자재, 광산·금속 소재'}],reports).trades
  assert.equal(rows[1].allocationBasis.trendRank,2)
  assert.equal(rows[1].riskGroup,'반도체·AI 인프라')
  assert.equal(rows[1].investmentAmount,0)
  assert.equal(rows[1].recommendedAllocationPercent,0)
  assert.equal(rows[1].postRiskGroupPercent,25)
  assert.match(rows[1].allocationReason,/20%/)
  assert.deepEqual(calc(rows,config).trades, rows)
})

test('a rank description, an index ETF and an inverse position cannot create a bullish chip match', () => {
  const config = settings({}, {megaTrendOnly:true})
  const reports = [{date:'2026.10.12', availableAt:'2026-10-12T02:00:00Z',
    ranks:['AI 인프라 | GPU 클러스터','로봇·자동화 | 반도체 장비','AI 반도체 | GPU']}]
  for (const [ticker,expected] of Object.entries({AMAT:3,COHU:3,CRWV:1,GNRC:99,ARM:3,QLD:99,SOXS:99,AAPL:99,TER:2})) {
    const row = calc([trade(ticker)],config,[],reports).trades[0]
    assert.equal(row.allocationBasis.trendRank,expected,ticker)
    assert.equal(row.investmentAmount > 0,expected <= 5,ticker)
  }
})

test('a new issuer must have verified business evidence before its signal', () => {
  const row = trade('ZTEST', {buyTimestamp:'2026-10-15T01:00:00Z'})
  const stock = {ticker:'ZTEST',industry:'광산·소재'}
  const evidence = {status:'verified',identity:[1,'US','ZTEST'], industry:'반도체 장비', themes:['AI 반도체'],
    riskGroup:'반도체·AI 인프라', checkedAt:'2026-10-14T04:00:00Z',expiresAt:'2026-10-24T04:00:00Z'}
  const reports = [{date:'2026.10.12',availableAt:'2026-10-12T01:00:00Z',ranks:['로봇·자동화 | 반도체','AI 반도체 | GPU']}]
  const run = (changes, t=row, megaTrendOnly=true) => calc([t],settings({}, {megaTrendOnly}),
    [{...stock,businessProfile:{...evidence,...changes}}],reports).trades[0]
  const verified = run({})
  assert.equal(verified.allocationBasis.trendRank,2)
  assert.equal(verified.riskGroup,evidence.riskGroup)
  assert.equal(verified.investmentAmount,1000000)
  assert.deepEqual(run({status:'pending'},verified),verified)
  for (const changes of [{checkedAt:'2026-10-15T02:00:00Z'}, {status:'pending'},
    {expiresAt:row.buyTimestamp}, {identity:[1,'US','OTHER']}]) {
    const pending = run(changes,row,false)
    assert.equal(pending.investmentAmount,0)
    assert.match(pending.allocationReason,/사업 내용 확인/)
    assert.equal(run({},pending).investmentAmount,0)
  }
  assert.equal(run({themes:[]}).investmentAmount,0)
})
