type Summary<T> = {
  trades: T[]
  cash: number; projectedCash: number; totalCapital: number; investedAmount: number
  openInvestmentAmount: number; cumulativeInvestmentAmount: number; positionValue: number
  totalAsset: number; profitAmount: number; realizedProfitAmount: number
  unrealizedProfitAmount: number; profitRate: number; amountByTradeKey: Map<string, number>
}
export function calculateAccountPortfolio<T>(trades: T[], stocks: unknown[], trends: unknown[], settings: unknown, investmentType: string, initialCashOverride?: number, asOf?: string, published?: boolean): Summary<T>
export function combineAccountPortfolios<T>(summaries: Summary<T>[]): Summary<T>
export function normalizeAccountSettings(settings?: unknown): unknown

export function accountTradeKey(trade: unknown): string
export function currentTradePrice(trade: { ticker: string; currentPrice?: string }, stocks?: { ticker: string; currentPrice?: string }[]): string

export function swingRiskGroupOverride(ticker: string, stock?: unknown): string | null

export function signalAllocationBasis(trade: unknown, stocks: unknown[], trends: unknown[]): {
  ticker: string; signalTime: number; industry: string; availableAt: string | null; trendRank: number; rankText: string
}
