import './App.css'
import marketSignalRules from '../../data/market_signal_rules.json'
import serviceAvailability from '../../data/service_availability.json'
import { Fragment, type CSSProperties, type FormEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, type TouchEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { User } from '@supabase/supabase-js'
import { fetchAppData, fetchStockSearchData, refreshAppData, saveMarketEvents, saveMarketTrends, saveTradeLogs, type AppData, type RuntimeMeta } from './api'
import { UsageDashboard } from './UsageDashboard'
import { accountTypes, brokerages, buyTimings, normalizeInvestmentAccounts, type InvestmentAccount } from './InvestmentAccounts'
import { isSupabaseConfigured, supabase, userDisplayName } from './supabase'
import { isUsagePage, seoulDate } from './usageMetrics'
import { compareTradeSignals } from './tradeOrder'
import { createReadRecovery } from './readRecovery'
import { calculateAccountPortfolio, combineAccountPortfolios, accountTradeKey, currentTradePrice, swingRiskGroupOverride } from './accountAllocation.mjs'

type Market = 'KR' | 'US'
type Valuation = '저평가' | '보통' | '고평가' | '판단 불가'
type Opinion = '매수' | '관망' | '매도' | '-'
type TradeStatus = '익절' | '손절' | '실패 익절' | '보유 중' | '매수 보류'
type WatchlistSortKey = 'registered' | 'market_kr_first' | 'market_us_first' | 'holding_first' | 'not_holding_first' | 'valuation_low_first' | 'valuation_high_first' | 'opinion_buy_first' | 'opinion_sell_first' | 'name_asc' | 'name_desc'
type NotificationDeliveryChannel = 'email' | 'kakaoTalk' | 'slack'
type NotificationIntegrationChannel = Exclude<NotificationDeliveryChannel, 'email'>

type WatchlistSortSettings = {
  primary: WatchlistSortKey
  secondary: WatchlistSortKey
}

type NotificationPreferences = {
  opinionChangeEmail: boolean
  fear3Email: boolean
  fear5Email: boolean
  greed3Email: boolean
  greed5Email: boolean
  nasdaqPeakEmail: boolean
  weeklyTrendReport: boolean
  earningsDayBefore: boolean
  adminAutoUpdateFailureEmail: boolean
  recipientEmail: string
  notificationChannel: NotificationDeliveryChannel
  kakaoTalkConnected: boolean
  slackConnected: boolean
  kakaoTalkConnectedAt: string
  slackConnectedAt: string
}

type InvestmentType = 'swing' | 'long_term'

function availableInvestmentType(value: unknown): InvestmentType {
  return serviceAvailability.swingMaintenance ? 'long_term' : normalizeInvestmentType(value) ?? 'long_term'
}

type StoredUserSettings = {
  watchlistSort: WatchlistSortSettings
  notificationPreferences: NotificationPreferences
  investmentType: InvestmentType | null
}

type StoredPortfolioState = {
  personalTradeLogs: TradeLog[]
  contributionSettings: ContributionSettings
  initialized: boolean
}

type LoadedWatchlist = {
  tickers: string[] | null
  watchlistSort: WatchlistSortSettings | null
  updatedAt: number | null
  tickersByType?: Partial<Record<InvestmentType, string[]>> | null
}

type PendingWatchlistEntry = {
  tickers: string[]
  updatedAt: number
  baseRemoteUpdatedAt: number | null
}

type ResolvedWatchlistState = {
  tickers: string[]
  pendingToSync: string[] | null
  clearPending: boolean
}

type WatchlistPersistResult =
  | { ok: true }
  | { ok: false; reason?: 'auth'; error?: unknown }

type NotificationPreferenceKey = 'opinionChangeEmail' | 'fear3Email' | 'fear5Email' | 'greed3Email' | 'greed5Email' | 'nasdaqPeakEmail' | 'weeklyTrendReport' | 'earningsDayBefore' | 'adminAutoUpdateFailureEmail'

type Stock = {
  ticker: string
  name: string
  market: Market
  fairPrice: string
  currentPrice: string
  quoteAt?: string
  quoteSession?: string
  valuation: Valuation
  opinion: Opinion
  strategies: string[]
  category?: string
  industry?: string
  allocationStatus?: string
  allocationReason?: string
  recommendedAllocationPercent?: number
  riskGroup?: string
  currentRiskGroupPercent?: number
  postRiskGroupPercent?: number
  fairPriceReason?: 'loss_making' | 'etf' | 'insufficient_financials'
  updatedAt: string
}

type TradeLog = {
  collectingEntry?: boolean
  collectingSystemEntry?: boolean
  collectingRecordedAt?: string
  investmentAccountId?: string
  investmentAccountName?: string
  slotId?: string
  investmentType?: InvestmentType
  investmentAmount?: number
  buyQuantity?: number
  allocationRequestedAmount?: number
  allocationSource?: string
  allocationSignalStatus?: TradeStatus
  ticker: string
  name?: string
  market?: Market
  currentPrice?: string
  strategy: string
  buyDate: string
  buyTimestamp?: string
  buyPrice: string
  sellDate: string
  sellPrice: string
  returnPct: number
  holdingDays: number | '-'
  status: TradeStatus
  // 가치투자에서 개인이 직접 청산한 거래임을 표시. 자동 매도 신호와 구분해 로그/현금 계산에 포함한다.
  manualExit?: boolean
  // 보유중인 종목에 직접 추가한 항목임을 표시. 추가 시점 이후에는 자동 청산 로직이 동일하게 적용된다.
  manualEntry?: boolean
  // 서버 자동 기록 엔진의 관리 필드. 화면에서는 쓰지 않지만 저장 시 유실되지 않게 보존한다.
  sellTimestamp?: string
  lastSignalEmailSentAt?: string
  lastSignalEmailDate?: string
  exitReason?: string
  restoreWatchDate?: string
  restoreSignalCounts?: Record<string, number>
  upperExitArmedDate?: string
  supportStopPrice?: number
  supportLevel?: string
  trendSignalDate?: string
  trendSignalClose?: number
  breakoutLevel?: number
  entrySessionDate?: string
  heldTradingSessions?: number
  allocationStatus?: string
  allocationReason?: string
  recommendedAllocationPercent?: number
  riskGroup?: string
  currentRiskGroupPercent?: number
  postRiskGroupPercent?: number
  openPositionCount?: number
  maxPositionCount?: number
}

type TooltipState = {
  text: string
  x: number
  y: number
  className?: string
  /** When true, opening the same tooltip again closes it. */
  toggle?: boolean
  sourceKey?: string
}

function canHoverTooltip() {
  return typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches
}

function isSameTooltipSource(current: TooltipState, next: TooltipState) {
  if (next.sourceKey && current.sourceKey === next.sourceKey) return true
  return current.text === next.text && Math.abs(current.x - next.x) < 2 && Math.abs(current.y - next.y) < 2
}

type ActivePage = 'home' | 'value-analysis' | 'technical-analysis' | 'market-events' | 'market-trends' | 'board' | 'admin-logs' | 'dashboard'

type AuthMode = 'login' | 'signup' | 'recover' | 'reset'
type BoardCategory = '칭찬' | '버그' | '건의' | '기타'
type BoardFilter = '전체' | BoardCategory
type BoardSortDirection = 'desc' | 'asc'

type UserSession = {
  id: string
  email: string
  name: string
  loggedInAt: string
}

type HoldingLiquidationDraft = {
  key: string
  ticker: string
  name: string
  buyDate: string
  buyPrice: string
  sellDate: string
  sellPrice: string
}

type HoldingEditDraft = {
  trade: TradeLog
  buyPrice: string
  buyQuantity: string | null
}

type ManualHoldingDraft = {
  collectingAmount?: string
  investmentAccountId?: string
  supportStopPrice?: string
  ticker: string
  buyDate: string
  buyPrice: string
  strategy: string
}

type ContributionFrequency = 'weekly' | 'monthly' | 'yearly'
type ContributionSettingsMode = 'cash' | 'investment'

type AllocationSettings = {
  slotCount: number
  slotPercents: number[]
  megaTrendOnly: boolean
}

type ContributionSettings = {
  collectingSince?: string
  accounts?: InvestmentAccount[]
  initialCapital: number
  frequency: ContributionFrequency
  amount: number
  dayOfWeek: number
  monthOfYear?: number
  dayOfMonth: number
  allocationByInvestmentType: Record<InvestmentType, AllocationSettings>
}

type ContributionSettingsDraft = {
  accounts: InvestmentAccount[]
  initialCapital: string
  frequency: ContributionFrequency
  amount: string
  dayOfWeek: string
  monthOfYear: string
  dayOfMonth: string
  allocationByInvestmentType: Record<InvestmentType, {
    slotCount: string
    slotPercents: string[]
    megaTrendOnly: boolean
  }>
}

type TechnicalColumn = {
  key?: string
  label: string
  tooltip: string
  value: (stock: Stock, index: number) => string
}

type IndicatorTone = 'good' | 'neutral' | 'weak' | 'earnings-near' | 'earnings-today'

type MarketEventEntry = {
  month: string
  date: string
  dday: string
  time: string
  highlighted?: boolean
  status?: 'past' | 'today' | 'future'
}

type MarketEventGroup = {
  title: string
  tooltip: string
  entries: MarketEventEntry[]
}

type MarketTrendRow = {
  date: string
  ranks: string[]
  summary: string
}

type BoardPost = {
  id: string
  category: BoardCategory
  content: string
  createdAt: string
  authorId: string
  authorName: string
  comments: BoardComment[]
  hidden?: boolean
}

type BoardComment = {
  id: string
  postId: string
  content: string
  createdAt: string
  authorId: string
  authorName: string
}

type ApiLog = {
  id: string
  triggerName: string
  status: 'success' | 'failure'
  message: string
  createdAt: string
  actorEmail?: string
  metadata?: Record<string, unknown>
}

type ApiLogTrigger = 'value-analysis' | 'technical-analysis' | 'market-trends'
type ApiLogDetailColumn = { key: string; label: string; width?: 'xs' | 'sm' | 'md' | 'lg' | 'xl' }
type ApiLogDetailRow = Record<string, unknown>

type ValuationMetric = {
  marketCap: string
  sales: string
  salesQoq: string
  salesYoyTtm: string
  salesPastYears: string
  currentRatio: string
  priceToFreeCashFlow: string
  priceToSales: string
  per: string
  pbr: string
  roe: string
  peg: string
  sharesOutstanding: string
  grossMargin: string
  operatingMargin: string
  epsTtm: string
  epsNextYear: string
  epsQoq: string
  ruleOf40: string
  earningsDate: string
}

const MAX_WATCHLIST_ITEMS = 50
const LEGACY_AUTH_SESSION_STORAGE_KEY = 'gongsu-user-session'
const LOCAL_TEST_SESSION_STORAGE_KEY = 'gongsu-local-test-session'
const WATCHLIST_STORAGE_KEY = 'gongsu-watchlist'
const PERSONAL_WATCHLIST_PENDING_STORAGE_KEY = 'gongsu-watchlist-pending-v1'
// 가치투자(long_term)/스윙투자(swing)의 관심종목을 로컬에서 분리 보관한다.
// 로컬 우선 프리뷰 단계라 원격 스키마는 그대로 두고, 분리 데이터는 이 키로만 관리한다.
const PERSONAL_WATCHLIST_BY_TYPE_STORAGE_KEY = 'gongsu-watchlist-by-type-v1'
const OPERATOR_WATCHLIST_STORAGE_KEY = 'gongsu-operator-watchlist'
const OPERATOR_WATCHLIST_REMOTE_CACHE_STORAGE_KEY = 'gongsu-operator-watchlist-remote-cache-v1'
const OPERATOR_WATCHLIST_PENDING_STORAGE_KEY = 'gongsu-operator-watchlist-pending-v1'
// 운영자(어드민) 관심종목도 가치투자/스윙투자 유형별로 분리 보관한다. (로컬 우선 프리뷰, 세션 비종속 단일 키)
const OPERATOR_WATCHLIST_BY_TYPE_STORAGE_KEY = 'gongsu-operator-watchlist-by-type-v1'
const PERSONAL_TRADES_STORAGE_KEY = 'gongsu-personal-trades'
const VIEW_MODE_STORAGE_KEY = 'gongsu-view-mode'
const VIEW_MODE_HINT_STORAGE_KEY = 'gongsu-view-mode-hint-seen'
const USER_SETTINGS_STORAGE_KEY = 'gongsu-user-settings'
const USER_SETTINGS_REMOTE_CACHE_STORAGE_KEY = 'gongsu-user-settings-remote-cache-v1'
const OPERATOR_WATCHLIST_SORT_STORAGE_KEY = 'gongsu-operator-watchlist-sort'
const CONTRIBUTION_SETTINGS_STORAGE_KEY = 'gongsu-contribution-settings'
const PORTFOLIO_ACCOUNT_STORAGE_KEY = 'gongsu-selected-portfolio-account'
const ALL_PORTFOLIO_ACCOUNTS_ID = '__all__'
const API_LOGS_STORAGE_KEY = 'gongsu-api-logs'
const ACTIVE_PAGE_STORAGE_KEY = 'gongsu-active-page'
const DEFAULT_ADMIN_EMAILS = ['admin@gongsu.local']
const FAIR_PRICE_UNAVAILABLE_LABEL = '적자 상태라 판단 불가'
const ETF_FAIR_PRICE_UNAVAILABLE_LABEL = 'ETF라 판단 불가'
const FAIR_PRICE_RANGE_TOOLTIP = 'EPS(TTM)를 기반으로 다음 해 EPS 전망을 보수적으로 반영한 뒤, 성장률·ROE·영업이익률·부채비율로 PER을 조정해 범위를 계산합니다. PER은 8~35배로 제한하며, 전망치 또는 부채 정보가 없으면 범위를 넓게 표시합니다. 매출 성장률만으로 PER을 높이지 않으며, EPS가 0 이하이면 판단 불가로 표시합니다. 투자 판단을 보장하는 가격은 아닙니다.'

function metricTooltip(concept: string, colorGuide: string) {
  if (!colorGuide || colorGuide === '없음') return concept
  const formattedGuide = colorGuide
    .replace(/\.$/, '')
    .replace(/\s*·\s*(일반:)/g, '\n$1')
    .replace(/\s*·\s*(부정:)/g, '\n$1')
    .replace(/^긍정:/, '긍정(빨강):')
    .replace(/\n일반:/g, '\n일반(회색):')
    .replace(/\n부정:/g, '\n부정(파랑):')
  return `${concept}\n\n${formattedGuide}`
}
const ADMIN_LOGS_PAGE_SIZE = 50
/** Set true to show the admin board tab and page again. */
const ADMIN_BOARD_FEATURE_ENABLED = false
const BOARD_POST_PAGE_SIZE = 50
const MAX_BOARD_COMMENTS_PER_POST = 50
const MAX_BOARD_COMMENT_LENGTH = 500
const DEFAULT_WATCHLIST_SORT: WatchlistSortSettings = { primary: 'registered', secondary: 'registered' }
const activePages: ActivePage[] = ['home', 'value-analysis', 'technical-analysis', 'market-events', 'market-trends', 'board', 'admin-logs', 'dashboard']
let usageRecordingUnavailable = false
const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  opinionChangeEmail: true,
  fear3Email: false,
  fear5Email: false,
  greed3Email: false,
  greed5Email: false,
  nasdaqPeakEmail: true,
  weeklyTrendReport: false,
  earningsDayBefore: true,
  adminAutoUpdateFailureEmail: true,
  recipientEmail: '',
  notificationChannel: 'email',
  kakaoTalkConnected: false,
  slackConnected: false,
  kakaoTalkConnectedAt: '',
  slackConnectedAt: '',
}
const DEFAULT_USER_SETTINGS: StoredUserSettings = {
  watchlistSort: DEFAULT_WATCHLIST_SORT,
  notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
  investmentType: 'long_term',
}
const DEFAULT_INVESTMENT_TYPE: InvestmentType = 'long_term'
const DEFAULT_PORTFOLIO_CASH = 10_000_000
const MEGA_TREND_INVESTMENT_RANK_LIMIT = 5
const SWING_RISK_GROUP_MAX_PERCENT = 20
const SWING_RISK_GROUP_RULES: Array<[string, string[]]> = [
  ['반도체·AI 인프라', ['반도체', 'hbm', 'dram', 'nand', 'gpu', 'asic', 'ai 인프라', 'ai 데이터센터', '데이터센터 연결', '인터커넥트', '광인터커넥트', '광통신', '트랜시버']],
  ['전력·에너지', ['전력', '에너지', '원전', 'smr', '태양광', '풍력', '연료전지', '수소']],
  ['방산·우주', ['방산', '무기', '레이더', '드론', '무인체계', '우주', '위성', '발사체']],
  ['자동차·배터리', ['자동차', '전기차', '배터리', '2차전지', '리튬', '모빌리티']],
  ['금융·가상자산', ['금융', '은행', '보험', '증권', '핀테크', '가상화폐', '암호화폐', '비트코인']],
  ['바이오·헬스케어', ['바이오', '제약', '헬스케어', '의료', '진단']],
  ['소프트웨어·클라우드', ['소프트웨어', '클라우드', '사이버보안', 'ai 플랫폼']],
  ['산업재·건설', ['산업재', '건설', '플랜트', '철강', '조선', '물류', '자동화']],
  ['소비재', ['소비재', '식품', '유통', '화장품', '뷰티', '패션', '의류']],
  ['원자재', ['원자재', '광산', '희토류', '구리', '알루미늄', '금속']],
]
const DEFAULT_ALLOCATION_SETTINGS: Record<InvestmentType, AllocationSettings> = {
  swing: { slotCount: 10, slotPercents: Array.from({ length: 10 }, () => 10), megaTrendOnly: false },
  long_term: { slotCount: 10, slotPercents: Array.from({ length: 10 }, () => 10), megaTrendOnly: false },
}
const DEFAULT_CONTRIBUTION_SETTINGS: ContributionSettings = {
  initialCapital: DEFAULT_PORTFOLIO_CASH,
  frequency: 'monthly',
  amount: 1_000_000,
  dayOfWeek: 1,
  dayOfMonth: 1,
  allocationByInvestmentType: DEFAULT_ALLOCATION_SETTINGS,
}
const EMPTY_PUBLIC_CONTRIBUTION_SETTINGS = { ...DEFAULT_CONTRIBUTION_SETTINGS, initialCapital: 0, amount: 0 }
const weekdayOptions = [
  { value: 0, label: '일요일' },
  { value: 1, label: '월요일' },
  { value: 2, label: '화요일' },
  { value: 3, label: '수요일' },
  { value: 4, label: '목요일' },
  { value: 5, label: '금요일' },
  { value: 6, label: '토요일' },
]
const TEST_USER_SESSION: UserSession = {
  id: 'local-test-user',
  email: 'test@gongsu.local',
  name: '테스트',
  loggedInAt: '',
}
const investmentProfileOptions: Array<{
  value: InvestmentType
  title: string
  description: string
  bullets: string[]
  recommended?: boolean
}> = [
  {
    value: 'long_term',
    title: '가치투자',
    description: '좋은 종목 오래 보유해 자산 축적',
    bullets: ['큰 변동성을 자주 확인하고 싶지 않아요', '손절이나 잦은 매도가 부담스러워요', '투자금을 천천히 꾸준히 쌓고 싶어요', '매수/관망 신호 중심으로 볼게요', '보유 종목 수익률을 중심으로 확인할게요'],
    recommended: true,
  },
  {
    value: 'swing',
    title: serviceAvailability.swingMaintenance ? '스윙투자 · 공사 중' : '스윙투자',
    description: serviceAvailability.swingMaintenance ? '점검 중입니다. 현재는 가치투자만 이용할 수 있습니다.' : '흐름 맞춰 빠르게 매매해 기회 포착',
    bullets: ['시드가 작아 빠르게 불리고 싶어요', '리스크 감수하더라도 기회를 잡고 싶어요', '매수·매도 타이밍 적극적으로 보고 싶어요', '익절·손절 기준을 함께 볼게요', '거래 기록과 성과를 확인할게요'],
  },
]
const notificationIntegrationOptions: Array<{
  channel: NotificationIntegrationChannel
  shortTitle: string
  disabled?: boolean
}> = [
  {
    channel: 'slack',
    shortTitle: '슬랙',
  },
  {
    channel: 'kakaoTalk',
    shortTitle: '카카오톡',
    disabled: true,
  },
]

function configuredAdminEmails() {
  const configuredEmails = (import.meta.env.VITE_ADMIN_EMAILS ?? '')
    .split(',')
    .map((email: string) => email.trim().toLowerCase())
    .filter(Boolean)
  return configuredEmails.length > 0 ? configuredEmails : DEFAULT_ADMIN_EMAILS
}

function isConfiguredAdminEmail(email: string | null | undefined) {
  return Boolean(email && configuredAdminEmails().includes(email.toLowerCase()))
}

function personalWatchlistStorageKey(session: UserSession | null) {
  return `${WATCHLIST_STORAGE_KEY}:${session?.email.toLowerCase() ?? 'guest'}`
}

function personalWatchlistPendingStorageKey(session: UserSession | null) {
  return `${PERSONAL_WATCHLIST_PENDING_STORAGE_KEY}:${session?.email.toLowerCase() ?? 'guest'}`
}

function readLegacyWatchlist(session: UserSession | null) {
  const scopedKey = personalWatchlistStorageKey(session)
  const storedWatchlist = localStorage.getItem(scopedKey) ?? localStorage.getItem(WATCHLIST_STORAGE_KEY)
  if (!storedWatchlist) return null

  try {
    const parsed = JSON.parse(storedWatchlist)
    return Array.isArray(parsed) ? parsed.filter((ticker): ticker is string => typeof ticker === 'string') : null
  } catch {
    localStorage.removeItem(scopedKey)
    return null
  }
}

function readStoredWatchlist(session: UserSession | null = null) {
  return readLegacyWatchlist(session) ?? initialWatchlist
}

function readStoredOperatorWatchlist() {
  const storedWatchlist = localStorage.getItem(OPERATOR_WATCHLIST_STORAGE_KEY)
  if (!storedWatchlist) return operatorTickers

  try {
    const parsed = JSON.parse(storedWatchlist)
    return Array.isArray(parsed) ? parsed.filter((ticker): ticker is string => typeof ticker === 'string') : operatorTickers
  } catch {
    localStorage.removeItem(OPERATOR_WATCHLIST_STORAGE_KEY)
    return operatorTickers
  }
}

function readCachedRemoteOperatorWatchlist() {
  const storedWatchlist = localStorage.getItem(OPERATOR_WATCHLIST_REMOTE_CACHE_STORAGE_KEY)
  if (!storedWatchlist) return []

  try {
    const parsed = JSON.parse(storedWatchlist)
    return Array.isArray(parsed) ? parsed.filter((ticker): ticker is string => typeof ticker === 'string') : []
  } catch {
    localStorage.removeItem(OPERATOR_WATCHLIST_REMOTE_CACHE_STORAGE_KEY)
    return []
  }
}

function sameWatchlistTickers(a: string[] | null | undefined, b: string[] | null | undefined) {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
}

function storeRemoteOperatorWatchlist(tickers: string[]) {
  localStorage.setItem(OPERATOR_WATCHLIST_STORAGE_KEY, JSON.stringify(tickers))
  localStorage.setItem(OPERATOR_WATCHLIST_REMOTE_CACHE_STORAGE_KEY, JSON.stringify(tickers))
}

function parseRemoteUpdatedAt(value: unknown) {
  if (typeof value !== 'string' || !value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function readPendingWatchlistEntry(storageKey: string): PendingWatchlistEntry | null {
  const storedWatchlist = localStorage.getItem(storageKey)
  if (!storedWatchlist) return null

  try {
    const parsed = JSON.parse(storedWatchlist) as { tickers?: unknown; updatedAt?: unknown; baseRemoteUpdatedAt?: unknown }
    const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
    if (!updatedAt || Date.now() - updatedAt > PENDING_WATCHLIST_MAX_AGE_MS) {
      localStorage.removeItem(storageKey)
      return null
    }
    return {
      tickers: normalizeWatchlistTickers(parsed.tickers) ?? [],
      updatedAt,
      baseRemoteUpdatedAt: typeof parsed.baseRemoteUpdatedAt === 'number' ? parsed.baseRemoteUpdatedAt : null,
    }
  } catch {
    localStorage.removeItem(storageKey)
    return null
  }
}

function resolveWatchlistWithPending(
  remote: { tickers: string[] | null; updatedAt: number | null },
  pending: PendingWatchlistEntry | null,
): ResolvedWatchlistState {
  const remoteTickers = remote.tickers ?? []
  if (!pending) {
    return { tickers: remoteTickers, pendingToSync: null, clearPending: false }
  }
  if (sameWatchlistTickers(remote.tickers, pending.tickers)) {
    return { tickers: remoteTickers, pendingToSync: null, clearPending: true }
  }
  const remoteUpdatedAt = remote.updatedAt ?? 0
  if (pending.baseRemoteUpdatedAt !== null && remoteUpdatedAt <= pending.baseRemoteUpdatedAt && pending.updatedAt > remoteUpdatedAt) {
    return { tickers: pending.tickers, pendingToSync: pending.tickers, clearPending: false }
  }
  return { tickers: remoteTickers, pendingToSync: null, clearPending: true }
}

function readPendingPersonalWatchlist(session: UserSession | null) {
  return session ? readPendingWatchlistEntry(personalWatchlistPendingStorageKey(session)) : null
}

function readPendingOperatorWatchlist() {
  return readPendingWatchlistEntry(OPERATOR_WATCHLIST_PENDING_STORAGE_KEY)
}

function storePendingPersonalWatchlist(session: UserSession | null, tickers: string[], baseRemoteUpdatedAt: number | null = null) {
  if (!session) return
  localStorage.setItem(personalWatchlistStorageKey(session), JSON.stringify(tickers))
  localStorage.setItem(personalWatchlistPendingStorageKey(session), JSON.stringify({ tickers, updatedAt: Date.now(), baseRemoteUpdatedAt }))
}

function storePendingOperatorWatchlist(tickers: string[], baseRemoteUpdatedAt: number | null = null) {
  storeRemoteOperatorWatchlist(tickers)
  localStorage.setItem(OPERATOR_WATCHLIST_PENDING_STORAGE_KEY, JSON.stringify({ tickers, updatedAt: Date.now(), baseRemoteUpdatedAt }))
}

function clearPendingPersonalWatchlist(session: UserSession | null) {
  if (!session) return
  localStorage.removeItem(personalWatchlistPendingStorageKey(session))
}

function clearPendingOperatorWatchlist() {
  localStorage.removeItem(OPERATOR_WATCHLIST_PENDING_STORAGE_KEY)
}

function personalWatchlistByTypeStorageKey(session: UserSession | null) {
  return `${PERSONAL_WATCHLIST_BY_TYPE_STORAGE_KEY}:${session?.email.toLowerCase() ?? 'guest'}`
}

function readPersonalWatchlistByType(session: UserSession | null): Partial<Record<InvestmentType, string[]>> | null {
  const stored = localStorage.getItem(personalWatchlistByTypeStorageKey(session))
  if (!stored) return null
  try {
    const parsed = JSON.parse(stored) as Partial<Record<InvestmentType, unknown>> | null
    const result: Partial<Record<InvestmentType, string[]>> = {}
    const longTerm = normalizeWatchlistTickers(parsed?.long_term)
    const swing = normalizeWatchlistTickers(parsed?.swing)
    if (longTerm) result.long_term = longTerm
    if (swing) result.swing = swing
    return result
  } catch {
    localStorage.removeItem(personalWatchlistByTypeStorageKey(session))
    return null
  }
}

function storePersonalWatchlistByType(session: UserSession | null, store: Record<InvestmentType, string[]>) {
  localStorage.setItem(personalWatchlistByTypeStorageKey(session), JSON.stringify(store))
}

function readOperatorWatchlistByType(): Partial<Record<InvestmentType, string[]>> | null {
  const stored = localStorage.getItem(OPERATOR_WATCHLIST_BY_TYPE_STORAGE_KEY)
  if (!stored) return null
  try {
    const parsed = JSON.parse(stored) as Partial<Record<InvestmentType, unknown>> | null
    const result: Partial<Record<InvestmentType, string[]>> = {}
    const longTerm = normalizeWatchlistTickers(parsed?.long_term)
    const swing = normalizeWatchlistTickers(parsed?.swing)
    if (longTerm) result.long_term = longTerm
    if (swing) result.swing = swing
    return result
  } catch {
    localStorage.removeItem(OPERATOR_WATCHLIST_BY_TYPE_STORAGE_KEY)
    return null
  }
}

function storeOperatorWatchlistByType(store: Record<InvestmentType, string[]>) {
  localStorage.setItem(OPERATOR_WATCHLIST_BY_TYPE_STORAGE_KEY, JSON.stringify(store))
}

// DB(jsonb) 등 외부에서 받은 유형별 관심종목 값을 안전하게 정규화한다.
function normalizeWatchlistByType(value: unknown): Partial<Record<InvestmentType, string[]>> | null {
  if (!value || typeof value !== 'object') return null
  const parsed = value as Partial<Record<InvestmentType, unknown>>
  const result: Partial<Record<InvestmentType, string[]>> = {}
  const longTerm = normalizeWatchlistTickers(parsed.long_term)
  const swing = normalizeWatchlistTickers(parsed.swing)
  if (longTerm) result.long_term = longTerm
  if (swing) result.swing = swing
  return result
}

function watchlistByTypeFromCanonical(tickers: string[]): Record<InvestmentType, string[]> {
  return {
    long_term: tickers,
    swing: tickers,
  }
}

// 활성 투자 유형의 목록만 새 값으로 교체하고 상대 유형 목록은 그대로 보존한다.
// 가치투자/스윙투자가 서로 독립된 관심종목을 유지하도록 하는 핵심 헬퍼다.
function watchlistByTypeWithActive(
  base: Record<InvestmentType, string[]>,
  activeType: InvestmentType,
  tickers: string[],
): Record<InvestmentType, string[]> {
  return {
    long_term: activeType === 'long_term' ? tickers : base.long_term,
    swing: activeType === 'swing' ? tickers : base.swing,
  }
}

function resolvedStoredWatchlistForType(
  remoteByType: Partial<Record<InvestmentType, string[]>> | null | undefined,
  localByType: Partial<Record<InvestmentType, string[]>> | null | undefined,
  investmentType: InvestmentType,
) {
  const remoteTickers = remoteByType?.[investmentType]
  const localTickers = localByType?.[investmentType]
  return remoteTickers ?? localTickers ?? []
}

const APP_DATA_AUTO_REFRESH_INTERVAL_MS = 3 * 60 * 1000
const PENDING_WATCHLIST_MAX_AGE_MS = 24 * 60 * 60 * 1000
const MOBILE_PULL_REFRESH_MAX_WIDTH = 760
const PULL_REFRESH_TRIGGER_DISTANCE = 72
const PULL_REFRESH_MAX_DISTANCE = 112

type GssgAppData = AppData<Stock, ValuationMetric, MarketEventGroup, MarketTrendRow, TradeLog>
type AppDataMetas = {
  stocks?: RuntimeMeta
  valuation?: RuntimeMeta
  technical?: RuntimeMeta
  marketEvents?: RuntimeMeta
  marketTrends?: RuntimeMeta
  tradeLogs?: RuntimeMeta
}

function wait(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms))
}

function isMobilePullRefreshViewport() {
  return window.matchMedia(`(max-width: ${MOBILE_PULL_REFRESH_MAX_WIDTH}px)`).matches
}

function isInteractivePullRefreshTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('button, input, textarea, select, a, [role="button"], .modal-backdrop'))
}

function closeModalOnBackdropMouseDown(event: ReactMouseEvent<HTMLElement>, close: () => void) {
  if (event.target === event.currentTarget) close()
}

function runtimeMetaChanged(current: RuntimeMeta | undefined, previous: RuntimeMeta | undefined) {
  return Boolean(current?.updatedAt && current.updatedAt !== previous?.updatedAt)
}

function appDataMetaChanged(data: GssgAppData, previousMetas: AppDataMetas) {
  return (
    data.stocks?.meta?.quoteRevision !== previousMetas.stocks?.quoteRevision
    || runtimeMetaChanged(data.stocks?.meta, previousMetas.stocks)
    || runtimeMetaChanged(data.valuation?.meta, previousMetas.valuation)
    || runtimeMetaChanged(data.technical?.meta, previousMetas.technical)
    || runtimeMetaChanged(data.marketEvents?.meta, previousMetas.marketEvents)
    || runtimeMetaChanged(data.marketTrends?.meta, previousMetas.marketTrends)
    || runtimeMetaChanged(data.tradeLogs?.meta, previousMetas.tradeLogs)
  )
}

function refreshScopeForPage(page: ActivePage) {
  if (page === 'value-analysis') return 'valuation'
  if (page === 'technical-analysis') return 'technical'
  if (page === 'market-trends') return 'market-trends'
  if (page === 'market-events') return 'market-events'
  return 'analysis'
}

function refreshLogTabs(scope: string): ApiLogTrigger[] {
  if (scope === 'valuation') return ['value-analysis']
  if (scope === 'technical') return ['technical-analysis']
  if (scope === 'market-trends') return ['market-trends']
  if (scope === 'analysis') return ['value-analysis', 'technical-analysis']
  return []
}

function refreshScopeNeedsTickers(scope: string) {
  return scope === 'valuation' || scope === 'technical' || scope === 'analysis'
}

function refreshScopeMetaChanged(data: GssgAppData, previousMetas: AppDataMetas, scope: string) {
  if (scope === 'valuation') return runtimeMetaChanged(data.valuation?.meta, previousMetas.valuation)
  if (scope === 'technical') return runtimeMetaChanged(data.technical?.meta, previousMetas.technical)
  if (scope === 'market-trends') return runtimeMetaChanged(data.marketTrends?.meta, previousMetas.marketTrends)
  if (scope === 'market-events') return runtimeMetaChanged(data.marketEvents?.meta, previousMetas.marketEvents)
  if (scope === 'analysis') {
    return runtimeMetaChanged(data.valuation?.meta, previousMetas.valuation)
      || runtimeMetaChanged(data.technical?.meta, previousMetas.technical)
  }
  return appDataMetaChanged(data, previousMetas)
}

function refreshScopeSuccessMessage(scope: string, data: GssgAppData, fallbackTickers: string[]) {
  if (scope === 'valuation' || scope === 'technical' || scope === 'market-trends' || scope === 'market-events') {
    return '최신 데이터가 반영됐습니다.'
  }
  const rowCount = data.stocks?.rows?.length ?? fallbackTickers.length
  return `최신 데이터가 반영됐습니다. ${rowCount}개 종목 기준으로 갱신되었습니다.`
}

function readStoredViewMode() {
  return localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'operator' ? 'operator' : 'personal'
}

function normalizeActivePage(page: ActivePage): ActivePage {
  if (page === 'board' && !ADMIN_BOARD_FEATURE_ENABLED) return 'home'
  return page
}

function readStoredActivePage(): ActivePage {
  const stored = localStorage.getItem(ACTIVE_PAGE_STORAGE_KEY)
  return normalizeActivePage(activePages.includes(stored as ActivePage) ? stored as ActivePage : 'home')
}

function activePageFromHash() {
  const page = window.location.hash.replace(/^#\/?/, '').split('?')[0]
  if (!activePages.includes(page as ActivePage)) return null
  return normalizeActivePage(page as ActivePage)
}

function isUsageDashboardPath(pathname = window.location.pathname) {
  return pathname === '/dashboard' || pathname === '/dashboard/'
}

function readInitialActivePage(): ActivePage {
  if (isUsageDashboardPath()) return 'dashboard'
  return activePageFromHash() ?? readStoredActivePage()
}

function activePageHash(page: ActivePage) {
  return `#${page}`
}

function activePageHashParams() {
  const [, rawQuery = ''] = window.location.hash.split('?')
  return new URLSearchParams(rawQuery)
}

function notificationSettingsDeepLinkMessage() {
  const params = activePageHashParams()
  if (params.get('notification') === 'unsubscribed') {
    return '알림 수신 설정이 해제되었습니다.'
  }
  return ''
}

function pendingNotificationUnsubscribeToken() {
  return activePageHashParams().get('unsubscribeToken') ?? ''
}

function hasNotificationSettingsDeepLink() {
  const params = activePageHashParams()
  return params.get('settings') === 'notifications' || params.get('notification') === 'unsubscribed'
}

function authCallbackParams() {
  const params = new URLSearchParams(window.location.search)
  const hash = window.location.hash.replace(/^#/, '')
  if (hash.includes('=')) {
    const [, rawHashQuery = hash] = hash.split('?')
    const hashParams = new URLSearchParams(rawHashQuery)
    hashParams.forEach((value, key) => params.set(key, value))
  }
  return params
}

function authCallbackMessage() {
  const params = authCallbackParams()
  const errorCode = params.get('error_code')
  if (errorCode === 'otp_expired') {
    return '가입 확인 링크가 만료되었거나 이미 사용되었습니다.\n회원가입 탭에서 같은 이메일로 다시 요청해 주세요.'
  }
  if (params.get('error') || params.get('error_description') || errorCode) {
    return '인증 링크를 처리하지 못했습니다.\n링크를 다시 요청해 주세요.'
  }
  return ''
}

function hasAuthCallbackError() {
  const params = authCallbackParams()
  return Boolean(params.get('error') || params.get('error_code') || params.get('error_description'))
}

function hasAuthCallbackPayload() {
  const params = authCallbackParams()
  return Boolean(
    params.get('access_token')
    || params.get('refresh_token')
    || params.get('code')
    || params.get('type') === 'signup'
    || params.get('type') === 'recovery',
  )
}

function authCallbackSuccessMessage() {
  const type = authCallbackParams().get('type')
  if (type === 'signup') {
    return '이메일 인증이 완료되었습니다.\n계정으로 로그인되었습니다.'
  }
  if (type === 'recovery') {
    return '비밀번호 재설정 링크가 확인되었습니다.\n새 비밀번호를 입력해 주세요.'
  }
  if (hasAuthCallbackPayload()) {
    return '인증이 완료되었습니다.\n계정 정보를 불러왔습니다.'
  }
  return ''
}

function clearAuthCallbackFromUrl() {
  if (!hasAuthCallbackError() && !hasAuthCallbackPayload()) return
  const searchParams = new URLSearchParams(window.location.search)
  ;['code', 'error', 'error_code', 'error_description'].forEach((key) => searchParams.delete(key))
  const nextSearch = searchParams.toString()
  const nextHash = activePageHash(readStoredActivePage())
  window.history.replaceState(null, '', `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${nextHash}`)
}

function clearAuthCallbackErrorFromUrl() {
  if (!hasAuthCallbackError()) return
  clearAuthCallbackFromUrl()
}

function userSettingsStorageKey(session: UserSession | null = null) {
  return `${USER_SETTINGS_STORAGE_KEY}:${session?.email.toLowerCase() ?? 'guest'}`
}

function contributionSettingsStorageKey(session: UserSession | null = null) {
  return `${CONTRIBUTION_SETTINGS_STORAGE_KEY}:${session?.email.toLowerCase() ?? 'guest'}`
}

function readSelectedPortfolioAccount(storageKey: string) {
  try {
    return localStorage.getItem(storageKey)
  } catch {
    return null
  }
}

function personalTradeLogsStorageKey(session: UserSession | null = null) {
  return `${PERSONAL_TRADES_STORAGE_KEY}:${session?.email.toLowerCase() ?? 'guest'}`
}

function hasStoredContributionSettings(session: UserSession | null = null) {
  return Boolean(localStorage.getItem(contributionSettingsStorageKey(session)) ?? localStorage.getItem(CONTRIBUTION_SETTINGS_STORAGE_KEY))
}

function hasStoredPersonalTradeLogs(session: UserSession | null = null) {
  return Boolean(localStorage.getItem(personalTradeLogsStorageKey(session)))
}

function hasStoredWatchlist(session: UserSession | null = null) {
  if (!session) return false
  return Boolean(
    localStorage.getItem(personalWatchlistStorageKey(session))
    ?? localStorage.getItem(WATCHLIST_STORAGE_KEY),
  )
}

function resolveLocalTestWatchlist(session: UserSession) {
  if (isConfiguredAdminEmail(session.email)) return readStoredWatchlist(session)
  if (!hasStoredWatchlist(session)) return localTestWatchlist
  return readLegacyWatchlist(session) ?? initialWatchlist
}

function resolveLocalTestPersonalTrades(session: UserSession) {
  if (isConfiguredAdminEmail(session.email)) return readStoredPersonalTradeLogs(session)
  if (!hasStoredPersonalTradeLogs(session)) return localTestPersonalTrades
  return readStoredPersonalTradeLogs(session)
}

function isLocalTestSession(session: UserSession | null) {
  return Boolean(session?.id.startsWith('local-test-'))
}

function normalizeWatchlistSortSettings(value: unknown): WatchlistSortSettings {
  const allowed: WatchlistSortKey[] = [
    'registered',
    'market_kr_first',
    'market_us_first',
    'holding_first',
    'not_holding_first',
    'valuation_low_first',
    'valuation_high_first',
    'opinion_buy_first',
    'opinion_sell_first',
    'name_asc',
    'name_desc',
  ]
  const candidate = value as Partial<WatchlistSortSettings> | null
  const primary = candidate && allowed.includes(candidate.primary as WatchlistSortKey) ? candidate.primary as WatchlistSortKey : DEFAULT_WATCHLIST_SORT.primary
  const secondary = candidate && allowed.includes(candidate.secondary as WatchlistSortKey) ? candidate.secondary as WatchlistSortKey : DEFAULT_WATCHLIST_SORT.secondary
  return { primary, secondary }
}

function readOperatorWatchlistSortSettings() {
  const stored = localStorage.getItem(OPERATOR_WATCHLIST_SORT_STORAGE_KEY)
  if (!stored) return null

  try {
    return normalizeWatchlistSortSettings(JSON.parse(stored))
  } catch {
    localStorage.removeItem(OPERATOR_WATCHLIST_SORT_STORAGE_KEY)
    return null
  }
}

function storeOperatorWatchlistSortSettings(watchlistSort: WatchlistSortSettings) {
  localStorage.setItem(OPERATOR_WATCHLIST_SORT_STORAGE_KEY, JSON.stringify(watchlistSort))
}

function normalizeWatchlistTickers(value: unknown) {
  if (!Array.isArray(value)) return null
  const tickers: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const ticker = canonicalTicker(item) || item.trim().toUpperCase()
    if (ticker && !tickers.includes(ticker)) tickers.push(ticker)
  }
  return tickers
}

function normalizeNotificationChannel(value: unknown): NotificationDeliveryChannel {
  return value === 'kakaoTalk' || value === 'slack' ? value : 'email'
}

function normalizeNotificationPreferences(value: unknown): NotificationPreferences {
  const candidate = value as Partial<NotificationPreferences> | null
  const kakaoTalkConnected = typeof candidate?.kakaoTalkConnected === 'boolean' ? candidate.kakaoTalkConnected : DEFAULT_NOTIFICATION_PREFERENCES.kakaoTalkConnected
  const slackConnected = typeof candidate?.slackConnected === 'boolean' ? candidate.slackConnected : DEFAULT_NOTIFICATION_PREFERENCES.slackConnected
  const requestedChannel = normalizeNotificationChannel(candidate?.notificationChannel)
  const notificationChannel = requestedChannel === 'kakaoTalk' && !kakaoTalkConnected
    ? 'email'
    : requestedChannel === 'slack' && !slackConnected
      ? 'email'
      : requestedChannel

  return {
    opinionChangeEmail: typeof candidate?.opinionChangeEmail === 'boolean' ? candidate.opinionChangeEmail : DEFAULT_NOTIFICATION_PREFERENCES.opinionChangeEmail,
    fear3Email: candidate?.fear3Email === true,
    fear5Email: candidate?.fear5Email === true,
    greed3Email: candidate?.greed3Email === true,
    greed5Email: candidate?.greed5Email === true,
    nasdaqPeakEmail: typeof candidate?.nasdaqPeakEmail === 'boolean' ? candidate.nasdaqPeakEmail : DEFAULT_NOTIFICATION_PREFERENCES.nasdaqPeakEmail,
    weeklyTrendReport: typeof candidate?.weeklyTrendReport === 'boolean' ? candidate.weeklyTrendReport : DEFAULT_NOTIFICATION_PREFERENCES.weeklyTrendReport,
    earningsDayBefore: typeof candidate?.earningsDayBefore === 'boolean' ? candidate.earningsDayBefore : DEFAULT_NOTIFICATION_PREFERENCES.earningsDayBefore,
    adminAutoUpdateFailureEmail: typeof candidate?.adminAutoUpdateFailureEmail === 'boolean' ? candidate.adminAutoUpdateFailureEmail : DEFAULT_NOTIFICATION_PREFERENCES.adminAutoUpdateFailureEmail,
    recipientEmail: typeof candidate?.recipientEmail === 'string' ? candidate.recipientEmail.trim() : DEFAULT_NOTIFICATION_PREFERENCES.recipientEmail,
    notificationChannel,
    kakaoTalkConnected,
    slackConnected,
    kakaoTalkConnectedAt: typeof candidate?.kakaoTalkConnectedAt === 'string' ? candidate.kakaoTalkConnectedAt : DEFAULT_NOTIFICATION_PREFERENCES.kakaoTalkConnectedAt,
    slackConnectedAt: typeof candidate?.slackConnectedAt === 'string' ? candidate.slackConnectedAt : DEFAULT_NOTIFICATION_PREFERENCES.slackConnectedAt,
  }
}

function normalizeInvestmentType(value: unknown): InvestmentType | null {
  return value === 'swing' || value === 'long_term' ? value : null
}

function normalizeTradeLog(value: unknown): TradeLog | null {
  const candidate = value as Partial<TradeLog> | null
  if (!candidate || typeof candidate.ticker !== 'string' || typeof candidate.buyDate !== 'string') return null
  const normalizedStatus = String(candidate.status).replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim()

  return {
    collectingEntry: candidate.collectingEntry === true || undefined,
    collectingSystemEntry: candidate.collectingSystemEntry === true || undefined,
    collectingRecordedAt: typeof candidate.collectingRecordedAt === 'string' ? candidate.collectingRecordedAt : undefined,
    investmentAccountId: typeof candidate.investmentAccountId === 'string' ? candidate.investmentAccountId : undefined,
    investmentAccountName: typeof candidate.investmentAccountName === 'string' ? candidate.investmentAccountName : undefined,
    slotId: typeof candidate.slotId === 'string' ? candidate.slotId : undefined,
    investmentType: normalizeInvestmentType(candidate.investmentType) ?? undefined,
    investmentAmount: typeof candidate.investmentAmount === 'number' && Number.isFinite(candidate.investmentAmount) ? candidate.investmentAmount : undefined,
    buyQuantity: typeof candidate.buyQuantity === 'number' && Number.isSafeInteger(candidate.buyQuantity) && candidate.buyQuantity > 0 ? candidate.buyQuantity : undefined,
    ticker: candidate.ticker,
    name: typeof candidate.name === 'string' ? candidate.name : undefined,
    market: candidate.market === 'KR' || candidate.market === 'US' ? candidate.market : undefined,
    currentPrice: typeof candidate.currentPrice === 'string' ? candidate.currentPrice : undefined,
    strategy: typeof candidate.strategy === 'string' ? candidate.strategy : '-',
    buyDate: candidate.buyDate,
    buyTimestamp: typeof candidate.buyTimestamp === 'string' ? candidate.buyTimestamp : undefined,
    buyPrice: typeof candidate.buyPrice === 'string' ? candidate.buyPrice : '-',
    sellDate: typeof candidate.sellDate === 'string' ? candidate.sellDate : '-',
    sellPrice: typeof candidate.sellPrice === 'string' ? candidate.sellPrice : '-',
    returnPct: typeof candidate.returnPct === 'number' && Number.isFinite(candidate.returnPct) ? candidate.returnPct : 0,
    holdingDays: typeof candidate.holdingDays === 'number' || candidate.holdingDays === '-' ? candidate.holdingDays : '-',
    status: ['익절', '손절', '실패 익절', '보유 중', '매수 보류'].includes(normalizedStatus) ? normalizedStatus as TradeStatus : '보유 중',
    manualExit: candidate.manualExit === true ? true : undefined,
    manualEntry: candidate.manualEntry === true ? true : undefined,
    sellTimestamp: typeof candidate.sellTimestamp === 'string' ? candidate.sellTimestamp : undefined,
    lastSignalEmailSentAt: typeof candidate.lastSignalEmailSentAt === 'string' ? candidate.lastSignalEmailSentAt : undefined,
    lastSignalEmailDate: typeof candidate.lastSignalEmailDate === 'string' ? candidate.lastSignalEmailDate : undefined,
    exitReason: typeof candidate.exitReason === 'string' ? candidate.exitReason : undefined,
    restoreWatchDate: typeof candidate.restoreWatchDate === 'string' ? candidate.restoreWatchDate : undefined,
    restoreSignalCounts: candidate.restoreSignalCounts && typeof candidate.restoreSignalCounts === 'object' ? candidate.restoreSignalCounts : undefined,
    upperExitArmedDate: typeof candidate.upperExitArmedDate === 'string' ? candidate.upperExitArmedDate : undefined,
    supportStopPrice: typeof candidate.supportStopPrice === 'number' && Number.isFinite(candidate.supportStopPrice) ? candidate.supportStopPrice : undefined,
    trendSignalClose: typeof candidate.trendSignalClose === 'number' && Number.isFinite(candidate.trendSignalClose) ? candidate.trendSignalClose : undefined,
    breakoutLevel: typeof candidate.breakoutLevel === 'number' && Number.isFinite(candidate.breakoutLevel) ? candidate.breakoutLevel : undefined,
    heldTradingSessions: typeof candidate.heldTradingSessions === 'number' && Number.isFinite(candidate.heldTradingSessions) ? candidate.heldTradingSessions : undefined,
    supportLevel: typeof candidate.supportLevel === 'string' ? candidate.supportLevel : undefined,
    trendSignalDate: typeof candidate.trendSignalDate === 'string' ? candidate.trendSignalDate : undefined,
    entrySessionDate: typeof candidate.entrySessionDate === 'string' ? candidate.entrySessionDate : undefined,
    allocationRequestedAmount: typeof candidate.allocationRequestedAmount === 'number' ? candidate.allocationRequestedAmount : undefined,
    allocationSource: typeof candidate.allocationSource === 'string' ? candidate.allocationSource : undefined,
    allocationSignalStatus: typeof candidate.allocationSignalStatus === 'string' ? candidate.allocationSignalStatus as TradeStatus : undefined,
    allocationStatus: typeof candidate.allocationStatus === 'string' ? candidate.allocationStatus : undefined,
    allocationReason: typeof candidate.allocationReason === 'string' ? candidate.allocationReason : undefined,
    recommendedAllocationPercent: typeof candidate.recommendedAllocationPercent === 'number' && Number.isFinite(candidate.recommendedAllocationPercent) ? candidate.recommendedAllocationPercent : undefined,
    riskGroup: typeof candidate.riskGroup === 'string' ? candidate.riskGroup : undefined,
    currentRiskGroupPercent: typeof candidate.currentRiskGroupPercent === 'number' && Number.isFinite(candidate.currentRiskGroupPercent) ? candidate.currentRiskGroupPercent : undefined,
    postRiskGroupPercent: typeof candidate.postRiskGroupPercent === 'number' && Number.isFinite(candidate.postRiskGroupPercent) ? candidate.postRiskGroupPercent : undefined,
    openPositionCount: typeof candidate.openPositionCount === 'number' && Number.isFinite(candidate.openPositionCount) ? candidate.openPositionCount : undefined,
    maxPositionCount: typeof candidate.maxPositionCount === 'number' && Number.isFinite(candidate.maxPositionCount) ? candidate.maxPositionCount : undefined,
  }
}

function readStoredPersonalTradeLogs(session: UserSession | null = null) {
  if (!session) return []
  const stored = localStorage.getItem(personalTradeLogsStorageKey(session))
  if (!stored) return personalTrades

  try {
    const parsed = JSON.parse(stored)
    if (!Array.isArray(parsed)) return personalTrades
    const normalized = parsed.map(normalizeTradeLog).filter((trade): trade is TradeLog => Boolean(trade))
    if (import.meta.env.DEV && normalized.length > 0 && normalized.every((trade) => !trade.investmentType)) {
      return personalTrades
    }
    return normalized
  } catch {
    localStorage.removeItem(personalTradeLogsStorageKey(session))
    return personalTrades
  }
}

function storePersonalTradeLogs(session: UserSession | null, trades: TradeLog[]) {
  localStorage.setItem(personalTradeLogsStorageKey(session), JSON.stringify(trades))
}

function readStoredUserSettings(session: UserSession | null = null): StoredUserSettings {
  const stored = localStorage.getItem(userSettingsStorageKey(session)) ?? (session ? localStorage.getItem(USER_SETTINGS_STORAGE_KEY) : null)
  if (!stored) {
    return {
      ...DEFAULT_USER_SETTINGS,
      watchlistSort: session ? DEFAULT_USER_SETTINGS.watchlistSort : readOperatorWatchlistSortSettings() ?? DEFAULT_USER_SETTINGS.watchlistSort,
    }
  }

  try {
    const parsed = JSON.parse(stored)
    return {
      watchlistSort: normalizeWatchlistSortSettings(parsed.watchlistSort),
      notificationPreferences: normalizeNotificationPreferences(parsed.notificationPreferences),
      investmentType: availableInvestmentType(parsed.investmentType),
    }
  } catch {
    localStorage.removeItem(userSettingsStorageKey(session))
    return {
      ...DEFAULT_USER_SETTINGS,
      watchlistSort: session ? DEFAULT_USER_SETTINGS.watchlistSort : readOperatorWatchlistSortSettings() ?? DEFAULT_USER_SETTINGS.watchlistSort,
    }
  }
}

function storeUserSettings(
  session: UserSession | null,
  watchlistSort: WatchlistSortSettings,
  notificationPreferences: NotificationPreferences,
  investmentType: InvestmentType | null,
) {
  localStorage.setItem(userSettingsStorageKey(session), JSON.stringify({ watchlistSort, notificationPreferences, investmentType }))
}

function readCachedRemoteUserSettings() {
  const stored = localStorage.getItem(USER_SETTINGS_REMOTE_CACHE_STORAGE_KEY)
  if (!stored) return null

  try {
    const parsed = JSON.parse(stored)
    return {
      watchlistSort: normalizeWatchlistSortSettings(parsed.watchlistSort),
      notificationPreferences: normalizeNotificationPreferences(parsed.notificationPreferences),
      investmentType: availableInvestmentType(parsed.investmentType),
    }
  } catch {
    localStorage.removeItem(USER_SETTINGS_REMOTE_CACHE_STORAGE_KEY)
    return null
  }
}

function storeCachedRemoteUserSettings(settings: StoredUserSettings) {
  localStorage.setItem(USER_SETTINGS_REMOTE_CACHE_STORAGE_KEY, JSON.stringify(settings))
}

function normalizeSlotPercent(value: unknown) {
  const number = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isFinite(number)) return null
  return Math.min(100, Math.max(0, Math.round(number * 10) / 10))
}

function equalSlotPercents(slotCount: number) {
  const count = Math.min(20, Math.max(1, Math.round(slotCount)))
  const rounded = Math.round((100 / count) * 10) / 10
  const percents = Array.from({ length: count }, () => rounded)
  const remainder = Math.round((100 - rounded * count) * 10) / 10
  if (remainder !== 0) {
    percents[count - 1] = Math.round((percents[count - 1] + remainder) * 10) / 10
  }
  return percents
}

function slotPercentDraftValue(value: string) {
  const cleaned = value.replace(/[^0-9.]/g, '')
  if (!cleaned) return ''
  const dot = cleaned.indexOf('.')
  if (dot < 0) return cleaned
  const whole = cleaned.slice(0, dot)
  const fraction = cleaned.slice(dot + 1).replace(/\./g, '').slice(0, 1)
  return `${whole}.${fraction}`
}

function isLegacySwingThreeSlot(candidate: Partial<AllocationSettings> | null | undefined) {
  const percents = Array.isArray(candidate?.slotPercents) ? candidate.slotPercents : []
  return candidate?.slotCount === 3
    && Number(percents[0]) === 50
    && Number(percents[1]) === 25
    && Number(percents[2]) === 25
}

function normalizeAllocationSettings(value: unknown, investmentType: InvestmentType): AllocationSettings {
  const fallback = DEFAULT_ALLOCATION_SETTINGS[investmentType]
  const candidate = value as Partial<AllocationSettings> | null
  const useFallbackSlots = investmentType === 'swing' && isLegacySwingThreeSlot(candidate)
  const slotCount = !useFallbackSlots && typeof candidate?.slotCount === 'number' && Number.isFinite(candidate.slotCount)
    ? Math.min(20, Math.max(1, Math.round(candidate.slotCount)))
    : fallback.slotCount
  const candidatePercents = !useFallbackSlots && Array.isArray(candidate?.slotPercents) ? candidate.slotPercents : []
  const slotPercents = Array.from({ length: slotCount }, (_, index) => {
    const normalized = normalizeSlotPercent(candidatePercents[index])
    if (normalized !== null) return normalized
    return fallback.slotPercents[index] ?? 0
  })
  const megaTrendOnly = typeof candidate?.megaTrendOnly === 'boolean'
    ? candidate.megaTrendOnly
    : fallback.megaTrendOnly

  return { slotCount, slotPercents, megaTrendOnly }
}

function normalizeContributionSettings(value: unknown): ContributionSettings {
  const candidate = value as Partial<ContributionSettings> | null
  if (!candidate) return DEFAULT_CONTRIBUTION_SETTINGS
  const frequency = candidate.frequency === 'weekly' || candidate.frequency === 'monthly' || candidate.frequency === 'yearly' ? candidate.frequency : DEFAULT_CONTRIBUTION_SETTINGS.frequency
  const initialCapital = typeof candidate.initialCapital === 'number' && Number.isFinite(candidate.initialCapital)
    ? Math.max(0, Math.round(candidate.initialCapital))
    : DEFAULT_CONTRIBUTION_SETTINGS.initialCapital
  const amount = typeof candidate.amount === 'number' && Number.isFinite(candidate.amount)
    ? Math.max(0, Math.round(candidate.amount))
    : DEFAULT_CONTRIBUTION_SETTINGS.amount

  return {
    accounts: normalizeInvestmentAccounts(candidate.accounts),
    collectingSince: typeof candidate.collectingSince === 'string' ? candidate.collectingSince : undefined,
    initialCapital,
    frequency,
    amount,
    dayOfWeek: Math.min(6, Math.max(0, Number(candidate.dayOfWeek) || DEFAULT_CONTRIBUTION_SETTINGS.dayOfWeek)),
    monthOfYear: Math.min(12, Math.max(1, Number(candidate.monthOfYear) || 1)),
    dayOfMonth: Math.min(31, Math.max(1, Number(candidate.dayOfMonth) || DEFAULT_CONTRIBUTION_SETTINGS.dayOfMonth)),
    allocationByInvestmentType: {
      swing: normalizeAllocationSettings(candidate.allocationByInvestmentType?.swing, 'swing'),
      long_term: normalizeAllocationSettings(candidate.allocationByInvestmentType?.long_term, 'long_term'),
    },
  }
}

function readStoredContributionSettings(session: UserSession | null = null): ContributionSettings {
  const stored = localStorage.getItem(contributionSettingsStorageKey(session)) ?? localStorage.getItem(CONTRIBUTION_SETTINGS_STORAGE_KEY)
  if (!stored) return DEFAULT_CONTRIBUTION_SETTINGS
  try {
    return normalizeContributionSettings(JSON.parse(stored))
  } catch {
    localStorage.removeItem(contributionSettingsStorageKey(session))
    return DEFAULT_CONTRIBUTION_SETTINGS
  }
}

function storeContributionSettings(session: UserSession | null, settings: ContributionSettings) {
  localStorage.setItem(contributionSettingsStorageKey(session), JSON.stringify(settings))
}

function readStoredLocalTestSession({ allowProduction = false } = {}): UserSession | null {
  if (!import.meta.env.DEV && !allowProduction) return null
  const stored = localStorage.getItem(LOCAL_TEST_SESSION_STORAGE_KEY)
  if (!stored) return null

  try {
    const parsed = JSON.parse(stored) as Partial<UserSession>
    if (typeof parsed.email !== 'string' || typeof parsed.id !== 'string' || typeof parsed.name !== 'string') return null
    return {
      id: parsed.id,
      email: parsed.email,
      name: parsed.name,
      loggedInAt: typeof parsed.loggedInAt === 'string' ? parsed.loggedInAt : new Date().toISOString(),
    }
  } catch {
    localStorage.removeItem(LOCAL_TEST_SESSION_STORAGE_KEY)
    return null
  }
}

function storeLocalTestSession(session: UserSession | null, { allowProduction = false } = {}) {
  if (!import.meta.env.DEV && !allowProduction) return
  if (!session) {
    localStorage.removeItem(LOCAL_TEST_SESSION_STORAGE_KEY)
    return
  }
  localStorage.setItem(LOCAL_TEST_SESSION_STORAGE_KEY, JSON.stringify(session))
}

function readStoredApiLogs() {
  const stored = localStorage.getItem(API_LOGS_STORAGE_KEY)
  if (!stored) return []
  try {
    const parsed = JSON.parse(stored)
    return Array.isArray(parsed) ? parsed.filter((row): row is ApiLog => typeof row?.id === 'string') : []
  } catch {
    localStorage.removeItem(API_LOGS_STORAGE_KEY)
    return []
  }
}

function storeApiLogs(logs: ApiLog[]) {
  const cutoff = Date.now() - 21 * 24 * 60 * 60 * 1000
  localStorage.setItem(API_LOGS_STORAGE_KEY, JSON.stringify(
    logs.filter((log) => new Date(log.createdAt).getTime() >= cutoff).slice(0, 200),
  ))
}

function mapApiLog(row: {
  id: string
  trigger_name: string
  status: string
  message: string | null
  created_at: string
  metadata: Record<string, unknown> | null
  profiles?: { email?: string | null } | null
}): ApiLog {
  return {
    id: row.id,
    triggerName: row.trigger_name,
    status: row.status === 'failure' ? 'failure' : 'success',
    message: row.message ?? '',
    createdAt: row.created_at,
    actorEmail: row.profiles?.email ?? undefined,
    metadata: row.metadata ?? {},
  }
}

function sessionFromSupabaseUser(user: User): UserSession {
  return {
    id: user.id,
    email: user.email ?? '',
    name: userDisplayName(user),
    loggedInAt: user.last_sign_in_at ?? new Date().toISOString(),
  }
}

function mapBoardPost(row: {
  id: string
  category: string
  content: string
  created_at: string
  author_id: string
  author_name: string
  hidden: boolean | null
  board_comments?: Array<{
    id: string
    post_id: string
    content: string
    created_at: string
    author_id: string
    author_name: string
  }> | null
}): BoardPost {
  return {
    id: row.id,
    category: boardCategories.includes(row.category as BoardCategory) ? row.category as BoardCategory : '기타',
    content: row.content,
    createdAt: row.created_at,
    authorId: row.author_id,
    authorName: row.author_name,
    comments: (row.board_comments ?? [])
      .map(mapBoardComment)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()),
    hidden: row.hidden ?? false,
  }
}

function mapBoardComment(row: {
  id: string
  post_id: string
  content: string
  created_at: string
  author_id: string
  author_name: string
}): BoardComment {
  return {
    id: row.id,
    postId: row.post_id,
    content: row.content,
    createdAt: row.created_at,
    authorId: row.author_id,
    authorName: row.author_name,
  }
}

const searchUniverse: Stock[] = [
  {
    ticker: '005930',
    name: '삼성전자',
    market: 'KR',
    fairPrice: '₩82,000',
    currentPrice: '₩84,200',
    valuation: '보통',
    opinion: '관망',
    strategies: ['1. 시장 공포 저점 진입'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'NVDA',
    name: 'NVIDIA',
    market: 'US',
    fairPrice: '$98.00',
    currentPrice: '$109.88',
    valuation: '고평가',
    opinion: '관망',
    strategies: ['1. 시장 공포 저점 진입'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'AAPL',
    name: 'Apple',
    market: 'US',
    fairPrice: '$203.00',
    currentPrice: '$195.42',
    valuation: '보통',
    opinion: '매수',
    strategies: ['1. 시장 공포 저점 진입', '2. 상승 추세 이평선 눌림목'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'TSLA',
    name: 'Tesla',
    market: 'US',
    fairPrice: '$230.00',
    currentPrice: '$265.30',
    valuation: '고평가',
    opinion: '매도',
    strategies: ['2. 상승 추세 이평선 눌림목'],
    updatedAt: '2시간 전',
  },
  {
    ticker: '035420',
    name: 'NAVER',
    market: 'KR',
    fairPrice: '₩245,000',
    currentPrice: '₩209,500',
    valuation: '저평가',
    opinion: '매수',
    strategies: ['2. 상승 추세 이평선 눌림목'],
    updatedAt: '2시간 전',
  },
  {
    ticker: '042700',
    name: '한미반도체',
    market: 'KR',
    fairPrice: '₩178,000',
    currentPrice: '₩169,400',
    valuation: '보통',
    opinion: '관망',
    strategies: ['1. 시장 공포 저점 진입'],
    updatedAt: '2시간 전',
  },
  {
    ticker: '247540',
    name: '에코프로비엠',
    market: 'KR',
    fairPrice: '₩132,000',
    currentPrice: '₩151,800',
    valuation: '고평가',
    opinion: '매도',
    strategies: ['2. 상승 추세 이평선 눌림목'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'ONON',
    name: 'On Holding',
    market: 'US',
    fairPrice: '$46.00',
    currentPrice: '$38.30',
    valuation: '보통',
    opinion: '매수',
    strategies: ['1. 시장 공포 저점 진입'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'BE',
    name: 'Bloom Energy',
    market: 'US',
    fairPrice: '$27.00',
    currentPrice: '$20.70',
    valuation: '저평가',
    opinion: '관망',
    strategies: ['2. 상승 추세 이평선 눌림목'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'LRCX',
    name: 'Lam Research',
    market: 'US',
    fairPrice: '$104.00',
    currentPrice: '$95.20',
    valuation: '보통',
    opinion: '매수',
    strategies: ['1. 시장 공포 저점 진입'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'SNDK',
    name: 'Sandisk',
    market: 'US',
    fairPrice: '$68.00',
    currentPrice: '$57.40',
    valuation: '저평가',
    opinion: '관망',
    strategies: ['1. 시장 공포 저점 진입'],
    updatedAt: '2시간 전',
  },
  {
    ticker: 'MSFT',
    name: 'Microsoft',
    market: 'US',
    fairPrice: '$520.00',
    currentPrice: '$485.90',
    valuation: '보통',
    opinion: '매수',
    strategies: ['2. 상승 추세 이평선 눌림목'],
    updatedAt: '2시간 전',
  },
]

function stockSearchShell(stock: Stock): Stock {
  return {
    ...withDisplayStockName(stock),
    fairPrice: '-',
    currentPrice: '-',
    valuation: '보통',
    opinion: '관망',
    strategies: [],
    category: stock.category,
    industry: stock.industry ?? '-',
    updatedAt: '-',
  }
}

function mergeStocks(primary: Stock[], secondary: Stock[]) {
  const rowsByTicker = new Map<string, Stock>()
  for (const stock of secondary) rowsByTicker.set(stock.ticker, stockSearchShell(stock))
  for (const stock of primary) rowsByTicker.set(stock.ticker, withDisplayStockName(stock))
  return [...rowsByTicker.values()]
}

function watchlistStockShell(ticker: string): Stock {
  const normalized = ticker.trim().toUpperCase()
  return stockSearchShell({
    ticker: normalized,
    name: stockName(normalized),
    market: stockMarket(normalized),
    fairPrice: '-',
    currentPrice: '-',
    valuation: '보통',
    opinion: '관망',
    strategies: [],
    updatedAt: '-',
  })
}

function resolveStockForTicker(ticker: string, primaryStocks: Stock[], fallbackStocks: Stock[] = []) {
  const normalized = canonicalTicker(ticker) || ticker.trim().toUpperCase()
  const matchesTicker = (stock: Stock) => tickerMatches(stock.ticker, normalized)
  const fromPrimary = primaryStocks.find(matchesTicker)
  if (fromPrimary) return withDisplayStockName(fromPrimary)
  const fromFallback = fallbackStocks.find(matchesTicker)
  if (fromFallback) return withDisplayStockName(fromFallback)
  return watchlistStockShell(normalized)
}

const initialWatchlist: string[] = []

const operatorTickers: string[] = []
const strategyFiltersByInvestmentType: Record<InvestmentType, string[]> = {
  swing: ['1', '2', '3', '4', '5', '6', '7'],
  long_term: ['1', '2', '3', '4'],
}
const personalTrades: TradeLog[] = []
const localTestWatchlist = ['AVGO', 'NVDA', 'MSFT', '005930']
const localTestPersonalTrades: TradeLog[] = [
  {
    investmentType: 'long_term',
    ticker: 'AVGO',
    name: 'Broadcom',
    market: 'US',
    currentPrice: '$425.19',
    strategy: '1. 시장 공포 저점 진입',
    buyDate: '2026.04.18',
    buyPrice: '$389.40',
    sellDate: '-',
    sellPrice: '-',
    returnPct: 0,
    holdingDays: '-',
    status: '보유 중',
  },
  {
    investmentType: 'long_term',
    ticker: 'MSFT',
    name: 'Microsoft',
    market: 'US',
    currentPrice: '$485.90',
    strategy: '2. 상승 추세 이평선 눌림목',
    buyDate: '2026.04.22',
    buyPrice: '$461.30',
    sellDate: '-',
    sellPrice: '-',
    returnPct: 0,
    holdingDays: '-',
    status: '보유 중',
  },
  {
    investmentType: 'swing',
    ticker: 'AVGO',
    name: 'Broadcom',
    market: 'US',
    currentPrice: '$425.19',
    strategy: '1. 시장 공포 저점 진입',
    buyDate: '2026.04.18',
    buyPrice: '$389.40',
    sellDate: '2026.05.15',
    sellPrice: '$425.19',
    returnPct: 9.19,
    holdingDays: 27,
    status: '실패 익절',
  },
  {
    investmentType: 'swing',
    ticker: 'NVDA',
    name: 'NVIDIA',
    market: 'US',
    currentPrice: '$118.40',
    strategy: '1. 시장 공포 저점 진입',
    buyDate: '2026.04.15',
    buyPrice: '$104.20',
    sellDate: '2026.05.08',
    sellPrice: '$118.40',
    returnPct: 13.63,
    holdingDays: 23,
    status: '익절',
  },
  {
    investmentType: 'swing',
    ticker: '005930',
    name: '삼성전자',
    market: 'KR',
    currentPrice: '₩78,300',
    strategy: '2. 상승 추세 이평선 눌림목',
    buyDate: '2026.05.02',
    buyPrice: '₩75,100',
    sellDate: '-',
    sellPrice: '-',
    returnPct: 0,
    holdingDays: '-',
    status: '보유 중',
  },
]
const operatorTrades: TradeLog[] = []
const valuationMetrics: Record<string, ValuationMetric> = {
  '005930': {
    marketCap: '106조 7,264억',
    sales: '186조 2,545억',
    salesQoq: '+3.2%',
    salesYoyTtm: '+11.8%',
    salesPastYears: '+4.9% / +6.2%',
    currentRatio: '2.61',
    priceToFreeCashFlow: '18.4',
    priceToSales: '1.02',
    per: '15.03',
    pbr: '1.21',
    roe: '8.41%',
    peg: '1.8',
    sharesOutstanding: '59억 6,978만',
    grossMargin: '38.7%',
    operatingMargin: '14.2%',
    epsTtm: '₩3,240',
    epsNextYear: '₩4,110',
    epsQoq: '+18.2%',
    ruleOf40: '26.0%',
    earningsDate: '2026.07.30',
  },
  NVDA: {
    marketCap: '1,292조 1,040억',
    sales: '333조 6,059억',
    salesQoq: '+12.1%',
    salesYoyTtm: '+68.4%',
    salesPastYears: '+37.4% / +52.8%',
    currentRatio: '4.77',
    priceToFreeCashFlow: '59.2',
    priceToSales: '30.46',
    per: '38.57',
    pbr: '20.18',
    roe: '52.3%',
    peg: '1.2',
    sharesOutstanding: '244억',
    grossMargin: '74.6%',
    operatingMargin: '61.9%',
    epsTtm: '$2.84',
    epsNextYear: '$4.12',
    epsQoq: '+64.1%',
    ruleOf40: '130.3%',
    earningsDate: '2026.05.27',
  },
  AAPL: {
    marketCap: '973조 1,467억',
    sales: '341억',
    salesQoq: '+0.4%',
    salesYoyTtm: '+2.1%',
    salesPastYears: '+1.1% / +5.4%',
    currentRatio: '0.87',
    priceToFreeCashFlow: '28.6',
    priceToSales: '9.43',
    per: '21.81',
    pbr: '7.37',
    roe: '44.0%',
    peg: '2.7',
    sharesOutstanding: '151억',
    grossMargin: '46.2%',
    operatingMargin: '31.5%',
    epsTtm: '$6.43',
    epsNextYear: '$7.12',
    epsQoq: '+3.7%',
    ruleOf40: '33.6%',
    earningsDate: '2026.07.23',
  },
  TSLA: {
    marketCap: '108조 7,264억',
    sales: '186조 2,545억',
    salesQoq: '-8.7%',
    salesYoyTtm: '-3.4%',
    salesPastYears: '+16.2% / +24.1%',
    currentRatio: '2.03',
    priceToFreeCashFlow: '96.3',
    priceToSales: '8.29',
    per: '148.2',
    pbr: '10.46',
    roe: '5.0%',
    peg: '5.8',
    sharesOutstanding: '32억 1,000만',
    grossMargin: '17.8%',
    operatingMargin: '6.3%',
    epsTtm: '$1.79',
    epsNextYear: '$2.18',
    epsQoq: '-20.4%',
    ruleOf40: '2.9%',
    earningsDate: '2026.07.16',
  },
  '035420': {
    marketCap: '27조 9,575억',
    sales: '97조 4,293억',
    salesQoq: '+4.8%',
    salesYoyTtm: '+10.9%',
    salesPastYears: '+9.1% / +13.3%',
    currentRatio: '1.55',
    priceToFreeCashFlow: '15.8',
    priceToSales: '0.29',
    per: '3.27',
    pbr: '0.58',
    roe: '19.0%',
    peg: '0.6',
    sharesOutstanding: '1억 6,400만',
    grossMargin: '39.4%',
    operatingMargin: '15.1%',
    epsTtm: '₩64,120',
    epsNextYear: '₩69,800',
    epsQoq: '+9.8%',
    ruleOf40: '26.0%',
    earningsDate: '2026.08.06',
  },
  '042700': {
    marketCap: '35조 7,499억',
    sales: '5,766억',
    salesQoq: '+16.7%',
    salesYoyTtm: '+44.6%',
    salesPastYears: '+28.2% / +35.1%',
    currentRatio: '3.21',
    priceToFreeCashFlow: '42.6',
    priceToSales: '60.83',
    per: '164.8',
    pbr: '50.56',
    roe: '34.8%',
    peg: '3.9',
    sharesOutstanding: '9,771만',
    grossMargin: '57.1%',
    operatingMargin: '36.8%',
    epsTtm: '₩1,028',
    epsNextYear: '₩1,790',
    epsQoq: '+52.6%',
    ruleOf40: '81.4%',
    earningsDate: '2026.08.12',
  },
  '247540': {
    marketCap: '20조 1,531억',
    sales: '2조 5,316억',
    salesQoq: '-4.9%',
    salesYoyTtm: '-21.6%',
    salesPastYears: '+18.4% / +41.7%',
    currentRatio: '1.12',
    priceToFreeCashFlow: '-',
    priceToSales: '7.96',
    per: '511.17',
    pbr: '11.65',
    roe: '2.29%',
    peg: '-',
    sharesOutstanding: '9,782만',
    grossMargin: '12.8%',
    operatingMargin: '-1.6%',
    epsTtm: '₩297',
    epsNextYear: '₩1,240',
    epsQoq: '-36.5%',
    ruleOf40: '-23.2%',
    earningsDate: '2026.08.07',
  },
  ONON: {
    marketCap: '62조 1,452억',
    sales: '11조 3,143억',
    salesQoq: '+28.9%',
    salesYoyTtm: '+32.2%',
    salesPastYears: '+43.6% / +49.8%',
    currentRatio: '2.77',
    priceToFreeCashFlow: '48.5',
    priceToSales: '5.49',
    per: '91.44',
    pbr: '6.59',
    roe: '7.70%',
    peg: '2.1',
    sharesOutstanding: '6억 3,000만',
    grossMargin: '59.8%',
    operatingMargin: '12.6%',
    epsTtm: '$0.42',
    epsNextYear: '$0.75',
    epsQoq: '+41.0%',
    ruleOf40: '44.8%',
    earningsDate: '2026.05.12',
  },
  BE: {
    marketCap: '5조 7,499억',
    sales: '1조 2,202억',
    salesQoq: '-3.6%',
    salesYoyTtm: '+8.1%',
    salesPastYears: '+17.7% / +19.4%',
    currentRatio: '2.01',
    priceToFreeCashFlow: '-',
    priceToSales: '0.68',
    per: '37.21',
    pbr: '50.56',
    roe: '4.67%',
    peg: '1.4',
    sharesOutstanding: '2억 2,800만',
    grossMargin: '23.8%',
    operatingMargin: '-4.7%',
    epsTtm: '$0.56',
    epsNextYear: '$0.92',
    epsQoq: '+12.3%',
    ruleOf40: '3.4%',
    earningsDate: '2026.05.08',
  },
  LRCX: {
    marketCap: '53조 5,742억',
    sales: '13조 6,549억',
    salesQoq: '+7.5%',
    salesYoyTtm: '+18.0%',
    salesPastYears: '+8.8% / +15.7%',
    currentRatio: '2.44',
    priceToFreeCashFlow: '24.2',
    priceToSales: '4.81',
    per: '81.71',
    pbr: '14.37',
    roe: '19.20%',
    peg: '1.9',
    sharesOutstanding: '12억 8,000만',
    grossMargin: '47.5%',
    operatingMargin: '29.6%',
    epsTtm: '$1.16',
    epsNextYear: '$1.42',
    epsQoq: '+20.6%',
    ruleOf40: '47.6%',
    earningsDate: '2026.07.29',
  },
  SNDK: {
    marketCap: '15조 8,925억',
    sales: '15조 2,726억',
    salesQoq: '+5.2%',
    salesYoyTtm: '+14.6%',
    salesPastYears: '+2.3% / +7.2%',
    currentRatio: '1.62',
    priceToFreeCashFlow: '31.4',
    priceToSales: '1.04',
    per: '55.1',
    pbr: '35.64',
    roe: '75.30%',
    peg: '2.4',
    sharesOutstanding: '3억 4,200만',
    grossMargin: '38.1%',
    operatingMargin: '18.3%',
    epsTtm: '$1.04',
    epsNextYear: '$1.68',
    epsQoq: '+39.1%',
    ruleOf40: '32.9%',
    earningsDate: '2026.08.14',
  },
  MSFT: {
    marketCap: '3,840조 1,000억',
    sales: '328조 8,000억',
    salesQoq: '+6.4%',
    salesYoyTtm: '+15.2%',
    salesPastYears: '+14.0% / +16.8%',
    currentRatio: '1.35',
    priceToFreeCashFlow: '45.2',
    priceToSales: '11.68',
    per: '36.4',
    pbr: '11.90',
    roe: '33.1%',
    peg: '2.3',
    sharesOutstanding: '74억 3,000만',
    grossMargin: '69.8%',
    operatingMargin: '44.7%',
    epsTtm: '$13.32',
    epsNextYear: '$15.10',
    epsQoq: '+11.2%',
    ruleOf40: '59.9%',
    earningsDate: '2026.07.28',
  },
}

function normalizeQuery(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

function shareClassLabel(name: string) {
  const classMatch = name.match(/\bClass\s+([A-Z])\b/i)
  const seriesMatch = name.match(/\bSeries\s+([A-Z0-9]+)\b/i)
  const preferred = /\bPreferred\b|\bMandatory Convertible\b|\bPref\b/i.test(name)
  const labels: string[] = []
  if (classMatch) labels.push(`Class ${classMatch[1].toUpperCase()}`)
  if (seriesMatch && preferred) labels.push(`Series ${seriesMatch[1].toUpperCase()} Pref`)
  else if (preferred && !classMatch) labels.push('Preferred')
  return labels.join(' ')
}

function displayStockName(name: string) {
  let value = name.trim()
  if (!value) return '-'
  const label = shareClassLabel(value)

  for (const marker of [
    ' - American Depositary Shares',
    ' - American Depository Shares',
    ' American Depositary Shares',
    ' American Depository Shares',
    ' American Depositary',
    ' American Depository',
    ' Depositary Shares',
    ' Depository Shares',
    ' Class A Common Stock',
    ' Class B Common Stock',
    ' Class C Common Stock',
    ' Class A Capital Stock',
    ' Class B Capital Stock',
    ' Class C Capital Stock',
    ' Common Stock',
    ' Capital Stock',
    ' ADS',
  ]) {
    if (value.includes(marker)) {
      value = value.split(marker, 1)[0].trim()
    }
  }

  value = value
    .replace(/\bClass\s+[A-Z]\b/gi, ' ')
    .replace(/\bSeries\s+[A-Z0-9]+\b/gi, ' ')
    .replace(/\bMandatory Convertible\b/gi, ' ')
    .replace(/\bPreferred Stock\b/gi, ' ')
    .replace(/\bPreferred\b/gi, ' ')
    .replace(/\bPref\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,-]+|[\s,-]+$/g, '')

  for (const suffix of [', Ltd.', ' Ltd.', ', Inc.', ' Inc.', ', Corp.', ' Corp.', ', Co.', ' Co.']) {
    const index = value.indexOf(suffix)
    if (index !== -1) {
      value = value.slice(0, index).trim()
      break
    }
  }

  value = value.replace(/\s+/g, ' ').replace(/^[\s,-]+|[\s,-]+$/g, '')
  if (label && !new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(value)) {
    value = `${value} ${label}`.trim()
  }
  return value || '-'
}

const TICKER_ALIASES: Record<string, string> = {
  // Nasdaq when-issued → regular-way (effective 2026-07-13)
  SKHYV: 'SKHY',
}

function canonicalTicker(ticker: string) {
  const normalized = ticker.trim().toUpperCase()
  if (!normalized) return ''
  return TICKER_ALIASES[normalized] ?? normalized
}

function tickerMatches(left: string, right: string) {
  return canonicalTicker(left) === canonicalTicker(right)
}

function withDisplayStockName(stock: Stock): Stock {
  return {
    ...stock,
    ticker: canonicalTicker(stock.ticker) || stock.ticker,
    name: displayStockName(stock.name),
    // 구버전 캐시 페이로드 등 strategies가 없는 원본이 들어와도 항상 배열을 보장한다.
    strategies: stock.strategies ?? [],
  }
}

function withCanonicalTickerKeys<T>(rows: Record<string, T> | null | undefined): Record<string, T> {
  if (!rows || typeof rows !== 'object') return {}
  const next: Record<string, T> = {}
  for (const [ticker, value] of Object.entries(rows)) {
    const key = canonicalTicker(ticker) || ticker
    next[key] = value
  }
  return next
}

function stockSearchRank(stock: Stock, normalizedQuery: string) {
  const ticker = normalizeQuery(stock.ticker)
  const name = normalizeQuery(stock.name)

  if (ticker === normalizedQuery) return 0
  if (ticker.startsWith(normalizedQuery)) return 1
  if (ticker.includes(normalizedQuery)) return 2
  if (name.startsWith(normalizedQuery)) return 3
  if (name.includes(normalizedQuery)) return 4
  return 99
}

function releaseVerticalScrollAtEdge(event: globalThis.WheelEvent) {
  const container = event.currentTarget as HTMLElement | null
  if (!container) return
  if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) return
  const hasVerticalOverflow = container.scrollHeight - container.clientHeight > 1
  const isAtTop = container.scrollTop <= 0
  const isAtBottom = Math.ceil(container.scrollTop + container.clientHeight) >= container.scrollHeight - 1
  const atEdgeInScrollDirection = !hasVerticalOverflow || (event.deltaY < 0 && isAtTop) || (event.deltaY > 0 && isAtBottom)
  if (!atEdgeInScrollDirection) return

  event.preventDefault()
  const activeElement = document.activeElement
  if (activeElement instanceof HTMLElement && container.contains(activeElement)) {
    activeElement.blur()
  }
  window.scrollBy({ top: event.deltaY, behavior: 'auto' })
}

const horizontalTouchOrigin = new WeakMap<EventTarget, { x: number; y: number }>()

function rememberHorizontalTouchStart(event: Event) {
  const touchEvent = event as globalThis.TouchEvent
  if (touchEvent.touches.length !== 1 || !event.currentTarget) return
  const touch = touchEvent.touches[0]
  horizontalTouchOrigin.set(event.currentTarget, { x: touch.clientX, y: touch.clientY })
}

function clearHorizontalTouchOrigin(event: Event) {
  if (event.currentTarget) horizontalTouchOrigin.delete(event.currentTarget)
}

function lockHorizontalOverscroll(event: Event) {
  const container = event.currentTarget
  if (!(container instanceof HTMLElement)) return
  const touchEvent = event as globalThis.TouchEvent
  if (touchEvent.touches.length !== 1) return

  const touch = touchEvent.touches[0]
  const last = horizontalTouchOrigin.get(container)
  if (!last) {
    horizontalTouchOrigin.set(container, { x: touch.clientX, y: touch.clientY })
    return
  }

  const dx = touch.clientX - last.x
  const dy = touch.clientY - last.y
  last.x = touch.clientX
  last.y = touch.clientY

  if (Math.abs(dx) <= Math.abs(dy) || dx === 0) return

  const maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth)
  const atLeft = container.scrollLeft <= 0
  const atRight = container.scrollLeft >= maxScrollLeft - 1
  if ((atLeft && dx > 0) || (atRight && dx < 0)) {
    touchEvent.preventDefault()
  }
}

// React의 onWheel은 루트에 passive로 등록돼 내부 preventDefault가 무시되고 경고를 쏟는다.
// 비-passive 네이티브 wheel/touchmove 리스너를 직접 붙여 가장자리 스크롤 제어를 정상 동작시킨다.
const MOBILE_SHEET_MAX_WIDTH = 760

function isMobileSheetViewport() {
  return typeof window !== 'undefined' && window.matchMedia(`(max-width: ${MOBILE_SHEET_MAX_WIDTH}px)`).matches
}

function appHeaderFreezeTop() {
  const header = document.querySelector<HTMLElement>('.app-header')
  return header ? Math.round(header.getBoundingClientRect().bottom) : 0
}

function SheetScrollSurface({
  className = '',
  wheelRef,
  children,
}: {
  className?: string
  wheelRef?: (node: HTMLDivElement | null) => void
  children: ReactNode
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const xScrollRef = useRef<HTMLDivElement | null>(null)
  const scaleFrameRef = useRef<HTMLDivElement | null>(null)
  const freezeRef = useRef<HTMLDivElement | null>(null)
  const freezeInnerRef = useRef<HTMLDivElement | null>(null)

  const setXScrollNode = useCallback((node: HTMLDivElement | null) => {
    xScrollRef.current = node
    wheelRef?.(node)
  }, [wheelRef])

  useLayoutEffect(() => {
    const frame = scaleFrameRef.current
    if (!frame) return
    const scroller = xScrollRef.current
    const wrap = wrapRef.current
    if (!scroller || !wrap) return
    const resize = () => {
      if (!isMobileSheetViewport()) {
        wrap.style.height = ''
        return
      }
      const scale = parseFloat(window.getComputedStyle(frame).getPropertyValue('--mobile-view-scale')) || 1
      const height = `${scroller.offsetHeight * scale}px`
      if (wrap.style.height !== height) wrap.style.height = height
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(scroller)
    window.addEventListener('resize', resize)
    window.addEventListener('mobile-table-zoom-change', resize)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', resize)
      window.removeEventListener('mobile-table-zoom-change', resize)
      wrap.style.height = ''
    }
  }, [])

  useLayoutEffect(() => {
    const wrap = wrapRef.current
    const scroller = xScrollRef.current
    const freeze = freezeRef.current
    const freezeInner = freezeInnerRef.current
    if (!wrap || !scroller || !freeze || !freezeInner) return

    let cloneTable: HTMLTableElement | null = null
    let frame = 0
    let touchX = 0

    const sourceTable = () => scroller.querySelector<HTMLTableElement>('table.sheet-table')

    const rebuildClone = () => {
      const table = sourceTable()
      const thead = table?.tHead
      freezeInner.replaceChildren()
      cloneTable = null
      if (!table || !thead) return
      const cloned = table.cloneNode(false) as HTMLTableElement
      cloned.className = table.className
      cloned.setAttribute('aria-hidden', 'true')
      cloned.appendChild(thead.cloneNode(true))
      freezeInner.appendChild(cloned)
      cloneTable = cloned
    }

    const hideFreeze = () => {
      freeze.hidden = true
    }

    const sync = () => {
      if (!isMobileSheetViewport()) {
        hideFreeze()
        return
      }

      const table = sourceTable()
      const thead = table?.tHead
      if (!table || !thead || thead.offsetHeight === 0) {
        hideFreeze()
        return
      }

      const sourceCellCount = thead.querySelectorAll('th').length
      const cloneCellCount = cloneTable?.querySelectorAll('th').length ?? 0
      if (!cloneTable || cloneTable.className !== table.className || cloneCellCount !== sourceCellCount) {
        rebuildClone()
      }
      if (!cloneTable) {
        hideFreeze()
        return
      }

      const freezeTop = appHeaderFreezeTop()
      const wrapRect = wrap.getBoundingClientRect()
      const theadRect = thead.getBoundingClientRect()
      const tableRect = table.getBoundingClientRect()
      const headHeight = Math.round(theadRect.height)
      const stuck = theadRect.top < freezeTop + 0.5 && tableRect.bottom > freezeTop + headHeight + 0.5
      if (!stuck) {
        hideFreeze()
        return
      }

      freeze.hidden = false
      freeze.style.top = `${freezeTop}px`
      freeze.style.left = `${Math.round(wrapRect.left + wrap.clientLeft)}px`
      freeze.style.width = `${Math.round(wrap.clientWidth)}px`
      freeze.style.height = `${headHeight}px`

      cloneTable.style.width = `${table.offsetWidth}px`
      cloneTable.style.minWidth = `${table.offsetWidth}px`
      const tableScale = isMobileSheetViewport()
        ? parseFloat(window.getComputedStyle(table).getPropertyValue('--mobile-view-scale')) || 1
        : 1
      freezeInner.style.width = `${100 / tableScale}%`
      freezeInner.style.height = `${headHeight / tableScale}px`
      freezeInner.style.transform = `scale(${tableScale})`
      freezeInner.style.transformOrigin = 'top left' 
      const sourceCells = thead.querySelectorAll('th')
      const cloneCells = cloneTable.querySelectorAll('th')
      sourceCells.forEach((source, index) => {
        const target = cloneCells[index] as HTMLElement | undefined
        if (!target) return
        const width = source.getBoundingClientRect().width / tableScale
        target.style.boxSizing = 'border-box'
        target.style.width = `${width}px`
        target.style.minWidth = `${width}px`
        target.style.maxWidth = `${width}px`
        target.style.height = `${source.getBoundingClientRect().height / tableScale}px`
      })
      freezeInner.scrollLeft = scroller.scrollLeft
    }

    const scheduleSync = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        sync()
      })
    }

    rebuildClone()
    sync()

    const onFreezeClick = (event: MouseEvent) => {
      const table = sourceTable()
      const thead = table?.tHead
      const cloneThead = cloneTable?.tHead
      if (!thead || !cloneThead) return
      const cloneTh = (event.target as HTMLElement | null)?.closest('th')
      if (!cloneTh || !cloneThead.contains(cloneTh)) return
      const row = cloneTh.parentElement as HTMLTableRowElement | null
      if (!row) return
      const rowIndex = Array.from(cloneThead.rows).indexOf(row)
      const cellIndex = Array.from(row.cells).indexOf(cloneTh)
      const originalTh = thead.rows[rowIndex]?.cells[cellIndex]
      const originalButton = originalTh?.querySelector('button')
      if (originalButton instanceof HTMLElement) {
        event.preventDefault()
        originalButton.click()
      }
    }

    const onFreezeTouchStart = (event: globalThis.TouchEvent) => {
      if (event.touches.length !== 1) return
      touchX = event.touches[0].clientX
    }
    const onFreezeTouchMove = (event: globalThis.TouchEvent) => {
      if (event.touches.length !== 1) return
      const nextX = event.touches[0].clientX
      const scale = parseFloat(window.getComputedStyle(scroller).getPropertyValue('--mobile-view-scale')) || 1
      scroller.scrollLeft += (touchX - nextX) / scale
      touchX = nextX
      freezeInner.scrollLeft = scroller.scrollLeft
    }

    window.addEventListener('scroll', scheduleSync, { passive: true, capture: true })
    window.addEventListener('resize', scheduleSync)
    window.addEventListener('mobile-table-zoom-change', scheduleSync)
    scroller.addEventListener('scroll', scheduleSync, { passive: true })
    freeze.addEventListener('click', onFreezeClick)
    freeze.addEventListener('touchstart', onFreezeTouchStart, { passive: true })
    freeze.addEventListener('touchmove', onFreezeTouchMove, { passive: true })
    window.visualViewport?.addEventListener('resize', scheduleSync)
    window.visualViewport?.addEventListener('scroll', scheduleSync)
    const observer = new ResizeObserver(scheduleSync)
    observer.observe(wrap)
    observer.observe(scroller)
    const observedTable = sourceTable()
    if (observedTable) observer.observe(observedTable)
    const mutation = new MutationObserver(() => {
      rebuildClone()
      scheduleSync()
    })
    mutation.observe(scroller, { childList: true })
    if (observedTable) mutation.observe(observedTable, { attributes: true, attributeFilter: ['class'] })
    if (observedTable?.tHead) mutation.observe(observedTable.tHead, { childList: true, subtree: true, attributes: true })

    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      window.removeEventListener('scroll', scheduleSync, true)
      window.removeEventListener('resize', scheduleSync)
      window.removeEventListener('mobile-table-zoom-change', scheduleSync)
      scroller.removeEventListener('scroll', scheduleSync)
      freeze.removeEventListener('click', onFreezeClick)
      freeze.removeEventListener('touchstart', onFreezeTouchStart)
      freeze.removeEventListener('touchmove', onFreezeTouchMove)
      window.visualViewport?.removeEventListener('resize', scheduleSync)
      window.visualViewport?.removeEventListener('scroll', scheduleSync)
      observer.disconnect()
      mutation.disconnect()
    }
  }, [wheelRef])

  return (
    <div className={`sheet-wrap ${className}`.trim()} ref={wrapRef}>
      <div className="sheet-x-scroll" ref={setXScrollNode}>
        <div className="sheet-scale-frame" ref={scaleFrameRef}>{children}</div>
      </div>
      {typeof document !== 'undefined' && createPortal(
        <div className="sheet-header-freeze" hidden ref={freezeRef}>
          <div className="sheet-header-freeze-inner" ref={freezeInnerRef} />
        </div>,
        document.body,
      )}
    </div>
  )
}

function useEdgeScrollWheelRef(externalRef?: RefObject<HTMLDivElement | null>, nativeScroll = false) {
  const cleanupRef = useRef<(() => void) | null>(null)
  return useCallback((node: HTMLDivElement | null) => {
    cleanupRef.current?.()
    cleanupRef.current = null
    if (externalRef) externalRef.current = node
    if (node && !nativeScroll) {
      node.addEventListener('wheel', releaseVerticalScrollAtEdge, { passive: false })
      node.addEventListener('touchstart', rememberHorizontalTouchStart, { passive: true })
      node.addEventListener('touchmove', lockHorizontalOverscroll, { passive: false })
      node.addEventListener('touchend', clearHorizontalTouchOrigin, { passive: true })
      node.addEventListener('touchcancel', clearHorizontalTouchOrigin, { passive: true })
      cleanupRef.current = () => {
        node.removeEventListener('wheel', releaseVerticalScrollAtEdge)
        node.removeEventListener('touchstart', rememberHorizontalTouchStart)
        node.removeEventListener('touchmove', lockHorizontalOverscroll)
        node.removeEventListener('touchend', clearHorizontalTouchOrigin)
        node.removeEventListener('touchcancel', clearHorizontalTouchOrigin)
      }
    }
  }, [externalRef, nativeScroll])
}

function isOpenTradeStatus(status: TradeStatus) {
  return status === '보유 중' || status === '매수 보류'
}

function statusClass(value: Valuation | Opinion | TradeStatus) {
  if (value === '저평가' || value === '매수' || value === '익절') return 'positive'
  if (value === '고평가' || value === '매도' || value === '손절' || value === '실패 익절') return 'negative'
  return 'neutral'
}

function valuationBadgeClass(value: Valuation) {
  if (value === '저평가') return 'valuation-low'
  if (value === '고평가') return 'valuation-high'
  if (value === '판단 불가') return 'valuation-unavailable'
  return 'valuation-normal'
}

function returnClass(value: number) {
  if (value > 0) return 'return-positive'
  if (value < 0) return 'return-negative'
  return ''
}

function tradeReturnClass(value: number) {
  return returnClass(value)
}

const STRATEGY_LABELS: Record<string, string> = {
  '1': '시장 공포 저점 진입',
  '2': '상승 추세 이평선 눌림목',
  '3': '정상장 볼린저 워시아웃',
  '4': '장기선 아래 반등 초입',
  '5': '저항선 돌파 후 눌림',
      '6': '하락 추세 이탈 시도',
  '7': '이평선 눌림 반등',
}

function strategyCode(strategy: string) {
  const match = String(strategy || '').trim().match(/^([1-7])\b/)
  if (match) return match[1]
  const legacy = String(strategy || '').trim().match(/^([A-H])\b/i)
  if (legacy && legacy[1].toUpperCase() === 'B') return '1'
  return String(strategy || '').slice(0, 1)
}

const longTermStrategyNames: Record<string, string> = {
  '1': '월 정기매수',
  '2': '공포 구간 매수 (선택)',
  '3': STRATEGY_LABELS['1'],
  '4': STRATEGY_LABELS['2'],
}

const BUY_QUANTITY_DESCRIPTION = '저장된 매수 수량을 표시합니다. 수량 기록이 없으면 투자금과 매수가로 계산하며, 미국 종목은 화면의 원·달러 환율을 적용합니다.'

function tradeStrategyCode(strategy: string, investmentType: InvestmentType) {
  if (investmentType !== 'long_term') return strategyCode(strategy)
  if (strategy === longTermStrategyNames['1']) return '1'
  if (strategy === longTermStrategyNames['2'] || strategy === '간편 공포 매수') return '2'
  const code = strategyCode(strategy)
  return code === '1' ? '3' : code === '2' ? '4' : code
}

function profileStrategyName(code: string, investmentType: InvestmentType) {
  if (investmentType === 'long_term' && longTermStrategyNames[code]) return `${code}. ${longTermStrategyNames[code]}`
  return strategyDisplayName(code)
}

function strategyDisplayName(strategy: string) {
  const code = strategyCode(strategy)
  if (code && STRATEGY_LABELS[code]) return `${code}. ${STRATEGY_LABELS[code]}`
  return String(strategy || '').trim() || '-'
}

// 보유 종목 직접 추가에서 '전략과 무관'을 선택한 경우의 전략 표기.
// 이 접두어가 붙은 거래는 서버 자동 청산 엔진에서도 제외된다.
const STRATEGY_FREE_SELECT_VALUE = 'free'
const STRATEGY_FREE_LOG_LABEL = '직접 기입: 전략과 무관'

function isStrategyFreeTrade(strategy: string) {
  return String(strategy || '').trim().startsWith('직접 기입')
}

function investmentProfileLabel(investmentType: InvestmentType) {
  return investmentType === 'swing' ? '스윙투자' : '가치투자'
}

function strategyInfo(strategy: string, investmentType: InvestmentType = 'swing', code = tradeStrategyCode(strategy, investmentType)) {
  if (isStrategyFreeTrade(strategy)) {
    return '전략과 무관하게 직접 기입한 보유 항목입니다. 자동 청산 조건이 적용되지 않으며, 직접 청산할 때까지 보유 상태로 유지됩니다.'
  }
  const descriptions: Record<InvestmentType, Record<string, string>> = {
    swing: {
      '1': '시장 공포 저점 진입은 시장 전체가 겁을 먹고 좋은 종목까지 같이 싸졌을 때 첫 매수 기회를 찾는 전략입니다. 시장이 충분히 눌렸는지, 종목도 과하게 팔렸는지, 저점에서 버티는 힘이 있는지를 함께 확인합니다.',
      '2': '상승 추세 이평선 눌림목은 시장 공포 저점 진입으로 매수 시즌이 열린 뒤 회복장에서 추가 매수 자리를 찾는 전략입니다. 계속 오른 종목을 따라 사지 않고, 상승 흐름 안에서 평균 가격선 근처까지 쉬어 갈 때만 봅니다.',
      '3': '정상장 볼린저 워시아웃은 QQQ 과열 전 완충 구간에서, 장기 평균 위 종목이 볼린저 하단까지 눌린 반등을 노리는 스윙 전용 전략입니다. +12% 익절·20거래일 만기를 쓰고, 진입 때 정한 지지선 이탈로 위험을 관리합니다.',
      '5': '저항선을 돌파한 뒤 다시 눌렸을 때, 돌파 가격을 지지하는지 확인하고 매수하는 스윙 전략입니다. +10% 익절, 시장 청산·최대 60거래일 보유, 매수가 대비 -8% 손절을 적용합니다.',
      '6': '하락 추세선을 처음 넘어서는 이탈 시도를 매수하는 스윙 전략입니다. 손절까지의 거리가 8% 이내인 자리만 보고, +12% 익절과 진입 시 고정한 지지선 손절을 적용합니다.',
      '7': '20·50·120·200일 평균선 근처에서 반등하는 종목을 찾습니다. 매수가보다 10% 상승하면 익절하고, 8% 하락하면 손절합니다. 시장에 따른 매수 제한과 청산 기준도 적용합니다.',
      '4': '장기선 아래 반등 초입은 종가가 200일선 아래에 있을 때 MACD 히스토그램이 골든크로스로 돌아서는 반등 초입을 노리는 스윙 전용 전략입니다. 나스닥이 하락장·정상장일 때만 보고, 종목이 200일선보다 25% 넘게 깨진 자리는 제외합니다.',
    },
    long_term: {
      '1': '계좌별 적립식 매수입니다.',
      '2': '시장 공포 지표로 여유자금 매수 시점을 판단합니다.',
      '3': '시장 공포 저점 진입은 시장 전체가 겁을 먹고 좋은 종목까지 같이 싸졌을 때 장기 보유 후보를 처음 편입하는 전략입니다. 단기 반등보다 좋은 종목을 무리하지 않은 가격에 담는 데 초점을 둡니다.',
      '4': '상승 추세 이평선 눌림목은 시장 공포 저점 진입으로 매수 시즌이 열린 뒤 회복장에서 장기 보유 후보를 추가로 담는 전략입니다. 계속 오른 가격을 따라 사지 않고, 상승 흐름 안에서 평균 가격선 근처까지 쉬어 갈 때만 봅니다.',
    },
  }
  return descriptions[investmentType][code] ?? '전략 요약 정보가 준비 중입니다. 세부 수식보다 신호의 성격만 제공합니다.'
}

const NASDAQ_PEAK_EXIT_DESCRIPTION = '회복장에서는 QQQ 이격도 +18% 초과 시 청산합니다. 그 외에는 +16% 초과와 RSI 둔화, 또는 +14% 초과와 RSI·MACD 둔화가 함께 나타나면 청산합니다.'

type StrategyCriteriaRow = { label: string; value: string | string[] }

const strategyMarketGuide = [
  'QQQ 이격도는 현재가가 200일 평균선보다 몇 % 높거나 낮은지를 뜻합니다.',
  '회복장은 최근 60거래일 안에 QQQ 이격도가 -5% 이하였고, 현재 0% 이상으로 오른 상태입니다.',
]
const recoveryCeilingExplain = '진입·관망의 +14%는 회복장에서 새 매수와 보유 의견을 유지하는 상한입니다. 보유를 파는 선은 +18%이고, 두 선 사이를 띄워 매수가 나온 날 바로 청산되지 않게 합니다.'
const trendBuyBlockExplain = '진입·관망의 +14%·+9%는 새 매수를 멈추고 보유 의견을 유지하는 이격 상한입니다. 보유를 파는 선은 회복장 +18%이고, 매수 상한과 청산선 사이를 띄워 매수가 나온 날 바로 청산되지 않게 합니다.'
const strategyPeakGuide = 'RSI 둔화는 주봉·일봉 RSI가 모두 65 이상이고 일봉 RSI가 전일보다 낮아진 상태입니다. MACD 둔화는 히스토그램이 2거래일 연속 줄어든 상태입니다.'
const trendStrategyMarketGuide = [
  'QQQ 이격도가 -3% 미만이면 신규 매수를 멈추고, -2.5% 이상으로 회복하면 재개합니다.',
  'QQQ 이격도가 +9%를 넘으면 신규 매수하지 않습니다. 회복장에서는 +14%까지 허용합니다.',
  '금리·고용·물가 발표 등 이벤트 관망 기간에는 신규 매수하지 않습니다.',
]
const strategyReentryGuide = [
  '매도 후 2거래일은 기다립니다. 매도일부터 10거래일 안에 직전 매도가보다 3% 이상 낮아지면 재매수 후보로 봅니다.',
  '보유 중 관망으로 바뀐 뒤에는 진입가보다 10% 이상 하락하고 10거래일이 지나야 추가 매수 후보로 봅니다.',
]
const fearEntryGuide = [
  'QQQ 이격도가 -3% 미만이어야 합니다.',
  '종목 현재가가 200일 평균선 아래여야 합니다.',
  '공포지수(VIX)가 22 이상이어야 합니다.',
  'RSI가 35 미만이거나 CCI가 -150 미만이어야 합니다.',
  '저가가 상승 중인 120일 저가 회귀선(LR) 근처에서 지지받아야 합니다.',
]
const pullbackEntryGuide = [
  '전략 1 신호로 매수 시즌이 열려 있어야 합니다.',
  '시장이 회복장이고, QQQ 이격도가 +14% 이하여야 합니다.',
  '종목 저가가 20·60·144·200일 평균선 중 하나에 닿아야 합니다.',
]
const cycleExitGuide = [
  '회복장 종료가 2거래일 연속 확인되면 보유분을 모두 매도합니다.',
  NASDAQ_PEAK_EXIT_DESCRIPTION,
  strategyPeakGuide,
  '시장 조건으로 매도할 때 수익이면 성공, 손실이면 실패로 기록합니다.',
]
const longTermHoldingGuide: StrategyCriteriaRow[] = [
  { label: '보유', value: ['매수 의견이 관망으로 바뀌면 신규 매수를 멈추고 보유 종목을 점검합니다.', '자동 익절·손절·기간 청산은 적용하지 않습니다.'] },
  { label: '청산', value: '직접 매도한 거래만 청산 기록에 반영합니다.' },
  { label: '추가', value: '새 매수 조건을 충족하면 여유자금으로 추가 편입을 검토합니다.' },
]

const strategyCriteriaRowsByInvestmentType: Record<InvestmentType, Record<string, StrategyCriteriaRow[]>> = {
  swing: {
    '1': [
      { label: '진입', value: fearEntryGuide },
      { label: '설명', value: [...strategyMarketGuide, '이 전략의 진입 상한은 이격 -3% 미만입니다. 회복장 매수 차단 +14%보다 아래라, 회복장에서는 새로 사지 않습니다.', 'RSI·CCI는 단기 과매도, LR 회귀선은 저가 지지 여부를 확인하는 지표입니다.'] },
      { label: '시즌', value: '전략 1 신호가 나오면 매수 시즌이 열립니다. 이후 회복장에서 전략 2도 사용할 수 있습니다.' },
      { label: '손절', value: '매수가보다 30% 하락하면 손절합니다.' },
      { label: '청산', value: cycleExitGuide },
      { label: '관망', value: ['보유 중에도 QQQ 이격도 -3% 미만과 나머지 진입 조건을 확인합니다.', '조건을 충족하지 못하면 관망으로 바뀝니다. 관망만으로 자동 매도하지는 않습니다.', '보유 중에는 VIX 기준을 22에서 18 이상으로 낮춰 판단합니다.'] },
      { label: '재진입', value: strategyReentryGuide },
    ],
    '2': [
      { label: '진입', value: pullbackEntryGuide },
      { label: '설명', value: [...strategyMarketGuide, recoveryCeilingExplain, '상승하던 종목이 평균선 근처까지 내려올 때 매수 기회를 찾습니다.'] },
      { label: '대상', value: '계정의 관심종목 중 조건을 충족한 종목을 기록합니다.' },
      { label: '손절', value: '매수가보다 30% 하락하면 손절합니다.' },
      { label: '청산', value: cycleExitGuide },
      { label: '관망', value: ['보유 중에는 매수 시즌·회복장·QQQ 이격도 +14% 이하 조건을 확인합니다. 평균선에 다시 닿을 필요는 없습니다.', '조건을 충족하지 못하면 관망으로 바뀝니다. 관망만으로 자동 매도하지는 않습니다.'] },
      { label: '재진입', value: strategyReentryGuide },
    ],
    '3': [
      { label: '진입', value: ['QQQ가 회복장이 아니고, 이격도가 -3%~+7%여야 합니다.', '종목 현재가가 200일 평균선 위여야 합니다.', '당일 저가 기준 볼린저 %B가 10 이하, RSI가 45 이하여야 합니다.', '같은 날 전략 1·2 조건을 충족한 종목은 제외합니다.'] },
      { label: '설명', value: [...strategyMarketGuide, '이 전략은 정상장에서만 사고, 진입 상한은 +7%입니다. 회복장 매수 차단 +14% 구간에서는 들어가지 않습니다.', '장기 상승 흐름을 유지하면서 단기적으로 내려온 종목을 찾습니다. 볼린저 %B 10 이하는 저가가 밴드 하단 근처에 있다는 뜻입니다.'] },
      { label: '대상', value: '스윙투자 관심종목에 적용합니다.' },
      { label: '익절', value: '매수가보다 12% 상승하면 익절합니다.' },
      { label: '손절', value: ['진입 시 매수가 아래의 가장 가까운 지지선에서 여유 폭을 뺀 가격을 손절 기준으로 정합니다. 완료된 일봉 종가가 이 가격 이하이면 다음 갱신에서 손절 신호를 기록합니다.', '지지선은 볼린저 하단·중단 또는 5·20·60·120·144·200일 평균선입니다. 여유 폭은 ATR과 최소폭 기준으로 계산합니다.', '매수가보다 25% 이상 하락하면 갱신 시 종가 확인 없이 비상 손절 신호를 기록합니다.'] },
      { label: '청산', value: ['진입 후 3거래일이 지나고, QQQ 이격도 +10.5% 이상이 2거래일 연속 확인되면 청산합니다.', '최대 20거래일까지 보유한 뒤 청산합니다.', '회복장 종료와 전략 1·2의 QQQ 과열 청산 기준은 적용하지 않습니다.'] },
      { label: '관망', value: ['보유 중에는 QQQ 이격도 -3%~+7%와 종목 현재가가 200일 평균선 위인지 확인합니다.', '조건을 충족하지 못하면 관망으로 바뀝니다. 볼린저 %B·RSI 조건은 다시 확인하지 않으며, 관망만으로 자동 매도하지는 않습니다.'] },
      { label: '재진입', value: strategyReentryGuide },
    ],
    '4': [
      { label: '진입', value: ['종목 현재가가 200일 평균선 아래이고, 평균선보다 25% 넘게 낮지 않아야 합니다.', 'MACD 히스토그램이 전일 0 이하에서 당일 0 초과로 바뀌어야 합니다.', 'QQQ가 회복장이 아니고, 이격도가 +9% 이하여야 합니다.', '같은 날 전략 1·2·3 조건을 충족한 종목은 제외합니다.'] },
      { label: '설명', value: [...strategyMarketGuide, '이 전략은 회복장이 아닐 때만 사고, 진입 상한은 +9%입니다. 회복장 +14% 구간에서는 새로 사지 않습니다.', '장기 평균보다 낮은 가격에서 매수세가 회복되는 종목을 찾습니다. MACD 히스토그램의 음수→양수 전환을 회복 신호로 봅니다.'] },
      { label: '대상', value: '스윙투자 관심종목에 적용합니다.' },
      { label: '익절', value: '매수가보다 15% 상승하면 익절합니다.' },
      { label: '손절', value: '매수가보다 8% 하락하면 손절합니다.' },
      { label: '청산', value: ['매수 후 회복장에 들어갔다가 회복장 종료가 2거래일 연속 확인되면 보유분을 모두 매도합니다.', NASDAQ_PEAK_EXIT_DESCRIPTION, strategyPeakGuide, '시장 조건으로 매도할 때 수익이면 성공, 손실이면 실패로 기록합니다.'] },
      { label: '관망', value: ['보유 중에는 회복장이 아니고 QQQ 이격도 +9% 이하인지, 종가가 200일 평균선 아래인지 확인합니다. MACD 전환은 다시 확인하지 않습니다.', '조건을 충족하지 못하면 관망으로 바뀝니다. 관망만으로 자동 매도하지는 않습니다.'] },
      { label: '재진입', value: strategyReentryGuide },
    ],
    '5': [
      { label: '시장', value: trendStrategyMarketGuide },
      { label: '설명', value: [...strategyMarketGuide, trendBuyBlockExplain, '하락 추세를 벗어난 뒤 돌파 가격 근처에서 지지받는 종목을 찾습니다.'] },
      { label: '진입', value: ['QQQ 이격도는 회복장 +14% 이하, 그 외 +9% 이하여야 합니다. -3% 미만이면 신규 매수를 멈춥니다.', '60거래일 종가 추세선이 하락 중인 종목이 직전 20거래일 고점을 0.5% 넘게 돌파하고, 종가가 19거래일 전보다 높아야 합니다.', '돌파 다음 날부터 10거래일 안에 저가가 돌파 가격의 -3%~+1%, 종가가 0%~+3% 범위에 있어야 합니다. 종가는 당일 시가의 99.5% 이상이어야 합니다.', '종가가 돌파 가격보다 3% 넘게 낮아지거나 10거래일이 지나면 대기를 취소합니다. 한 번의 돌파에서 매수 신호는 한 번만 사용합니다.', '신호 가격보다 3% 넘게 오른 가격에서는 매수하지 않습니다. 같은 날 전략 1~4가 나오면 해당 전략을 우선합니다.'] },
      { label: '익절', value: '매수가보다 10% 상승하면 익절합니다.' },
      { label: '손절', value: '매수가보다 8% 하락하면 손절합니다.' },
      { label: '청산', value: ['회복장 종료가 2거래일 연속 확인되거나, 보유 기간이 60거래일에 도달하면 청산합니다.', NASDAQ_PEAK_EXIT_DESCRIPTION, strategyPeakGuide] },
      { label: '관망', value: '보유 중에도 QQQ 이격도가 회복장 +14% 이하, 그 외 +9% 이하이고 -3% 이상인지 확인합니다. 신호 가격보다 3% 넘게 오르면 관망으로 바뀝니다. 관망만으로 자동 매도하지는 않습니다.' },
      { label: '대상', value: '스윙투자에 적용합니다. 보유 중 추가 매수·전략 변경은 하지 않습니다.' },
      { label: '재진입', value: strategyReentryGuide.slice(0, 1) },
    ],
    '6': [
      { label: '시장', value: trendStrategyMarketGuide },
      { label: '설명', value: [...strategyMarketGuide, trendBuyBlockExplain, '하락 추세선 위로 처음 올라오는 종목을 찾습니다.'] },
      { label: '진입', value: ['QQQ 이격도는 회복장 +14% 이하, 그 외 +9% 이하여야 합니다. -3% 미만이면 신규 매수를 멈춥니다.', '60거래일 종가 추세선이 하락 중이고, 주가가 선 위로 올라와 차트 상태가 처음으로 “하락 추세 이탈 시도”가 되어야 합니다.', '최근 19거래일 상승률이 5% 미만이어야 합니다. “상승 전환 초입·대기” 상태는 제외합니다.', '직전 20거래일 최저가보다 3% 낮은 가격을 손절가로 정합니다. 매수가에서 손절가까지의 하락 폭이 8% 이내여야 합니다.', '신호 가격보다 3% 넘게 오른 가격에서는 매수하지 않습니다. 같은 날 전략 1~5가 나오면 해당 전략을 우선합니다.'] },
      { label: '익절', value: '매수가보다 12% 상승하면 익절합니다.' },
      { label: '손절', value: '진입 시 정한 손절가에 도달하면 손절합니다. 이후 손절가를 낮추지 않습니다.' },
      { label: '청산', value: ['회복장 종료가 2거래일 연속 확인되거나, 보유 기간이 60거래일에 도달하면 청산합니다.', NASDAQ_PEAK_EXIT_DESCRIPTION, strategyPeakGuide] },
      { label: '관망', value: '보유 중에도 QQQ 이격도가 회복장 +14% 이하, 그 외 +9% 이하이고 -3% 이상인지 확인합니다. 신호 가격보다 3% 넘게 오르면 관망으로 바뀝니다. 관망만으로 자동 매도하지는 않습니다.' },
      { label: '대상', value: '스윙투자에 적용합니다. 보유 중 추가 매수·전략 변경은 하지 않습니다.' },
      { label: '재진입', value: strategyReentryGuide.slice(0, 1) },
    ],
    '7': [
      { label: '시장', value: trendStrategyMarketGuide },
      { label: '설명', value: [...strategyMarketGuide, '진입의 +14%·+9%는 새 매수를 멈추는 이격 상한입니다. 보유를 파는 선은 회복장 +18%이고, 매수 상한과 청산선 사이를 띄워 매수가 나온 날 바로 청산되지 않게 합니다.', '평균선 근처까지 내려왔다가 다시 상승하는 종목을 찾습니다.'] },
      { label: '진입', value: ['QQQ 이격도는 회복장 +14% 이하, 그 외 +9% 이하여야 합니다. -3% 미만이면 신규 매수를 멈춥니다.', '전일 종가가 20·50·120·200일 평균선 중 하나보다 높아야 합니다.', '당일 저가가 해당 선의 0.3% 이내에 닿고, 종가가 평균선·시가·전일 종가보다 높아야 합니다. 다음 거래일 시가에 매수합니다.', '같은 날 여러 평균선에 닿아도 한 종목당 한 번만 매수합니다.'] },
      { label: '익절', value: '매수가보다 10% 상승하면 익절합니다.' },
      { label: '손절', value: '매수가보다 8% 하락하면 손절합니다.' },
      { label: '청산', value: ['회복장 종료가 2거래일 연속 확인되면 보유분을 모두 매도합니다.', NASDAQ_PEAK_EXIT_DESCRIPTION, strategyPeakGuide] },
      { label: '대상', value: '스윙투자에 적용합니다. 전략 1~6과 계좌의 매수 자리·현금을 함께 사용합니다.' },
    ],
  },
  long_term: {
    '1': [{ label: '진입', value: '계좌에 설정한 월초·중순·월말 기준 거래일에 매수합니다.' }],
    '2': [{ label: '진입', value: 'VIX 20 이상 또는 CNN 공포·탐욕지수 44 이하일 때 여유자금으로 매수를 검토합니다.' }],
    '3': [
      { label: '진입', value: fearEntryGuide },
      { label: '설명', value: [...strategyMarketGuide, '이 전략의 진입 상한은 이격 -3% 미만입니다. 회복장 매수 차단 +14%보다 아래라, 회복장에서는 새로 사지 않습니다.', '시장이 하락하고 종목이 과매도된 구간에서 장기 보유 후보를 찾습니다.'] },
      { label: '시즌', value: '전략 3 신호가 나오면 매수 시즌이 열립니다. 이후 회복장에서 전략 4도 사용할 수 있습니다.' },
      ...longTermHoldingGuide,
    ],
    '4': [
      { label: '진입', value: pullbackEntryGuide.map((line) => line.replace('전략 1 신호', '전략 3 신호')) },
      { label: '설명', value: [...strategyMarketGuide, recoveryCeilingExplain, '회복장에서 평균선 근처까지 내려온 종목을 장기 보유 후보로 추가합니다.'] },
      { label: '대상', value: '가치투자 관심종목 중 조건을 충족한 종목을 기록합니다.' },
      ...longTermHoldingGuide,
    ],
  },
}

function tradeResultLabel(trade: TradeLog) {
  if (trade.manualExit && trade.status !== '보유 중') return `청산(${trade.status})`
  if (trade.status === '익절') return '성공(익절)'
  if (trade.status === '손절') return '실패(손절)'
  if (trade.status === '실패 익절') return '실패(익절)'
  if (trade.status === '매수 보류') return '매수 보류'
  if (trade.collectingSystemEntry) return '보유중(시스템)'
  if (trade.manualEntry) return '보유중(직접)'
  return '보유중'
}

function tradeCriteriaInfo(strategy: string) {
  const code = strategyCode(strategy)
  if (code === '1' || code === '2') {
    return `전략 ${code} 기준: 회복장 종료(2거래일 확정) 시 전량매도하며, 그때 수익률이 +면 성공(익절), −면 실패(손절)입니다. -30% 하드 손절도 유지합니다. 목표가·시간 청산은 없습니다.`
  }
  if (code === '4') {
    return '전략 4 기준: 매수가 대비 +15% 익절, 또는 회복장 종료(2거래일 확정)·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화) 시 전량매도. 시장 청산 때 수익률이 +면 성공(익절), −면 실패(손절)입니다. -8% 손절을 적용합니다.'
  }
  if (code === '3') {
    return '전략 3 기준: +12% 익절, 진입 지지선 이탈 손절(-25% 하드 손절), 최대 20거래일, QQQ +10.5% 2거래일 확인 후 횡보장 고점 청산(보유 3일 이후). 스윙 전용이며 회복장 종료 전량매도는 적용하지 않습니다.'
  }
  if (code === '5') return '전략 5 기준: 매수가 대비 +10% 익절, 매수가 -8% 손절, 회복장 종료·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화)·최대 60거래일 보유 시 청산.'
  if (code === '6') return '전략 6 기준: +12% 익절, 신호 당시 20거래일 최저가의 -3% 고정 손절, 회복장 종료·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화)·최대 60거래일 보유 시 청산.'
  if (code === '7') return '전략 7 기준: 매수가 대비 +10% 익절, 진입가 -8% 손절, 회복장 종료·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화) 시 청산.'
  return '전략별 성공/실패 기준 정보가 준비 중입니다.'
}

function tradeResultInfo(trade: TradeLog) {
  if (trade.manualExit && trade.status !== '보유 중') {
    return '보유종목에서 직접 청산한 기록입니다. 자동 매도 신호가 아니라 입력한 청산가와 청산일 기준으로 수익률을 계산합니다.'
  }
  if (trade.manualEntry && trade.status === '보유 중') {
    if (isStrategyFreeTrade(trade.strategy)) {
      return '전략과 무관하게 직접 추가한 보유 항목입니다. 자동 청산 조건이 적용되지 않으며, 직접 청산할 때까지 보유 상태로 유지됩니다.'
    }
    return '보유중인 종목에 직접 추가한 항목입니다. 입력한 매수일·평단가 기준으로 자동 청산 로직이 동일하게 적용되며, 청산 조건을 충족하면 자동으로 청산됩니다.'
  }
  if (trade.status === '매수 보류') {
    return `${trade.allocationReason || '계정 배분 조건 미충족'} — 실제 매수는 보류하고 전략 신호만 추적합니다. 현금·슬롯·평가액에는 넣지 않습니다.`
  }
  if (trade.collectingSystemEntry && trade.status === '보유 중') {
    return '매수 신호 당시 가격과 계좌 계획 금액으로 기록한 시스템 보유 내역입니다.'
  }
  if (trade.status !== '보유 중') return tradeCriteriaInfo(trade.strategy)
  return '계정의 투자금이 배정된 보유 거래입니다. 청산 전까지 투자금과 슬롯에 반영합니다.'
}

function isSystemHolding(ticker: string, targetTrades: TradeLog[]) {
  return targetTrades.some((trade) => trade.ticker === ticker && trade.status === '보유 중')
}

function isEtfStock(stock: Stock) {
  const normalizedText = `${stock.name} ${stock.category ?? ''} ${stock.industry ?? ''}`.toUpperCase()
  return stock.fairPriceReason === 'etf'
    || /\bETFS?\b/.test(normalizedText)
    || /\bETNS?\b/.test(normalizedText)
    || normalizedText.includes('EXCHANGE TRADED FUND')
    || normalizedText.includes('INDEX FUND')
    || normalizedText.includes('상장지수')
}

function isFairPriceUnavailable(stock: Stock) {
  return isEtfStock(stock) || stock.fairPriceReason === 'loss_making' || stock.fairPrice === FAIR_PRICE_UNAVAILABLE_LABEL
}

function displayFairPriceText(stock: Stock) {
  if (isEtfStock(stock)) return ETF_FAIR_PRICE_UNAVAILABLE_LABEL
  if (stock.fairPriceReason === 'insufficient_financials') return '재무자료 부족'
  return isFairPriceUnavailable(stock) ? FAIR_PRICE_UNAVAILABLE_LABEL : stock.fairPrice
}

function displayCurrentPriceText(stock: Stock) {
  return stock.currentPrice
}

function CurrentQuote({ stock }: { stock: Stock }) {
  const date = new Date(stock.quoteAt ?? stock.updatedAt)
  const stamp = Number.isFinite(date.getTime())
    ? date.toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(5, 16)
    : ''
  return <>{displayCurrentPriceText(stock)}
    <small style={{ display: 'block', fontSize: 10, fontWeight: 400 }} title="한국 시간 기준">
      {stock.quoteSession ?? '저장값'} {stamp}
    </small>
  </>
}

function displayStockOpinion(stock: Stock): Opinion {
  return stock.opinion
}

function displayValueAnalysisOpinion(stock: Stock): Opinion {
  return isFairPriceUnavailable(stock) ? '-' : stock.opinion
}

function displayStockValuation(stock: Stock): Valuation {
  if (isFairPriceUnavailable(stock) || stock.fairPriceReason === 'insufficient_financials') return '판단 불가'
  return valuationFromPriceRange(stock.currentPrice, stock.fairPrice) ?? stock.valuation
}

function compareValues(a: number | string, b: number | string) {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a).localeCompare(String(b), ['ko', 'en'])
}

function valuationRank(stock: Stock) {
  const value = displayStockValuation(stock)
  if (value === '저평가') return 0
  if (value === '보통') return 1
  if (value === '고평가') return 2
  return 3
}

function opinionRank(stock: Stock) {
  const value = displayStockOpinion(stock)
  if (value === '매수') return 0
  if (value === '관망') return 1
  if (value === '매도') return 2
  return 3
}

function valuationHighRank(stock: Stock) {
  const value = displayStockValuation(stock)
  if (value === '고평가') return 0
  if (value === '보통') return 1
  if (value === '저평가') return 2
  return 3
}

function opinionSellRank(stock: Stock) {
  const value = displayStockOpinion(stock)
  if (value === '매도') return 0
  if (value === '관망') return 1
  if (value === '매수') return 2
  return 3
}

function compareByWatchlistSortKey(key: WatchlistSortKey, a: Stock, b: Stock, trades: TradeLog[]) {
  if (key === 'registered') return 0
  if (key === 'market_kr_first') return compareValues(a.market === 'KR' ? 0 : 1, b.market === 'KR' ? 0 : 1)
  if (key === 'market_us_first') return compareValues(a.market === 'US' ? 0 : 1, b.market === 'US' ? 0 : 1)
  if (key === 'holding_first') return compareValues(isSystemHolding(a.ticker, trades) ? 0 : 1, isSystemHolding(b.ticker, trades) ? 0 : 1)
  if (key === 'not_holding_first') return compareValues(isSystemHolding(a.ticker, trades) ? 1 : 0, isSystemHolding(b.ticker, trades) ? 1 : 0)
  if (key === 'valuation_low_first') return compareValues(valuationRank(a), valuationRank(b))
  if (key === 'valuation_high_first') return compareValues(valuationHighRank(a), valuationHighRank(b))
  if (key === 'opinion_buy_first') return compareValues(opinionRank(a), opinionRank(b))
  if (key === 'opinion_sell_first') return compareValues(opinionSellRank(a), opinionSellRank(b))
  if (key === 'name_asc') return compareValues(a.name, b.name)
  if (key === 'name_desc') return compareValues(b.name, a.name)
  return 0
}

function sortWatchlistStocks(stocks: Stock[], settings: WatchlistSortSettings, tickers: string[], trades: TradeLog[]) {
  const registeredOrder = new Map(tickers.map((ticker, index) => [ticker, index]))
  return stocks.slice().sort((a, b) => {
    const primary = compareByWatchlistSortKey(settings.primary, a, b, trades)
    if (primary !== 0) return primary
    const secondary = compareByWatchlistSortKey(settings.secondary, a, b, trades)
    if (secondary !== 0) return secondary
    return (registeredOrder.get(a.ticker) ?? 0) - (registeredOrder.get(b.ticker) ?? 0)
  })
}

function stockName(ticker: string) {
  return searchUniverse.find((stock) => tickerMatches(stock.ticker, ticker))?.name ?? ticker
}

function stockMarket(ticker: string) {
  return searchUniverse.find((stock) => stock.ticker === ticker)?.market ?? 'US'
}

function tradeName(trade: TradeLog) {
  return trade.name || stockName(trade.ticker)
}

function tradeMarket(trade: TradeLog) {
  return trade.market || stockMarket(trade.ticker)
}

function formatTradePrice(trade: TradeLog, value: number | null, fallback: string) {
  if (value === null) return fallback
  return tradeMarket(trade) === 'KR'
    ? `₩${Math.round(value).toLocaleString('ko-KR')}`
    : `$${value.toFixed(2)}`
}

function strategyTargetReturnPct(strategy: string) {
  // Strategy 1/2 have no profit target. Strategy 3 and 6 use +12%, strategy 4 uses +15%, strategies 5 and 7 use +10%.
  const code = strategyCode(strategy)
  if (code === '4') return 0.15
  if (code === '5' || code === '7') return 0.10
  if (code === '3' || code === '6') return 0.12
  return 0
}

function recommendedSellPriceText(trade: TradeLog) {
  const buyPrice = parsePriceValue(trade.buyPrice)
  const targetReturnPct = strategyTargetReturnPct(trade.strategy)
  if (buyPrice === null || !targetReturnPct) return '-'
  return formatTradePrice(trade, buyPrice * (1 + targetReturnPct), '-')
}

function recommendedSellPriceNote(strategy: string) {
  if (isStrategyFreeTrade(strategy)) {
    return '전략과 무관한 직접 기입 항목은 자동 청산 없이 직접 청산으로 정리합니다.'
  }
  const code = strategyCode(strategy)
  if (code === '1' || code === '2') {
    return '목표가 익절 없음. 회복장 종료 전량매도 또는 -30% 손절.'
  }
  if (code === '4') {
    return '권장 매도가 = 매수가 +15%. 회복장 종료·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화)·-8% 손절도 함께 적용.'
  }
  if (code === '3') {
    return '권장 매도가 = 매수가 +12%. 손절은 진입 지지선 이탈(-25% 하드), 20거래일·QQQ +10.5% 2일 확인 청산도 함께 적용.'
  }
  if (code === '5') return '권장 매도가 = 매수가 +10%. 매수가 -8% 손절, 회복장 종료·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화)·최대 60거래일 청산도 함께 적용.'
  if (code === '6') return '권장 매도가 = 매수가 +12%. 신호 당시 20거래일 최저가의 -3% 고정 손절, 회복장 종료·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화)·최대 60거래일 청산.'
  if (code === '7') return '권장 매도가 = 매수가 +10%. 진입가 -8% 손절, 회복장 종료·QQQ 과열 청산(회복장 +18% 초과 / 그 외 +16% 초과와 RSI 둔화 또는 +14% 초과와 RSI·MACD 둔화)도 함께 적용.'
  return '권장 매도가 참고 정보가 준비 중입니다.'
}

function CustomSelect<T extends string | number>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T
  options: Array<{ value: T; label: string }>
  onChange: (value: T) => void
  ariaLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLUListElement>(null)
  const [modalBackdrop, setModalBackdrop] = useState<Element | null>(null)
  const selected = options.find((option) => String(option.value) === String(value)) ?? options[0]

  useLayoutEffect(() => {
    if (!open) return
    const root = rootRef.current
    const menu = menuRef.current
    if (!root || !menu) return

    const positionMenu = () => {
      if (!modalBackdrop) return
      const anchor = root.getBoundingClientRect()
      const viewport = window.visualViewport
      const viewportTop = viewport?.offsetTop ?? 0
      const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight)
      const below = viewportBottom - anchor.bottom - 14
      const above = anchor.top - viewportTop - 14
      const openAbove = menu.scrollHeight > below && above > below
      menu.style.left = `${anchor.left}px`
      menu.style.width = `${anchor.width}px`
      menu.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`
      menu.style.top = openAbove ? 'auto' : `${anchor.bottom + 6}px`
      menu.style.bottom = openAbove ? `${window.innerHeight - anchor.top + 6}px` : 'auto'
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (!root.contains(target) && !menu.contains(target)) setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      root.querySelector('button')?.focus()
    }

    positionMenu()
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('resize', positionMenu)
    window.addEventListener('scroll', positionMenu, true)
    window.visualViewport?.addEventListener('resize', positionMenu)
    window.visualViewport?.addEventListener('scroll', positionMenu)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('resize', positionMenu)
      window.removeEventListener('scroll', positionMenu, true)
      window.visualViewport?.removeEventListener('resize', positionMenu)
      window.visualViewport?.removeEventListener('scroll', positionMenu)
    }
  }, [open, modalBackdrop])

  const menu = open && (
    <ul className={`custom-select-menu${modalBackdrop ? ' custom-select-menu-floating' : ''}`} ref={menuRef} role="listbox">
      {options.map((option) => {
        const isActive = String(option.value) === String(value)
        return (
          <li key={String(option.value)} role="option" aria-selected={isActive}>
            <button className={isActive ? 'active' : ''} type="button" onClick={() => {
              onChange(option.value)
              setOpen(false)
              rootRef.current?.querySelector('button')?.focus()
            }}>
              <span>{option.label}</span>
              {isActive && <strong aria-hidden="true">✓</strong>}
            </button>
          </li>
        )
      })}
    </ul>
  )

  return (
    <div className={`custom-select${open ? ' open' : ''}`} ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className="custom-select-trigger"
        type="button"
        onClick={(event) => {
          setModalBackdrop(event.currentTarget.closest('.modal-backdrop'))
          setOpen(!open)
        }}
      >
        <span>{selected?.label ?? ''}</span>
        <em aria-hidden="true" />
      </button>
      {modalBackdrop ? createPortal(menu, modalBackdrop) : menu}
    </div>
  )
}

function StrategyCriteriaModal({
  investmentType,
  onClose,
}: {
  investmentType: InvestmentType
  onClose: () => void
}) {
  useEffect(() => {
    const previousBodyOverflow = document.body.style.overflow
    const previousHtmlOverflow = document.documentElement.style.overflow
    const previousBodyOverscroll = document.body.style.overscrollBehavior
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    document.body.style.overscrollBehavior = 'none'
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousBodyOverflow
      document.documentElement.style.overflow = previousHtmlOverflow
      document.body.style.overscrollBehavior = previousBodyOverscroll
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [onClose])

  return (
    <div className="modal-backdrop strategy-criteria-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, onClose)}>
      <section className="confirm-modal strategy-criteria-modal" role="dialog" aria-modal="true" aria-labelledby="strategy-criteria-title" onMouseDown={(event) => event.stopPropagation()}>
        <button aria-label="전략 기준 닫기" className="modal-close-button" type="button" onClick={onClose}>
          ×
        </button>
        <StrategyCriteriaContent investmentType={investmentType} />
      </section>
    </div>
  )
}

function strategyCriteriaLabelTone(label: string) {
  if (label.startsWith('익절') || label.startsWith('청산')) return 'take-profit'
  if (label.startsWith('손절')) return 'stop-loss'
  if (label.startsWith('진입') || label.startsWith('추가') || label.startsWith('시즌') || label.startsWith('대상')) return 'entry'
  return 'time'
}

function StrategyCriteriaTable({ investmentType }: { investmentType: InvestmentType }) {
  const strategyCriteriaRows = strategyCriteriaRowsByInvestmentType[investmentType]
  const filters = strategyFiltersByInvestmentType[investmentType]

  return (
    <div className="strategy-criteria-modal-table-wrap">
      <div className="strategy-criteria-modal-table-scroll">
        <table className="strategy-criteria-modal-table">
          <thead>
            <tr>
              <th>전략</th>
              <th>성격</th>
              <th>주요 기준</th>
            </tr>
          </thead>
          <tbody>
            {filters.map((code) => (
              <tr key={code}>
                <th scope="row">
                  <span className={`strategy-pill strategy-${code.toLowerCase()}`}>{profileStrategyName(code, investmentType)}</span>
                </th>
                <td>
                  <p className="strategy-criteria-summary">{strategyInfo(code, investmentType, code)}</p>
                </td>
                <td>
                  <dl className="strategy-criteria-list">
                    {(strategyCriteriaRows[code] ?? []).map((row) => (
                      <div className="strategy-criteria-item" key={`${code}-${row.label}`}>
                        <dt className={`strategy-criteria-label strategy-criteria-label-${strategyCriteriaLabelTone(row.label)}`}>
                          {row.label}
                        </dt>
                        <dd className="strategy-criteria-value">
                          {Array.isArray(row.value) ? row.value.map((line) => (
                            <span className="strategy-criteria-value-line" key={line}>{line}</span>
                          )) : row.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function StrategyCriteriaContent({ investmentType }: { investmentType: InvestmentType }) {
  return (
    <>
      <h3 id="strategy-criteria-title">{investmentProfileLabel(investmentType)} 전략별 매수·청산 기준</h3>
      <div className="strategy-criteria-intro">
        <p>
          {investmentType === 'long_term'
            ? '시장 타이밍에 덜 의존하고 장기 보유할 종목을 꾸준히 모으기 위해 정해 둔 주기와 비중으로 매수합니다.'
            : '전략별 매수·보유·매도 기준입니다. 매수 조건을 충족한 종목을 기록하고, 익절·손절·청산 조건에 따라 거래를 관리합니다.'}
        </p>
      </div>
      <StrategyCriteriaTable investmentType={investmentType} />
    </>
  )
}

function StrategyFilterLabel({
  onOpenModal,
}: {
  onOpenModal: () => void
}) {
  return (
    <button
      aria-label="전략별 기준 보기"
      className="strategy-filter-label strategy-filter-label-button"
      type="button"
      onClick={(event) => {
        event.stopPropagation()
        onOpenModal()
      }}
    >
      전략
    </button>
  )
}

/** Keep open-state local so opening the criteria modal does not re-render the whole App tree. */
function StrategyCriteriaLauncher({ investmentType }: { investmentType: InvestmentType }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  return (
    <>
      <StrategyFilterLabel onOpenModal={() => setOpen(true)} />
      {open
        ? createPortal(
            <StrategyCriteriaModal investmentType={investmentType} onClose={close} />,
            document.body,
          )
        : null}
    </>
  )
}

/** Same modal as the 전략 label, opened from the sentence under the log header. */
function StrategyCriteriaSentence({ investmentType }: { investmentType: InvestmentType }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  return (
    <p className="log-criteria-line">
      진입·청산 기준은{' '}
      <button className="inline-link-button" type="button" onClick={() => setOpen(true)}>여기</button>
      에서 확인
      {open
        ? createPortal(
            <StrategyCriteriaModal investmentType={investmentType} onClose={close} />,
            document.body,
          )
        : null}
    </p>
  )
}

function marketFlag(market: Market) {
  return market === 'KR' ? '🇰🇷' : '🇺🇸'
}

// 종목 불러오기 목록 정렬용: 한국 종목 먼저, 그 다음 미국 종목.
function marketSortRank(market: Market) {
  return market === 'KR' ? 0 : 1
}

function AssetSummaryItem({
  item,
}: {
  item: {
    label: string
    value: string
    action?: () => void
    clickable?: boolean
    strong?: boolean
    tone?: string
    detail?: string
    detailTooltipRows?: Array<{ label: string; value: string }>
  }
}) {
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const hasTooltip = Boolean(item.detailTooltipRows)
  const itemClassName = `asset-summary-item ${item.strong ? 'strong' : ''} ${tooltipOpen ? 'is-tooltip-open' : ''}`.trim()
  const detailTitle = item.detailTooltipRows ? undefined : item.detail

  useEffect(() => {
    if (!tooltipOpen) return undefined
    const close = () => setTooltipOpen(false)
    const timer = window.setTimeout(() => document.addEventListener('click', close), 0)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('click', close)
    }
  }, [tooltipOpen])

  const openTooltip = () => {
    if (hasTooltip && canHoverTooltip()) setTooltipOpen(true)
  }
  const hideTooltip = () => setTooltipOpen(false)
  const toggleTooltip = (event: ReactMouseEvent) => {
    if (!hasTooltip) return
    event.preventDefault()
    event.stopPropagation()
    setTooltipOpen((open) => !open)
  }

  const detailTooltip = item.detailTooltipRows ? (
    <span className="asset-summary-tooltip" role="tooltip">
      {item.detailTooltipRows.map((row) => (
        <span className="asset-summary-tooltip-row" key={row.label}>
          <span className="asset-summary-tooltip-label">{row.label}</span>
          <strong>{row.value}</strong>
        </span>
      ))}
    </span>
  ) : null

  const detail = item.detail ? (
    <span
      className="asset-summary-detail-wrap"
      title={detailTitle}
      tabIndex={hasTooltip ? 0 : undefined}
      role={hasTooltip ? 'button' : undefined}
      aria-label={hasTooltip ? `${item.label} 상세` : undefined}
      onClick={hasTooltip ? toggleTooltip : undefined}
      onKeyDown={hasTooltip ? (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        setTooltipOpen((open) => !open)
      } : undefined}
    >
      <small className="asset-summary-detail">{item.detail}</small>
    </span>
  ) : null

  if (item.clickable) {
    return (
      <button
        className={`${itemClassName} asset-summary-action`}
        type="button"
        onClick={item.action}
        onMouseEnter={openTooltip}
        onMouseLeave={hideTooltip}
      >
        <span>{item.label}</span>
        <strong className="asset-summary-value asset-summary-button">{item.value}</strong>
        {detail}
        {detailTooltip}
      </button>
    )
  }

  return (
    <div
      className={itemClassName}
      onClick={hasTooltip ? toggleTooltip : undefined}
      onMouseEnter={openTooltip}
      onMouseLeave={hideTooltip}
    >
      <span>{item.label}</span>
      <strong className={`asset-summary-value ${item.tone ?? ''}`}>{item.value}</strong>
      {detail}
      {detailTooltip}
    </div>
  )
}

function StockNameCell({
  name,
  market,
  onTooltipOpen,
  onTooltipClose,
}: {
  name: string
  market: Market
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  const textRef = useRef<HTMLSpanElement>(null)
  const [isTruncated, setIsTruncated] = useState(false)

  useLayoutEffect(() => {
    const textElement = textRef.current
    if (!textElement) return undefined

    let frameId = 0
    const updateTruncation = () => {
      window.cancelAnimationFrame(frameId)
      frameId = window.requestAnimationFrame(() => {
        setIsTruncated(textElement.scrollWidth > textElement.clientWidth + 1)
      })
    }

    updateTruncation()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateTruncation)
    observer?.observe(textElement)
    if (textElement.parentElement) observer?.observe(textElement.parentElement)
    window.addEventListener('resize', updateTruncation)

    return () => {
      window.cancelAnimationFrame(frameId)
      observer?.disconnect()
      window.removeEventListener('resize', updateTruncation)
    }
  }, [name])

  const openTooltip = (element: HTMLElement, toggle = false) => {
    const textElement = textRef.current
    if (!textElement || textElement.scrollWidth <= textElement.clientWidth + 1) return

    const rect = element.getBoundingClientRect()
    const edgePadding = window.innerWidth <= 760 ? 20 : 32
    const maxTooltipWidth = window.innerWidth - edgePadding * 2
    const tooltipWidth = Math.min(textElement.scrollWidth + 26, maxTooltipWidth)
    const tooltipHalfWidth = tooltipWidth / 2
    const minX = tooltipHalfWidth + edgePadding
    const maxX = window.innerWidth - tooltipHalfWidth - edgePadding
    const centeredX = rect.left + rect.width / 2

    onTooltipOpen({
      text: name,
      x: Math.min(Math.max(centeredX, minX), maxX),
      y: rect.top - 8,
      className: 'stock-name-floating-tooltip',
      toggle,
      sourceKey: `stock-name:${name}`,
    })
  }

  return (
    <div className="name-cell analysis-stock-name-cell">
      <span className="market-flag" aria-hidden="true">{marketFlag(market)}</span>
      {isTruncated ? (
        <span
          aria-label={`${name} 전체 종목명 보기`}
          className="stock-name-tooltip-trigger is-truncated"
          role="button"
          tabIndex={0}
          title={name}
          onBlur={onTooltipClose}
          onClick={(event) => {
            event.stopPropagation()
            openTooltip(event.currentTarget, true)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            openTooltip(event.currentTarget, true)
          }}
          onMouseEnter={(event) => {
            if (canHoverTooltip()) openTooltip(event.currentTarget)
          }}
          onMouseLeave={onTooltipClose}
        >
          <span className="stock-name-text" ref={textRef}>{name}</span>
        </span>
      ) : (
        <span className="stock-name-tooltip-trigger">
          <span className="stock-name-text" ref={textRef}>{name}</span>
        </span>
      )}
    </div>
  )
}

function AnalysisStockName({
  stock,
  onTooltipOpen,
  onTooltipClose,
}: {
  stock: Stock
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  return (
    <StockNameCell
      market={stock.market}
      name={stock.name}
      onTooltipClose={onTooltipClose}
      onTooltipOpen={onTooltipOpen}
    />
  )
}

function StrategyTag({
  investmentType = 'swing',
  strategy,
  onTooltipOpen,
  onTooltipClose,
}: {
  investmentType?: InvestmentType
  strategy: string
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  const code = tradeStrategyCode(strategy, investmentType)
  const displayStrategy = longTermStrategyNames[code] && investmentType === 'long_term'
    ? profileStrategyName(code, investmentType) : strategyDisplayName(strategy)

  const openTooltip = (element: HTMLElement, toggle = false) => {
    const rect = element.getBoundingClientRect()
    const minX = 280
    const maxX = window.innerWidth - 280
    const centeredX = rect.left + rect.width / 2

    onTooltipOpen({
      text: strategyInfo(strategy, investmentType),
      x: Math.min(Math.max(centeredX, minX), maxX),
      y: rect.top - 8,
      toggle,
      sourceKey: `strategy-tag:${investmentType}:${displayStrategy}`,
    })
  }

  return (
    <span
      className="strategy-item"
      onBlur={onTooltipClose}
      onClick={(event) => {
        event.stopPropagation()
        openTooltip(event.currentTarget, true)
      }}
      onMouseEnter={(event) => {
        if (canHoverTooltip()) openTooltip(event.currentTarget)
      }}
      onMouseLeave={onTooltipClose}
      tabIndex={0}
    >
      <span className={`strategy-pill strategy-${code.toLowerCase()}`}>
        {displayStrategy}
      </span>
    </span>
  )
}

function ResultBadge({
  trade,
  onTooltipOpen,
  onTooltipClose,
}: {
  trade: TradeLog
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  const openTooltip = (element: HTMLElement, toggle = false) => {
    const rect = element.getBoundingClientRect()
    const minX = 280
    const maxX = window.innerWidth - 280
    const centeredX = rect.left + rect.width / 2

    onTooltipOpen({
      text: tradeResultInfo(trade),
      x: Math.min(Math.max(centeredX, minX), maxX),
      y: rect.top - 8,
      toggle,
      sourceKey: `result-badge:${trade.ticker}:${trade.buyDate}:${trade.strategy}`,
    })
  }

  return (
    <span
      className={`status-badge result-badge ${statusClass(trade.status)}`}
      onBlur={onTooltipClose}
      onClick={(event) => {
        event.stopPropagation()
        openTooltip(event.currentTarget, true)
      }}
      onMouseEnter={(event) => {
        if (canHoverTooltip()) openTooltip(event.currentTarget)
      }}
      onMouseLeave={onTooltipClose}
      tabIndex={0}
    >
      {tradeResultLabel(trade)}
    </span>
  )
}

function formatWinRate(label: string, targetTrades: TradeLog[]) {
  const finished = targetTrades.filter((trade) => !isOpenTradeStatus(trade.status))
  if (finished.length === 0) return `${label} -`
  const wins = finished.filter((trade) => trade.status === '익절').length
  return `${label} ${Math.round((wins / finished.length) * 100)}%`
}

function daysFromFirstTrade(targetTrades: TradeLog[]) {
  if (targetTrades.length === 0) return 0
  const timestamps = targetTrades.map((trade) => new Date(trade.buyDate.replaceAll('.', '-')).getTime())
  const first = Math.min(...timestamps)
  const latest = Math.max(...timestamps)
  return Math.max(1, Math.ceil((latest - first) / 86_400_000) + 1)
}

function parseTradeDate(value: string) {
  return new Date(value.replaceAll('.', '-')).getTime()
}

function todayTradeDateString() {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}.${month}.${day}`
}

function tradeDateInputValue(value: string) {
  return value.replaceAll('.', '-')
}

function normalizeTradeDateInput(value: string) {
  return value.trim().replaceAll('-', '.')
}

function tradeBuySignalDate(trade: TradeLog) {
  if (!trade.collectingSystemEntry || !trade.buyTimestamp) return trade.buyDate
  const timestamp = Date.parse(trade.buyTimestamp)
  if (!Number.isFinite(timestamp)) return trade.buyDate
  const time = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(timestamp)
  return `${trade.buyDate} ${time}`
}

function holdingPeriodDays(trade: TradeLog) {
  const endTime = isOpenTradeStatus(trade.status) ? Date.now() : parseTradeDate(trade.sellDate)
  return Math.max(0, Math.ceil((endTime - parseTradeDate(trade.buyDate)) / 86_400_000))
}

function parsePriceValue(value: string) {
  // 원격 JSON 행은 타입상 string이지만 실제로는 값이 비어 올 수 있어 방어한다.
  if (typeof value !== 'string') return null
  const parsed = Number(value.replace(/[^0-9.-]/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function parseIndicatorNumber(value: string) {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (!normalized || normalized === '-') return null
  const parsed = Number(normalized.replace(/[^0-9.+-]/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function parseKoreanAmountMagnitude(value: string) {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/,/g, '').trim()
  if (!normalized || normalized === '-') return null

  const trillionMatch = normalized.match(/([0-9.]+)\s*조/)
  const hundredMillionMatch = normalized.match(/([0-9.]+)\s*억/)
  const trillion = trillionMatch ? Number(trillionMatch[1]) : 0
  const hundredMillion = hundredMillionMatch ? Number(hundredMillionMatch[1]) : 0
  if (trillionMatch || hundredMillionMatch) return trillion * 10000 + hundredMillion

  const suffixMatch = normalized.match(/\$?([0-9.]+)\s*([TtBbMm])?/)
  if (!suffixMatch) return null
  const amount = Number(suffixMatch[1])
  if (!Number.isFinite(amount)) return null
  const suffix = suffixMatch[2]?.toUpperCase()
  if (suffix === 'T') return amount * 10000
  if (suffix === 'B') return amount * 10
  if (suffix === 'M') return amount / 100
  return amount
}

function formatValuationCurrency(stock: Stock, label: string, value: string) {
  if (!['Market Cap', 'Sales', 'EPS (TTM)', 'EPS Next Y'].includes(label) || !value || value === '-') return value
  const currency = stock.market === 'KR' ? '₩' : '$'
  return value.startsWith(currency) ? value : `${currency} ${value}`
}

function indicatorToneClass(tone: IndicatorTone | null) {
  return tone ? `indicator-cell indicator-${tone}` : ''
}

function toneByHigherBetter(value: number | null, good: number, neutral: number) {
  if (value === null) return null
  if (value >= good) return 'good'
  if (value >= neutral) return 'neutral'
  return 'weak'
}

function toneByLowerBetter(value: number | null, good: number, neutral: number) {
  if (value === null || value <= 0) return value === null ? null : 'weak'
  if (value <= good) return 'good'
  if (value <= neutral) return 'neutral'
  return 'weak'
}

function toneByRange(value: number | null, goodMin: number, goodMax: number, neutralMin: number, neutralMax: number) {
  if (value === null) return null
  if (value >= goodMin && value <= goodMax) return 'good'
  if (value >= neutralMin && value <= neutralMax) return 'neutral'
  return 'weak'
}

function technicalRsiTone(value: number | null): IndicatorTone | null {
  if (value === null) return null
  if (value <= 35) return 'good'
  if (value < 45) return 'neutral'
  if (value <= 80) return 'good'
  return 'weak'
}

function technicalCciTone(value: number | null): IndicatorTone | null {
  if (value === null) return null
  if (value <= -150) return 'good'
  if (value <= 200) return 'neutral'
  return 'weak'
}

function technicalAdxTone(value: number | null): IndicatorTone | null {
  if (value === null) return null
  if (value >= 30) return 'good'
  if (value >= 20) return 'neutral'
  return 'weak'
}

function technicalVolumeTone(value: number | null): IndicatorTone | null {
  if (value === null) return null
  if (value >= 100 && value <= 200) return 'good'
  if (value >= 50 && value <= 250) return 'neutral'
  return 'weak'
}

function technicalCloseBbTone(value: number | null): IndicatorTone | null {
  if (value === null) return null
  if (value >= 30 && value <= 85) return 'good'
  if (value >= 20 && value <= 95) return 'neutral'
  return 'weak'
}

function technicalLowBbTone(value: number | null): IndicatorTone | null {
  if (value === null) return null
  if (value <= 50) return 'good'
  if (value <= 80) return 'neutral'
  return 'weak'
}

function refreshEarningsDateLabel(value: string, now = new Date()): string {
  // Cache can keep a stale D-N label overnight; recompute from the calendar date in KST.
  if (typeof value !== 'string') return '-'
  const text = value.trim()
  if (!text || text === '-') return text || '-'
  const match = text.match(/^(\d{4}-\d{2}-\d{2})(?:\s+\(.*\))?$/)
  if (!match) return text

  const [year, month, day] = match[1].split('-').map(Number)
  const targetUtc = Date.UTC(year, month - 1, day)
  const kstToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
  const [todayYear, todayMonth, todayDay] = kstToday.split('-').map(Number)
  const todayUtc = Date.UTC(todayYear, todayMonth - 1, todayDay)
  const diffDays = Math.round((targetUtc - todayUtc) / (24 * 60 * 60 * 1000))
  const label = diffDays === 0 ? 'D-0' : `D${diffDays < 0 ? '+' : '-'}${Math.abs(diffDays)}`
  return `${match[1]} (${label})`
}

function earningsDateTone(value: string): IndicatorTone | null {
  if (typeof value !== 'string' || value.trim() === '-') return null
  const refreshed = refreshEarningsDateLabel(value)
  if (/\bD\s*-\s*0\b/i.test(refreshed)) return 'earnings-today'

  const match = refreshed.match(/\bD\s*-\s*([1-3])\b/i)
  return match ? 'earnings-near' : null
}

function isCandleLengthMetric(label: string) {
  return label === '아래꼬리 길이' || label === '위꼬리 길이' || label === '몸통 길이'
}

function candleLengthPercentValue(value: string, stock: Stock, apiRow: Record<string, string> | undefined) {
  if (typeof value !== 'string' || value.trim() === '-' || value.includes('%')) return value
  const length = parsePriceValue(value)
  const close = parsePriceValue(apiRow?.['C - Close'] ?? apiRow?.['현재가'] ?? stock.currentPrice)
  if (length === null || close === null || close <= 0) return value
  return `${formatTechnicalNumber(length / close * 100, 2)}%`
}

function valueMetricTone(label: string, value: string): IndicatorTone | null {
  const number = parseIndicatorNumber(value)

  if (label === 'Market Cap') {
    const amount = parseKoreanAmountMagnitude(value)
    return toneByHigherBetter(amount, 100000, 10000)
  }
  if (label === 'Sales') {
    const amount = parseKoreanAmountMagnitude(value)
    return toneByHigherBetter(amount, 10000, 1000)
  }
  if (label === 'Sales Q/Q') return toneByHigherBetter(number, 10, 0)
  if (label === 'Sales Y/Y (TTM)') return toneByHigherBetter(number, 15, 0)
  if (label === 'Sales past 3/5Y') {
    const values = value.split('/').map((part) => parseIndicatorNumber(part)).filter((item): item is number => item !== null)
    if (values.length === 0) return null
    return toneByHigherBetter(values.reduce((sum, item) => sum + item, 0) / values.length, 12, 0)
  }
  if (label === 'Current Ratio') return toneByHigherBetter(number, 120, 70)
  if (label === 'P/FCF') return toneByLowerBetter(number, 20, 35)
  if (label === 'P/S') return toneByLowerBetter(number, 3, 8)
  if (label === 'PER') return toneByLowerBetter(number, 25, 40)
  if (label === 'PBR') return toneByLowerBetter(number, 3, 8)
  if (label === 'ROE') return toneByHigherBetter(number, 20, 10)
  if (label === 'PEG') return toneByLowerBetter(number, 1.2, 2)
  if (label === 'Gross Margin') return toneByHigherBetter(number, 50, 25)
  if (label === 'Oper. Margin') return toneByHigherBetter(number, 20, 8)
  if (label === 'EPS (TTM)') return toneByHigherBetter(number, 0.01, 0)
  if (label === 'EPS Next Y') return toneByHigherBetter(number, 0.01, 0)
  if (label === 'EPS Q/Q (%)') return toneByHigherBetter(number, 20, 0)
  if (label === 'Rule of 40%') return toneByHigherBetter(number, 40, 20)
  if (label.startsWith('실적발표일')) return earningsDateTone(value)

  return null
}

function valuationToneClass(value: Valuation) {
  if (value === '저평가') return indicatorToneClass('good')
  if (value === '보통') return indicatorToneClass('neutral')
  if (value === '고평가') return indicatorToneClass('weak')
  return ''
}

function technicalPriceDistanceTone(price: string, base: string) {
  const priceValue = parsePriceValue(price)
  const baseValue = parsePriceValue(base)
  if (priceValue === null || baseValue === null || baseValue <= 0) return null
  const distance = (priceValue / baseValue - 1) * 100
  if (distance >= 2) return 'good'
  if (distance >= -2) return 'neutral'
  return 'weak'
}

function technicalMovingAverageTone(label: string, currentPrice: string, averageValue: string): IndicatorTone | null {
  const priceValue = parsePriceValue(currentPrice)
  const average = parsePriceValue(averageValue)
  if (priceValue === null || average === null || average <= 0) return null
  const distance = (priceValue / average - 1) * 100

  if (label === '20일 이동평균선') {
    if (distance >= 0 && distance <= 8) return 'good'
    if (distance >= -2 && distance <= 20) return 'neutral'
    return 'weak'
  }

  if (label === '200일 이동평균선') {
    if (distance > 0 && distance <= 80) return 'good'
    if (distance >= -10 && distance <= 100) return 'neutral'
    return 'weak'
  }

  if (distance >= 0 && distance <= 80) return 'good'
  if (distance >= -5 && distance <= 100) return 'neutral'
  return 'weak'
}

function technicalMetricTone(label: string, value: string, stock: Stock, apiRow: Record<string, string> | undefined): IndicatorTone | null {
  const number = parseIndicatorNumber(value)
  const currentPrice = apiRow?.['현재가'] ?? stock.currentPrice

  if (label.startsWith('실적발표일')) return earningsDateTone(value)
  if (label.startsWith('RSI (')) return technicalRsiTone(number)
  if (label === 'RSI EMA(9)') return technicalRsiTone(number)
  if (label === 'RSI 변화(D-D-1)') return toneByHigherBetter(number, 2, 0)

  if (label.startsWith('CCI (')) return technicalCciTone(number)
  if (label === 'CCI EMA(9)') return technicalCciTone(number)
  if (label === 'CCI 변화(D-D-1)') return toneByHigherBetter(number, 10, 0)

  if (label.startsWith('MACD (') || label === 'MACD Signal EMA(9)') return toneByHigherBetter(number, 0, -500)
  if (label.startsWith('MACD Hist') || label === 'MACD 기울기') return toneByHigherBetter(number, 0, -1)

  if (label === '+DI (DMI, 14)') {
    const minusDi = parseIndicatorNumber(apiRow?.['-DI (DMI, 14)'] ?? '')
    if (number === null || minusDi === null) return null
    if (number >= minusDi + 3) return 'good'
    if (number >= minusDi - 3) return 'neutral'
    return 'weak'
  }
  if (label === '-DI (DMI, 14)') {
    const plusDi = parseIndicatorNumber(apiRow?.['+DI (DMI, 14)'] ?? '')
    if (number === null || plusDi === null) return null
    if (number <= plusDi - 3) return 'good'
    if (number <= plusDi + 3) return 'neutral'
    return 'weak'
  }
  if (label.startsWith('ADX')) return technicalAdxTone(number)
  if (label === 'ADX 변화(D-D-1)') return toneByHigherBetter(number, 1, 0)

  if (label === '시가(D)') {
    const close = apiRow?.['C - Close'] ?? currentPrice
    return technicalPriceDistanceTone(close, value)
  }
  if (label === '고가(D)' || label === '저가(D)' || label === '종가(D)' || label === '현재가') return null
  if (label === '아래꼬리 길이') return toneByHigherBetter(number, 1.5, 0.5)
  if (label === '위꼬리 길이') return toneByLowerBetter(number, 1, 2.5)
  if (label === '몸통 길이') return toneByHigherBetter(number, 1, 0.3)

  if (label.includes('평균 대비 거래량')) return technicalVolumeTone(number)
  if (label === '볼린저밴드 %B (종가)') return technicalCloseBbTone(number)
  if (label === '볼린저밴드 %B (저가)') return technicalLowBbTone(number)
  if (label.includes('볼린저밴드 %B (고가)')) return toneByRange(number, 35, 85, 20, 95)
  if (label.startsWith('볼린저밴드 폭')) {
    const averageWidth = parseIndicatorNumber(apiRow?.['지난 60일 볼린저밴드 폭 평균'] ?? '')
    if (number === null || averageWidth === null || averageWidth <= 0) return null
    if (number <= averageWidth * 0.85) return 'good'
    if (number <= averageWidth * 1.2) return 'neutral'
    return 'weak'
  }
  if (label === '볼린저밴드 폭 60일 평균') return null

  if (label.endsWith('이동평균선') || label === '120일 저가 회귀 추세선') {
    return technicalMovingAverageTone(label, currentPrice, value)
  }

  if (label === '하루 평균 변동폭(ATR%)') return toneByLowerBetter(number, 3, 6)
  if (label === '52주 신고가 대비') return toneByHigherBetter(number, -8, -25)
  if (label === '신고가 후 경과일') return number === null ? null : number <= 20 ? 'good' : number <= 60 ? 'neutral' : 'weak'
  if (label === 'QQQ 대비 상대강도(20일)') return toneByHigherBetter(number, 2, -3)

  return null
}

function parseAmountValue(value: string) {
  const parsed = Number(value.replace(/[^0-9.-]/g, ''))
  return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : null
}

function amountInputValue(value: string) {
  const digits = value.replace(/[^0-9]/g, '')
  if (!digits) return ''
  return `₩${Number(digits).toLocaleString('ko-KR')}`
}

function amountInputDigits(value: string) {
  return value.replace(/[^0-9]/g, '')
}

function amountDraftValue(value: string) {
  return amountInputDigits(value) || '0'
}

function currentReturnPct(trade: TradeLog, stocks: Stock[] = searchUniverse) {
  const buyPrice = parsePriceValue(trade.buyPrice)
  const currentPrice = parsePriceValue(tradeCurrentPriceText(trade, stocks))

  if (!buyPrice || currentPrice === null) return null
  return ((currentPrice - buyPrice) / buyPrice) * 100
}

function tradeCurrentPriceText(trade: TradeLog, stocks: Stock[] = searchUniverse) {
  return currentTradePrice(trade, stocks)
}

function displayedTradeReturnPct(trade: TradeLog, stocks: Stock[] = searchUniverse) {
  return isOpenTradeStatus(trade.status) ? currentReturnPct(trade, stocks) : trade.returnPct
}

function tradeInvestmentAmount(trade: TradeLog, amountByTradeKey?: Map<string, number>) {
  return amountByTradeKey?.get(tradeKey(trade)) ?? 0
}

function holdingEditPrice(draft: HoldingEditDraft) {
  const price = parsePriceValue(draft.buyPrice)
  if (price === null || price <= 0) return null
  const formatted = draft.buyPrice === draft.trade.buyPrice
    ? draft.buyPrice
    : formatTradePrice(draft.trade, price, draft.buyPrice)
  return (parsePriceValue(formatted) ?? 0) > 0 ? formatted : null
}

function tradeUnitPriceKrw(trade: TradeLog, usdKrwRate: number) {
  const buyPrice = parsePriceValue(trade.buyPrice)
  const exchangeRate = tradeMarket(trade) === 'KR' ? 1 : usdKrwRate
  if (!buyPrice || buyPrice <= 0 || !Number.isFinite(exchangeRate) || exchangeRate <= 0) return null
  const unitPrice = buyPrice * exchangeRate
  return Number.isFinite(unitPrice) ? unitPrice : null
}

function tradeBuyQuantity(trade: TradeLog, investmentAmount: number, usdKrwRate: number) {
  if (investmentAmount <= 0) return 0
  if (trade.buyQuantity !== undefined && investmentAmount === trade.allocationRequestedAmount) return trade.buyQuantity
  const unitPrice = tradeUnitPriceKrw(trade, usdKrwRate)
  return unitPrice === null ? null : Math.floor(investmentAmount / unitPrice)
}

function tradeBuyQuantityText(trade: TradeLog, investmentAmount: number, usdKrwRate: number) {
  const quantity = tradeBuyQuantity(trade, investmentAmount, usdKrwRate)
  return quantity === null ? '-' : `${quantity.toLocaleString('ko-KR')}주`
}

function holdingEditValues(draft: HoldingEditDraft, usdKrwRate: number) {
  const originalAmount = draft.trade.investmentAmount ?? 0
  const originalQuantity = tradeBuyQuantity(draft.trade, originalAmount, usdKrwRate)
  const quantityInput = draft.buyQuantity ?? (originalQuantity === null ? '' : String(originalQuantity))
  const buyPrice = holdingEditPrice(draft)
  const originalPriceInput = draft.trade.buyPrice === '-' ? '' : draft.trade.buyPrice
  const isEdited = draft.buyQuantity !== null || draft.buyPrice !== originalPriceInput
  if (!isEdited) return { quantityInput, investmentAmount: originalAmount, isEdited, edit: null }

  const buyQuantity = Number(quantityInput)
  const unitPrice = buyPrice === null ? null : tradeUnitPriceKrw({ ...draft.trade, buyPrice }, usdKrwRate)
  const amount = unitPrice === null ? 0 : Math.round(unitPrice * buyQuantity)
  const investmentAmount = /^\d+$/.test(quantityInput) && Number.isSafeInteger(buyQuantity) && buyQuantity > 0 && Number.isSafeInteger(amount) && amount > 0
    ? amount : null
  return {
    quantityInput,
    investmentAmount,
    isEdited,
    edit: buyPrice !== null && investmentAmount !== null
      ? { buyPrice, buyQuantity, investmentAmount, allocationRequestedAmount: investmentAmount }
      : null,
  }
}

function tradeProfitAmount(trade: TradeLog, stocks: Stock[] = searchUniverse, amountByTradeKey?: Map<string, number>) {
  const returnPct = displayedTradeReturnPct(trade, stocks)
  if (returnPct === null) return null
  return Math.round(tradeInvestmentAmount(trade, amountByTradeKey) * returnPct / 100)
}

function formatKrwAmount(value: number) {
  const sign = value < 0 ? '-' : ''
  return `${sign}₩${Math.abs(Math.round(value)).toLocaleString('ko-KR')}`
}

function tradeProfitClass(value: number | null) {
  if (value === null) return ''
  if (value > 0) return 'return-positive'
  if (value < 0) return 'return-negative'
  return ''
}

function tradeReturnPriceText(trade: TradeLog, stocks: Stock[] = searchUniverse) {
  return isOpenTradeStatus(trade.status) ? tradeCurrentPriceText(trade, stocks) : trade.sellPrice || '-'
}

function formatPriceWithReturn(price: string, returnPct: number | null) {
  if (returnPct === null) return `${price} (-)`
  return `${price} (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(1)}%)`
}

function valuationFromPriceRange(currentPrice: string, fairPrice: string): Valuation | null {
  const current = parsePriceValue(currentPrice)
  if (typeof fairPrice !== 'string') return null
  const [lowText, highText] = fairPrice.split('~').map((value) => value.trim())
  const low = parsePriceValue(lowText ?? '')
  const high = parsePriceValue(highText ?? '')

  if (current === null || low === null || high === null) return null
  if (current < low) return '저평가'
  if (current > high) return '고평가'
  return '보통'
}

function tradeKey(trade: TradeLog) {
  return accountTradeKey(trade)
}

// 서버 자동 기록 엔진이 원격에 추가/청산한 거래를 화면의 오래된 상태로 덮어쓰지 않도록 병합한다.
// 사용자의 마지막 액션이 우선: 이 세션에서 직접 삭제한 항목은 되살리지 않고,
// 사용자가 직접 청산(manualExit)한 항목은 원격 상태보다 우선한다.
function mergePersonalTradeLogs(local: TradeLog[], remote: TradeLog[], deletedKeys: Set<string>): TradeLog[] {
  const localKeys = new Set(local.map((trade) => tradeKey(trade)))
  const merged = local.map((trade) => {
    if (!isOpenTradeStatus(trade.status) || trade.manualExit) return trade
    const remoteTrade = remote.find((item) => tradeKey(item) === tradeKey(trade))
    // 배분 상태·금액과 자동 청산을 같은 서버 결과로 갱신한다.
    return remoteTrade ?? trade
  })
  for (const remoteTrade of remote) {
    const key = tradeKey(remoteTrade)
    if (!localKeys.has(key) && !deletedKeys.has(key)) merged.push(remoteTrade)
  }
  return merged
}

function tradeMatchesInvestmentType(trade: TradeLog, targetInvestmentType: InvestmentType) {
  if (trade.investmentType) return trade.investmentType === targetInvestmentType
  if (targetInvestmentType === 'long_term') return trade.manualExit === true
  return trade.manualExit !== true
}

function contributionDayMessage(value: string) {
  if (value.trim() === '') return '입금일을 입력해 주세요.'
  const day = Number(value)
  if (!Number.isInteger(day) || day < 1 || day > 31) {
    return '입금일은 1일부터 31일 사이의 숫자로 입력해 주세요.'
  }
  if (day === 29) return '2월 29일은 윤년에만 입금됩니다.'
  if (day === 30) return '30일이 없는 달에는 해당 월 입금이 건너뜁니다.'
  if (day === 31) return '31일이 없는 달에는 해당 월 입금이 건너뜁니다.'
  return ''
}

function swingRiskGroupForFields(ticker: string, name?: string, industryValue?: string) {
  const override = swingRiskGroupOverride(ticker)
  if (override) return override
  const industry = displayIndustryLabel(industryValue)
  const text = `${ticker} ${name ?? ''} ${industry}`.toLowerCase()
  const matchedRule = SWING_RISK_GROUP_RULES.find(([, keywords]) => keywords.some((keyword) => text.includes(keyword)))
  if (matchedRule) return matchedRule[0]
  const primary = industryParts(industry)[0]
  return !primary || primary === '-' || primary === '분류 확인 필요' ? '분류 확인 필요' : primary
}

function swingRiskGroupForTrade(trade: TradeLog, stocksByTicker: Map<string, Stock>) {
  const override = swingRiskGroupOverride(trade.ticker)
  if (override && ['보유 중', '매수 보류'].includes(trade.status)) return override
  if (trade.riskGroup && trade.riskGroup !== '분류 확인 필요') return trade.riskGroup
  const stock = stocksByTicker.get(trade.ticker)
  return swingRiskGroupForFields(trade.ticker, trade.name ?? stock?.name, stock?.industry)
}

function isLeveragedEtfFields(ticker: string, name?: string, industry?: string) {
  const text = `${ticker} ${name ?? ''} ${industry ?? ''}`.toLowerCase()
  const etfLike = ['etf', 'etn', 'direxion', 'proshares', 'kodex', 'tiger'].some((token) => text.includes(token))
  const leveraged = ['레버리지', '인버스', '곱버스', 'ultra', 'bull', 'bear'].some((token) => text.includes(token))
    || /(^|\W)[+-]?[23]x(\W|$)/.test(text)
  return etfLike && leveraged
}

function isLeveragedEtfTrade(trade: TradeLog, stocksByTicker: Map<string, Stock>) {
  const stock = stocksByTicker.get(trade.ticker)
  return isLeveragedEtfFields(trade.ticker, trade.name ?? stock?.name, stock?.industry)
}

function manualSwingEntryBlockReason(
  candidate: Stock,
  openTrades: TradeLog[],
  stocks: Stock[],
  maxPositions = 10,
) {
  const swingTrades = openTrades.filter((trade) => trade.status === '보유 중' && (trade.investmentType ?? 'swing') === 'swing')
  if (swingTrades.some((trade) => tickerMatches(trade.ticker, candidate.ticker))) return '동일 종목은 한 포지션만 허용됩니다.'
  if (new Set(swingTrades.map((trade) => trade.ticker)).size >= maxPositions) return `스윙 ${maxPositions}슬롯이 모두 사용 중입니다.`
  const stocksByTicker = new Map(stocks.map((stock) => [stock.ticker, stock]))
  stocksByTicker.set(candidate.ticker, candidate)
  const candidateGroup = swingRiskGroupForFields(candidate.ticker, candidate.name, candidate.industry)
  if (candidateGroup === '분류 확인 필요') return '대표 위험군 분류가 필요합니다.'
  const candidatePercent = isLeveragedEtfFields(candidate.ticker, candidate.name, candidate.industry) ? 5 : 10
  const currentPercent = swingTrades.reduce((sum, trade) => (
    swingRiskGroupForTrade(trade, stocksByTicker) === candidateGroup
      ? sum + (trade.recommendedAllocationPercent ?? (isLeveragedEtfTrade(trade, stocksByTicker) ? 5 : 10))
      : sum
  ), 0)
  if (currentPercent + candidatePercent > SWING_RISK_GROUP_MAX_PERCENT) {
    return `${candidateGroup} 계획 비중이 ${currentPercent + candidatePercent}%로 20% 한도를 넘습니다.`
  }
  return ''
}

function contributionSettingsDraftFrom(settings: ContributionSettings): ContributionSettingsDraft {
  return {
    accounts: settings.accounts?.some(({ id }) => id === 'default')
      ? settings.accounts.map((account) => ({ ...account, collecting: account.collecting?.map((target) => ({ ...target })) }))
      : [{ id: 'default', nickname: '기본 계좌', accountNumber: '', type: '일반증권', monthlyDeposit: 0, buyTiming: '월초' }, ...(settings.accounts ?? []).map((account) => ({ ...account, collecting: account.collecting?.map((target) => ({ ...target })) }))],
    initialCapital: String(settings.initialCapital),
    frequency: settings.frequency,
    amount: String(settings.amount),
    dayOfWeek: String(settings.dayOfWeek),
    monthOfYear: String(settings.monthOfYear ?? 1),
    dayOfMonth: String(settings.dayOfMonth),
    allocationByInvestmentType: {
      swing: {
        slotCount: String(settings.allocationByInvestmentType.swing.slotCount),
        slotPercents: settings.allocationByInvestmentType.swing.slotPercents.map(String),
        megaTrendOnly: settings.allocationByInvestmentType.swing.megaTrendOnly,
      },
      long_term: {
        slotCount: String(settings.allocationByInvestmentType.long_term.slotCount),
        slotPercents: settings.allocationByInvestmentType.long_term.slotPercents.map(String),
        megaTrendOnly: settings.allocationByInvestmentType.long_term.megaTrendOnly,
      },
    },
  }
}

function allocationSummaryText(settings: AllocationSettings) {
  const percents = settings.slotPercents.slice(0, settings.slotCount)
  const firstPercent = percents[0] ?? 0
  const isSamePercent = percents.every((percent) => percent === firstPercent)

  if (isSamePercent) {
    return `제한 슬롯 ${settings.slotCount}개 · 각 슬롯당 ${firstPercent}%가 기본값`
  }

  return `제한 슬롯 ${settings.slotCount}개 · 슬롯 비중 ${percents.join('% / ')}%`
}


function displayIndustryLabel(industry?: string) {
  const value = industry?.trim()
  if (!value || value === '-') return '-'

  const items = value
    .replaceAll('，', ',')
    .split(',')
    .map((item) => item.trim()
      .replaceAll(' 등 제조 및 판매', '')
      .replaceAll(' 등 제조/판매', '')
      .replaceAll(' 제조 및 판매', '')
      .replaceAll(' 제조/판매', '')
      .replaceAll(' 개발/운영 서비스 등', '')
      .replaceAll(' 개발·운영 서비스 등', '')
      .replaceAll(' 서비스 등', '')
      .replaceAll(' 사업 등', '')
      .replace(/ 등$/, '')
      .trim())
    .filter(Boolean)

  return Array.from(new Set(items)).slice(0, 5).join(', ') || value
}

function normalizeTrendText(value: string) {
  return value
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[·,|/()]/g, '')
}

const trendThemeRules = [
  {
    theme: 'AI 인프라',
    keywords: ['AI 인프라', 'AI 서버', 'AI 팩토리', '데이터센터', 'GPU 클라우드', 'GPU 클러스터', 'HPC', '액침냉각', 'UPS'],
  },
  {
    theme: 'AI 반도체',
    keywords: ['AI GPU', 'AI칩', 'AI 칩', 'AI 반도체', 'AI 반도체 기판', 'CUDA', 'HBM', 'ASIC', 'GPU', '파운드리', '반도체', '첨단패키징', 'FC-BGA', '글라스 기판', 'CCL', '레이저 어닐링'],
  },
  {
    theme: '우주항공',
    keywords: ['우주', '위성', '발사체', '항공우주', '항공엔진', 'LEO', 'D2D', 'SpaceX', 'Rocket Lab', 'AST SpaceMobile', 'Planet Labs'],
  },
  {
    theme: '방산·드론',
    keywords: ['AI 방산', '방산', '국방', '드론', '무인기', '무인체계', '유도무기', '레이더', '자율무기'],
  },
  {
    theme: '전력 인프라',
    keywords: ['전력', '전력망', '전기장비', '가스터빈', '원전', 'SMR', '연료전지', '수소', '에너지 저장', '데이터센터 전력', 'AI 데이터센터'],
  },
  {
    theme: '광통신·네트워크',
    keywords: ['광통신', '광트랜시버', '트랜시버', '광케이블', '광송수신기', '광인터커넥트', '스위칭', '이더넷'],
  },
  {
    theme: '로봇·자동화',
    keywords: ['피지컬 AI', 'Physical AI', '로봇', '로보틱스', '협동로봇', '자동화', '휴머노이드', 'Optimus'],
  },
  {
    theme: '양자컴퓨팅',
    keywords: ['양자', '이온트랩', 'Quantum', '양자 네트워크'],
  },
  {
    theme: '암호화폐·핀테크',
    keywords: ['가상화폐', '비트코인', '이더리움', 'Solana', '스테이블코인', 'USDC', 'Coinbase', '블록체인'],
  },
  {
    theme: '전기차·배터리',
    keywords: ['전기차', '배터리', '2차전지', '리튬', '양극재', '자율주행', '로보택시'],
  },
  {
    theme: '바이오·헬스케어',
    keywords: ['바이오', '제약', '헬스케어', '의료', '재생의료', '바이오프린팅', 'Therapeutics'],
  },
  {
    theme: '글로벌 K-뷰티',
    keywords: ['K-뷰티', 'K뷰티', '글로벌 K-뷰티', '뷰티테크', '홈 뷰티', '화장품', '소셜커머스'],
  },
  {
    theme: '원자재·희토류',
    keywords: ['희토류', '리튬', '구리', '알루미늄', '광산', '금속', '자석'],
  },
]

function normalizedTrendKeywords(values: string[]) {
  return values
    .map(normalizeTrendText)
    .filter((keyword) => keyword.length > 1 && keyword !== 'ai')
}

function trendThemeLabel(rankText: string) {
  return rankText.split('|', 1)[0]?.trim() || rankText.trim()
}

function industryParts(industry?: string) {
  return displayIndustryLabel(industry)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}

function isListedProductLabel(part: string) {
  return /레버리지|인버스|곱버스|ETF|ETN/i.test(part)
}

function trendThemesForIndustry(industry?: string) {
  const parts = industryParts(industry)
  const normalizedIndustry = normalizeTrendText(parts.join(' '))
  return trendThemeRules
    .map((rule) => {
      const matched = normalizedTrendKeywords(rule.keywords)
        .some((keyword) => normalizedIndustry.includes(keyword))
      if (!matched) return null
      const sectorPart = bestIndustryPartForTheme(
        parts.filter((part) => !isListedProductLabel(part)),
        rule.keywords,
      )
      return {
        ...rule,
        displayLabel: sectorPart ?? rule.theme,
      }
    })
    .filter((rule): rule is typeof trendThemeRules[number] & { displayLabel: string } => rule !== null)
}

function bestIndustryPartForTheme(parts: string[], keywords: string[]) {
  const normalizedKeywords = normalizedTrendKeywords(keywords)
  const candidates = parts
    .map((part) => {
      const normalizedPart = normalizeTrendText(part)
      const matched = normalizedKeywords.some((keyword) => normalizedPart.includes(keyword))
      if (!matched) return null
      const aiScore = normalizedPart.includes('ai') ? 10 : 0
      return { part, score: aiScore + normalizedPart.length }
    })
    .filter((item): item is { part: string; score: number } => item !== null)
    .sort((a, b) => b.score - a.score)

  return candidates[0]?.part
}

function trendRuleMatchesRank(rule: { theme: string; keywords: string[] }, rankText: string) {
  const normalizedRankText = normalizeTrendText(rankText)
  const normalizedTheme = normalizeTrendText(rule.theme)
  if (normalizedRankText.includes(normalizedTheme)) return true

  return normalizedTrendKeywords(rule.keywords)
    .some((keyword) => normalizedRankText.includes(keyword))
}

function isSameTrendWeek(tradeDate: string, trendDate: string) {
  const tradeTime = parseTradeDate(tradeDate)
  const trendTime = parseTradeDate(trendDate)
  const diffDays = (tradeTime - trendTime) / 86_400_000

  return diffDays >= 0 && diffDays < 7
}

const gnbMenus = ['HOME', '가치 분석', '기술 분석', '시장 주요 이벤트', '시장 트렌드']
const adminGnbMenus = [...gnbMenus, '운영 로그', '사용 현황', ...(ADMIN_BOARD_FEATURE_ENABLED ? ['게시판'] : [])]
const boardCategories: BoardCategory[] = ['칭찬', '버그', '건의', '기타']
const boardFilters: BoardFilter[] = ['전체', ...boardCategories]
const watchlistSortOptions: Array<{ value: WatchlistSortKey; label: string; description: string }> = [
  { value: 'registered', label: '등록순', description: '내가 추가한 순서를 그대로 유지' },
  { value: 'market_kr_first', label: '한국 종목 먼저', description: '국내 종목을 위로 모아서 보기' },
  { value: 'market_us_first', label: '미국 종목 먼저', description: '미국 종목을 위로 모아서 보기' },
  { value: 'holding_first', label: '보유 중 먼저', description: '현재 시스템이 보유 중인 종목 우선' },
  { value: 'not_holding_first', label: '미보유 먼저', description: '새로 볼 후보 종목부터 확인' },
  { value: 'valuation_low_first', label: '저평가 먼저', description: '가치분석 매력이 큰 종목 우선' },
  { value: 'valuation_high_first', label: '고평가 먼저', description: '비싼 종목이나 리스크 먼저 확인' },
  { value: 'opinion_buy_first', label: '매수 의견 먼저', description: '기술분석 매수 신호 우선' },
  { value: 'opinion_sell_first', label: '매도 의견 먼저', description: '위험 신호가 있는 종목 우선' },
  { value: 'name_asc', label: '종목명 가나다/A-Z', description: '종목명 기준 오름차순' },
  { value: 'name_desc', label: '종목명 역순', description: '종목명 기준 내림차순' },
]
const notificationOptions: Array<{ key: NotificationPreferenceKey; title: string; description: string }> = [
  { key: 'opinionChangeEmail', title: '투자의견 변경', description: '관심종목의 매수/관망/매도 신호가 바뀔 때' },
  { key: 'fear3Email', title: '시장 공포 3점 이상', description: '미장 마감 후 지표 3개 이상 구간 진입 시 메일' },
  { key: 'fear5Email', title: '시장 공포 5점', description: '미장 마감 후 지표 5개 충족 구간 진입 시 메일' },
  { key: 'greed3Email', title: '시장 탐욕 3점 이상', description: '미장 마감 후 지표 3개 이상 구간 진입 시 메일' },
  { key: 'greed5Email', title: '시장 탐욕 5점', description: '미장 마감 후 지표 5개 충족 구간 진입 시 메일' },
  { key: 'nasdaqPeakEmail', title: '나스닥 고점 과열', description: 'QQQ 과열과 RSI 둔화가 동시에 감지될 때' },
  { key: 'weeklyTrendReport', title: '주간 트렌드 리포트', description: '시장 트렌드와 관심종목 흐름을 주 1회 정리' },
  { key: 'earningsDayBefore', title: '실적발표 전날', description: '관심종목 실적발표 전 리스크 점검' },
]
const adminNotificationOptions: Array<{ key: NotificationPreferenceKey; title: string; description: string }> = [
  { key: 'adminAutoUpdateFailureEmail', title: '자동 업데이트 실패', description: '관리자 전용: 같은 작업이 연속 3회 이상 실패할 때' },
]
const apiLogTabs: Array<{ key: ApiLogTrigger; label: string; description: string }> = [
  { key: 'value-analysis', label: '가치분석', description: '적정 주가 범위, 밸류에이션 캐시 생성' },
  { key: 'technical-analysis', label: '기술분석', description: '매수/관망/매도 신호와 전략 계산' },
  { key: 'market-trends', label: '시장 트렌드', description: '섹터·메가트렌드 랭킹 업데이트' },
]

const initialBoardPosts: BoardPost[] = []

const marketTrendRows: MarketTrendRow[] = [
  {
    date: '2026.03.25',
    ranks: [
      'AI 인프라 | 공장, 데이터센터, 데이터센터냉각',
      '반도체 | 메모리, Arm, SK Hynix',
      '인공지능 | OpenAI, Meta, Anthropic',
      '사이버 보안 | Databricks, Lake 보안 기술',
      '로봇 기술 | Zoox, Fauna Robotics, Agile Robots',
      '에너지 | 원자력, 전력 인프라',
      '금융 기술 | 결제 시스템, 스테이블코인, 파이낸스',
      '자동차 기술 | 자율 주행, 로보택시, 전기차',
      '소프트웨어 | 인공지능 소프트웨어, Gemini',
      '통신 기술 | 5G, 네트워크 인프라, 광통신',
    ],
    summary: '이번 주 전체 시장 분위기는 인공지능과 기술 인프라 주가 상승세를 보이며, 에너지와 금융 분야에서도 주요 뉴스가 발생했습니다.',
  },
  {
    date: '2026.03.29',
    ranks: [
      '에너지 | 원유, 가스, 석유',
      '기술 | AI, 반도체, 데이터센터',
      '국방 | 방위산업, 무기, 군사',
      '자동차 | 전기차, 자율주행, 수소차',
      '통신 | 5G, 네트워크, 위성통신',
      '의료 | 헬스케어, 바이오, 제약',
      '소비재 | 식품, 유통, 소비심리',
      '금융 | 디지털 결제, 모바일 뱅킹',
      '사이버 보안 | 네트워크 보안, 데이터 보호',
      '교육 기술 | 온라인 교육, 에듀테크',
    ],
    summary: '이번 주 전체 시장 분위기는 글로벌 경제 불안정과 정책 위험으로 인해 에너지 가격 상승과 기술 및 국방 산업의 부상이 두드러졌습니다.',
  },
  {
    date: '2026.04.05',
    ranks: [
      'AI 인프라 | 반도체, 트랙서버, 데이터센터냉각',
      '기술 | 핀테크, 마이크로소프트, 오픈AI',
      '반도체 산업 | 중국 반도체, 일본 반도체',
      '금융 기술 | 스테이블코인, 디지털 결제',
      '재생 에너지 | 태양광, 풍력, 에너지 저장',
      '로봇 | 산업용 로봇, 휴머노이드',
      '바이오 | 유전자 치료, 신약 개발',
      '전자 상거래 | 아마존, 쇼피파이',
      '산업 제조 | 스마트팩토리, 자동화',
      '소비재 | 소비 심리, 브랜드',
    ],
    summary: '이번 주 전체 시장 분위기는 기술과 금융 분야에서 새로운 플랫폼과 발전이 나타나며, 일부 투자자들의 관심이 집중되는 가운데 전반적인 변동성이 커지고 있습니다.',
  },
  {
    date: '2026.04.12',
    ranks: [
      'AI 인프라 | 광통신, 트랜시버, 데이터센터냉각',
      'AI 애플리케이션 | ChatGPT, Claude, AI 보안',
      '전기차 | EV 배터리, 충전 인프라, 자율 주행',
      '생명공학 | 제약, 의약품, 바이오',
      '클라우드 컴퓨팅 | AWS, Azure, Google Cloud',
      'AI 반도체 | GPU, 하이퍼스케일',
      '소프트웨어 | SaaS, 클라우드 소프트웨어',
      '금융 기술 | 디지털 결제, 모바일 뱅킹',
      '사이버 보안 | 데이터 보안, 네트워크 보안',
      '기술 | 온라인 교육, 에듀테크',
    ],
    summary: '이번 주 전체 시장 분위기는 지속적인 불확실성과 호조를 특징지었지만, 투자자들은 다양한 섹터의 테마에 관심을 두고 있습니다.',
  },
  {
    date: '2026.04.19',
    ranks: [
      'AI 인프라 | 광통신, 트랜시버, 데이터센터냉각',
      '반도체 | AI칩, Nvidia, AMD',
      '클라우드 컴퓨팅 | Microsoft, Oracle, GCP',
      '기술 주식 | 테슬라, 애플, 구글',
      '금융 기술 | 디지털 결제, 모바일 뱅킹',
      '기업 | 헬스케어, 바이오테크, 의료 기기',
      '전기차 | 배터리, 충전 인프라',
      '재생 에너지 | 태양광, 풍력, 에너지 저장',
      '방산 | 무인기, 국방 소프트웨어',
      '소프트웨어 | 데이터 플랫폼, AI 서비스',
    ],
    summary: '이번 주 전체 시장 분위기는 기술 주식과 금융 기술이 상승세가 두드러졌으며, 시장 플라우드 컴퓨팅이 주목받는 테마로 부상했습니다.',
  },
  {
    date: '2026.04.26',
    ranks: [
      'AI 인프라 | 데이터센터, 클라우드 컴퓨팅, 서버 반도체',
      'AI 기술주 | 애플, 마이크로소프트, 인텔',
      '전기차 | 테슬라, EV 배터리, 자율 주행',
      '친환경 에너지 | 태양광, 풍력, 그리드',
      '금융 보안 | 사이버 보안, 데이터 보호',
      '바이오 | 신약 개발, 유전자 치료',
      '교육 기술 | 온라인 교육, 에듀테크',
      '로봇 | 제조, 산업 자동화',
      '네트워크 | 5G, 네트워크 보안',
      '부동산 | 부동산 투자, 부동산 기술',
    ],
    summary: '이번 주 전체 시장 분위기는 기술과 인공지능 관련 주가가 상승하며 활황을 보이고 있습니다.',
  },
  {
    date: '2026.05.03',
    ranks: [
      'AI 인프라 | 데이터센터, 클라우드 컴퓨팅, AI 칩',
      'AI칩 | 오픈AI, 마이크로소프트, 인텔',
      '에너지 | 원유, 가스, 전력인프라',
      '자동차 | 전기자동차, 자율주행, 로봇택시',
      '헬스케어 | 의료 기술, 제약, 의료 서비스',
      '금융 | 은행, 결제, 자산 관리',
      '소비재 | 소매, 전자상거래, 소비자 기술',
      '통신 | 5G, 네트워크, 통신 장비',
      '산업 | 제조, 로봇, 산업 자동화',
      '기술 | 반도체, 클라우드, AI 서비스',
    ],
    summary: '이번 주 전체 시장 분위기는 기술 주와 에너지 섹터의 상승세가 두드러졌으며, 금융과 헬스케어 섹터도 안정적인 모습을 보였습니다.',
  },
]
void marketTrendRows

const eventMonths = ['1월', '2월', '3월', '4월', '5월', '6월', '7월', '8월', '9월', '10월', '11월', '12월']

const marketEventDisplayLabels: Record<string, string> = {
  'CPI 발표': '소비자물가지수 발표 (CPI)',
  'PPI 발표': '생산자물가지수 발표 (PPI)',
  'PCE 발표': '개인소비지출물가지수 발표 (PCE)',
  '소비자물가지수 발표': '소비자물가지수 발표 (CPI)',
  '생산자물가지수 발표': '생산자물가지수 발표 (PPI)',
  '개인소비지출물가지수 발표': '개인소비지출물가지수 발표 (PCE)',
}

function marketEventDisplayLabel(value: string) {
  return marketEventDisplayLabels[value] ?? value
}

function marketEventDisplayTooltip(value: string) {
  return value
    .replaceAll('FOMC', '미국 연방공개시장위원회 (FOMC)')
    .replaceAll('CPI', '소비자물가지수 (CPI)')
    .replaceAll('PPI', '생산자물가지수 (PPI)')
    .replaceAll('PCE', '개인소비지출물가지수 (PCE)')
}

const valueMetricColumns: Array<{ label: string; value: (metric: ValuationMetric) => string; tooltip?: string }> = [
  { label: 'Market Cap', value: (metric) => metric.marketCap, tooltip: metricTooltip('시가총액(주가 × 전체 주식 수), 즉 시장이 매긴 회사의 몸값입니다. 클수록 대체로 안정적이고 거래도 활발하지만, 그만큼 크게 오르기는 어렵습니다.', '긍정: 10조↑ 규모 안정 · 일반: 1조↑ · 부정: 미만 소형·유동성 취약.') },
  { label: 'Sales', value: (metric) => metric.sales, tooltip: metricTooltip('최근 12개월 매출 규모입니다. 회사 사업의 크기를 보여주며, 성장률(Sales Y/Y)과 같이 봐야 매력을 판단할 수 있습니다.', '긍정: 1조↑ 매출 체력 · 일반: 1,000억↑ · 부정: 미만 규모 작음.') },
  { label: 'Sales Q/Q', value: (metric) => metric.salesQoq, tooltip: metricTooltip('최근 분기 매출 증가율입니다(미국: 1년 전 같은 분기 대비, 한국: 직전 분기 대비). 가장 최근 성장 속도를 보여주며, 마이너스가 이어지면 수요 둔화를 의심합니다.', '긍정: +10%↑ 성장 가속 · 일반: 0%↑ 유지 · 부정: 감소·수요 둔화.') },
  { label: 'Sales Y/Y (TTM)', value: (metric) => metric.salesYoyTtm, tooltip: metricTooltip('1년 전보다 매출이 얼마나 늘었는지입니다(미국: 최근 12개월 합계 기준, 한국: 최근 분기와 1년 전 같은 분기 비교). 계절 영향 없이 성장 속도를 보며, 성장이 꺾이면 높은 주가(PER·P/S)가 부담이 됩니다.', '긍정: +15%↑ 연간 성장 · 일반: 0%↑ · 부정: 역성장.') },
  { label: 'Sales past 3/5Y', value: (metric) => metric.salesPastYears, tooltip: metricTooltip('최근 3년·5년 동안 매출이 매년 평균 몇 %씩 늘었는지입니다(한국 종목은 최근 1년 증가율만 표시). 한두 해 반짝이 아니라 꾸준히 크는 회사인지 봅니다.', '긍정: 평균 +12%↑ 장기 성장 · 일반: 0%↑ · 부정: 장기 역성장.') },
  { label: 'Current Ratio', value: (metric) => metric.currentRatio, tooltip: metricTooltip('유동비율(1년 안에 현금화할 자산 ÷ 1년 안에 갚을 빚)입니다. 한국 종목은 재고를 뺀 더 엄격한 당좌비율입니다. 단기 자금 사정을 보는 지표로, 100% 이상이면 당장 갚을 돈은 감당할 수 있다고 봅니다.', '긍정: 120%↑ 단기 여유 · 일반: 70%↑ · 부정: 미만 자금 압박.') },
  { label: 'P/FCF', value: (metric) => metric.priceToFreeCashFlow, tooltip: metricTooltip('주가를 1주당 잉여현금흐름(영업으로 번 현금에서 투자비를 뺀, 실제로 남는 현금)으로 나눈 값입니다. 장부상 이익보다 속이기 어려운 현금 기준 가격표로, 낮을수록 현금창출력 대비 싸다는 뜻입니다.', '긍정: ≤20 현금 대비 저평가 · 일반: ≤35 · 부정: 초과 기대 과다.') },
  { label: 'P/S', value: (metric) => metric.priceToSales, tooltip: metricTooltip('시가총액을 매출로 나눈 값입니다. 아직 이익이 작거나 적자인 성장주의 가격을 볼 때 주로 쓰며, 낮을수록 매출 대비 부담이 작습니다.', '긍정: ≤3 매출 대비 저렴 · 일반: ≤8 · 부정: 초과 부담.') },
  { label: 'PER', value: (metric) => metric.per, tooltip: metricTooltip('주가를 1주당 순이익으로 나눈 값입니다. 지금 이익 기준으로 몇 년 벌어야 지금 몸값이 되는지를 뜻하며, 낮을수록 싸지만 성장이 빠른 회사는 높게 받는 것이 보통입니다.', '긍정: ≤25 이익 대비 여유 · 일반: ≤40 · 부정: 초과 고평가.') },
  { label: 'PBR', value: (metric) => metric.pbr, tooltip: metricTooltip('주가를 1주당 순자산(자산 − 부채)으로 나눈 값입니다. 1이면 회사를 청산했을 때 가치와 같은 가격이고, ROE가 낮은데 PBR이 높으면 비싸게 평가된 것입니다.', '긍정: ≤3 자산 대비 여유 · 일반: ≤8 · 부정: 초과 프리미엄.') },
  { label: 'ROE', value: (metric) => metric.roe, tooltip: metricTooltip('순이익을 자기자본(주주의 돈)으로 나눈 값입니다. 주주 돈으로 1년에 몇 %를 버는지 보여주며, 높고 꾸준할수록 좋은 회사입니다. 빚을 많이 써서 높아진 건 아닌지 함께 봅니다.', '긍정: 20%↑ 자본 효율 · 일반: 10%↑ · 부정: 미만 수익성 약함.') },
  { label: 'PEG', value: (metric) => metric.peg, tooltip: metricTooltip('PER을 이익 성장률(%)로 나눈 값입니다. 성장 속도까지 감안한 가격표로, 1 안팎이면 성장 대비 적정하고 높을수록 성장 대비 비쌉니다.', '긍정: ≤1.2 성장 대비 합리적 · 일반: ≤2 · 부정: 초과 비쌈.') },
  { label: 'Shares Outstanding', value: (metric) => metric.sharesOutstanding, tooltip: metricTooltip('시장에 발행된 전체 주식 수입니다. 늘어나면(유상증자·주식보상) 기존 주주 몫이 줄고, 줄어들면(자사주 소각) 1주당 가치에 유리합니다.', '없음') },
  { label: 'Gross Margin', value: (metric) => metric.grossMargin, tooltip: metricTooltip('매출총이익률(매출에서 원가를 뺀 몫 ÷ 매출)입니다. 제품 자체가 얼마나 남는 장사인지를 보여주며, 높을수록 가격 결정력이 있고 떨어지면 원가 부담이나 경쟁 심화를 의심합니다.', '긍정: 50%↑ 원가 경쟁력 · 일반: 25%↑ · 부정: 미만 마진 약함.') },
  { label: 'Oper. Margin', value: (metric) => metric.operatingMargin, tooltip: metricTooltip('영업이익률(본업 이익 ÷ 매출)입니다. 원가에 인건비·마케팅비까지 뺀 뒤 본업에서 얼마나 남기는지 보며, 높고 안정적일수록 좋고 마이너스면 본업 적자입니다.', '긍정: 20%↑ 본업 수익 · 일반: 8%↑ · 부정: 미만·적자.') },
  { label: 'EPS (TTM)', value: (metric) => metric.epsTtm, tooltip: metricTooltip('최근 12개월 동안 주식 1주당 번 순이익입니다. PER 계산의 기준이 되며, 플러스면 흑자, 마이너스면 적자입니다.', '긍정: 플러스 흑자 · 일반: 0 · 부정: 마이너스 적자.') },
  { label: '예상 EPS', value: (metric) => metric.epsNextYear, tooltip: metricTooltip('미국은 다음 회계연도, 국내는 최근 확정 연도 다음 결산기의 예상 주당순이익입니다. EPS(TTM)보다 높으면 이익이 늘 것으로 기대받는 중이고, 전망이 자주 낮아지면 보수적으로 봅니다.', '긍정: 플러스 흑자 전망 · 일반: 0 · 부정: 적자 전망.') },
  { label: 'EPS Q/Q (%)', value: (metric) => metric.epsQoq, tooltip: metricTooltip('최근 분기 1주당 순이익 증가율입니다(미국: 1년 전 같은 분기 대비, 한국: 직전 분기 대비). 이익 성장이 빨라지는지 둔화되는지 가장 먼저 보여줍니다.', '긍정: +20%↑ 이익 가속 · 일반: 0%↑ · 부정: 이익 둔화.') },
  { label: 'Rule of 40%', value: (metric) => metric.ruleOf40, tooltip: metricTooltip('매출 성장률(Y/Y TTM)과 영업이익률을 더한 값입니다. 빨리 크면서 돈도 버는지 한 번에 보는 지표로, 40% 이상이면 성장과 수익의 균형이 좋다고 봅니다.', '긍정: 40%↑ 성장·수익 균형 · 일반: 20%↑ · 부정: 미만 균형 약함.') },
  { label: '실적발표일 (한국 시간 기준)', value: (metric) => refreshEarningsDateLabel(metric.earningsDate), tooltip: metricTooltip('한국 시간 기준 실적 발표일입니다. 실적 전후에는 가격이 크게 움직일 수 있어 주의합니다.', '당일(D-0) 주의(빨강·변동성 큼), D-1~D-3 임박(주황), 그 외 없음.') },
]

const technicalMarketSnapshot: string[][] = [
  ['시장 주요 이벤트', '당분간 없음'],
  ['장 상태', '횡보장 고점'],
  ['VIX (변동성지수) 당일·전날', '16.99 / 16.89'],
  ['미국 10년물 금리', '4.378'],
  ['미국 30년물 금리', '4.612'],
  ['달러 인덱스', '98.21'],
  ['QQQ 주봉 RSI (14)', '64.16'],
  ['QQQ 일봉 RSI (14, 당일)', '82.79'],
  ['QQQ 일봉 RSI (14, 전날)', '82.78'],
  ['QQQ MACD Histogram (D/D-1/D-2)', '+12.34 / +13.21 / +14.02'],
  ['QQQ 60거래일 최저 이격도', '-5.20%'],
  ['QQQ 매수 차단 기준', '>+14.00%'],
  ['나스닥 (QQQ, 당일)', '674.18'],
  ['나스닥 (QQQ, 20일 이동평균선)', '638.20'],
  ['나스닥 (QQQ, 60일 이동평균선)', '611.53'],
  ['나스닥 (QQQ, 144일 이동평균선)', '614.24'],
  ['나스닥 (QQQ, 200일 이동평균선)', '604.08'],
  ['나스닥 (QQQ, 200일선 이격도)', '+11.60%'],
]

const technicalSummaryTooltips: Record<string, string> = {
  '시장 주요 이벤트': metricTooltip('금리, 물가, 고용처럼 시장 전체 변동성을 키울 수 있는 일정입니다.', '긍정: 예정 없음 · 일반: 일정은 있으나 당일 아님 · 부정: 당일 이벤트.'),
  '장 상태': 'QQQ 현재가의 200일선 이격도와 최근 60거래일 이력으로 구분합니다.\n\n회복장: 최근 60거래일 최저 이격도 ≤ -5%, 현재 이격도 ≥ 0%\n하락장: 현재 이격도 < -3%\n정상장: -3% 이상 ~ +9% 이하 (회복장 제외)\n횡보장 고점: 현재 이격도 > +9% (회복장 제외)\n\n신규·추가 매수 차단선은 회복장 +14% 초과, 그 외 국면 +9% 초과입니다.',
  'VIX (변동성지수) 당일·전날': metricTooltip('시장 변동성입니다. 1990년 이후 장기 평균은 약 19입니다.', '긍정: 20 미만 평균 이하 · 일반: 20 이상 30 미만 · 부정: 30 이상 공포 구간.'),
  'CNN 공포·탐욕지수 당일·전날': metricTooltip('투자 심리 지수입니다. 0이 극단적 공포, 100이 극단적 탐욕이고 중립은 50 근처입니다.', '긍정: 25 이하 극단 공포 · 일반: 25 초과 75 미만 · 부정: 75 이상 극단 탐욕.'),
  '미국 10년물 금리': metricTooltip('성장주 할인율에 영향을 주는 미국 10년 국채 금리입니다. 1962년 이후 장기 평균은 약 6%이고, 2009~2019년 평균은 약 2.4%입니다. 2023년 고점은 약 5%입니다.', '긍정: 3.5% 미만 · 일반: 3.5% 이상 4.5% 미만 · 부정: 4.5% 이상 (2023년 고점 약 5% 근처).'),
  '미국 30년물 금리': metricTooltip('미국 30년 국채 금리입니다. 10년물보다 만기가 길어 먼 미래의 할인율과 기간 프리미엄을 봅니다. 2023년 고점은 약 5%입니다.', '긍정: 3.5% 미만 · 일반: 3.5% 이상 4.5% 미만 · 부정: 4.5% 이상 (10년물과 같은 구간).'),
  '달러 인덱스': metricTooltip('달러 강세 지수입니다. 2015~2021년에는 대개 90~100이었고, 2022년 고점은 약 115입니다.', '긍정: 100 미만 달러 부담 작음 · 일반: 100 이상 105 미만 · 부정: 105 이상 강달러.'),
  'QQQ 주봉 RSI (14)': metricTooltip('나스닥 주봉 RSI입니다. 일봉보다 느려서 중기 과열과 침체를 봅니다. 70 이상은 과열, 30 이하는 과매도입니다.', '긍정: 30 이하 과매도 · 일반: 30 초과 70 이하 · 부정: 70 초과 과열.'),
  'QQQ 일봉 RSI (14, 당일)': metricTooltip('나스닥 일봉 RSI입니다. 70 이상은 단기 과열, 30 이하는 과매도입니다.', '긍정: 30 이하 과매도 · 일반: 30 초과 70 이하 · 부정: 70 초과 과열.'),
  'QQQ 일봉 RSI (14, 전날)': metricTooltip('전날 나스닥 일봉 RSI입니다. 오늘 값과 비교해 단기 힘이 세졌는지 봅니다. 기준 구간은 당일과 같습니다.', '긍정: 30 이하 과매도 · 일반: 30 초과 70 이하 · 부정: 70 초과 과열.'),
  'QQQ MACD Histogram (D/D-1/D-2)': metricTooltip('QQQ MACD 히스토그램입니다. 0보다 크면 상승 모멘텀, 0보다 작으면 하락 모멘텀입니다. D < D-1 < D-2이면 상승 힘이 2일 연속 둔화된 것입니다.', '긍정: 양수이며 전일보다 증가 · 일반: 양수 둔화·보합 또는 음수 개선 · 부정: 2일 연속 감소 또는 음수 유지·악화. 전일 값이 없으면 양수는 일반으로 표시합니다.'),
  'QQQ 60거래일 최저 이격도': metricTooltip('최근 60거래일 동안 QQQ가 200일선 대비 가장 낮았던 위치입니다. 회복장 후보는 이 값이 -5% 이하이고 현재 이격도가 0% 이상일 때입니다.', '긍정: -5% 이하 깊은 조정 이력 · 일반: -5% 초과 0% 이하 · 부정: 0% 초과 60일 내내 200일선 위.'),
  'QQQ 매수 차단 기준': metricTooltip('현재 QQQ 이격도와 비교하는 신규·재진입 차단선입니다. 회복장은 +14%, 그 외는 +9%입니다.', '긍정: 현재 이격도 ≤ 차단선 매수 허용 · 부정: 현재 이격도 > 차단선 신규 매수 차단.'),
  '나스닥 (QQQ, 당일)': metricTooltip('나스닥 현재가입니다. 지수 숫자 자체보다 200일선과의 위치로 높고 낮음을 봅니다.', '긍정: 200일선 위, 이격 +9% 이하 · 일반: 이격 +9% 초과 +14% 이하 · 부정: 200일선 아래, 또는 이격 +14% 초과.'),
  '나스닥 (QQQ, 20일 이동평균선)': metricTooltip('QQQ 단기 평균선입니다. 당일 종가가 이 선 위인지로 봅니다.', '긍정: 당일 종가 > 20일선 · 일반: 당일 종가가 선의 -2%~0 · 부정: 당일 종가 < 20일선.'),
  '나스닥 (QQQ, 60일 이동평균선)': metricTooltip('QQQ 중기 평균선입니다. 당일 종가가 이 선 위인지로 봅니다.', '긍정: 당일 종가 > 60일선 · 일반: 당일 종가가 선의 -2%~0 · 부정: 당일 종가 < 60일선.'),
  '나스닥 (QQQ, 144일 이동평균선)': metricTooltip('QQQ의 200일선보다 빠른 장기 평균선입니다. 당일 종가가 이 선 위인지로 봅니다.', '긍정: 당일 종가 > 144일선 · 일반: 당일 종가가 선의 -2%~0 · 부정: 당일 종가 < 144일선.'),
  '나스닥 (QQQ, 200일 이동평균선)': metricTooltip('QQQ 장기 추세선입니다. 당일 종가가 이 선 아래면 시장 리스크를 더 크게 봅니다.', '긍정: 당일 종가 > 200일선 · 일반: 당일 종가가 선의 -2%~0 · 부정: 당일 종가 < 200일선.'),
  '나스닥 (QQQ, 200일선 이격도)': metricTooltip('QQQ가 200일선에서 얼마나 떨어져 있는지입니다. 매수 차단과 장 상태의 기준 위치입니다.', '긍정: -3% 이상 +9% 이하 정상장 · 일반: +9% 초과 +14% 이하 고점 경계 · 부정: -3% 미만 하락장, 또는 +14% 초과 매수 차단.'),
  '고점 신호 종합': `주식 상승의 폭, 미국 국채 금리, 저신용 회사채 부담을 합쳐 시장이 얼마나 부담스러운지 보여줍니다. 매매 신호가 아니라 참고용 경고입니다.\n\n경고: 세 항목 중 경고가 ${marketSignalRules.combined.warningSignalCount}개 이상이거나 주의가 ${marketSignalRules.combined.cautionCountForWarning}개 이상\n주의: 주의가 하나\n정상: 모두 정상`,
  '미국 주식 20일선 상회 비율': `뉴욕증권거래소 주식 중 현재 주가가 각 회사의 최근 20거래일 평균 가격보다 높은 비율입니다. 예를 들어 26%면 100개 중 약 26개만 평균 가격 위에 있다는 뜻입니다. 괄호의 N/전체는 평균 가격 위에 있는 종목 수와 계산 대상 종목 수입니다. ETF와 테스트 종목은 제외합니다. 비율이 낮으면 시장 상승을 함께 따라가는 주식이 적다는 뜻입니다.\n\n정상: ${marketSignalRules.breadth.cautionBelow}% 이상\n주의: ${marketSignalRules.breadth.warningBelow}% 이상 ${marketSignalRules.breadth.cautionBelow}% 미만\n경고: ${marketSignalRules.breadth.warningBelow}% 미만`,
  '미국 10년물 금리 20일 변화': `미국 정부가 10년 만기 국채를 발행할 때의 대표 금리입니다. 여기 표시된 변화는 이 금리가 최근 20거래일 동안 몇 %포인트 올랐는지입니다. 금리가 빠르게 오르면 성장주 가치에 부담이 될 수 있습니다. 화면에 표시된 소수 둘째 자리 값으로 등급을 정합니다.\n\n정상: +${marketSignalRules.treasury.caution.toFixed(2)}%p 미만\n주의: +${marketSignalRules.treasury.caution.toFixed(2)}%p 이상\n경고: +${marketSignalRules.treasury.warning.toFixed(2)}%p 이상`,
  '미국 저신용 회사채 금리 차이': `신용도가 낮은 미국 회사는 미국 국채보다 더 높은 이자를 내야 합니다. 이 값은 그 추가 이자 차이가 최근 20거래일 동안 얼마나 커졌는지 보여줍니다. 예를 들어 +0.50%p면 회사채와 국채 사이의 금리 차이가 0.50%p 더 벌어진 것입니다. 실제 한 회사의 대출 금리가 아니라 저신용 회사채 시장 전반의 부담을 나타냅니다. 화면에 표시된 소수 둘째 자리 값으로 등급을 정합니다.\n\n정상: +${marketSignalRules.credit.caution.toFixed(2)}%p 미만\n주의: +${marketSignalRules.credit.caution.toFixed(2)}%p 이상\n경고: +${marketSignalRules.credit.warning.toFixed(2)}%p 이상`,
}

function isMeaningfulMarketSnapshot(snapshot: string[][]) {
  return snapshot.length > 2 || !snapshot.some(([label, value]) => (
    (label === '시장 주요 이벤트' && value === '캐시 기준')
    || label === '기술분석 갱신 주기'
  ))
}

function mergeMarketSnapshot(snapshot: string[][]): string[][] {
  if (!isMeaningfulMarketSnapshot(snapshot)) return technicalMarketSnapshot

  const incomingValues = new Map<string, string>(
    snapshot.map(([label, value]) => [label, label === '시장 주요 이벤트' && value === '캐시 기준' ? '당분간 없음' : value]),
  )
  const normalizedRows = snapshot
    .filter(([label]) => label !== '기술분석 갱신 주기')
    .map(([label, value]) => [label, incomingValues.get(label) ?? value])
  const eventRow = normalizedRows.find(([label]) => label === '시장 주요 이벤트') ?? technicalMarketSnapshot[0]
  const regimeRow = normalizedRows.find(([label]) => label === '장 상태')
    ?? technicalMarketSnapshot.find(([label]) => label === '장 상태')
    ?? ['장 상태', '판단 불가']
  const restRows = normalizedRows.filter(([label]) => label !== '시장 주요 이벤트' && label !== '장 상태')
  const vixRows = restRows.filter(([label]) => label.startsWith('VIX'))
  const otherRows = restRows.filter(([label]) => !label.startsWith('VIX'))

  return [
    eventRow,
    regimeRow,
    ...vixRows,
    ...otherRows,
  ]
}

function technicalSummaryDisplayLabel(label: string) {
  const compactLabels: Record<string, string> = {
    'QQQ MACD Histogram (D/D-1/D-2)': 'QQQ MACD Histogram',
    'QQQ 60거래일 최저 이격도': 'QQQ 60일 최저 이격',
    '나스닥 (QQQ, 당일)': 'QQQ 당일',
    '나스닥 (QQQ, 20일 이동평균선)': 'QQQ 20일선',
    '나스닥 (QQQ, 60일 이동평균선)': 'QQQ 60일선',
    '나스닥 (QQQ, 144일 이동평균선)': 'QQQ 144일선',
    '나스닥 (QQQ, 200일 이동평균선)': 'QQQ 200일선',
    '나스닥 (QQQ, 200일선 이격도)': 'QQQ 이격 N%',
    '미국 저신용 회사채 금리 차이 (20일)': '미국 저신용 회사채 금리 차이',
  }
  return compactLabels[label] ?? label
}

function shouldShowTechnicalSummaryCard(label: string) {
  return label !== 'QQQ 매수 차단 기준'
}

function technicalSummaryTone(label: string, value: string, snapshot: string[][]): IndicatorTone | null {
  if (!value || value === '-' || value.includes('수집 실패')) return null
  const today = parseIndicatorNumber((value.split('/')[0] ?? value).trim())
  const snapshotNumber = (name: string) => parseIndicatorNumber(snapshot.find(([item]) => item === name)?.[1] ?? '')

  if (label === '시장 주요 이벤트') {
    if (value.includes('당분간 없음') || value.includes('예정 없음')) return 'good'
    return 'weak'
  }
  if (label === '장 상태') {
    if (value.startsWith('회복장') || value.startsWith('정상장')) return 'good'
    if (value.startsWith('횡보장')) return 'neutral'
    if (value.startsWith('하락장')) return 'weak'
    return null
  }
  if (label.startsWith('VIX')) {
    if (today === null) return null
    if (today < 20) return 'good'
    if (today < 30) return 'neutral'
    return 'weak'
  }
  if (label.startsWith('CNN')) {
    if (today === null) return null
    if (today <= 25) return 'good'
    if (today < 75) return 'neutral'
    return 'weak'
  }
  if (label === '미국 10년물 금리' || label === '미국 30년물 금리') {
    if (today === null) return null
    if (today < 3.5) return 'good'
    if (today < 4.5) return 'neutral'
    return 'weak'
  }
  if (label === '달러 인덱스') {
    if (today === null) return null
    if (today < 100) return 'good'
    if (today < 105) return 'neutral'
    return 'weak'
  }
  if (label.startsWith('QQQ 주봉 RSI') || label.startsWith('QQQ 일봉 RSI')) {
    if (today === null) return null
    if (today <= 30) return 'good'
    if (today <= 70) return 'neutral'
    return 'weak'
  }
  if (label.startsWith('QQQ MACD')) {
    if (today === null) return null
    const [, previous = null, beforePrevious = null] = value.split('/').map(part => parseIndicatorNumber(part.trim()))
    if (previous !== null && beforePrevious !== null && today < previous && previous < beforePrevious) return 'weak'
    if (today < 0) return previous !== null && today > previous ? 'neutral' : 'weak'
    if (today > 0 && previous !== null && today > previous) return 'good'
    return 'neutral'
  }
  if (label.startsWith('QQQ 60')) {
    if (today === null) return null
    if (today <= -5) return 'good'
    if (today <= 0) return 'neutral'
    return 'weak'
  }
  if (label === '나스닥 (QQQ, 당일)') {
    const price = today
    const ma200 = snapshotNumber('나스닥 (QQQ, 200일 이동평균선)')
    const distance = snapshotNumber('나스닥 (QQQ, 200일선 이격도)')
    if (price === null) return null
    const gap = distance ?? (ma200 !== null && ma200 > 0 ? (price / ma200 - 1) * 100 : null)
    if (ma200 !== null && price < ma200) return 'weak'
    if (gap === null) return null
    if (gap > 14) return 'weak'
    if (gap > 9) return 'neutral'
    return 'good'
  }
  if (label.includes('이동평균선')) {
    const price = snapshotNumber('나스닥 (QQQ, 당일)')
    if (price === null || today === null || today <= 0) return null
    const distance = (price / today - 1) * 100
    if (distance > 0) return 'good'
    if (distance >= -2) return 'neutral'
    return 'weak'
  }
  if (label === '나스닥 (QQQ, 200일선 이격도)') {
    if (today === null) return null
    if (today >= -3 && today <= 9) return 'good'
    if (today <= 14) return 'neutral'
    return 'weak'
  }
  if (
    label === '고점 신호 종합'
    || label.startsWith('미국 주식 20일선')
    || label === '미국 10년물 금리 20일 변화'
    || label.startsWith('미국 저신용')
  ) {
    if (value.includes('경고')) return 'weak'
    if (value.includes('주의')) return 'neutral'
    if (value.includes('정상')) return 'good'
  }
  return null
}

function technicalSeed(stock: Stock, index: number, salt = 0) {
  const base = [...stock.ticker].reduce((sum, char) => sum + char.charCodeAt(0), 0)
  return (base * 17 + index * 31 + salt * 13) % 997
}

function technicalNumber(stock: Stock, index: number, salt: number, min: number, span: number, decimals = 2) {
  const value = min + (technicalSeed(stock, index, salt) / 996) * span
  return Number(value.toFixed(decimals))
}

function formatTechnicalNumber(value: number, decimals = 2) {
  return value.toLocaleString('en-US', { maximumFractionDigits: decimals, minimumFractionDigits: decimals })
}

function formatSignedTechnical(value: number, decimals = 2) {
  return `${value >= 0 ? '+' : ''}${formatTechnicalNumber(value, decimals)}`
}

function stockPriceNumber(stock: Stock) {
  return parsePriceValue(stock.currentPrice) ?? 100
}

function formatUpdateTime(date: Date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function nextTwoHourUpdateLabel(date = new Date()) {
  const nextUpdate = new Date(date)
  nextUpdate.setMinutes(0, 0, 0)
  nextUpdate.setHours(nextUpdate.getHours() + (nextUpdate.getHours() % 2 === 0 ? 2 : 1))
  return `${formatUpdateTime(nextUpdate)} 에 업데이트 예정`
}

function nextMidnightUpdateLabel(date = new Date()) {
  const nextUpdate = new Date(date)
  nextUpdate.setDate(nextUpdate.getDate() + 1)
  nextUpdate.setHours(0, 0, 0, 0)
  return `${formatUpdateTime(nextUpdate)} 에 업데이트 예정`
}

function isPendingValue(value: string) {
  // 원격 JSON 행은 타입상 string이지만 값이 비어 올 수 있어 방어한다.
  if (typeof value !== 'string') return true
  return value.trim() === '-'
}

function formatTechnicalPrice(stock: Stock, value: number) {
  if (stock.market === 'KR') return `₩${Math.round(value).toLocaleString('ko-KR')}`
  return `$${formatTechnicalNumber(value, 2)}`
}

function formatTechnicalVolume(stock: Stock, index: number, salt: number) {
  const value = Math.round(technicalNumber(stock, index, salt, stock.market === 'KR' ? 85_000 : 450_000, stock.market === 'KR' ? 1_420_000 : 9_800_000, 0))
  return value.toLocaleString('ko-KR')
}

function technicalEarningsDate(stock: Stock) {
  return refreshEarningsDateLabel(valuationMetrics[stock.ticker]?.earningsDate ?? '-')
}

function openTradesForStock(stock: Stock, targetTrades: TradeLog[]) {
  return targetTrades.filter((trade) => trade.ticker === stock.ticker && trade.status === '보유 중')
}

function openTradeStrategiesForStock(stock: Stock, targetTrades: TradeLog[]) {
  const strategies = openTradesForStock(stock, targetTrades).map((trade) => strategyDisplayName(trade.strategy)).filter((strategy) => strategy !== '-')
  return Array.from(new Set(strategies))
}

function displayStrategiesForStock(stock: Stock, targetTrades: TradeLog[] = []) {
  const openTradeStrategies = openTradeStrategiesForStock(stock, targetTrades)
  return openTradeStrategies.length > 0 ? openTradeStrategies : (stock.strategies ?? []).map(strategyDisplayName).filter((strategy) => strategy !== '-')
}

function technicalEntryStrategiesForStock(stock: Stock, targetTrades: TradeLog[] = []) {
  const strategies = openTradesForStock(stock, targetTrades).map((trade) => strategyDisplayName(trade.strategy)).filter((strategy) => strategy !== '-')
  return strategies.length > 0 ? strategies : (stock.strategies ?? []).map(strategyDisplayName).filter((strategy) => strategy !== '-')
}

function joinTradeValues(targetTrades: TradeLog[], value: (trade: TradeLog) => string) {
  const values = targetTrades.map(value).filter(Boolean)
  return values.length > 0 ? values.join(', ') : '-'
}

function technicalEntryPrice(stock: Stock, targetTrades: TradeLog[] = []) {
  return joinTradeValues(openTradesForStock(stock, targetTrades), (trade) => trade.buyPrice)
}

function technicalEntryDate(stock: Stock, targetTrades: TradeLog[] = []) {
  return joinTradeValues(openTradesForStock(stock, targetTrades), (trade) => trade.buyDate.replaceAll('.', '-'))
}

function technicalEntryStrategy(stock: Stock, targetTrades: TradeLog[] = []) {
  const strategies = technicalEntryStrategiesForStock(stock, targetTrades)
  return strategies.length > 0 ? strategies.join(', ') : '-'
}

const RSI_TONE_GUIDE = '긍정: ≤35 과매도·저점 후보 / 45~80 추세 유지 · 일반: 35~45 애매 · 부정: >80 과열.'
const CCI_TONE_GUIDE = '긍정: ≤-150 과매도·반등 후보 · 일반: ≤200 보통 · 부정: >200 과열.'
const MACD_TONE_GUIDE = '긍정: ≥0 상승 우위 · 일반: ≥-500 약세 완화 · 부정: <-500 하락 우위.'
const MACD_HIST_TONE_GUIDE = '긍정: ≥0 모멘텀 유지 · 일반: ≥-1 약화 초입 · 부정: <-1 모멘텀 약화.'
const ADX_TONE_GUIDE = '긍정: ≥30 추세 뚜렷 · 일반: ≥20 추세 형성 · 부정: <20 횡보.'
const VOLUME_RATIO_TONE_GUIDE = '긍정: 100~200% 관심 증가 · 일반: 50~250% 허용 · 부정: 너무 적거나 과열.'
const BB_HIGH_TONE_GUIDE = '긍정: 35~85 건강한 상단 · 일반: 20~95 · 부정: 극단 과열/침체.'
const BB_WIDTH_TONE_GUIDE = '긍정: 평균 85%↓ 압축·돌파 전 · 일반: 120%↓ · 부정: 초과 변동성 과다.'
const MA_DEFAULT_TONE_GUIDE = '긍정: 선 위~+80% 추세 위 · 일반: -5%~+100% · 부정: 이탈·과열.'
const EARNINGS_TONE_GUIDE = '당일(D-0) 주의(빨강·변동성 큼), D-1~D-3 임박(주황), 그 외 없음.'

const technicalMetricColumns: TechnicalColumn[] = [
  { label: 'RSI (D)', tooltip: metricTooltip('RSI(상대강도지수)는 최근 14일 동안 오른 폭과 내린 폭을 비교해 0~100으로 나타낸 값입니다. 사려는 힘이 얼마나 센지 보는 지표로, 보통 70 이상은 과열, 30 이하는 과매도(많이 빠짐)로 봅니다.', RSI_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 1, 29, 58), 2) },
  { label: 'RSI (D-1)', tooltip: metricTooltip('어제 기준 RSI입니다. 오늘 RSI와 비교해 사려는 힘이 강해지는지 약해지는지 봅니다.', RSI_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 2, 28, 57), 2) },
  { key: 'RSI Signal', label: 'RSI EMA(9)', tooltip: metricTooltip('최근 9일 RSI를 최근 값에 더 무게를 두고 평균 낸 기준선입니다. RSI가 이 선 위면 단기 매수세가 살아 있고, 아래로 내려가면 힘이 빠지는 신호로 봅니다.', RSI_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 3, 32, 48), 2) },
  { key: 'RSI 기울기', label: 'RSI 변화(D-D-1)', tooltip: metricTooltip('오늘 RSI에서 어제 RSI를 뺀 값입니다. +면 사려는 힘이 커지는 중, −면 약해지는 중입니다.', '긍정: +2↑ 매수세 강화 · 일반: 0↑ · 부정: 하락·힘 약화.'), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 4, -9, 16), 2) },
  { label: 'CCI (D)', tooltip: metricTooltip('CCI(상품채널지수)는 오늘 가격(고가·저가·종가 평균)이 최근 14일 평균에서 얼마나 벗어났는지 보는 지표입니다. 0이 평균이고, +100 위는 평소보다 강하게 오른 상태, −100 아래는 많이 눌린 상태입니다. 너무 높으면 과열, 많이 낮으면 반등 후보로 봅니다.', CCI_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 5, -130, 280), 2) },
  { label: 'CCI (D-1)', tooltip: metricTooltip('어제 기준 CCI입니다. 오늘 값과 비교해 평균에서 더 멀어지는지, 평균으로 돌아오는지 봅니다.', CCI_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 6, -125, 270), 2) },
  { key: 'CCI Signal', label: 'CCI EMA(9)', tooltip: metricTooltip('최근 9일 CCI를 최근 값에 더 무게를 두고 평균 낸 기준선입니다. CCI가 이 선을 아래에서 위로 넘으면 반등 힘이 붙었다고 봅니다.', CCI_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 7, -90, 240), 2) },
  { key: 'CCI 기울기', label: 'CCI 변화(D-D-1)', tooltip: metricTooltip('오늘 CCI에서 어제 CCI를 뺀 값입니다. 크게 오르면 반등 시도, 크게 내리면 힘이 빠지는 중입니다.', '긍정: +10↑ 반등 힘 · 일반: 0↑ · 부정: 하락·약세.'), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 8, -58, 136), 2) },
  { label: 'MACD (12, 26, D)', tooltip: metricTooltip('MACD는 최근 12일 평균가격에서 26일 평균가격을 뺀 값입니다(최근 가격에 무게를 둔 평균). 0보다 크면 단기 흐름이 장기보다 강한 상승 우위, 0보다 작으면 하락 우위입니다. 주가 단위 값이라 종목끼리 크기는 비교하지 않습니다.', MACD_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 9, -900, 12000), 2) },
  { label: 'MACD (12, 26, D-1)', tooltip: metricTooltip('어제 기준 MACD입니다. 오늘 값과 비교해 상승 힘이 커지는지 줄어드는지 봅니다.', MACD_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 10, -850, 11200), 2) },
  { key: 'MACD Signal', label: 'MACD Signal EMA(9)', tooltip: metricTooltip('MACD를 9일 동안 평균 낸 기준선입니다. MACD가 이 선을 위로 넘으면(골든크로스) 상승 전환, 아래로 내려가면(데드크로스) 약세 전환 신호로 봅니다.', MACD_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 11, -700, 9800), 2) },
  { key: 'MACD Histogram (D)', label: 'MACD Hist(D)', tooltip: metricTooltip('MACD에서 Signal을 뺀 값입니다. +면 MACD가 기준선 위(상승 힘 우위), −면 아래입니다. 값이 커지면 힘이 붙는 중, 작아지면 힘이 빠지는 중입니다.', MACD_HIST_TONE_GUIDE), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 12, -4200, 7600), 2) },
  { key: 'M - H (D-1)', label: 'MACD Hist(D-1)', tooltip: metricTooltip('어제 기준 MACD Hist입니다. 오늘·어제·그제 값을 이어 보면 힘이 커지는지 줄어드는지 알 수 있습니다.', MACD_HIST_TONE_GUIDE), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 13, -2400, 5000), 2) },
  { key: 'M - H (D-2)', label: 'MACD Hist(D-2)', tooltip: metricTooltip('2거래일 전 MACD Hist입니다. 3일 흐름을 같이 봐서 하루짜리 반짝 신호에 속지 않게 합니다.', MACD_HIST_TONE_GUIDE), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 14, -2100, 4600), 2) },
  { key: 'MACD 기울기', label: 'MACD 기울기', tooltip: metricTooltip('오늘 MACD에서 어제 MACD를 뺀 값입니다. +면 상승 흐름이 좋아지는 중, −면 힘이 약해지는 중입니다.', MACD_HIST_TONE_GUIDE), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 15, -620, 1360), 2) },
  { label: '+DI (DMI, 14)', tooltip: metricTooltip('+DI는 최근 14일 동안 전날 고점을 넘어서는 힘, 즉 사려는 힘의 크기입니다. −DI보다 높으면 매수세가 우세합니다.', '긍정: -DI보다 +3↑ 매수세 우위 · 일반: ±3 이내 · 부정: 매도세 우위.'), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 16, 12, 52), 2) },
  { label: '-DI (DMI, 14)', tooltip: metricTooltip('−DI는 최근 14일 동안 전날 저점을 깨고 내려가는 힘, 즉 팔려는 힘의 크기입니다. +DI보다 높으면 매도세가 우세합니다.', '긍정: +DI보다 -3↓ 매도 압력 약함 · 일반: ±3 이내 · 부정: 매도 압력 강함.'), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 17, 9, 48), 2) },
  { label: 'ADX (14, D)', tooltip: metricTooltip('ADX는 방향과 상관없이 추세가 얼마나 강한지를 0~100으로 보는 지표입니다. 20 미만은 횡보, 20 이상은 추세 형성, 40 이상은 강한 추세입니다. 오르는지 내리는지는 +DI·−DI로 판단합니다.', ADX_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 18, 14, 58), 2) },
  { label: 'ADX (14, D-1)', tooltip: metricTooltip('어제 기준 ADX입니다. 오늘 값과 비교해 추세가 강해지는지 봅니다.', ADX_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 19, 13, 57), 2) },
  { label: 'ADX (14, D-2)', tooltip: metricTooltip('2거래일 전 ADX입니다. 3일 동안 꾸준히 오르면 추세가 자리 잡는 중입니다.', ADX_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 20, 13, 55), 2) },
  { key: 'ADX 기울기', label: 'ADX 변화(D-D-1)', tooltip: metricTooltip('오늘 ADX에서 어제 ADX를 뺀 값입니다. 오르면 추세가 강해지는 중, 내리면 횡보로 바뀔 수 있습니다.', '긍정: +1↑ 추세 강화 · 일반: 0↑ · 부정: 약화·횡보.'), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 21, -6, 12), 2) },
  { key: 'Candle Open', label: '시가(D)', tooltip: metricTooltip('오늘 장이 시작할 때 가격입니다. 종가가 시가보다 높으면(양봉) 장중에 사려는 힘이 더 셌다는 뜻입니다.', '긍정: 종가>+2% 장중 매수세 · 일반: ±2% · 부정: 종가 약세.'), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 22, 0.965, 0.07, 4)) },
  { key: 'C - High', label: '고가(D)', tooltip: metricTooltip('오늘 가장 높게 거래된 가격입니다. 종가가 고가에 가까우면 매수세가 끝까지 강했다고 봅니다.', '없음'), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 23, 1.005, 0.06, 4)) },
  { key: 'C - Low', label: '저가(D)', tooltip: metricTooltip('오늘 가장 낮게 거래된 가격입니다. 저가에서 얼마나 회복했는지로 반등 힘을 봅니다.', '없음'), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 24, 0.925, 0.065, 4)) },
  { key: 'C - Close', label: '종가(D)', tooltip: metricTooltip('오늘 마감 가격입니다. 대부분의 기술 지표가 이 가격을 기준으로 계산됩니다.', '없음'), value: (stock) => stock.currentPrice },
  { key: 'C - Volume', label: '캔들 거래량(D)', tooltip: metricTooltip('오늘 캔들 데이터의 실제 거래량입니다. 가격 움직임에 거래량이 같이 붙으면 신뢰도가 높아집니다.', '없음'), value: (stock, index) => formatTechnicalVolume(stock, index, 25) },
  { label: '아래꼬리 길이', tooltip: metricTooltip('저가에서 캔들 몸통 아래쪽까지의 길이를 종가 대비 %로 본 값입니다. 길면 장중에 떨어졌다가 사려는 사람이 받쳐 올렸다는 뜻이라 지지 신호로 봅니다.', '긍정: 1.5%↑ 저점 지지 · 일반: 0.5%↑ · 부정: 지지 약함.'), value: (stock, index) => `${formatTechnicalNumber(technicalNumber(stock, index, 26, 0, 4), 2)}%` },
  { label: '위꼬리 길이', tooltip: metricTooltip('고가에서 캔들 몸통 위쪽까지의 길이를 종가 대비 %로 본 값입니다. 길면 장중에 올랐다가 팔려는 물량에 밀렸다는 뜻이라 매도 압력으로 봅니다.', '긍정: ≤1% 매물 적음 · 일반: ≤2.5% · 부정: 초과 매도 압력.'), value: (stock, index) => `${formatTechnicalNumber(technicalNumber(stock, index, 27, 0, 4), 2)}%` },
  { label: '몸통 길이', tooltip: metricTooltip('시가와 종가 차이를 종가 대비 %로 본 값입니다. 클수록 그날 한쪽 방향으로 뚜렷하게 움직였다는 뜻입니다.', '긍정: 1%↑ 방향성 뚜렷 · 일반: 0.3%↑ · 부정: 횡보·애매.'), value: (stock, index) => `${formatTechnicalNumber(technicalNumber(stock, index, 28, 0.05, 5), 2)}%` },
  { key: '거래량 (D)', label: '5일 평균 대비 거래량(D)', tooltip: metricTooltip('오늘 거래량을 최근 5일 평균 거래량으로 나눈 비율입니다. 100%보다 높으면 평소보다 관심이 몰린 날이고, 가격 상승과 함께 늘면 그 상승을 더 믿을 만하다고 봅니다.', VOLUME_RATIO_TONE_GUIDE), value: (stock, index) => formatTechnicalVolume(stock, index, 29) },
  { key: '거래량 (D-1)', label: '전일 5일 평균 대비 거래량(D-1)', tooltip: metricTooltip('어제 거래량을 그 전 5일 평균 거래량으로 나눈 비율입니다. 오늘 비율과 비교해 관심이 이어지는지 봅니다.', VOLUME_RATIO_TONE_GUIDE), value: (stock, index) => formatTechnicalVolume(stock, index, 30) },
  { label: '20일 평균 대비 거래량 (D)', tooltip: metricTooltip('오늘 거래량을 최근 20일(약 한 달) 평균 거래량으로 나눈 비율입니다. 100%보다 높으면 한 달 평균보다 거래가 활발합니다.', VOLUME_RATIO_TONE_GUIDE), value: (stock, index) => `${formatTechnicalNumber(technicalNumber(stock, index, 31, 45, 165), 0)}%` },
  { key: '절대 거래량 (D)', label: '실제 거래량(D)', tooltip: metricTooltip('오늘 실제 거래된 주식 수입니다. 거래가 너무 적으면 신호가 좋아도 매매가 어려울 수 있습니다.', '없음'), value: (stock, index) => formatTechnicalVolume(stock, index, 32) },
  { label: '볼린저밴드 %B (종가)', tooltip: metricTooltip('볼린저밴드는 20일 평균가격 위아래로 평소 흔들림(표준편차)의 2배 폭을 그린 띠입니다. %B는 종가가 이 띠의 어디쯤인지를 0(하단)~100(상단)으로 나타냅니다. 100을 넘으면 띠 위로 튀어나간 과열, 0 아래면 과하게 빠진 상태입니다.', '긍정: 30~85 건강한 위치 · 일반: 20~95 · 부정: 극단 과열/침체.'), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 33, 5, 112), 2) },
  { label: '볼린저밴드 %B (저가)', tooltip: metricTooltip('오늘 저가가 볼린저밴드 띠의 어디였는지를 0(하단)~100(상단)으로 본 값입니다. 장중에 아래쪽까지 눌렸다가 회복했는지 확인할 때 씁니다.', '긍정: ≤50 눌림 후 회복 후보 · 일반: ≤80 · 부정: 상단만 터치·과열.'), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 34, 0, 105), 2) },
  { key: '볼린저밴드 Peak (D)', label: '볼린저밴드 %B (고가)', tooltip: metricTooltip('오늘 고가가 볼린저밴드 띠의 어디까지 올라갔는지를 0(하단)~100(상단)으로 본 값입니다. 띠 상단을 넘었다가 밀렸는지, 과열인지 볼 때 씁니다.', BB_HIGH_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 35, 20, 95), 2) },
  { key: '볼린저밴드 Peak (D-1)', label: '전일 볼린저밴드 %B (고가)', tooltip: metricTooltip('어제 고가 기준 볼린저밴드 %B입니다. 오늘 고가 위치와 비교해 과열이 이어지는지 봅니다.', BB_HIGH_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 36, 18, 92), 2) },
  { label: '볼린저밴드 폭 (D)', tooltip: metricTooltip('볼린저밴드 위아래 띠 사이 폭을 20일 평균가격 대비 %로 본 값입니다. 좁아지면 가격이 조용히 힘을 모으는 중이라 이후 크게 움직이는 경우가 많고, 넓으면 이미 크게 출렁이는 중입니다.', BB_WIDTH_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 37, 8, 48), 2) },
  { label: '볼린저밴드 폭 (D-1)', tooltip: metricTooltip('어제 기준 볼린저밴드 폭입니다. 오늘과 비교해 움직임이 커지는지 작아지는지 봅니다.', BB_WIDTH_TONE_GUIDE), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 38, 8, 46), 2) },
  { key: '지난 60일 볼린저밴드 폭 평균', label: '볼린저밴드 폭 60일 평균', tooltip: metricTooltip('최근 60거래일 동안의 볼린저밴드 폭 평균입니다. 오늘 폭이 이보다 좁으면 평소보다 조용한 구간(돌파 전 압축)으로 봅니다.', '없음'), value: (stock, index) => formatTechnicalNumber(technicalNumber(stock, index, 39, 12, 42), 2) },
  { label: '현재가', tooltip: metricTooltip('가장 최근 가격입니다. 이동평균선·볼린저밴드·진입가와 비교해 지금 가격이 어느 위치인지 봅니다.', '없음'), value: (stock) => stock.currentPrice },
  { label: '5일 이동평균선', tooltip: metricTooltip('최근 5거래일(약 1주) 종가 평균입니다. 현재가가 이 선 위면 아주 짧은 흐름이 상승 쪽입니다.', MA_DEFAULT_TONE_GUIDE), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 40, 0.965, 0.07, 4)) },
  { label: '20일 이동평균선', tooltip: metricTooltip('최근 20거래일(약 1달) 종가 평균입니다. 단기 추세의 기준선으로, 현재가가 위에 있으면 단기 상승 흐름이 유지되는 중입니다.', '긍정: 선 위~+8% 단기 추세 · 일반: -2%~+20% · 부정: 이탈·과열.'), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 41, 0.92, 0.13, 4)) },
  { label: '60일 이동평균선', tooltip: metricTooltip('최근 60거래일(약 3달) 종가 평균입니다. 중기 추세의 기준선으로, 위면 중기 흐름이 좋고 아래면 약세를 의심합니다.', MA_DEFAULT_TONE_GUIDE), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 42, 0.84, 0.2, 4)) },
  { label: '144일 이동평균선', tooltip: metricTooltip('최근 144거래일(약 7달) 종가 평균입니다. 200일선보다 조금 빨리 장기 흐름이 바뀌는지 잡으려고 봅니다.', MA_DEFAULT_TONE_GUIDE), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 43, 0.78, 0.24, 4)) },
  { label: '200일 이동평균선', tooltip: metricTooltip('최근 200거래일(약 10달) 종가 평균입니다. 장기 추세의 기준선으로, 위면 장기 상승, 아래면 장기 약세로 보는 것이 일반적입니다.', '긍정: 선 위~+80% 장기 추세 · 일반: -10%~+100% · 부정: 이탈·과열.'), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 44, 0.72, 0.28, 4)) },
  { label: '120일 저가 회귀 추세선', tooltip: metricTooltip('최근 120거래일 저가들에 가장 잘 맞는 직선을 그어 오늘 위치를 구한 값입니다. 현재가가 이 선 위면 저점이 꾸준히 높아지는 흐름이고, 저가가 이 선에 닿으면 추세선 지지를 시험하는 자리입니다.', MA_DEFAULT_TONE_GUIDE), value: (stock, index) => formatTechnicalPrice(stock, stockPriceNumber(stock) * technicalNumber(stock, index, 45, 0.68, 0.34, 4)) },
  { key: 'ATR (14, %)', label: '하루 평균 변동폭(ATR%)', tooltip: metricTooltip('ATR은 최근 14일 동안 하루에 평균 얼마나 움직였는지(전일 종가와의 갭 포함)를 현재가 대비 %로 본 값입니다. 클수록 크게 출렁이는 종목이라 손절 폭을 넓게 잡거나 수량을 줄이는 편이 안전합니다.', '긍정: ≤3% 변동 안정 · 일반: ≤6% · 부정: 초과 급등락.'), value: (stock, index) => `${formatTechnicalNumber(technicalNumber(stock, index, 46, 1.5, 5), 2)}%` },
  { key: '52주 신고가 대비', label: '52주 신고가 대비', tooltip: metricTooltip('최근 1년 최고가에서 지금 얼마나 내려와 있는지 봅니다. 0%에 가까울수록 신고가 부근이고, -25% 미만은 고점에서 많이 밀린 상태입니다. 색은 추세가 살아 있는지를 보는 기준이라, 큰 낙폭을 매수 기회로 보는 전략과는 별개입니다.', '긍정: ≥-8% 신고가 근접 · 일반: -25%까지 · 부정: -25% 미만은 고점 대비 약세.'), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 47, -38, 38), 2) + '%' },
  { key: '52주 신고가 후 경과일', label: '신고가 후 경과일', tooltip: metricTooltip('최근 1년 최고가를 찍은 뒤 며칠이 지났는지 봅니다. 짧을수록 최근까지 신고가를 만들던 강한 흐름입니다.', '긍정: ≤20일 최근 강세 · 일반: ≤60일 · 부정: 초과 모멘텀 식음.'), value: (stock, index) => `${Math.round(technicalNumber(stock, index, 48, 1, 180, 0))}일` },
  { key: 'QQQ 대비 상대강도 (20일)', label: 'QQQ 대비 상대강도(20일)', tooltip: metricTooltip('최근 20거래일 동안 이 종목이 나스닥(QQQ)보다 얼마나 더 올랐는지(%p)입니다. +면 시장보다 강함, -면 약함.', '긍정: +2%p↑ 시장 대비 강세 · 일반: ≥-3%p · 부정: 미만 시장 대비 약세.'), value: (stock, index) => formatSignedTechnical(technicalNumber(stock, index, 49, -12, 24), 2) + '%p' },
  { label: '실적발표일 (한국 시간 기준)', tooltip: metricTooltip('한국 시간 기준 실적 발표일입니다. 실적 전후에는 가격이 크게 움직일 수 있어 주의합니다.', EARNINGS_TONE_GUIDE), value: (stock) => technicalEarningsDate(stock) },
  { label: '진입가', tooltip: metricTooltip('현재 보유 중인 종목을 산 가격입니다. 보유 전이면 빈 값으로 표시합니다.', '없음'), value: (stock) => technicalEntryPrice(stock) },
  { label: '진입일', tooltip: metricTooltip('현재 보유 중인 종목을 산 날짜입니다. 보유 전이면 빈 값으로 표시합니다.', '없음'), value: (stock) => technicalEntryDate(stock) },
  { label: '진입 전략', tooltip: metricTooltip('매수할 때 사용된 전략명입니다. 전략 1~6 설명은 Home의 전략 툴팁과 같은 기준입니다.', '없음'), value: (stock) => technicalEntryStrategy(stock) },
]

function MetricValue({
  children,
  tooltip,
  onTooltipOpen,
  onTooltipClose,
  onlyWhenTruncated = false,
}: {
  children: string
  tooltip?: string
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
  onlyWhenTruncated?: boolean
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [isTruncated, setIsTruncated] = useState(false)

  const updateTruncation = useCallback(() => {
    const element = triggerRef.current
    if (!element) return
    setIsTruncated(element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1)
  }, [])

  useLayoutEffect(() => {
    if (!onlyWhenTruncated) return undefined
    updateTruncation()
    const observer = new ResizeObserver(updateTruncation)
    if (triggerRef.current) observer.observe(triggerRef.current)
    return () => observer.disconnect()
  }, [onlyWhenTruncated, children, updateTruncation])

  if (!tooltip) return <>{children}</>

  const openTooltip = (element: HTMLElement, toggle = false) => {
    const rect = element.getBoundingClientRect()
    const edgePadding = Math.max(16, Math.min(32, window.innerWidth * 0.014))
    const tooltipWidth = Math.min(280, window.innerWidth - edgePadding * 2)
    const tooltipHalfWidth = tooltipWidth / 2
    const minX = tooltipHalfWidth + edgePadding
    const maxX = window.innerWidth - tooltipHalfWidth - edgePadding
    const centeredX = rect.left + rect.width / 2

    onTooltipOpen({
      text: tooltip,
      x: Math.min(Math.max(centeredX, minX), maxX),
      y: rect.top - 8,
      toggle,
      sourceKey: `metric:${tooltip.slice(0, 80)}`,
    })
  }

  return (
    <button
      ref={triggerRef}
      className="metric-tooltip-trigger"
      type="button"
      aria-label={onlyWhenTruncated && isTruncated ? `${children} 전체 보기` : undefined}
      onBlur={() => {
        if (!onlyWhenTruncated || isTruncated) onTooltipClose()
      }}
      onClick={(event) => {
        if (onlyWhenTruncated && !isTruncated) return
        event.stopPropagation()
        openTooltip(event.currentTarget, true)
      }}
      onMouseEnter={(event) => {
        if (!onlyWhenTruncated || isTruncated) {
          if (canHoverTooltip()) openTooltip(event.currentTarget)
        }
      }}
      onMouseLeave={() => {
        if (!onlyWhenTruncated || isTruncated) onTooltipClose()
      }}
    >
      {children}
    </button>
  )
}

function ValueAnalysisPage({
  stocks,
  viewMode,
  valuationRows,
  updateLabel,
  addStockControl,
  onAddStock,
  onTooltipOpen,
  onTooltipClose,
}: {
  stocks: Stock[]
  viewMode: 'personal' | 'operator'
  valuationRows: Record<string, ValuationMetric>
  updateLabel: string
  addStockControl?: ReactNode
  onAddStock: () => void
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  const visibleStocks = stocks.slice(0, MAX_WATCHLIST_ITEMS)
  const blankRowCount = Math.max(MAX_WATCHLIST_ITEMS - visibleStocks.length, 0)
  const isEmpty = stocks.length === 0
  const sheetWheelRef = useEdgeScrollWheelRef()

  return (
    <section className="panel value-analysis-panel">
      <div className="section-heading value-analysis-heading">
        <div>
          <h2>가치 분석</h2>
          <p>Home 관심 종목 기준으로 이익·성장·수익성·부채를 함께 반영해 추정 적정 주가 범위를 계산하고, 현재가를 기준으로 저평가/고평가 여부를 판단합니다.</p>
          <p className="page-update-note">각 지표는 매일 자정에 1회 업데이트됩니다.</p>
        </div>
        <span className="section-heading-meta">총 {visibleStocks.length}개 <b>|</b> {updateLabel}</span>
      </div>

      {addStockControl}

      {isEmpty ? (
        <div className="watchlist-empty-panel analysis-empty-panel">
          <div className="empty-watchlist">
            <strong>관심 종목이 없습니다.</strong>
            <span>종목을 추가하면 가치 분석 표에 표시됩니다.</span>
            {viewMode === 'personal' && (
              <button className="analysis-overlay-add-button" type="button" onClick={onAddStock}>
                관심종목 추가
              </button>
            )}
          </div>
        </div>
      ) : (
        <SheetScrollSurface className="value-analysis-sheet" wheelRef={sheetWheelRef}>
          <table className="sheet-table value-analysis-table">
          <thead>
            <tr>
              <th>종목명</th>
              <th>티커</th>
              <th>
                <MetricValue
                  tooltip={metricTooltip('가치주는 이익 대비 가격 부담이 낮은 종목입니다. 성장주는 매출·이익 성장 기대가 큰 종목, 혼합주는 두 성격이 함께 있는 종목입니다.', '없음')}
                  onTooltipClose={onTooltipClose}
                  onTooltipOpen={onTooltipOpen}
                >
                  구분
                </MetricValue>
              </th>
              <th>산업</th>
              <th>
                <MetricValue
                  tooltip={metricTooltip(FAIR_PRICE_RANGE_TOOLTIP, '저평가 긍정, 보통 일반, 고평가 부정.')}
                  onTooltipClose={onTooltipClose}
                  onTooltipOpen={onTooltipOpen}
                >
                  적정 주가 범위
                </MetricValue>
              </th>
              <th>
                <MetricValue
                  tooltip={metricTooltip('관심종목의 현재 가격입니다. 적정 주가 범위와 함께 보면 비싼지 싼지 가늠하기 쉽습니다.', '저평가 긍정, 보통 일반, 고평가 부정.')}
                  onTooltipClose={onTooltipClose}
                  onTooltipOpen={onTooltipOpen}
                >
                  현재가
                </MetricValue>
              </th>
              <th>
                <MetricValue
                  tooltip={metricTooltip('현재가가 적정 주가 범위보다 아래면 저평가, 안이면 보통, 위면 고평가입니다.', '저평가 긍정, 보통 일반, 고평가 부정.')}
                  onTooltipClose={onTooltipClose}
                  onTooltipOpen={onTooltipOpen}
                >
                  가치 평가
                </MetricValue>
              </th>
              {valueMetricColumns.map((column) => (
                <th className={column.label.startsWith('실적발표일') ? 'earnings-date-cell' : undefined} key={column.label}>
                  <MetricValue
                    tooltip={column.tooltip}
                    onTooltipClose={onTooltipClose}
                    onTooltipOpen={onTooltipOpen}
                  >
                    {column.label}
                  </MetricValue>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleStocks.map((stock) => {
              const metric = valuationRows[stock.ticker]
              const displayValuation = displayStockValuation(stock)
              const valuationClassName = valuationToneClass(displayValuation)

              return (
                <tr key={stock.ticker}>
                  <td className="name-data-cell">
                    <AnalysisStockName stock={stock} onTooltipClose={onTooltipClose} onTooltipOpen={onTooltipOpen} />
                  </td>
                  <td className="ticker-cell">{stock.ticker}</td>
                  <td>{stock.category ?? (stock.market === 'KR' ? '성장주' : '혼합주')}</td>
                  <TruncatedTrendCell
                    cellKey={`value-industry-${stock.ticker}`}
                    className="industry-cell"
                    text={displayIndustryLabel(stock.industry)}
                    tooltipClassName="stock-name-floating-tooltip"
                    onTooltipClose={onTooltipClose}
                    onTooltipOpen={onTooltipOpen}
                  />
                  <td className={`number-cell ${valuationClassName}`.trim()}>{isFairPriceUnavailable(stock) ? <span className="unavailable-value-label">{displayFairPriceText(stock)}</span> : displayFairPriceText(stock)}</td>
                  <td className={`number-cell ${valuationClassName}`.trim()}><CurrentQuote stock={stock} /></td>
                  <td><span className={`status-badge ${valuationBadgeClass(displayValuation)}`}>{displayValuation}</span></td>
                  {valueMetricColumns.map((column) => {
                    const value = formatValuationCurrency(stock, column.label, metric ? column.value(metric) : '-')
                    const indicatorClassName = valueMetricTone(column.label, value)
                    return (
                      <td className={`number-cell ${['Market Cap', 'Sales'].includes(column.label) ? 'financial-amount-cell' : ''} ${column.label.startsWith('실적발표일') ? 'earnings-date-cell' : ''} ${indicatorToneClass(indicatorClassName)}`.trim()} key={column.label}>
                        {value}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
            {Array.from({ length: blankRowCount }).map((_, index) => (
              <tr className="blank-row" key={`value-analysis-blank-${index}`}>
                {Array.from({ length: 7 + valueMetricColumns.length }).map((__, cellIndex) => (
                  <td key={`value-analysis-blank-${index}-${cellIndex}`}>&nbsp;</td>
                ))}
              </tr>
            ))}
          </tbody>
          </table>
        </SheetScrollSurface>
      )}
    </section>
  )
}

function TechnicalAnalysisPage({
  stocks,
  viewMode,
  technicalRows,
  tradeLogs,
  hideSellSignals,
  marketSnapshot,
  updateLabel,
  addStockControl,
  onAddStock,
  onTooltipOpen,
  onTooltipClose,
}: {
  stocks: Stock[]
  viewMode: 'personal' | 'operator'
  technicalRows: Record<string, Record<string, string>>
  tradeLogs: TradeLog[]
  hideSellSignals: boolean
  marketSnapshot: string[][]
  updateLabel: string
  addStockControl?: ReactNode
  onAddStock: () => void
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  const [isSummaryOpen, setIsSummaryOpen] = useState(false)
  const [selectedTrendChart, setSelectedTrendChart] = useState<{
    stock: Stock
    chart: TrendChartData
    reference: LeveragedTrendReference | null
  } | null>(null)
  const visibleStocks = stocks.slice(0, MAX_WATCHLIST_ITEMS)
  const blankRowCount = Math.max(MAX_WATCHLIST_ITEMS - visibleStocks.length, 0)
  const isEmpty = stocks.length === 0
  const sheetWheelRef = useEdgeScrollWheelRef()
  const regimeMarketLabel = marketSnapshot.find(([label]) => label === '장 상태')?.[1] ?? '횡보장 고점'
  const vixSnapshot = marketSnapshot.find(([label]) => label === 'VIX (변동성지수) 당일·전날')?.[1] ?? '16.99 / 16.89'
  const fearGreedSnapshot = marketSnapshot.find(([label]) => label === 'CNN 공포·탐욕지수 당일·전날')?.[1]
  const tnxSnapshot = marketSnapshot.find(([label]) => label === '미국 10년물 금리')?.[1] ?? '4.378'
  const dollarSnapshot = marketSnapshot.find(([label]) => label === '달러 인덱스')?.[1] ?? '98.21'
  const qqqDailyRsi = marketSnapshot.find(([label]) => label === 'QQQ 일봉 RSI (14, 당일)')?.[1] ?? '82.79'
  const qqqDailyRsiPrev = marketSnapshot.find(([label]) => label === 'QQQ 일봉 RSI (14, 전날)')?.[1] ?? '82.78'
  const qqqPrice = marketSnapshot.find(([label]) => label === '나스닥 (QQQ, 당일)')?.[1] ?? '674.18'
  const qqqMa200 = marketSnapshot.find(([label]) => label === '나스닥 (QQQ, 200일 이동평균선)')?.[1] ?? '604.08'
  const qqqPriceValue = parsePriceValue(qqqPrice)
  const qqqMa200Value = parsePriceValue(qqqMa200)
  const qqqMa200Distance = qqqPriceValue !== null && qqqMa200Value !== null && qqqMa200Value > 0
    ? ((qqqPriceValue / qqqMa200Value - 1) * 100).toFixed(1)
    : null
  const qqqSummary = qqqMa200Distance === null
    ? `QQQ ${qqqPrice} / 200일선 ${qqqMa200}`
    : `QQQ ${qqqPrice} / 200일선 ${qqqMa200} (200일선 대비 ${Number(qqqMa200Distance) >= 0 ? '+' : ''}${qqqMa200Distance}%)`

  return (
    <section className="panel value-analysis-panel technical-analysis-panel">
      <div className="section-heading value-analysis-heading">
        <div>
          <h2>기술 분석</h2>
          <p>Home 관심 종목 기준으로 RSI, CCI, MACD, DMI, 캔들, 거래량, 볼린저밴드, 이동평균 데이터 등의 기술 지표들을 활용해 매매 타이밍을 판단합니다.</p>
          <p className="page-update-note">각 지표는 2시간마다 업데이트되며, 삼성증권 앱과 동일한 계산 방식을 적용하기 때문에 다른 증권사 사용 시 본인이 바라보는 지표와 일부 다를 수 있습니다.</p>
        </div>
        <span className="section-heading-meta">총 {visibleStocks.length}개 <b>|</b> {updateLabel}</span>
      </div>

      <details
        className="technical-summary-disclosure"
        open={isSummaryOpen}
        onToggle={(event) => setIsSummaryOpen(event.currentTarget.open)}
      >
        <summary>
          <span>공통 지표</span>
          <strong className={indicatorToneClass(technicalSummaryTone('장 상태', regimeMarketLabel, marketSnapshot))}>{regimeMarketLabel}</strong>
          <strong className={indicatorToneClass(technicalSummaryTone('VIX (변동성지수) 당일·전날', vixSnapshot, marketSnapshot))}>VIX (변동성지수) {vixSnapshot}</strong>
          {fearGreedSnapshot && <strong className={indicatorToneClass(technicalSummaryTone('CNN 공포·탐욕지수 당일·전날', fearGreedSnapshot, marketSnapshot))}>CNN 공포·탐욕지수 {fearGreedSnapshot}</strong>}
          <strong className={indicatorToneClass(technicalSummaryTone('나스닥 (QQQ, 200일선 이격도)', qqqMa200Distance === null ? '' : qqqMa200Distance, marketSnapshot))}>{qqqSummary}</strong>
          <strong className={indicatorToneClass(technicalSummaryTone('미국 10년물 금리', tnxSnapshot, marketSnapshot))}>미국 10년물 금리 {tnxSnapshot}</strong>
          <strong className={indicatorToneClass(technicalSummaryTone('달러 인덱스', dollarSnapshot, marketSnapshot))}>달러 인덱스 {dollarSnapshot}</strong>
          <strong className={indicatorToneClass(technicalSummaryTone('QQQ 일봉 RSI (14, 당일)', qqqDailyRsi, marketSnapshot))}>QQQ 일봉 RSI 당일 {qqqDailyRsi} / 전날 {qqqDailyRsiPrev}</strong>
          <em>펼쳐보기</em>
        </summary>
        <div className="technical-summary-strip" aria-label="기술 분석 시장 요약">
          {marketSnapshot.filter(([label]) => shouldShowTechnicalSummaryCard(label)).map(([label, value]) => {
            const toneClassName = indicatorToneClass(technicalSummaryTone(label, value, marketSnapshot))
            return (
            <div className={`technical-summary-item ${toneClassName}`.trim()} key={label}>
              <span>
                <MetricValue
                  tooltip={technicalSummaryTooltips[label] ?? technicalSummaryTooltips[technicalSummaryDisplayLabel(label)]}
                  onTooltipClose={onTooltipClose}
                  onTooltipOpen={onTooltipOpen}
                >
                  {technicalSummaryDisplayLabel(label)}
                </MetricValue>
              </span>
              <strong className={toneClassName}>
                <MetricValue
                  tooltip={`${technicalSummaryDisplayLabel(label)}\n${value}`}
                  onTooltipClose={onTooltipClose}
                  onTooltipOpen={onTooltipOpen}
                  onlyWhenTruncated
                >
                  {value}
                </MetricValue>
              </strong>
            </div>
            )
          })}
        </div>
        <button className="technical-summary-collapse-button" type="button" onClick={() => setIsSummaryOpen(false)}>
          공통 지표 접기
        </button>
      </details>

      {addStockControl}

      {isEmpty ? (
        <div className="watchlist-empty-panel analysis-empty-panel">
          <div className="empty-watchlist">
            <strong>관심 종목이 없습니다.</strong>
            <span>종목을 추가하면 기술 분석 표에 표시됩니다.</span>
            {viewMode === 'personal' && (
              <button className="analysis-overlay-add-button" type="button" onClick={onAddStock}>
                관심종목 추가
              </button>
            )}
          </div>
        </div>
      ) : (
        <SheetScrollSurface className="value-analysis-sheet technical-analysis-sheet" wheelRef={sheetWheelRef}>
          <table className="sheet-table value-analysis-table technical-analysis-table">
            <thead>
              <tr>
                <th>종목명</th>
                <th>티커</th>
                <th>
                  <MetricValue
                    tooltip={metricTooltip('관심종목의 매수·관망·매도 신호입니다. 전략 조건에 따라 자동으로 바뀝니다.', '매수 초록, 관망 일반, 매도 긍정.')}
                    onTooltipClose={onTooltipClose}
                    onTooltipOpen={onTooltipOpen}
                  >
                    투자의견
                  </MetricValue>
                </th>
                <th>
                  <MetricValue
                    tooltip={metricTooltip('최근 가격 흐름에 자동으로 추세선·지지·저항을 표시한 미리보기입니다. 2배·3배 종목은 기준 1배 차트가 먼저 나오고, 클릭하면 그 종목의 배수 차트로 바꿀 수 있습니다. 두꺼운 테두리는 지금 들어가거나 빠질 자리입니다.', '테두리 빨강: 매수 자리\n테두리 파랑: 매도 자리')}
                    onTooltipClose={onTooltipClose}
                    onTooltipOpen={onTooltipOpen}
                  >
                    추세 차트
                  </MetricValue>
                </th>
                {technicalMetricColumns.map((column) => (
                  <th className={column.label.startsWith('실적발표일') ? 'earnings-date-cell' : undefined} key={column.label}>
                    <MetricValue
                      tooltip={column.tooltip}
                      onTooltipClose={onTooltipClose}
                      onTooltipOpen={onTooltipOpen}
                    >
                      {column.label}
                    </MetricValue>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
            {visibleStocks.map((stock) => {
                const apiRow = technicalRows[stock.ticker]
                const displayedOpinion = hideSellSignals && stock.opinion === '매도' ? '관망' : displayStockOpinion(stock)

                return (
                <tr key={stock.ticker}>
                  <td className="name-data-cell">
                    <AnalysisStockName stock={stock} onTooltipClose={onTooltipClose} onTooltipOpen={onTooltipOpen} />
                  </td>
                  <td className="ticker-cell">{stock.ticker}</td>
                  <td><span className={`status-badge ${statusClass(displayedOpinion)}`}>{displayedOpinion}</span></td>
                  <td className="trend-chart-cell">
                    <TrendChartPreview
                      stock={stock}
                      data={parseTrendChart(apiRow?.['추세 차트 데이터'])}
                      reference={leveragedTrendReference(apiRow, technicalRows)}
                      onOpen={(chart, reference) => setSelectedTrendChart({ stock, chart, reference })}
                    />
                  </td>
                  {technicalMetricColumns.map((column) => {
                    const apiKey = column.key ?? column.label
                    const entryStrategies = apiKey === '진입 전략' ? technicalEntryStrategiesForStock(stock, tradeLogs) : []
                    const rawValue = apiKey === '진입가'
                      ? technicalEntryPrice(stock, tradeLogs)
                      : apiKey === '진입일'
                        ? technicalEntryDate(stock, tradeLogs)
                        : apiKey === '진입 전략'
                          ? (entryStrategies.length > 0 ? entryStrategies.join(', ') : '-')
                          : apiRow?.[apiKey] ?? '-'
                    const isEarningsDate = apiKey.startsWith('실적발표일')
                    const value = isEarningsDate ? refreshEarningsDateLabel(rawValue) : rawValue
                    const displayValue = isCandleLengthMetric(column.label)
                      ? candleLengthPercentValue(value, stock, apiRow)
                      : value
                    const isEntryStrategy = apiKey === '진입 전략'
                    const cellClassName = displayValue === '-'
                      ? 'dash-cell'
                      : isEntryStrategy
                        ? 'strategy-data-cell technical-strategy-cell'
                        : `number-cell ${isEarningsDate ? 'earnings-date-cell' : ''}`.trim()
                    const indicatorClassName = displayValue === '-' || isEntryStrategy
                      ? ''
                      : indicatorToneClass(technicalMetricTone(column.label, displayValue, stock, apiRow))

                    return (
                      <td className={`${cellClassName} ${indicatorClassName}`.trim()} key={column.label}>
                        {isEntryStrategy && entryStrategies.length > 0 ? entryStrategies.map((strategy, strategyIndex) => (
                          <StrategyTag
                            key={`${strategy}-${strategyIndex}`}
                            onTooltipClose={onTooltipClose}
                            onTooltipOpen={onTooltipOpen}
                            strategy={strategy}
                          />
                        )) : displayValue}
                      </td>
                    )
                  })}
                </tr>
                )
              })}
              {Array.from({ length: blankRowCount }).map((_, index) => (
                <tr className="blank-row" key={`technical-analysis-blank-${index}`}>
                  {Array.from({ length: 4 + technicalMetricColumns.length }).map((__, cellIndex) => (
                    <td key={`technical-analysis-blank-${index}-${cellIndex}`}>&nbsp;</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </SheetScrollSurface>
      )}
      {selectedTrendChart && (
        <TrendChartModal
          stock={selectedTrendChart.stock}
          chart={selectedTrendChart.chart}
          reference={selectedTrendChart.reference}
          onClose={() => setSelectedTrendChart(null)}
        />
      )}
    </section>
  )
}

type TrendCandle = { date: string; open: number; high: number; low: number; close: number; volume?: number }
type TrendLine = { startIndex: number; startPrice: number; endIndex: number; endPrice: number }
type TrendChartData = {
  candles: TrendCandle[]
  ma20: Array<number | null>
  ma50: Array<number | null>
  ma200: Array<number | null>
  resistanceLine: TrendLine | null
  supportLine: TrendLine | null
}
type TrendReading = { label: string; tone: string; situation: string[]; watch: string[]; action: { label: string; tone: 'buy' | 'wait' | 'hold'; text: string } }

function candleAverages(candles: TrendCandle[], period: number) {
  return candles.map((_, index) => index + 1 < period ? null : candles.slice(index + 1 - period, index + 1).reduce((sum, candle) => sum + candle.close, 0) / period)
}

function parseTrendChart(raw?: string): TrendChartData | null {
  try {
    const data = JSON.parse(raw ?? '') as Partial<TrendChartData>
    if (!Array.isArray(data.candles) || data.candles.length < 30) return null
    // Caches written before the moving-average fields existed only carry 120 candles, so no 200-day line.
    return {
      candles: data.candles,
      ma20: data.ma20 ?? candleAverages(data.candles, 20),
      ma50: data.ma50 ?? candleAverages(data.candles, 50),
      ma200: data.ma200 ?? [],
      resistanceLine: data.resistanceLine ?? null,
      supportLine: data.supportLine ?? null,
    }
  } catch { return null }
}

type LeveragedTrendReference = {
  ticker: string
  multiple: number
  kind: 'etf' | 'stock'
  chart: TrendChartData
}

function leveragedTrendReference(
  row?: Record<string, string>,
  rows?: Record<string, Record<string, string>>,
): LeveragedTrendReference | null {
  const ticker = row?.['기준 티커']?.trim().toUpperCase()
  const multiple = Number(row?.['레버리지 배수'])
  if (!ticker || !Number.isFinite(multiple) || multiple < 2) return null
  const chart = parseTrendChart(rows?.[ticker]?.['추세 차트 데이터']) ?? parseTrendChart(row?.['기준 추세 차트 데이터'])
  if (!chart) return null
  return {
    ticker,
    multiple,
    kind: row?.['기준 종류'] === 'stock' ? 'stock' : 'etf',
    chart,
  }
}

function trendBaseLabel(reference: LeveragedTrendReference) {
  return reference.kind === 'stock' ? `${reference.ticker} 기준` : `${reference.ticker} 1배`
}

function trendProductLabel(ticker: string, multiple: number) {
  const side = multiple < 0 ? '인버스 ' : ''
  return `${ticker} ${side}${Math.abs(multiple)}배`
}

function trendBaseReason(reference: LeveragedTrendReference) {
  const times = Math.abs(reference.multiple)
  const direction = reference.multiple < 0 ? '반대로 ' : ''
  const base = trendBaseLabel(reference)
  return `${times}배 차트는 하루 등락만 ${direction}${times}배로 키운 가격이라 이평·지지·저항이 달라집니다. 추세는 ${base} 차트로 봅니다.`
}

function trendChartSpot(reading: TrendReading) {
  if (reading.action.tone === 'buy') return 'buy'
  if (reading.label === '지지선 이탈') return 'sell'
  return null
}

function TrendChartPreview({
  stock,
  data,
  reference,
  onOpen,
}: {
  stock: Stock
  data: TrendChartData | null
  reference: LeveragedTrendReference | null
  onOpen: (chart: TrendChartData, reference: LeveragedTrendReference | null) => void
}) {
  const preview = reference?.chart ?? data
  if (!preview) return <span className="trend-chart-unavailable">데이터 갱신 중</span>
  const previewStock = reference ? { ...stock, ticker: reference.ticker, name: reference.ticker } : stock
  const reading = trendChartReading(previewStock, preview)
  const spot = trendChartSpot(reading)
  const spotLabel = spot === 'buy' ? '매수 자리' : spot === 'sell' ? '매도 자리' : ''
  const baseLabel = reference ? `미리보기는 ${trendBaseLabel(reference)}. ` : ''
  return (
    <button className={`trend-chart-preview${spot ? ` trend-chart-preview-${spot}` : ''}`} type="button" onClick={() => onOpen(data ?? preview, reference)} aria-label={`${stock.name} ${baseLabel}${spotLabel ? `${spotLabel} ` : ''}추세 차트 크게 보기`}>
      <TrendChartSvg chart={preview} stock={previewStock} compact />
      {reference && <span className="trend-chart-base-chip">{trendBaseLabel(reference)}</span>}
      <span className={`trend-chart-preview-phase ${reading.tone}`}>{reading.label}</span>
    </button>
  )
}

function TrendChartZoom({ children }: { children: ReactNode }) {
  const frameRef = useRef<HTMLDivElement>(null)
  const targetRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef({ scale: 1, x: 0, y: 0 })
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const gesture = useRef<null | {
    mode: 'pinch' | 'pan'
    startDist: number
    startScale: number
    startX: number
    startY: number
    anchorX: number
    anchorY: number
    pointerX: number
    pointerY: number
  }>(null)

  useEffect(() => {
    const frame = frameRef.current
    const target = targetRef.current
    if (!frame || !target) return

    const activePointers = pointers.current
    let bounds = frame.getBoundingClientRect()
    let width = frame.clientWidth
    let height = frame.clientHeight
    let animationFrame = 0
    const paint = () => {
      animationFrame = 0
      const next = viewRef.current
      target.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.scale})`
      frame.classList.toggle('is-zoomed', next.scale > 1)
    }
    const apply = (scale: number, x: number, y: number) => {
      const next = scale <= 1
        ? { scale: 1, x: 0, y: 0 }
        : {
            scale,
            x: Math.min(0, Math.max(width - width * scale, x)),
            y: Math.min(0, Math.max(height - height * scale, y)),
          }
      viewRef.current = next
      if (!animationFrame) animationFrame = requestAnimationFrame(paint)
    }
    const resizeObserver = new ResizeObserver(() => {
      bounds = frame.getBoundingClientRect()
      width = frame.clientWidth
      height = frame.clientHeight
      const current = viewRef.current
      apply(current.scale, current.x, current.y)
    })
    resizeObserver.observe(frame)
    const localPoint = (event: PointerEvent) => {
      return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
    }
    const beginPinch = () => {
      const points = [...activePointers.values()]
      if (points.length < 2) return
      const [a, b] = points
      const midX = (a.x + b.x) / 2
      const midY = (a.y + b.y) / 2
      const current = viewRef.current
      gesture.current = {
        mode: 'pinch',
        startDist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        startScale: current.scale,
        startX: current.x,
        startY: current.y,
        anchorX: (midX - current.x) / current.scale,
        anchorY: (midY - current.y) / current.scale,
        pointerX: midX,
        pointerY: midY,
      }
      frame.classList.add('is-zoomed')
    }
    const beginPan = (point: { x: number; y: number }) => {
      const current = viewRef.current
      gesture.current = {
        mode: 'pan',
        startDist: 0,
        startScale: current.scale,
        startX: current.x,
        startY: current.y,
        anchorX: 0,
        anchorY: 0,
        pointerX: point.x,
        pointerY: point.y,
      }
    }
    const onDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') return
      bounds = frame.getBoundingClientRect()
      activePointers.set(event.pointerId, localPoint(event))
      if (activePointers.size >= 2) {
        beginPinch()
        for (const id of activePointers.keys()) {
          try { frame.setPointerCapture(id) } catch { /* pointer already ended */ }
        }
      } else if (viewRef.current.scale > 1) {
        beginPan(localPoint(event))
        try { frame.setPointerCapture(event.pointerId) } catch { /* pointer already ended */ }
      }
    }
    const onMove = (event: PointerEvent) => {
      if (!activePointers.has(event.pointerId)) return
      activePointers.set(event.pointerId, localPoint(event))
      const active = gesture.current
      if (!active) return
      if (active.mode === 'pinch' && activePointers.size >= 2) {
        const points = [...activePointers.values()]
        const [a, b] = points
        const midX = (a.x + b.x) / 2
        const midY = (a.y + b.y) / 2
        const scale = Math.min(4, Math.max(1, active.startScale * Math.hypot(a.x - b.x, a.y - b.y) / active.startDist))
        apply(scale, midX - active.anchorX * scale, midY - active.anchorY * scale)
      } else if (active.mode === 'pan') {
        const point = activePointers.get(event.pointerId)!
        apply(active.startScale, active.startX + point.x - active.pointerX, active.startY + point.y - active.pointerY)
      }
    }
    const onUp = (event: PointerEvent) => {
      activePointers.delete(event.pointerId)
      gesture.current = null
      if (viewRef.current.scale <= 1) frame.classList.remove('is-zoomed')
      if (activePointers.size === 1 && viewRef.current.scale > 1) {
        const point = [...activePointers.values()][0]
        beginPan(point)
      }
    }
    const onTouchMove = (event: globalThis.TouchEvent) => {
      if (event.touches.length >= 2 || viewRef.current.scale > 1) event.preventDefault()
    }

    frame.addEventListener('pointerdown', onDown)
    frame.addEventListener('pointermove', onMove)
    frame.addEventListener('pointerup', onUp)
    frame.addEventListener('pointercancel', onUp)
    frame.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => {
      resizeObserver.disconnect()
      cancelAnimationFrame(animationFrame)
      activePointers.clear()
      gesture.current = null
      frame.removeEventListener('pointerdown', onDown)
      frame.removeEventListener('pointermove', onMove)
      frame.removeEventListener('pointerup', onUp)
      frame.removeEventListener('pointercancel', onUp)
      frame.removeEventListener('touchmove', onTouchMove)
    }
  }, [])

  return (
    <div ref={frameRef} className="trend-chart-zoom">
      <div ref={targetRef} className="trend-chart-zoom-target">{children}</div>
    </div>
  )
}

function TrendChartModal({
  stock,
  chart,
  reference,
  onClose,
}: {
  stock: Stock
  chart: TrendChartData
  reference: LeveragedTrendReference | null
  onClose: () => void
}) {
  const [showBase, setShowBase] = useState(Boolean(reference))
  const viewingBase = Boolean(reference) && showBase
  const activeChart = viewingBase && reference ? reference.chart : chart
  const activeStock = viewingBase && reference ? { ...stock, ticker: reference.ticker, name: reference.ticker } : stock
  const reading = trendChartReading(activeStock, activeChart)
  const currentPrice = formatTechnicalPrice(activeStock, activeChart.candles.at(-1)?.close ?? 0)
  useEffect(() => {
    const previousBodyOverflow = document.body.style.overflow
    const previousHtmlOverflow = document.documentElement.style.overflow
    const previousBodyOverscroll = document.body.style.overscrollBehavior
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    document.body.style.overscrollBehavior = 'none'
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.body.style.overflow = previousBodyOverflow
      document.documentElement.style.overflow = previousHtmlOverflow
      document.body.style.overscrollBehavior = previousBodyOverscroll
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [onClose])
  return createPortal(
    <div className="trend-chart-modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, onClose)}>
      <section className="trend-chart-modal" role="dialog" aria-modal="true" aria-label={`${stock.name} 추세 차트`} onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <div className="trend-chart-heading">
            <strong>{stock.name}</strong>
            <div className="trend-chart-tags">
              <span className={`trend-chart-preview-phase trend-chart-title-tag ${reading.tone}`}>{reading.label}</span>
              <span className={`trend-chart-title-tag trend-action-tag ${reading.action.tone}`}>{reading.action.label}</span>
            </div>
            <span className="trend-chart-subtitle">{activeStock.ticker} · 최근 120거래일 일봉 · 현재가 {currentPrice}</span>
          </div>
          <button type="button" onClick={onClose} aria-label="추세 차트 닫기">×</button>
        </header>
        {reference && (
          <div className="trend-chart-switch-row">
            <div className="trend-chart-switch" role="tablist" aria-label="추세 차트 기준">
              <button type="button" role="tab" aria-selected={viewingBase} className={viewingBase ? 'active' : ''} onClick={() => setShowBase(true)}>
                {trendBaseLabel(reference)}
              </button>
              <button type="button" role="tab" aria-selected={!viewingBase} className={viewingBase ? '' : 'active'} onClick={() => setShowBase(false)}>
                {trendProductLabel(stock.ticker, reference.multiple)}
              </button>
            </div>
            <p className="trend-chart-base-note">{trendBaseReason(reference)}</p>
          </div>
        )}
        <TrendChartZoom key={`${activeStock.ticker}-${viewingBase ? 'base' : 'own'}`}>
          <TrendChartSvg chart={activeChart} stock={activeStock} />
        </TrendChartZoom>
        <div className="trend-chart-legend">
          <span className="legend-line ma20">20일선</span><span className="legend-line ma50">50일선</span><span className="legend-line ma200">200일선</span><span className="legend-line resistance">저항선</span><span className="legend-line support">지지선</span>
        </div>
        <div className="trend-chart-note">
          <p className="trend-action-text"><span className={`trend-action-tag ${reading.action.tone}`}>{reading.action.label}</span>{reading.action.text}</p>
          {reading.situation.map((sentence, index) => <p key={index}>{sentence}</p>)}
        </div>
        <ol className="trend-criteria">
          {reading.watch.map((criterion, index) => <li key={index}>{criterion}</li>)}
        </ol>
        <div className="trend-chart-guide">
          <strong>차트 보는 법</strong>
          <ul className="trend-criteria">
            <li>곡선은 20일선·50일선·200일선입니다. 각각 그 기간 종가의 평균을 이은 선입니다.</li>
            <li>빨간 직선은 저항선, 하늘색 직선은 지지선입니다. 최근 120거래일에서 가장 높은 고점(지지선은 가장 낮은 저점)과 그 뒤 고점(저점)을 이어 오늘까지 늘린 선입니다.</li>
            <li>고점·저점은 앞뒤 5거래일보다 높거나 낮아야 인정합니다. 그래서 최근 5거래일은 아직 선을 바꾸지 않습니다.</li>
            <li>저항선이 내려오고 지지선이 올라오면 삼각수렴, 두 선이 같은 방향이면 채널입니다. 지금 가격에서 너무 먼 선은 그리지 않습니다.</li>
          </ul>
        </div>
      </section>
    </div>,
    document.body,
  )
}

function lineSlopePercent(line: TrendLine) {
  return (line.endPrice - line.startPrice) / Math.max(1, line.endIndex - line.startIndex) / line.endPrice * 100
}

function trendChartReading(stock: Stock, chart: TrendChartData): TrendReading {
  const money = (value: number) => formatTechnicalPrice(stock, value)
  const close = chart.candles.at(-1)?.close ?? 0
  const current = money(close)
  const resistance = chart.resistanceLine
  const support = chart.supportLine
  const ma20 = chart.ma20.at(-1) ?? null
  const ma50 = chart.ma50.at(-1) ?? null
  const ma200 = chart.ma200.at(-1) ?? null
  const gap = (level: number) => `${Math.abs((level / close - 1) * 100).toFixed(1)}%`
  const flat = 0.05
  let label = '추세선 없음'
  let tone = 'ready'
  let shape = ''
  if (resistance && close > resistance.endPrice) {
    label = '저항선 돌파'
    tone = 'breakout'
  } else if (support && close < support.endPrice) {
    label = '지지선 이탈'
    tone = 'warning'
  } else if (resistance && support) {
    const top = lineSlopePercent(resistance)
    const bottom = lineSlopePercent(support)
    if (Math.abs(top) < flat && Math.abs(bottom) < flat) [label, tone, shape] = ['박스권', 'ready', '두 선이 거의 수평인 박스권입니다.']
    else if (top <= flat && bottom >= -flat) [label, tone, shape] = ['삼각수렴', 'watch', '두 선이 좁혀지는 삼각수렴입니다.']
    else if (top > 0 && bottom > 0) [label, tone, shape] = ['상승 채널', 'sustained', '두 선이 함께 올라가는 상승 채널입니다.']
    else if (top < 0 && bottom < 0) [label, tone, shape] = ['하락 채널', 'declining', '두 선이 함께 내려가는 하락 채널입니다.']
    else [label, tone, shape] = ['변동 확대', 'ready', '두 선이 벌어지고 있습니다.']
  } else if (resistance) {
    label = '저항선 아래'
  } else if (support) {
    label = '지지선 위'
  }

  let position: string
  if (label === '저항선 돌파' && resistance) {
    position = `지금 종가 ${current}이 저항선 ${money(resistance.endPrice)} 위로 마감했습니다.${support ? ` 지지선은 ${money(support.endPrice)}입니다.` : ''}`
  } else if (label === '지지선 이탈' && support) {
    position = `지금 종가 ${current}이 지지선 ${money(support.endPrice)} 아래로 마감했습니다.${resistance ? ` 저항선은 ${money(resistance.endPrice)}입니다.` : ''}`
  } else if (resistance && support) {
    position = `지금 종가 ${current}은 저항선 ${money(resistance.endPrice)}(위로 ${gap(resistance.endPrice)})과 지지선 ${money(support.endPrice)}(아래로 ${gap(support.endPrice)}) 사이입니다. ${shape}`
  } else if (resistance) {
    position = `지금 종가 ${current}은 저항선 ${money(resistance.endPrice)}(위로 ${gap(resistance.endPrice)}) 아래입니다. 아래쪽에는 지금 가격 근처로 이어지는 지지선이 없습니다.`
  } else if (support) {
    position = `지금 종가 ${current}은 지지선 ${money(support.endPrice)}(아래로 ${gap(support.endPrice)}) 위입니다. 위쪽에는 지금 가격 근처로 이어지는 저항선이 없습니다.`
  } else {
    position = `지금 종가는 ${current}입니다. 최근 120거래일 안에 지금 가격 근처로 이어지는 저항선·지지선이 없습니다.`
  }

  let trend = '일선 데이터가 부족합니다.'
  if (ma20 != null && ma50 != null && ma200 != null) {
    if (close >= ma20 && ma20 >= ma50 && ma50 >= ma200) trend = '20일선·50일선·200일선 위, 정배열 상승 흐름입니다.'
    else if (ma50 >= ma200 && close >= ma200) trend = close < ma50 ? '200일선 위 상승 흐름 속 조정입니다.' : '200일선 위 상승 흐름입니다.'
    else if (close < ma200 && ma50 < ma200) trend = '200일선 아래 하락 흐름입니다.'
    else if (close < ma200) trend = '200일선 아래로 내려왔습니다.'
    else trend = '200일선 위로 회복을 시도하는 중입니다.'
  } else if (ma20 != null && ma50 != null) {
    trend = close >= ma20 && ma20 >= ma50 ? '20일선·50일선 위 상승 흐름입니다.' : close < ma20 && close < ma50 ? '20일선·50일선 아래 약세 흐름입니다.' : '20일선과 50일선 사이에서 방향을 찾는 중입니다.'
  }
  const side = (value: number | null, name: string) => value == null ? '' : `${name} ${money(value)} ${close >= value ? '위' : '아래'}`
  const averages = [side(ma20, '20일선'), side(ma50, '50일선'), side(ma200, '200일선')].filter(Boolean).join(' · ')

  const watch: string[] = []
  if (label === '저항선 돌파') watch.push('종가가 다시 저항선 아래로 내려오면 돌파 실패로 봅니다.')
  else if (label === '지지선 이탈') watch.push('종가가 지지선 위로 다시 올라오면 이탈이 취소된 것으로 봅니다.')
  else if (resistance || support) watch.push('종가가 저항선 위로 마감하면 위쪽 돌파, 지지선 아래로 마감하면 아래쪽 이탈로 봅니다. 선이 기울어 있으면 기준 가격도 날마다 바뀝니다.')
  watch.push('액션 가이드는 차트 모양만 보고 정한 것입니다. 기술 분석의 투자의견 칸이 관망이면 그쪽이 우선입니다.')

  const near = (level: number) => level < close && close / level - 1 <= 0.04
  const downtrend = label === '하락 채널' || (ma200 != null && close < ma200)
  const uptrend = ma50 != null && close >= ma50 && (ma200 == null || (ma50 >= ma200 && close >= ma200))
  const nearAverage = [{ value: ma20, name: '20일선' }, { value: ma50, name: '50일선' }]
    .filter((item): item is { value: number; name: string } => item.value != null && near(item.value))
    .sort((a, b) => b.value - a.value)[0]
  const floors = [{ value: ma20, name: '20일선' }, { value: ma50, name: '50일선' }, { value: support?.endPrice ?? null, name: '지지선' }]
    .filter((item): item is { value: number; name: string } => item.value != null && item.value < close)
    .sort((a, b) => b.value - a.value)
  let action: TrendReading['action']
  if (label === '지지선 이탈' && support) {
    action = { label: '매수 보류', tone: 'hold', text: `지금은 사지 않습니다. 종가가 지지선 ${money(support.endPrice)} 위로 다시 올라오면 그때 다시 봅니다.` }
  } else if (label === '저항선 돌파' && resistance) {
    action = close <= resistance.endPrice * 1.03
      ? { label: '돌파 근처 매수', tone: 'buy', text: `종가가 돌파한 저항선 ${money(resistance.endPrice)} 위에 있으면 들어갑니다. 다시 그 아래로 마감하면 들어가지 않습니다.` }
      : { label: '되돌림 매수 대기', tone: 'wait', text: `돌파 후 많이 올랐습니다. 저항선 ${money(resistance.endPrice)} 근처로 내려와 그 위에서 버티면 들어갑니다.` }
  } else if (downtrend) {
    action = { label: '매수 관망', tone: 'hold', text: resistance ? `지금은 사지 않습니다. 종가가 저항선 ${money(resistance.endPrice)} 위로 마감한 다음 다시 봅니다.` : '지금은 사지 않습니다. 종가가 200일선 위로 올라온 다음 다시 봅니다.' }
  } else if (support && near(support.endPrice)) {
    action = { label: '지지선 근처 매수', tone: 'buy', text: `종가가 지지선 ${money(support.endPrice)} 위에 있으면 나눠 들어갑니다. 그 아래로 마감하면 들어가지 않습니다.` }
  } else if (uptrend && nearAverage) {
    action = { label: `${nearAverage.name} 근처 매수`, tone: 'buy', text: `종가가 ${nearAverage.name} ${money(nearAverage.value)} 위에 있으면 들어갑니다. 그 아래로 마감하면 들어가지 않습니다.` }
  } else if (resistance && resistance.endPrice / close - 1 <= 0.04) {
    action = { label: '돌파 시 매수', tone: 'wait', text: `저항선 ${money(resistance.endPrice)} 바로 아래입니다. 종가가 그 위로 마감하면 들어갑니다.` }
  } else if (uptrend && floors.length) {
    action = { label: '눌림 매수 대기', tone: 'wait', text: `${floors.slice(0, 2).map((item) => `${item.name} ${money(item.value)}`).join('이나 ')}까지 내려오면 들어갑니다.` }
  } else {
    action = { label: '매수 관망', tone: 'hold', text: '지금은 사지 않습니다. 저항선 돌파나 지지선·이동평균선 근처까지 내려오는 자리를 기다립니다.' }
  }

  return { label, tone, situation: [position, `${trend} ${averages}.`], watch, action }
}

function TrendChartSvg({ chart, stock, compact = false }: { chart: TrendChartData; stock: Stock; compact?: boolean }) {
  const { candles } = chart
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const width = compact ? 176 : 760
  const height = compact ? 88 : 360
  const leftPad = compact ? 7 : 64
  const rightPad = compact ? 7 : 132
  const padY = compact ? 8 : 26
  const volumeBand = compact ? 0 : 64
  const priceBottom = height - padY - volumeBand
  const maxVolume = Math.max(0, ...candles.map((candle) => candle.volume ?? 0))
  const straightLines = [
    { line: chart.resistanceLine, className: 'resistance', name: '저항선' },
    { line: chart.supportLine, className: 'support', name: '지지선' },
  ].filter((item): item is { line: TrendLine; className: string; name: string } => item.line != null)
  const averages = [
    { values: chart.ma200, className: 'ma200', name: '200일선' },
    { values: chart.ma50, className: 'ma50', name: '50일선' },
    { values: chart.ma20, className: 'ma20', name: '20일선' },
  ]
  const prices = [
    ...candles.flatMap((candle) => [candle.low, candle.high]),
    ...straightLines.flatMap(({ line }) => [line.startPrice, line.endPrice]),
    ...averages.flatMap(({ values }) => values.filter((value): value is number => value != null)),
  ]
  const min = Math.min(...prices) * 0.985
  const max = Math.max(...prices) * 1.015
  const x = (i: number) => leftPad + i * ((width - leftPad - rightPad) / (candles.length - 1))
  const y = (value: number) => priceBottom - ((value - min) / (max - min)) * (priceBottom - padY)
  const path = (values: Array<number | null>) => values.reduce((d, value, index) => value == null ? d : `${d}${d ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`, '')
  const candleWidth = compact ? 1.2 : Math.max(2.5, Math.min(6, (width - leftPad - rightPad) / candles.length * .62))
  const labels = [
    ...averages.map(({ values, className, name }) => ({ value: values.at(-1) ?? null, className, name })),
    ...straightLines.map(({ line, className, name }) => ({ value: line.endPrice, className, name })),
  ].filter((item): item is { value: number; className: string; name: string } => item.value != null)
    .map((item) => ({ ...item, at: y(item.value) }))
    .sort((a, b) => a.at - b.at)
  for (let i = 1; i < labels.length; i += 1) labels[i].at = Math.max(labels[i].at, labels[i - 1].at + 15)
  const overflow = (labels.at(-1)?.at ?? 0) - priceBottom
  if (overflow > 0) labels.forEach((item) => { item.at -= overflow })
  const underflow = 40 - (labels[0]?.at ?? 40)
  if (underflow > 0) labels.forEach((item) => { item.at += underflow })
  const hovered = hoverIndex == null ? null : candles[hoverIndex]
  const hoveredVolume = hovered?.volume
  const onPlotMouseMove = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (window.matchMedia('(pointer: coarse)').matches) return
    const svg = event.currentTarget.querySelector('svg')
    const rect = svg?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const svgX = ((event.clientX - rect.left) / rect.width) * width
    if (svgX < leftPad || svgX > width - rightPad) {
      setHoverIndex(null)
      return
    }
    let nearest = 0
    let best = Infinity
    for (let index = 0; index < candles.length; index += 1) {
      const distance = Math.abs(x(index) - svgX)
      if (distance < best) {
        best = distance
        nearest = index
      }
    }
    setHoverIndex(nearest)
  }
  const chartSvg = <svg className={`trend-chart-svg ${compact ? 'compact' : ''}`} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
    {[0.15, 0.4, 0.65, 0.9].map((ratio) => {
      const value = min + (max - min) * ratio
      return <g key={ratio}><line className="trend-grid" x1={leftPad} x2={width - rightPad} y1={y(value)} y2={y(value)} />{!compact && <text className="chart-axis-label" x={8} y={y(value) + 4}>{formatChartPrice(stock, value)}</text>}</g>
    })}
    {candles.map((candle, i) => {
      const up = candle.close >= candle.open
      return <g key={i}><line className={up ? 'candle-up' : 'candle-down'} x1={x(i)} x2={x(i)} y1={y(candle.high)} y2={y(candle.low)} /><rect className={up ? 'candle-up' : 'candle-down'} x={x(i) - candleWidth / 2} y={y(Math.max(candle.open, candle.close))} width={candleWidth} height={Math.max(compact ? 1 : 2, Math.abs(y(candle.open) - y(candle.close)))} /></g>
    })}
    {volumeBand > 0 && maxVolume > 0 && <g>
      <text className="chart-axis-label" x={8} y={height - padY - volumeBand + 22}>거래량</text>
      {candles.map((candle, i) => {
        const barHeight = (candle.volume ?? 0) / maxVolume * (volumeBand - 12)
        return <rect key={i} className={`trend-volume-bar ${candle.close >= candle.open ? 'up' : 'down'}${hoverIndex === i ? ' is-hot' : ''}`} x={x(i) - candleWidth / 2} y={height - padY - barHeight} width={candleWidth} height={barHeight} />
      })}
    </g>}
    {averages.map(({ values, className }) => <path key={className} className={`trend-average-line ${className}`} d={path(values)} />)}
    {straightLines.map(({ line, className }) => <line key={className} className={`trend-straight-line ${className}`} x1={x(line.startIndex)} y1={y(line.startPrice)} x2={x(line.endIndex)} y2={y(line.endPrice)} />)}
    {!compact && hoverIndex != null && <line className="trend-hover-line" x1={x(hoverIndex)} x2={x(hoverIndex)} y1={padY} y2={height - padY} />}
    {!compact && <>
      {labels.map((item) => <text key={item.className} className={`chart-level-label ${item.className}`} x={width - 6} y={item.at + 4} textAnchor="end">{item.name} {formatChartPrice(stock, item.value)}</text>)}
      {[0, Math.floor((candles.length - 1) / 3), Math.floor((candles.length - 1) * 2 / 3), candles.length - 1].map((index) => <text className="chart-axis-label" key={index} x={x(index)} y={height - 7} textAnchor={index === 0 ? 'start' : index === candles.length - 1 ? 'end' : 'middle'}>{formatChartDate(candles[index]?.date)}</text>)}
    </>}
  </svg>
  if (compact) return chartSvg
  const tipLeft = hovered == null ? 0 : Math.min(82, Math.max(18, (x(hoverIndex ?? 0) / width) * 100))
  return (
    <div className="trend-chart-plot" onMouseMove={onPlotMouseMove} onMouseLeave={() => setHoverIndex(null)}>
      {chartSvg}
      {hovered && hoveredVolume != null && <div className="trend-volume-tip" style={{ left: `${tipLeft}%` }}>{formatChartDate(hovered.date)} · 거래량 {Math.round(hoveredVolume).toLocaleString('ko-KR')}</div>}
    </div>
  )
}

function formatChartPrice(stock: Stock, value: number) {
  if (stock.market === 'KR') return `₩${Math.round(value).toLocaleString('ko-KR')}`
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: value < 100 ? 2 : 0, maximumFractionDigits: 2 })}`
}

function formatChartDate(raw?: string) {
  if (!raw) return ''
  if (/^\d{8}$/.test(raw)) return `${Number(raw.slice(4, 6))}/${Number(raw.slice(6, 8))}`
  const date = new Date(Number(raw) * 1000)
  return Number.isNaN(date.getTime()) ? '' : `${date.getMonth() + 1}/${date.getDate()}`
}

function parseMarketEventDate(date: string) {
  const match = date.match(/^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})$/)
  if (!match) return null

  const [, year, month, day] = match
  return new Date(Number(year), Number(month) - 1, Number(day))
}

function marketEventStatus(entry: MarketEventEntry) {
  const eventDate = parseMarketEventDate(entry.date)
  if (!eventDate) return 'none'

  const today = new Date()
  const todayDate = new Date(today.getFullYear(), today.getMonth(), today.getDate())

  if (eventDate.getTime() === todayDate.getTime()) return 'today'
  if (eventDate.getTime() < todayDate.getTime()) return 'past'
  return 'future'
}

function marketEventDday(entry: MarketEventEntry) {
  const eventDate = parseMarketEventDate(entry.date)
  if (!eventDate) return '-'

  const today = new Date()
  const todayDate = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const msPerDay = 24 * 60 * 60 * 1000
  const daysFromEvent = Math.round((todayDate.getTime() - eventDate.getTime()) / msPerDay)
  return daysFromEvent > 0 ? `+${daysFromEvent}` : String(daysFromEvent)
}

function normalizeMarketEventDdays(groups: MarketEventGroup[]) {
  return groups.map((group) => ({
    ...group,
    entries: group.entries.map((entry) => ({
      ...entry,
      dday: marketEventDday(entry),
      status: undefined,
    })),
  }))
}

function marketEventDateClass(entry: MarketEventEntry, isGroupStart: boolean) {
  const status = marketEventStatus(entry)
  const classes = ['event-date-cell']

  if (isGroupStart) classes.push('event-group-start')
  if (status === 'past') classes.push('event-past-cell')
  if (status === 'future' || status === 'today') classes.push('event-future-cell')

  return classes.join(' ')
}

function marketEventDdayClass(entry: MarketEventEntry) {
  return marketEventStatus(entry) === 'today' ? 'number-cell event-today-dday-cell' : 'number-cell'
}

function marketEventTimeClass(entry: MarketEventEntry) {
  return marketEventStatus(entry) === 'today' ? 'event-today-time-cell' : ''
}

function formatCurrentDateLabel(date = new Date()) {
  const parts = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  }).formatToParts(date)
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? ''

  return `현재 날짜: ${part('year')}년 ${part('month')}월 ${part('day')}일 (${part('weekday')}) (한국시간 기준)`
}

function marketEventDateToInputValue(date: string) {
  const match = date.match(/^(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})$/)
  if (!match) return ''

  const [, year, month, day] = match
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
}

function formatMarketEventDateFromInput(value: string) {
  if (!value) return '-'
  const [year, month, day] = value.split('-')
  return `${year}. ${Number(month)}. ${Number(day)}`
}

function marketTrendRowKey(row: MarketTrendRow) {
  return `${row.date}||${row.summary}`
}

function MarketEventsPage({
  groups,
  yearLabel,
  months,
  isAdmin,
  isSaving,
  isDirty,
  onTooltipOpen,
  onTooltipClose,
  onYearLabelChange,
  onMonthChange,
  onEventChange,
  onSave,
}: {
  groups: MarketEventGroup[]
  yearLabel: string
  months: string[]
  isAdmin: boolean
  isSaving: boolean
  isDirty: boolean
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
  onYearLabelChange: (value: string) => void
  onMonthChange: (monthIndex: number, value: string) => void
  onEventChange: (groupIndex: number, entryIndex: number, field: keyof MarketEventEntry, value: string) => void
  onSave: () => void
}) {
  const [isMobileViewport, setIsMobileViewport] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches
  ))

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 760px)')
    const syncViewport = () => setIsMobileViewport(mediaQuery.matches)

    syncViewport()
    mediaQuery.addEventListener('change', syncViewport)
    return () => mediaQuery.removeEventListener('change', syncViewport)
  }, [])

  const sheetWheelRef = useEdgeScrollWheelRef()
  const canEdit = isAdmin && !isMobileViewport

  return (
    <section className="panel value-analysis-panel market-events-panel">
      <div className="section-heading value-analysis-heading">
        <div>
          <h2>시장 주요 이벤트</h2>
          <p>금리, 고용, 물가 등 시장 변동성을 키울 수 있는 주요 이벤트 일정을 확인합니다. 모든 날짜 및 시간은 한국 기준입니다.</p>
          <p className="page-warning">※ 이벤트 일정은 미국 정부 상황에 따라 유동적으로 달라져 간혹 맞지 않을 수 있습니다.</p>
        </div>
        <span className="section-heading-meta">{formatCurrentDateLabel()}</span>
      </div>
      {canEdit && isDirty && (
        <div className="admin-event-toolbar">
          {isDirty && (
            <button disabled={isSaving} type="button" onClick={onSave}>
              {isSaving ? '저장 중...' : '저장'}
            </button>
          )}
        </div>
      )}

      <SheetScrollSurface className="market-events-sheet" wheelRef={sheetWheelRef}>
        <table className="sheet-table market-events-table">
          <thead>
            <tr>
              <th className="event-period-head" rowSpan={2}>년</th>
              <th className="event-month-head" rowSpan={2}>월</th>
              {groups.map((group) => (
                <th className="event-group-header" colSpan={3} key={group.title}>
                  <MetricValue
                    tooltip={marketEventDisplayTooltip(group.tooltip)}
                    onTooltipClose={onTooltipClose}
                    onTooltipOpen={onTooltipOpen}
                  >
                    {marketEventDisplayLabel(group.title)}
                  </MetricValue>
                </th>
              ))}
            </tr>
            <tr>
              {groups.map((group, groupIndex) => (
                <Fragment key={group.title}>
                  <th className={groupIndex > 0 ? 'event-date-head event-group-start' : 'event-date-head'}>발표일</th>
                  <th>D-day</th>
                  <th>발표 시간</th>
                </Fragment>
              ))}
            </tr>
          </thead>
          <tbody>
            {months.map((month, index) => (
              <tr key={`market-event-month-${index}`}>
                {index === 0 && (
                  <td className="event-year-cell" rowSpan={months.length}>
                    {canEdit ? (
                      <input
                        aria-label="시장 이벤트 연도"
                        className="event-edit-input event-edit-input-label"
                        value={yearLabel}
                        onChange={(event) => onYearLabelChange(event.target.value)}
                      />
                    ) : yearLabel}
                  </td>
                )}
                <td className="event-month-cell">
                  {canEdit ? (
                    <input
                      aria-label={`${month} 표시`}
                      className="event-edit-input event-edit-input-label event-edit-input-short"
                      value={month}
                      onChange={(event) => onMonthChange(index, event.target.value)}
                    />
                  ) : month}
                </td>
                {groups.map((group, groupIndex) => {
                  const entry = group.entries[index] ?? { month, date: '-', dday: '-', time: '-' }
                  const isGroupStart = groupIndex > 0

                  return (
                    <Fragment key={`${group.title}-${index}`}>
                      <td className={marketEventDateClass(entry, isGroupStart)}>
                        {canEdit ? (
                          <input
                            aria-label={`${group.title} ${month} 발표일`}
                            className="event-edit-input"
                            type="date"
                            value={marketEventDateToInputValue(entry.date)}
                            onChange={(event) => onEventChange(groupIndex, index, 'date', formatMarketEventDateFromInput(event.target.value))}
                          />
                        ) : entry.date}
                      </td>
                      <td className={marketEventDdayClass(entry)}>
                        {marketEventDday(entry)}
                      </td>
                      <td className={marketEventTimeClass(entry)}>
                        {canEdit ? (
                          <input
                            aria-label={`${group.title} ${month} 발표 시간`}
                            className="event-edit-input"
                            value={entry.time}
                            onChange={(event) => onEventChange(groupIndex, index, 'time', event.target.value)}
                          />
                        ) : entry.time}
                      </td>
                    </Fragment>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </SheetScrollSurface>
    </section>
  )
}

function TruncatedTrendCell({
  text,
  className,
  cellKey,
  tooltipClassName,
  onTooltipOpen,
  onTooltipClose,
}: {
  text: string
  className: string
  cellKey: string
  tooltipClassName?: string
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  const cellRef = useRef<HTMLTableCellElement>(null)
  const textRef = useRef<HTMLSpanElement>(null)
  const [isTruncated, setIsTruncated] = useState(false)

  useLayoutEffect(() => {
    const textElement = textRef.current
    if (!textElement) return undefined

    let frameId = 0
    const updateTruncation = () => {
      window.cancelAnimationFrame(frameId)
      frameId = window.requestAnimationFrame(() => {
        setIsTruncated(
          textElement.scrollWidth > textElement.clientWidth + 1 ||
            textElement.scrollHeight > textElement.clientHeight + 1,
        )
      })
    }

    updateTruncation()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateTruncation)
    observer?.observe(textElement)
    if (textElement.parentElement) observer?.observe(textElement.parentElement)
    window.addEventListener('resize', updateTruncation)

    return () => {
      window.cancelAnimationFrame(frameId)
      observer?.disconnect()
      window.removeEventListener('resize', updateTruncation)
    }
  }, [text])

  const openTooltip = (element: HTMLElement, toggle = false) => {
    const textElement = textRef.current
    if (
      !textElement ||
      (textElement.scrollWidth <= textElement.clientWidth + 1 &&
        textElement.scrollHeight <= textElement.clientHeight + 1)
    ) {
      return
    }

    const rect = element.getBoundingClientRect()
    const edgePadding = window.innerWidth <= 760 ? 20 : 32
    const maxTooltipWidth = window.innerWidth - edgePadding * 2
    const tooltipWidth = tooltipClassName === 'stock-name-floating-tooltip'
      ? Math.min(textElement.scrollWidth + 26, Math.min(520, maxTooltipWidth))
      : Math.min(280, maxTooltipWidth)
    const tooltipHalfWidth = tooltipWidth / 2
    const minX = tooltipHalfWidth + edgePadding
    const maxX = window.innerWidth - tooltipHalfWidth - edgePadding
    const centeredX = rect.left + rect.width / 2

    onTooltipOpen({
      text,
      x: Math.min(Math.max(centeredX, minX), maxX),
      y: rect.top - 8,
      className: tooltipClassName,
      toggle,
      sourceKey: `truncated-cell:${cellKey}:${text.slice(0, 80)}`,
    })
  }

  const cellBody = (
    <span className="truncated-sheet-cell-text" ref={textRef}>
      {text}
    </span>
  )

  if (!isTruncated) {
    return (
      <td className={className} key={cellKey} ref={cellRef}>
        {cellBody}
      </td>
    )
  }

  return (
    <td
      aria-label={`${text} 전체 내용 보기`}
      className={`${className} is-truncated`}
      key={cellKey}
      ref={cellRef}
      role="button"
      tabIndex={0}
      title={text}
      onBlur={onTooltipClose}
      onClick={(event) => {
        event.stopPropagation()
        openTooltip(event.currentTarget, true)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        openTooltip(event.currentTarget, true)
      }}
      onMouseEnter={(event) => {
        if (canHoverTooltip()) openTooltip(event.currentTarget)
      }}
      onMouseLeave={onTooltipClose}
    >
      {cellBody}
    </td>
  )
}

function MarketTrendsPage({
  rows,
  updateLabel,
  isAdmin,
  selectedRowKeys,
  isSaving,
  onToggleRow,
  onDeleteSelected,
  onTooltipOpen,
  onTooltipClose,
}: {
  rows: MarketTrendRow[]
  updateLabel: string
  isAdmin: boolean
  selectedRowKeys: string[]
  isSaving: boolean
  onToggleRow: (rowKey: string) => void
  onDeleteSelected: () => void
  onTooltipOpen: (tooltip: TooltipState) => void
  onTooltipClose: () => void
}) {
  const [page, setPage] = useState(1)
  const sortedMarketTrendRows = [...rows].sort((a, b) => new Date(b.date.replaceAll('.', '-')).getTime() - new Date(a.date.replaceAll('.', '-')).getTime())
  const pageSize = 50
  const totalPages = Math.max(1, Math.ceil(sortedMarketTrendRows.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const pageStart = (safePage - 1) * pageSize
  const visibleMarketTrendRows = sortedMarketTrendRows.slice(pageStart, pageStart + pageSize)
  const blankRowCount = Math.max(MAX_WATCHLIST_ITEMS - visibleMarketTrendRows.length, 0)
  const selectedRowCount = selectedRowKeys.length
  const sheetWheelRef = useEdgeScrollWheelRef()

  return (
    <section className="panel value-analysis-panel market-trends-panel">
      <div className="section-heading value-analysis-heading">
        <div>
          <h2>시장 트렌드</h2>
          <p>주간 시장에서 자주 언급된 테마와 섹터를 순위별로 확인합니다.</p>
          <p className="page-update-note">매주 월요일 자정(한국시간)에 1회 업데이트됩니다.</p>
        </div>
        <span className="section-heading-meta">총 {rows.length}개 <b>|</b> {updateLabel}</span>
      </div>
      {isAdmin && selectedRowCount > 0 && (
        <div className="market-trends-table-actions">
          <button
            className="remove-selected-button"
            disabled={isSaving}
            type="button"
            onClick={onDeleteSelected}
          >
            {isSaving ? '삭제 중...' : `삭제${selectedRowCount > 0 ? ` (${selectedRowCount})` : ''}`}
          </button>
        </div>
      )}

      <SheetScrollSurface className="market-trends-sheet" wheelRef={sheetWheelRef}>
        <table className={`sheet-table market-trends-table ${isAdmin ? 'admin-market-trends-table' : ''}`}>
          <colgroup>
            {isAdmin && <col className="trend-select-col" />}
            <col className="trend-date-col" />
            {Array.from({ length: 10 }).map((_, index) => (
              <col className="trend-rank-col" key={`trend-rank-col-${index + 1}`} />
            ))}
            <col className="trend-summary-col" />
          </colgroup>
          <thead>
            <tr>
              {isAdmin && <th>선택</th>}
              <th className="trend-date-head">날짜</th>
              {Array.from({ length: 10 }).map((_, index) => (
                <th key={`trend-rank-${index + 1}`}>{index + 1}위</th>
              ))}
              <th>시장요약</th>
            </tr>
          </thead>
          <tbody>
            {visibleMarketTrendRows.map((row) => {
              const rowKey = marketTrendRowKey(row)
              const isSelected = selectedRowKeys.includes(rowKey)

              return (
                <tr className={isSelected ? 'selected-market-trend-row' : undefined} key={rowKey}>
                  {isAdmin && (
                    <td className="checkbox-cell">
                      <input
                        aria-label={`${row.date} 시장 트렌드 선택`}
                        checked={isSelected}
                        onChange={() => onToggleRow(rowKey)}
                        type="checkbox"
                      />
                    </td>
                  )}
                  <td className="number-cell trend-date-cell">{row.date}</td>
                  {Array.from({ length: 10 }).map((_, index) => (
                    <TruncatedTrendCell
                      className="trend-rank-cell"
                      cellKey={`${row.date}-${index + 1}`}
                      key={`${row.date}-${index + 1}`}
                      text={row.ranks[index] ?? '-'}
                      onTooltipClose={onTooltipClose}
                      onTooltipOpen={onTooltipOpen}
                    />
                  ))}
                  <TruncatedTrendCell
                    className="trend-summary-cell"
                    cellKey={`${row.date}-summary`}
                    text={row.summary}
                    onTooltipClose={onTooltipClose}
                    onTooltipOpen={onTooltipOpen}
                  />
                </tr>
              )
            })}
            {Array.from({ length: blankRowCount }).map((_, rowIndex) => (
              <tr className="blank-row" key={`market-trend-blank-${rowIndex}`}>
                {Array.from({ length: isAdmin ? 13 : 12 }).map((__, cellIndex) => (
                  <td key={`market-trend-blank-${rowIndex}-${cellIndex}`}>&nbsp;</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </SheetScrollSurface>
      {totalPages > 1 && (
        <div className="market-trends-pagination" aria-label="시장 트렌드 페이지">
          <button disabled={safePage === 1} type="button" onClick={() => setPage((current) => Math.max(1, current - 1))}>
            이전
          </button>
          {Array.from({ length: totalPages }).map((_, index) => {
            const pageNumber = index + 1

            return (
              <button
                className={safePage === pageNumber ? 'active' : ''}
                key={`market-trends-page-${pageNumber}`}
                type="button"
                onClick={() => setPage(pageNumber)}
              >
                {pageNumber}
              </button>
            )
          })}
          <button disabled={safePage === totalPages} type="button" onClick={() => setPage((current) => Math.min(totalPages, current + 1))}>
            다음
          </button>
        </div>
      )}
    </section>
  )
}

function formatKstDateTime(value?: string | null) {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const parts = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? ''

  return `${part('year')}.${part('month')}.${part('day')} ${part('hour')}:${part('minute')}`
}

function formatBoardPostDate(value: string) {
  return formatKstDateTime(value)
}

function formatUpdateLabel(meta?: RuntimeMeta) {
  return `최근 업데이트: ${formatKstDateTime(meta?.lastSuccessfulRun ?? meta?.updatedAt)} (한국시간)`
}

function boardCurrentUserId(userSession: UserSession | null) {
  return userSession?.email ?? 'local-guest'
}

function boardCurrentUserName(userSession: UserSession | null) {
  return userSession?.name ?? '나'
}

function maskBoardAuthorName(value: string) {
  if (!value) return '**'
  return `${value.slice(0, 2)}******`
}

function normalizeApiLogTrigger(triggerName: string): ApiLogTrigger | null {
  const normalized = triggerName.toLowerCase()
  if (normalized.includes('value') || normalized.includes('valuation') || normalized.includes('fair-price')) return 'value-analysis'
  if (normalized.includes('technical') || normalized.includes('opinion') || normalized.includes('strategy')) return 'technical-analysis'
  if (normalized.includes('trend') || normalized.includes('sector') || normalized.includes('mega')) return 'market-trends'
  return null
}

function isRefreshDataLog(triggerName: string) {
  return triggerName.toLowerCase().includes('refresh-data')
}

function normalizeApiLogTask(metadata?: Record<string, unknown>): ApiLogTrigger | null {
  const task = typeof metadata?.task === 'string' ? metadata.task : ''
  if (!task) return null
  return normalizeApiLogTrigger(task)
}

function apiLogMatchesTab(log: ApiLog, tab: ApiLogTrigger) {
  if (log.metadata?.source === 'refresh-data') return false
  return normalizeApiLogTrigger(log.triggerName) === tab || normalizeApiLogTask(log.metadata) === tab
}

function apiLogTriggerLabel(log: ApiLog) {
  const task = normalizeApiLogTask(log.metadata)
  if (task) return apiLogTabs.find((tab) => tab.key === task)?.label ?? log.triggerName
  if (isRefreshDataLog(log.triggerName)) return '전체 갱신'
  const { triggerName } = log
  const normalized = normalizeApiLogTrigger(triggerName)
  return apiLogTabs.find((tab) => tab.key === normalized)?.label ?? triggerName
}

function apiLogDuration(metadata?: Record<string, unknown>) {
  const value = metadata?.durationMs ?? metadata?.duration_ms ?? metadata?.duration ?? metadata?.elapsedMs
  if (typeof value === 'number') return `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}초`
  if (typeof value === 'string' && value.trim()) return value
  return '-'
}

function apiLogDetailRows(metadata?: Record<string, unknown>): ApiLogDetailRow[] {
  return Array.isArray(metadata?.rows) ? metadata.rows.filter((row): row is ApiLogDetailRow => row !== null && typeof row === 'object' && !Array.isArray(row)) : []
}

function apiLogDetailColumns(metadata?: Record<string, unknown>, rows: ApiLogDetailRow[] = apiLogDetailRows(metadata)): ApiLogDetailColumn[] {
  if (Array.isArray(metadata?.columns)) {
    const columns = metadata.columns
      .filter((column): column is ApiLogDetailColumn => column !== null && typeof column === 'object' && typeof column.key === 'string' && typeof column.label === 'string')
      .slice(0, 14)
    if (columns.length > 0) return columns
  }
  const firstRow = rows[0]
  if (!firstRow) return []
  return Object.keys(firstRow).slice(0, 10).map((key) => ({ key, label: key }))
}

function formatApiLogValue(value: unknown) {
  if (value === null || value === undefined || value === '') return '-'
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : '-'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function apiLogPlainText(metadata?: Record<string, unknown>) {
  if (typeof metadata?.copyText === 'string' && metadata.copyText.trim()) return metadata.copyText.trim()
  const rows = apiLogDetailRows(metadata)
  const rowTexts = rows
    .map((row) => {
      if (typeof row.logText === 'string' && row.logText.trim()) return row.logText.trim()
      if (typeof row.decision !== 'string' || !row.decision.trim()) return ''

      const title = [row.ticker, row.name, row.market, row.industry].map(formatApiLogValue).filter((value) => value !== '-').join(' | ')
      const lines = [
        `====== ${title || '기술분석 로그'} ======`,
        '[요약]',
        `  변경: ${formatApiLogValue(row.change)}`,
        `  투자의견: ${formatApiLogValue(row.opinion)}`,
        `  진입 전략: ${formatApiLogValue(row.strategy)}`,
        '[판단]',
        ...row.decision.split('\n').map((line) => `  ${line}`),
      ]

      const metrics = [
        ['현재가', row.currentPrice],
        ['RSI', row.rsi],
        ['종가%B', row.pctB],
        ['MA200', row.ma200],
        ['갱신', row.updatedAt],
      ].filter(([, value]) => formatApiLogValue(value) !== '-')

      if (metrics.length > 0) {
        lines.push('[핵심 지표]')
        metrics.forEach(([label, value]) => lines.push(`  ${label}: ${formatApiLogValue(value)}`))
      }

      return lines.join('\n')
    })
    .filter(Boolean)
  return rowTexts.length > 0 ? rowTexts.join('\n\n') : ''
}

function apiLogColumnClass(column: ApiLogDetailColumn) {
  const width = column.width ?? (
    column.key === 'decision' || column.key === 'summary' ? 'xl'
      : column.key === 'name' || column.key === 'strategy' || column.key === 'industry' || column.key === 'keywords' ? 'md'
        : column.key === 'ticker' || column.key === 'rank' || column.key === 'change' || column.key === 'rsi' || column.key === 'pctB' || column.key === 'ma200' ? 'xs'
          : 'sm'
  )
  return `admin-log-col-${width} admin-log-col-${column.key}`
}

function apiLogCopyText(log: ApiLog) {
  const plainText = apiLogPlainText(log.metadata)
  if (plainText) return plainText

  return JSON.stringify({
    createdAt: log.createdAt,
    triggerName: log.triggerName,
    status: log.status,
    message: log.message,
    actorEmail: log.actorEmail,
    metadata: log.metadata ?? {},
  }, null, 2)
}

function ApiLogMetadataDetail({
  log,
  copied,
  onCopy,
}: {
  log: ApiLog
  copied: boolean
  onCopy: () => void
}) {
  const metadata = log.metadata
  if (!metadata || Object.keys(metadata).length === 0) {
    return (
      <div className="admin-log-detail-empty">
        기록된 세부 정보가 없습니다.
        <button className="admin-log-copy-button" type="button" onClick={onCopy}>{copied ? '복사됨' : '로그 전체 복사'}</button>
      </div>
    )
  }

  const rows = apiLogDetailRows(metadata)
  const columns = apiLogDetailColumns(metadata, rows)
  const plainText = apiLogPlainText(metadata)
  const summary = typeof metadata.summary === 'string' ? metadata.summary : ''
  const actionUrl = typeof metadata.actionsUrl === 'string' ? metadata.actionsUrl : ''

  return (
    <div className="admin-log-detail-panel">
      <div className="admin-log-detail-meta">
        {summary && <span>{summary}</span>}
        {typeof metadata.total === 'number' && <span>총 {metadata.total}개</span>}
        {actionUrl && <a href={actionUrl} rel="noreferrer" target="_blank">GitHub Actions 보기</a>}
        <button className="admin-log-copy-button" type="button" onClick={onCopy}>{copied ? '복사됨' : '로그 전체 복사'}</button>
      </div>

      {plainText ? (
        <pre className="admin-log-pretty-text">{plainText}</pre>
      ) : rows.length > 0 && columns.length > 0 ? (
        <div className="admin-log-detail-table-wrap">
          <table className="admin-log-detail-table">
            <thead>
              <tr>
                {columns.map((column) => <th className={apiLogColumnClass(column)} key={column.key}>{column.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`api-log-detail-${rowIndex}`}>
                  {columns.map((column) => <td className={apiLogColumnClass(column)} key={column.key}>{formatApiLogValue(row[column.key])}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre>{JSON.stringify(metadata, null, 2)}</pre>
      )}
    </div>
  )
}

function AdminLogsPage({
  logs,
  isLoading,
  onRefresh,
}: {
  logs: ApiLog[]
  isLoading: boolean
  onRefresh: () => void
}) {
  const [activeLogTab, setActiveLogTab] = useState<ApiLogTrigger>('value-analysis')
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null)
  const [adminLogPage, setAdminLogPage] = useState(1)
  const [copiedLogId, setCopiedLogId] = useState<string | null>(null)
  const sheetWheelRef = useEdgeScrollWheelRef()
  const activeTab = apiLogTabs.find((tab) => tab.key === activeLogTab) ?? apiLogTabs[0]
  const filteredLogs = logs.filter((log) => apiLogMatchesTab(log, activeLogTab))
  const totalLogPages = Math.max(1, Math.ceil(filteredLogs.length / ADMIN_LOGS_PAGE_SIZE))
  const currentLogPage = Math.min(adminLogPage, totalLogPages)
  const pagedLogs = filteredLogs.slice((currentLogPage - 1) * ADMIN_LOGS_PAGE_SIZE, currentLogPage * ADMIN_LOGS_PAGE_SIZE)

  const copyLog = async (log: ApiLog) => {
    await navigator.clipboard.writeText(apiLogCopyText(log))
    setCopiedLogId(log.id)
    window.setTimeout(() => setCopiedLogId((current) => current === log.id ? null : current), 1600)
  }

  return (
    <section className="panel board-panel admin-logs-panel">
      <div className="section-heading value-analysis-heading">
        <div>
          <h2>운영 로그</h2>
          <p>자동 업데이트 작업을 구분해서 보고, 실패한 실행은 행을 눌러 세부 로그를 확인합니다.</p>
        </div>
        <button className="refresh-data-button" disabled={isLoading} type="button" onClick={onRefresh}>
          {isLoading ? '불러오는 중' : '새로고침'}
        </button>
      </div>

      <div className="admin-log-tabs" aria-label="운영 로그 종류">
        {apiLogTabs.map((tab) => {
          const tabLogs = logs.filter((log) => apiLogMatchesTab(log, tab.key))
          const hasFailure = tabLogs.some((log) => log.status === 'failure')
          return (
            <button
              className={`${activeLogTab === tab.key ? 'active' : ''} ${hasFailure ? 'has-failure' : ''}`}
              key={tab.key}
              type="button"
              onClick={() => {
                setActiveLogTab(tab.key)
                setExpandedLogId(null)
                setCopiedLogId(null)
                setAdminLogPage(1)
              }}
            >
              <span>{tab.label}</span>
              <small>{tabLogs.length}회</small>
            </button>
          )
        })}
      </div>

      <div className="admin-log-context">
        <strong>{activeTab.label}</strong>
        <span>{activeTab.description}</span>
      </div>

      <SheetScrollSurface className={`admin-logs-sheet ${filteredLogs.length === 0 ? 'admin-logs-sheet-empty' : ''}`} wheelRef={sheetWheelRef}>
        {filteredLogs.length === 0 ? (
          <div className="board-empty-state admin-log-empty-state">
            <strong>아직 이 작업의 실행 로그가 없습니다.</strong>
            <span>자동 업데이트 스크립트에서 <code>{activeLogTab}</code> 이름으로 기록되면 시간순으로 쌓입니다.</span>
          </div>
        ) : (
          <table className="sheet-table admin-logs-table">
            <thead>
              <tr>
                <th>시작 시간</th>
                <th>작업</th>
                <th>기간</th>
                <th>상태</th>
                <th>요약</th>
              </tr>
            </thead>
            <tbody>
              {pagedLogs.map((log) => {
                const isExpanded = expandedLogId === log.id
                return (
                  <Fragment key={log.id}>
                    <tr className="admin-log-row" onClick={() => setExpandedLogId(isExpanded ? null : log.id)}>
                      <td>{formatBoardPostDate(log.createdAt)}</td>
                      <td>{apiLogTriggerLabel(log)}</td>
                      <td>{apiLogDuration(log.metadata)}</td>
                      <td><span className={`status-badge ${log.status === 'success' ? 'positive' : 'negative'}`}>{log.status === 'success' ? '완료' : '실패'}</span></td>
                      <td className="admin-log-message-cell">
                        <button type="button" onClick={(event) => { event.stopPropagation(); setExpandedLogId(isExpanded ? null : log.id) }}>
                          {log.message || '세부 로그 보기'}
                        </button>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="admin-log-detail-row">
                        <td colSpan={5}>
                          <ApiLogMetadataDetail
                            copied={copiedLogId === log.id}
                            log={log}
                            onCopy={() => void copyLog(log)}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </SheetScrollSurface>
      {filteredLogs.length > ADMIN_LOGS_PAGE_SIZE && (
        <div className="admin-log-pagination">
          <span>{filteredLogs.length}개 중 {(currentLogPage - 1) * ADMIN_LOGS_PAGE_SIZE + 1}-{Math.min(currentLogPage * ADMIN_LOGS_PAGE_SIZE, filteredLogs.length)}개 표시</span>
          <div>
            <button disabled={currentLogPage <= 1} type="button" onClick={() => setAdminLogPage((page) => Math.max(1, page - 1))}>이전</button>
            <strong>{currentLogPage} / {totalLogPages}</strong>
            <button disabled={currentLogPage >= totalLogPages} type="button" onClick={() => setAdminLogPage((page) => Math.min(totalLogPages, page + 1))}>다음</button>
          </div>
        </div>
      )}
    </section>
  )
}

function BoardPage({
  posts,
  category,
  content,
  commentDrafts,
  filter,
  currentUserId,
  page,
  showMineOnly,
  sortDirection,
  onCategoryChange,
  onCommentChange,
  onContentChange,
  onDeletePost,
  onFilterChange,
  onHideSelectedPosts,
  onPageChange,
  onRemoveSelectedPosts,
  onSelectedPostIdsChange,
  onShowMineOnlyChange,
  onSortDirectionChange,
  onSubmit,
  onSubmitComment,
  selectedPostIds,
}: {
  posts: BoardPost[]
  category: BoardCategory
  content: string
  commentDrafts: Record<string, string>
  filter: BoardFilter
  currentUserId: string
  page: number
  showMineOnly: boolean
  sortDirection: BoardSortDirection
  selectedPostIds: string[]
  onCategoryChange: (category: BoardCategory) => void
  onCommentChange: (postId: string, content: string) => void
  onContentChange: (content: string) => void
  onDeletePost: (postId: string) => void
  onFilterChange: (filter: BoardFilter) => void
  onHideSelectedPosts: () => void
  onPageChange: (page: number) => void
  onRemoveSelectedPosts: () => void
  onSelectedPostIdsChange: (postIds: string[]) => void
  onShowMineOnlyChange: (showMineOnly: boolean) => void
  onSortDirectionChange: (direction: BoardSortDirection) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  onSubmitComment: (event: FormEvent<HTMLFormElement>, post: BoardPost) => void
}) {
  const postsPerPage = 10
  const filteredPosts = posts
    .filter((post) => !post.hidden)
    .filter((post) => filter === '전체' || post.category === filter)
    .filter((post) => !showMineOnly || post.authorId === currentUserId)
    .sort((a, b) => {
      const diff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      return sortDirection === 'asc' ? diff : -diff
    })
  const totalPages = Math.max(1, Math.ceil(filteredPosts.length / postsPerPage))
  const safePage = Math.min(page, totalPages)
  const pageStart = (safePage - 1) * postsPerPage
  const paginatedPosts = filteredPosts.slice(pageStart, pageStart + postsPerPage)
  const selectedPostCount = selectedPostIds.length

  const toggleSelectedPost = (postId: string) => {
    onSelectedPostIdsChange(
      selectedPostIds.includes(postId)
        ? selectedPostIds.filter((selectedPostId) => selectedPostId !== postId)
        : [...selectedPostIds, postId],
    )
  }

  return (
    <section className="panel board-panel">
      <div className="section-heading value-analysis-heading">
        <div>
          <h2>게시판</h2>
          <p>서비스에 대한 칭찬, 버그, 건의, 기타 의견을 간편하게 남길 수 있습니다.</p>
        </div>
        <span>총 {filteredPosts.length}개</span>
      </div>

      <div className="board-layout">
        <section className="board-feed" aria-label="올라온 게시글 목록">
          <div className="board-feed-header">
            <div>
              <h3>올라온 게시글 목록</h3>
              <span>총 {filteredPosts.length}개</span>
            </div>
            <div className="board-feed-actions">
              <button
                className="sort-button board-sort-button"
                type="button"
                onClick={() => {
                  onSortDirectionChange(sortDirection === 'desc' ? 'asc' : 'desc')
                  onPageChange(1)
                }}
              >
                날짜 정렬
                <span aria-hidden="true">{sortDirection === 'desc' ? '↓' : '↑'}</span>
              </button>
            </div>
          </div>

          <div className="board-filter-group" aria-label="게시글 카테고리 필터">
            {boardFilters.map((option) => (
              <button
                className={filter === option ? 'active' : ''}
                key={option}
                type="button"
                onClick={() => {
                  onFilterChange(option)
                  onSelectedPostIdsChange([])
                  onPageChange(1)
                }}
              >
                {option}
              </button>
            ))}
            <button
              className={`board-filter-mine ${showMineOnly ? 'active' : ''}`}
              type="button"
              onClick={() => {
                onShowMineOnlyChange(!showMineOnly)
                onSelectedPostIdsChange([])
                onPageChange(1)
              }}
            >
              내 글만 보기
            </button>
            {selectedPostCount > 0 && (
              <div className="board-admin-actions">
                <span>{selectedPostCount}개 선택</span>
                <button type="button" onClick={onHideSelectedPosts}>숨김</button>
                <button className="danger" type="button" onClick={onRemoveSelectedPosts}>제거</button>
              </div>
            )}
          </div>

          <div className="board-post-list">
            {paginatedPosts.length > 0 ? paginatedPosts.map((post) => (
              <article className={`board-post-card ${post.authorId === currentUserId ? 'my-board-post' : ''} ${selectedPostIds.includes(post.id) ? 'selected-board-post' : ''}`} key={post.id}>
                <div className="board-post-meta">
                  <div className="board-post-meta-left">
                    <label className="board-post-select">
                      <input
                        aria-label={`${post.category} 게시글 선택`}
                        checked={selectedPostIds.includes(post.id)}
                        type="checkbox"
                        onChange={() => toggleSelectedPost(post.id)}
                      />
                    </label>
                    <span className={`board-category-pill category-${post.category}`}>{post.category}</span>
                    {post.authorId === currentUserId && <span className="my-post-badge">내 글</span>}
                    <span>{maskBoardAuthorName(post.authorName)}</span>
                    <span className="board-comment-count">댓글 {post.comments.length}</span>
                  </div>
                  <div className="board-post-meta-right">
                    <time dateTime={post.createdAt}>{formatBoardPostDate(post.createdAt)}</time>
                    {post.authorId === currentUserId && (
                      <button type="button" onClick={() => onDeletePost(post.id)}>삭제</button>
                    )}
                  </div>
                </div>
                <p>{post.content}</p>
                <div className="board-comment-panel">
                  {post.comments.length > 0 ? (
                    <div className="board-comment-list">
                      {post.comments.map((comment) => (
                        <div className={`board-comment ${comment.authorId === currentUserId ? 'my-board-comment' : ''}`} key={comment.id}>
                          <div className="board-comment-meta">
                            <strong>{maskBoardAuthorName(comment.authorName)}</strong>
                            <time dateTime={comment.createdAt}>{formatBoardPostDate(comment.createdAt)}</time>
                          </div>
                          <span>{comment.content}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="board-comment-empty">첫 댓글을 남겨 대화를 이어가 보세요.</div>
                  )}
                  <form className="board-comment-form" onSubmit={(event) => onSubmitComment(event, post)}>
                    <textarea
                      maxLength={MAX_BOARD_COMMENT_LENGTH}
                      placeholder={post.comments.length >= MAX_BOARD_COMMENTS_PER_POST ? '댓글 한도에 도달했습니다.' : '댓글을 입력하세요.'}
                      rows={2}
                      value={commentDrafts[post.id] ?? ''}
                      onChange={(event) => onCommentChange(post.id, event.target.value)}
                    />
                    <div className="board-comment-form-actions">
                      <span>{(commentDrafts[post.id] ?? '').length}/{MAX_BOARD_COMMENT_LENGTH}</span>
                      <button
                        disabled={(commentDrafts[post.id] ?? '').trim().length === 0 || post.comments.length >= MAX_BOARD_COMMENTS_PER_POST}
                        type="submit"
                      >
                        댓글
                      </button>
                    </div>
                  </form>
                </div>
              </article>
            )) : (
              <div className="board-empty-state">
                <strong>게시글이 없습니다.</strong>
                <span>선택한 카테고리의 첫 의견을 남겨 주세요.</span>
              </div>
            )}
          </div>

          {filteredPosts.length > postsPerPage && (
            <nav className="board-pagination" aria-label="게시판 페이지네이션">
              <button disabled={safePage === 1} type="button" onClick={() => onPageChange(safePage - 1)}>이전</button>
              {Array.from({ length: totalPages }).map((_, index) => {
                const pageNumber = index + 1

                return (
                  <button
                    className={safePage === pageNumber ? 'active' : ''}
                    key={pageNumber}
                    type="button"
                    onClick={() => onPageChange(pageNumber)}
                  >
                    {pageNumber}
                  </button>
                )
              })}
              <button disabled={safePage === totalPages} type="button" onClick={() => onPageChange(safePage + 1)}>다음</button>
            </nav>
          )}
        </section>

        <aside className="board-aside" aria-label="게시글 작성">
          <form className="board-composer" onSubmit={onSubmit}>
            <div className="board-composer-header">
              <h3>게시글 올리기</h3>
            </div>

            <div className="board-category-selector" aria-label="게시글 카테고리 선택">
              {boardCategories.map((option) => (
                <button
                  className={category === option ? `active category-${option}` : ''}
                  key={option}
                  type="button"
                  onClick={() => onCategoryChange(option)}
                >
                  {option}
                </button>
              ))}
            </div>

            <div className="board-chat-input">
              <textarea
                value={content}
                onChange={(event) => onContentChange(event.target.value)}
                placeholder="채팅하듯이 의견을 남겨 주세요."
                rows={6}
              />
              <button disabled={content.trim().length === 0} type="submit">올리기</button>
            </div>
          </form>
        </aside>
      </div>
    </section>
  )
}

function LoadingTable({ rows = 12, columns = 5, className = '' }: { rows?: number; columns?: number; className?: string }) {
  return (
    <div className={`sheet-wrap loading-table ${className}`} aria-hidden="true">
      {Array.from({ length: rows + 1 }, (_, row) => (
        <div className={`loading-table-row ${row === 0 ? 'loading-table-heading' : ''}`} key={row}>
          {Array.from({ length: columns }, (_, column) => <span className="skeleton-block" key={column} />)}
        </div>
      ))}
    </div>
  )
}

function AppDataSkeleton({ page, isLongTermInvestor }: { page: ActivePage; isLongTermInvestor: boolean }) {
  if (page !== 'home') {
    return (
      <section className="panel page-skeleton" aria-busy="true" aria-label="데이터 로딩">
        <div className="loading-heading" aria-hidden="true"><span className="skeleton-block loading-title" /><span className="skeleton-block loading-action" /></div>
        <div className="loading-metadata" aria-hidden="true"><span className="skeleton-block" /><span className="skeleton-block" /></div>
        <LoadingTable rows={20} />
      </section>
    )
  }

  return (
    <section className={`dashboard-grid home-skeleton ${isLongTermInvestor ? 'long-term-home-grid' : 'swing-home-grid'}`} aria-busy="true" aria-label="데이터 로딩">
      <section className="panel trading-log-panel">
        <div className="log-header" aria-hidden="true">
          <div className="log-title-row">
            <span className="skeleton-block loading-title" />
            <div className="strategy-filter loading-filters">{Array.from({ length: 8 }, (_, index) => <span className="skeleton-block" key={index} />)}</div>
          </div>
          <div className="log-sub-row">
            <div className="log-meta"><span className="skeleton-block loading-days" /><span className="skeleton-block loading-win-rate" /></div>
            <div className="log-criteria-sort-row"><span className="skeleton-block loading-criteria-text" /><span className="skeleton-block loading-sort" /></div>
          </div>
        </div>
        <div className="asset-summary-box" aria-hidden="true">
          {Array.from({ length: 5 }, (_, index) => (
            <div className={`asset-summary-item loading-summary ${index === 4 ? 'strong' : ''}`} key={index}>
              <span className="skeleton-block" /><span className="skeleton-block" /><span className="skeleton-block" />
            </div>
          ))}
        </div>
        <LoadingTable className="trading-log-scroll" rows={isLongTermInvestor ? 23 : 22} columns={isLongTermInvestor ? 13 : 15} />
      </section>
      <div className="right-column">
        <section className="panel watchlist-panel">
          <div className="section-heading" aria-hidden="true"><span className="skeleton-block loading-title" /><span className="skeleton-block loading-action" /></div>
          <LoadingTable className="watchlist-sheet" rows={10} columns={10} />
        </section>
        <section className="panel">
          <div className="section-heading holding-heading" aria-hidden="true">
            <div className="holding-heading-main"><span className="skeleton-block loading-title" /><span className="skeleton-block loading-holding-note" /></div>
            <span className="skeleton-block loading-action" />
          </div>
          <LoadingTable className="holding-sheet" rows={12} columns={isLongTermInvestor ? 9 : 10} />
        </section>
      </div>
    </section>
  )
}

function App() {
  const [mobileViewScale, setMobileViewScale] = useState(() => {
    try {
      const savedScale = Number(localStorage.getItem('mobile-table-view-scale'))
      return savedScale >= 70 && savedScale <= 130 && savedScale % 10 === 0 ? savedScale : 100
    } catch {
      return 100
    }
  })
  const [isMobileZoomOpen, setIsMobileZoomOpen] = useState(false)
  useEffect(() => {
    try {
      localStorage.setItem('mobile-table-view-scale', String(mobileViewScale))
    } catch {
      // Storage can be unavailable in private browsing.
    }
    window.dispatchEvent(new Event('mobile-table-zoom-change'))
  }, [mobileViewScale])
  const initialLocalTestSession = useMemo(() => readStoredLocalTestSession(), [])
  const initialUserSettings = useMemo(() => (
    initialLocalTestSession
      ? readStoredUserSettings(initialLocalTestSession)
      : isSupabaseConfigured
        ? readCachedRemoteUserSettings() ?? readStoredUserSettings(null)
        : readStoredUserSettings(null)
  ), [initialLocalTestSession])
  const [query, setQuery] = useState('')
  useEffect(() => {
    const modalSelector = '.modal-backdrop, .trend-chart-modal-backdrop'
    let lockedScrollY: number | null = null
    let lastTouchY = 0

    const lockBackgroundScroll = () => {
      if (lockedScrollY !== null) return
      lockedScrollY = window.scrollY
      document.documentElement.classList.add('modal-scroll-lock')
      document.documentElement.style.overflow = 'hidden'
      document.documentElement.style.overscrollBehavior = 'none'
      document.body.style.position = 'fixed'
      document.body.style.top = `-${lockedScrollY}px`
      document.body.style.left = '0'
      document.body.style.right = '0'
      document.body.style.width = '100%'
      document.body.style.overflow = 'hidden'
      document.body.style.overscrollBehavior = 'none'
      document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true })
      document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false })
      document.addEventListener('wheel', onWheel, { capture: true, passive: false })
      window.addEventListener('scroll', keepBackgroundStill)
      window.visualViewport?.addEventListener('scroll', keepBackgroundStill)
    }

    const unlockBackgroundScroll = () => {
      if (lockedScrollY === null) return
      const scrollY = lockedScrollY
      lockedScrollY = null
      document.removeEventListener('touchstart', onTouchStart, true)
      document.removeEventListener('touchmove', onTouchMove, true)
      document.removeEventListener('wheel', onWheel, true)
      window.removeEventListener('scroll', keepBackgroundStill)
      window.visualViewport?.removeEventListener('scroll', keepBackgroundStill)
      document.documentElement.classList.remove('modal-scroll-lock')
      document.documentElement.style.overflow = ''
      document.documentElement.style.overscrollBehavior = ''
      document.body.style.position = ''
      document.body.style.top = ''
      document.body.style.left = ''
      document.body.style.right = ''
      document.body.style.width = ''
      document.body.style.overflow = ''
      document.body.style.overscrollBehavior = ''
      window.scrollTo(0, scrollY)
    }

    const syncModalScrollLock = () => {
      if (document.querySelector(modalSelector)) lockBackgroundScroll()
      else unlockBackgroundScroll()
    }

    const canScrollInsideModal = (target: EventTarget | null, deltaY: number) => {
      if (!(target instanceof Element) || deltaY === 0) return false
      const root = target.closest(modalSelector)
      if (!root) return false
      let node: Element | null = target
      while (node && node !== root.parentElement) {
        const style = window.getComputedStyle(node)
        const overflowY = style.overflowY
        const scrolls = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay'
        if (scrolls && node.scrollHeight > node.clientHeight + 1) {
          const atTop = node.scrollTop <= 0
          const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1
          if (deltaY < 0 && !atTop) return true
          if (deltaY > 0 && !atBottom) return true
          return false
        }
        if (node === root) break
        node = node.parentElement
      }
      return false
    }

    const onTouchStart = (event: globalThis.TouchEvent) => {
      lastTouchY = event.touches[0]?.clientY ?? lastTouchY
    }

    const onTouchMove = (event: globalThis.TouchEvent) => {
      if (lockedScrollY === null) return
      const nextY = event.touches[0]?.clientY ?? lastTouchY
      const deltaY = lastTouchY - nextY
      lastTouchY = nextY
      if (!canScrollInsideModal(event.target, deltaY)) event.preventDefault()
    }

    const onWheel = (event: WheelEvent) => {
      if (lockedScrollY === null) return
      if (!canScrollInsideModal(event.target, event.deltaY)) event.preventDefault()
    }

    const keepBackgroundStill = () => {
      if (lockedScrollY !== null && window.scrollY !== 0) window.scrollTo(0, 0)
    }

    const observer = new MutationObserver(syncModalScrollLock)
    observer.observe(document.body, { childList: true, subtree: true })
    syncModalScrollLock()
    return () => {
      observer.disconnect()
      unlockBackgroundScroll()
    }
  }, [])
  const [watchlist, setWatchlist] = useState<string[]>(() => (
    initialLocalTestSession ? resolveLocalTestWatchlist(initialLocalTestSession) : readStoredWatchlist()
  ))
  // 가치투자/스윙투자 관심종목을 유형별로 보관한다. 활성 유형의 리스트는 watchlist와 동기화되며,
  // 비활성 유형 리스트는 '상대 유형 불러오기'의 원본으로 쓰인다. (로컬 우선 프리뷰)
  const [personalWatchlistByType, setPersonalWatchlistByType] = useState<Record<InvestmentType, string[]>>(() => {
    const stored = readPersonalWatchlistByType(initialLocalTestSession)
    return {
      long_term: stored?.long_term ?? [],
      swing: stored?.swing ?? [],
    }
  })
  const [operatorWatchlist, setOperatorWatchlist] = useState<string[]>(() => isSupabaseConfigured ? readCachedRemoteOperatorWatchlist() : readStoredOperatorWatchlist())
  // 운영자 관심종목의 유형별 보관소. 활성 유형은 operatorWatchlist와 동기화되고, 비활성 유형은 불러오기 원본이 된다.
  const [operatorWatchlistByType, setOperatorWatchlistByType] = useState<Record<InvestmentType, string[]>>(() => {
    const stored = readOperatorWatchlistByType()
    return {
      long_term: stored?.long_term ?? [],
      swing: stored?.swing ?? [],
    }
  })
  // DB에서 유형별 운영자 관심종목을 한 번 복원한 뒤에만 어드민 변경분을 다시 저장하도록 게이트한다.
  const operatorWatchlistByTypeLoadedRef = useRef(false)
  // 개인 유형별 관심종목도 DB 복원 이후에만 다시 저장해 초기 로드 시 빈 값으로 덮어쓰지 않게 한다.
  const personalWatchlistByTypeLoadedRef = useRef(false)
  const [personalTradeLogs, setPersonalTradeLogs] = useState<TradeLog[]>(() => (
    initialLocalTestSession ? resolveLocalTestPersonalTrades(initialLocalTestSession) : readStoredPersonalTradeLogs()
  ))
  const [systemTradeLogs, setSystemTradeLogs] = useState<TradeLog[]>(operatorTrades)
  const [isAddingStock, setIsAddingStock] = useState(false)
  const [viewMode, setViewMode] = useState<'personal' | 'operator'>(() => readStoredViewMode())
  const [showViewModeHint, setShowViewModeHint] = useState(() => localStorage.getItem(VIEW_MODE_HINT_STORAGE_KEY) !== 'true')
  const [selectedStrategy, setSelectedStrategy] = useState('전체')
  const [sortDirection, setSortDirection] = useState<'desc' | 'asc'>('desc')
  const [activeTooltip, setActiveTooltip] = useState<TooltipState | null>(null)

  const openFloatingTooltip = useCallback((tooltip: TooltipState) => {
    setActiveTooltip((current) => {
      if (tooltip.toggle && current && isSameTooltipSource(current, tooltip)) return null
      return tooltip
    })
  }, [])
  const [selectedTickers, setSelectedTickers] = useState<string[]>([])
  const [selectedHoldingTradeKeys, setSelectedHoldingTradeKeys] = useState<string[]>([])
  const [isResetConfirmOpen, setIsResetConfirmOpen] = useState(false)
  const [isHoldingDeleteConfirmOpen, setIsHoldingDeleteConfirmOpen] = useState(false)
  const [isHoldingLiquidationOpen, setIsHoldingLiquidationOpen] = useState(false)
  const [holdingLiquidationDrafts, setHoldingLiquidationDrafts] = useState<HoldingLiquidationDraft[]>([])
  const [holdingEditDrafts, setHoldingEditDrafts] = useState<HoldingEditDraft[]>([])
  const [holdingEditError, setHoldingEditError] = useState('')
  const [manualHoldingDraft, setManualHoldingDraft] = useState<ManualHoldingDraft | null>(null)
  const [contributionSettings, setContributionSettings] = useState<ContributionSettings>(() => readStoredContributionSettings(initialLocalTestSession))
  const [contributionDraft, setContributionDraft] = useState<ContributionSettingsDraft | null>(null)
  const [publicOperatorSettings, setPublicOperatorSettings] = useState<ContributionSettings | null>(null)
  const [publicOperatorError, setPublicOperatorError] = useState('')

  const [cashAccountId, setCashAccountId] = useState('')
  const [portfolioAccountSelections, setPortfolioAccountSelections] = useState<Record<string, string>>({})
  const [portfolioAccountOrders, setPortfolioAccountOrders] = useState<Record<string, string[]>>({})
  const accountDragRef = useRef<{
    list: HTMLElement
    startY: number
    center: number
    centers: number[]
    from: number
    to: number
    rowSpace: number
  } | null>(null)
  const [accountDrag, setAccountDrag] = useState<{
    from: number; to: number; offset: number; rowSpace: number
  } | null>(null)
  const [collectingAccountReturnId, setCollectingAccountReturnId] = useState<string | null>(null)
  const [collectingImportTickers, setCollectingImportTickers] = useState<string[] | null>(null)
  const [cashAccountDeleteOpen, setCashAccountDeleteOpen] = useState(false)
  const [contributionSettingsMode, setContributionSettingsMode] = useState<ContributionSettingsMode>('cash')
  const [isLoginOpen, setIsLoginOpen] = useState(() => Boolean(authCallbackMessage() || hasNotificationSettingsDeepLink()))
  const [isAccountDeleteConfirmOpen, setIsAccountDeleteConfirmOpen] = useState(false)
  const [isDeletingAccount, setIsDeletingAccount] = useState(false)
  const [accountDeleteError, setAccountDeleteError] = useState('')
  const [authMode, setAuthMode] = useState<AuthMode>('login')
  const [loginEmail, setLoginEmail] = useState('')
  const [loginPassword, setLoginPassword] = useState('')
  const [showLoginPassword, setShowLoginPassword] = useState(false)
  const [loginPasswordConfirm, setLoginPasswordConfirm] = useState('')
  const [loginError, setLoginError] = useState('')
  const [signupConfirmationEmail, setSignupConfirmationEmail] = useState('')
  const [isRecoverySent, setIsRecoverySent] = useState(false)
  const [boardPosts, setBoardPosts] = useState<BoardPost[]>(initialBoardPosts)
  const [boardCategory, setBoardCategory] = useState<BoardCategory>('건의')
  const [boardContent, setBoardContent] = useState('')
  const [boardCommentDrafts, setBoardCommentDrafts] = useState<Record<string, string>>({})
  const [boardFilter, setBoardFilter] = useState<BoardFilter>('전체')
  const [boardPage, setBoardPage] = useState(1)
  const [showMineOnly, setShowMineOnly] = useState(false)
  const [boardSortDirection, setBoardSortDirection] = useState<BoardSortDirection>('desc')
  const [selectedBoardPostIds, setSelectedBoardPostIds] = useState<string[]>([])
  const [pendingBoardDeleteIds, setPendingBoardDeleteIds] = useState<string[]>([])
  const [userSession, setUserSession] = useState<UserSession | null>(initialLocalTestSession)
  const [canUseAccountSwitch, setCanUseAccountSwitch] = useState(Boolean(initialLocalTestSession))
  const [authInfoMessage, setAuthInfoMessage] = useState(() => authCallbackMessage() || notificationSettingsDeepLinkMessage())
  const [isRemoteDataReady, setIsRemoteDataReady] = useState(!isSupabaseConfigured)
  const [isInitialAppDataLoaded, setIsInitialAppDataLoaded] = useState(false)
  const [isAccountConnectionDelayed, setIsAccountConnectionDelayed] = useState(false)
  const serviceReadRecoveryRef = useRef<ReturnType<typeof createReadRecovery<void>> | null>(null)
  const [appDataError, setAppDataError] = useState('')
  const [apiStocks, setApiStocks] = useState<Stock[]>(() => searchUniverse.map(stockSearchShell))
  const [apiSearchStocks, setApiSearchStocks] = useState<Stock[]>(() => searchUniverse.map(stockSearchShell))
  const [isStockSearchLoaded, setIsStockSearchLoaded] = useState(false)
  const [apiValuationMetrics, setApiValuationMetrics] = useState<Record<string, ValuationMetric>>({})
  const [apiTechnicalRows, setApiTechnicalRows] = useState<Record<string, Record<string, string>>>({})
  const [apiMarketSnapshot, setApiMarketSnapshot] = useState<string[][]>([])
  const [apiMarketEventGroups, setApiMarketEventGroups] = useState<MarketEventGroup[]>([])
  const [marketEventYearLabel, setMarketEventYearLabel] = useState('2026년')
  const [marketEventMonths, setMarketEventMonths] = useState<string[]>(eventMonths)
  const [apiMarketTrendRows, setApiMarketTrendRows] = useState<MarketTrendRow[]>([])
  const [apiMetas, setApiMetas] = useState<AppDataMetas>({})
  const [marketEventsMeta, setMarketEventsMeta] = useState<RuntimeMeta | undefined>()
  const [isSavingMarketEvents, setIsSavingMarketEvents] = useState(false)
  const [isMarketEventsDirty, setIsMarketEventsDirty] = useState(false)
  const [selectedMarketTrendRowKeys, setSelectedMarketTrendRowKeys] = useState<string[]>([])
  const [pendingMarketTrendDeleteKeys, setPendingMarketTrendDeleteKeys] = useState<string[]>([])
  const [isSavingMarketTrends, setIsSavingMarketTrends] = useState(false)
  const [isSavingTradeLogs, setIsSavingTradeLogs] = useState(false)
  const [isRefreshingData, setIsRefreshingData] = useState(false)
  const [refreshDataMessage, setRefreshDataMessage] = useState('')
  const [watchlistSortSettings, setWatchlistSortSettings] = useState<WatchlistSortSettings>(() => initialUserSettings.watchlistSort)
  const [notificationPreferences, setNotificationPreferences] = useState<NotificationPreferences>(() => initialUserSettings.notificationPreferences)
  const [connectingNotificationChannel, setConnectingNotificationChannel] = useState<NotificationIntegrationChannel | null>(null)
  const [investmentType, setInvestmentType] = useState<InvestmentType | null>(() => initialUserSettings.investmentType)
  const [onboardingInvestmentType, setOnboardingInvestmentType] = useState<InvestmentType>(DEFAULT_INVESTMENT_TYPE)
  const [isWatchlistSortOpen, setIsWatchlistSortOpen] = useState(false)
  const [isOperatorImportOpen, setIsOperatorImportOpen] = useState(false)
  const [operatorImportTickers, setOperatorImportTickers] = useState<string[]>([])
  const [isWatchlistTypeImportOpen, setIsWatchlistTypeImportOpen] = useState(false)
  const [watchlistTypeImportTickers, setWatchlistTypeImportTickers] = useState<string[]>([])
  const [apiLogs, setApiLogs] = useState<ApiLog[]>(() => readStoredApiLogs())
  const [isLoadingApiLogs, setIsLoadingApiLogs] = useState(false)
  const [activePage, setActivePage] = useState<ActivePage>(() => readInitialActivePage())
  const [pullRefreshDistance, setPullRefreshDistance] = useState(0)
  const [isPullRefreshing, setIsPullRefreshing] = useState(false)
  const [isTradingPinned, setIsTradingPinned] = useState(false)
  const [isWatchlistPinned, setIsWatchlistPinned] = useState(false)
  const [isHoldingPinned, setIsHoldingPinned] = useState(false)
  const [homePinnedStyles, setHomePinnedStyles] = useState<{ trading?: CSSProperties; watchlist?: CSSProperties; holding?: CSSProperties }>({})
  const addStockButtonRef = useRef<HTMLButtonElement | null>(null)
  const inlineAddRef = useRef<HTMLDivElement | null>(null)
  const watchlistSortMenuRef = useRef<HTMLDivElement | null>(null)
  const tradingLogScrollRef = useRef<HTMLDivElement | null>(null)
  const watchlistSheetRef = useRef<HTMLDivElement | null>(null)
  const holdingSheetRef = useRef<HTMLDivElement | null>(null)
  const tradingLogWheelRef = useEdgeScrollWheelRef(tradingLogScrollRef, true)
  const watchlistSheetWheelRef = useEdgeScrollWheelRef(watchlistSheetRef, true)
  const holdingSheetWheelRef = useEdgeScrollWheelRef(holdingSheetRef, true)
  const [holdingVisibleRowCapacity, setHoldingVisibleRowCapacity] = useState(12)
  const [tradingVisibleRowCapacity, setTradingVisibleRowCapacity] = useState(22)
  const apiMetasRef = useRef<AppDataMetas>(apiMetas)
  const resetSyncGenerationRef = useRef(0)
  const processingUnsubscribeTokenRef = useRef('')
  const operatorWatchlistRemoteUpdatedAtRef = useRef<number | null>(null)
  const personalWatchlistRemoteUpdatedAtRef = useRef<number | null>(null)
  // 이 세션에서 사용자가 직접 삭제한 개인 거래 키. 저장 병합 시 서버 엔진 항목이 되살아나지 않게 한다.
  const deletedPersonalTradeKeysRef = useRef<Set<string>>(new Set())
  const pullRefreshStartYRef = useRef<number | null>(null)
  const pullRefreshDistanceRef = useRef(0)

  const resetHomeSheetScroll = () => {
    const reset = () => {
      for (const sheet of [tradingLogScrollRef.current, watchlistSheetRef.current, holdingSheetRef.current]) {
        if (sheet) sheet.scrollLeft = 0
      }
    }

    reset()
    window.requestAnimationFrame(reset)
    window.setTimeout(reset, 80)
  }

  const homeSheetFor = (type: 'trading' | 'watchlist' | 'holding') => (
    type === 'trading'
      ? tradingLogScrollRef.current
      : type === 'watchlist'
        ? watchlistSheetRef.current
        : holdingSheetRef.current
  )

  const homePinnedStyleFor = (sheet: HTMLDivElement | null, type: 'trading' | 'watchlist' | 'holding') => {
    if (typeof window !== 'undefined' && window.innerWidth <= 760) {
      return {} as CSSProperties
    }

    const table = sheet?.querySelector<HTMLTableElement>('table')
    const headers = Array.from(table?.querySelectorAll<HTMLTableCellElement>('thead th') ?? [])
    const width = (index: number, fallback: number) => Math.ceil(headers[index]?.getBoundingClientRect().width || fallback)
    const isEditable = table?.classList.contains('editable-home-table') ?? true
    const nameIndex = type === 'trading' ? 1 : isEditable ? 2 : 1
    const nameWidth = width(nameIndex, 220)
    const vars: Record<string, string> = {
      '--home-select-width': '0px',
      '--home-no-left': '0px',
      '--home-no-width': '0px',
      '--home-name-left': '0px',
      '--home-name-width': `${nameWidth}px`,
    }

    return vars as CSSProperties
  }

  const refreshHomePinnedStyle = (type: 'trading' | 'watchlist' | 'holding') => {
    if (typeof window !== 'undefined' && window.innerWidth <= 760) return

    const style = homePinnedStyleFor(homeSheetFor(type), type)
    setHomePinnedStyles((current) => ({ ...current, [type]: style }))
  }

  const toggleTradingPinned = () => {
    if (!isTradingPinned && window.innerWidth > 760) refreshHomePinnedStyle('trading')
    setIsTradingPinned((current) => !current)
  }

  const toggleWatchlistPinned = () => {
    if (!isWatchlistPinned && window.innerWidth > 760) refreshHomePinnedStyle('watchlist')
    setIsWatchlistPinned((current) => !current)
  }

  const toggleHoldingPinned = () => {
    if (!isHoldingPinned && window.innerWidth > 760) refreshHomePinnedStyle('holding')
    setIsHoldingPinned((current) => !current)
  }

  const applyLoadedData = (data: GssgAppData) => {
    setApiMetas({
      stocks: data.stocks?.meta,
      valuation: data.valuation?.meta,
      technical: data.technical?.meta,
      marketEvents: data.marketEvents?.meta,
      marketTrends: data.marketTrends?.meta,
      tradeLogs: data.tradeLogs?.meta,
    })
    if (data.stocks?.rows && data.stocks.rows.length > 0) {
      const stocks = data.stocks.rows.map(withDisplayStockName)
      setApiStocks(stocks)
      setApiSearchStocks((currentStocks) => mergeStocks(stocks, currentStocks))
    }
    if (data.valuation?.rows) {
      setApiValuationMetrics(withCanonicalTickerKeys(data.valuation.rows))
    }
    if (data.technical?.rows) {
      setApiTechnicalRows(withCanonicalTickerKeys(data.technical.rows))
    }
    if (data.technical?.marketSnapshot && isMeaningfulMarketSnapshot(data.technical.marketSnapshot)) {
      setApiMarketSnapshot(mergeMarketSnapshot(data.technical.marketSnapshot))
    }
    if (data.marketEvents?.groups && data.marketEvents.groups.length > 0) {
      setApiMarketEventGroups(data.marketEvents.groups)
    }
    if (data.marketEvents?.yearLabel) {
      setMarketEventYearLabel(data.marketEvents.yearLabel)
    }
    if (data.marketEvents?.months && data.marketEvents.months.length > 0) {
      setMarketEventMonths(data.marketEvents.months)
    }
    if (data.marketEvents?.meta) {
      setMarketEventsMeta(data.marketEvents.meta)
    }
    if (data.marketTrends?.rows) {
      setApiMarketTrendRows(data.marketTrends.rows)
    }
    if (data.tradeLogs?.rows) {
      setSystemTradeLogs(data.tradeLogs.rows)
    }
  }

  useEffect(() => {
    apiMetasRef.current = apiMetas
  }, [apiMetas])

  async function ensureProfile(session: UserSession) {
    if (!supabase) return

    await supabase
      .from('profiles')
      .upsert({
        id: session.id,
        email: session.email,
        name: session.name,
      })

    try {
      await supabase
        .from('user_settings')
        .upsert({ owner_id: session.id })
    } catch {
      // The follow-up migration may not be applied in older live environments yet.
    }
  }

  async function loadAccountRow(session: UserSession) {
    const read = () => supabase!
      .from('user_settings').select('*').eq('owner_id', session.id).maybeSingle()
    const result = await read()
    if (result.error || result.data) return result
    await ensureProfile(session)
    return read()
  }

  async function loadUserSettings(session: UserSession | null, accountRow?: ReturnType<typeof loadAccountRow>) {
    if (!session || !supabase) return readStoredUserSettings(session)

    const { data, error } = await (accountRow ?? loadAccountRow(session))
    if (error) throw error

    const nextSettings = {
      watchlistSort: normalizeWatchlistSortSettings(data?.watchlist_sort),
      notificationPreferences: normalizeNotificationPreferences(data?.notification_preferences),
      investmentType: availableInvestmentType(data && 'investment_type' in data ? data.investment_type : null),
    }
    storeUserSettings(session, nextSettings.watchlistSort, nextSettings.notificationPreferences, nextSettings.investmentType)
    storeCachedRemoteUserSettings(nextSettings)
    return nextSettings
  }

  async function persistUserSettings(
    watchlistSort: WatchlistSortSettings,
    notificationPreferences: NotificationPreferences,
    nextInvestmentType = investmentType,
    session = userSession,
  ) {
    nextInvestmentType = availableInvestmentType(nextInvestmentType)
    const nextSettings = { watchlistSort, notificationPreferences, investmentType: nextInvestmentType }
    storeUserSettings(session, watchlistSort, notificationPreferences, nextInvestmentType)
    if (!supabase || !session) return

    try {
      const { error } = await supabase
        .from('user_settings')
        .upsert({
          owner_id: session.id,
          watchlist_sort: watchlistSort,
          notification_preferences: notificationPreferences,
          investment_type: nextInvestmentType,
        })
      if (!error) {
        storeCachedRemoteUserSettings(nextSettings)
        setAuthInfoMessage('')
        return
      }

      const fallback = await supabase
        .from('user_settings')
        .upsert({
          owner_id: session.id,
          watchlist_sort: watchlistSort,
          notification_preferences: notificationPreferences,
        })
      if (fallback.error) throw fallback.error
      storeCachedRemoteUserSettings(nextSettings)
      setAuthInfoMessage('')
    } catch {
      setAuthInfoMessage('알림 설정을 서버에 저장하지 못했습니다.\n화면의 선택값과 실제 자동 알림 설정이 다를 수 있으니 잠시 후 다시 저장해 주세요.')
    }
  }

  async function loadPortfolioState(session: UserSession | null, accountRow?: ReturnType<typeof loadAccountRow>): Promise<StoredPortfolioState> {
    const localTrades = readStoredPersonalTradeLogs(session)
    const localContributionSettings = readStoredContributionSettings(session)
    const localState: StoredPortfolioState = {
      personalTradeLogs: localTrades,
      contributionSettings: localContributionSettings,
      initialized: hasStoredPersonalTradeLogs(session) || hasStoredContributionSettings(session),
    }

    if (!session || !supabase) return localState

    try {
      const { data, error } = await (accountRow ?? loadAccountRow(session))
      if (error) throw error

      const remoteInitialized = Boolean(data?.portfolio_state_initialized)
      const remoteTrades = Array.isArray(data?.personal_trade_logs)
        ? (data.personal_trade_logs as unknown[]).map(normalizeTradeLog).filter((trade): trade is TradeLog => Boolean(trade))
        : []
      const remoteContributionSettings = data?.contribution_settings && typeof data.contribution_settings === 'object'
        ? normalizeContributionSettings(data.contribution_settings)
        : DEFAULT_CONTRIBUTION_SETTINGS

      if (!remoteInitialized && localState.initialized) {
        await persistPortfolioState(localState.personalTradeLogs, localState.contributionSettings, session)
        return { ...localState, initialized: true }
      }

      const remoteState = {
        personalTradeLogs: remoteInitialized ? remoteTrades : localTrades,
        contributionSettings: remoteInitialized ? remoteContributionSettings : localContributionSettings,
        initialized: remoteInitialized,
      }
      storePersonalTradeLogs(session, remoteState.personalTradeLogs)
      storeContributionSettings(session, remoteState.contributionSettings)
      return remoteState
    } catch (error) {
      throw error
    }
  }

  async function persistPortfolioState(
    trades = personalTradeLogs,
    settings = contributionSettings,
    session = userSession,
    editTrades?: (current: TradeLog[]) => TradeLog[],
  ) {
    if (!editTrades) storePersonalTradeLogs(session, trades)
    storeContributionSettings(session, settings)
    if (!supabase || !session || (editTrades && isLocalTestSession(session))) {
      const next = editTrades ? editTrades(trades) : trades
      if (editTrades) storePersonalTradeLogs(session, next)
      return next
    }

    try {
      // 서버 자동 기록 엔진이 이 화면이 모르는 사이 추가/청산한 항목을 덮어쓰지 않도록 원격과 병합한다.
      let mergedTrades = trades
      try {
        const { data, error } = await supabase
          .from('user_settings')
          .select('personal_trade_logs')
          .eq('owner_id', session.id)
          .maybeSingle()
        if (error) throw error
        const remoteTrades = Array.isArray(data?.personal_trade_logs)
          ? data.personal_trade_logs.map(normalizeTradeLog).filter((trade): trade is TradeLog => Boolean(trade))
          : []
        mergedTrades = mergePersonalTradeLogs(trades, remoteTrades, deletedPersonalTradeKeysRef.current)
      } catch (error) {
        if (editTrades) throw error
        // 병합 조회에 실패하면 현재 화면 상태 그대로 저장한다.
      }
      if (editTrades) mergedTrades = editTrades(mergedTrades)
      const { error } = await supabase
        .from('user_settings')
        .upsert({
          owner_id: session.id,
          personal_trade_logs: mergedTrades,
          contribution_settings: settings,
          portfolio_state_initialized: true,
        })
      if (error) throw error
      storePersonalTradeLogs(session, mergedTrades)
      return mergedTrades
    } catch (error) {
      if (editTrades) throw error
      // Local storage remains the offline fallback if the remote schema is not applied yet.
      return trades
    }
  }

  async function loadApiLogs() {
    if (!userSession || !isConfiguredAdminEmail(userSession.email)) return
    setIsLoadingApiLogs(true)
    const cutoff = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000).toISOString()
    try {
      if (!supabase) {
        const logs = readStoredApiLogs().filter((log) => log.createdAt >= cutoff)
        setApiLogs(logs)
        storeApiLogs(logs)
        return
      }

      await supabase.from('api_logs').delete().lt('created_at', cutoff)
      const { data, error } = await supabase
        .from('api_logs')
        .select('id, trigger_name, status, message, metadata, created_at')
        .gte('created_at', cutoff)
        .order('created_at', { ascending: false })
        .limit(200)
      if (error) throw error
      setApiLogs((data ?? []).map(mapApiLog))
    } catch {
      const logs = readStoredApiLogs().filter((log) => log.createdAt >= cutoff)
      setApiLogs(logs)
    } finally {
      setIsLoadingApiLogs(false)
    }
  }

  async function recordApiLog(triggerName: string, status: 'success' | 'failure', message: string, metadata: Record<string, unknown> = {}) {
    const nextLog: ApiLog = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      triggerName,
      status,
      message,
      metadata,
      createdAt: new Date().toISOString(),
      actorEmail: userSession?.email,
    }
    setApiLogs((current) => {
      const next = [nextLog, ...current].slice(0, 200)
      if (!supabase) storeApiLogs(next)
      return next
    })

    if (!supabase || !userSession) return
    try {
      await supabase
        .from('api_logs')
        .insert({
          actor_id: userSession.id,
          trigger_name: triggerName,
          status,
          message,
          metadata,
        })
    } catch {
      // The in-memory log is still shown to the admin for this session.
    }
  }

  const applyLocalTestSessionData = (session: UserSession) => {
    const isLocalAdmin = isConfiguredAdminEmail(session.email)
    const nextWatchlist = resolveLocalTestWatchlist(session)
    setWatchlist(nextWatchlist)
    if (!isLocalAdmin && !hasStoredWatchlist(session)) {
      localStorage.setItem(personalWatchlistStorageKey(session), JSON.stringify(nextWatchlist))
    }

    const nextPersonalTrades = resolveLocalTestPersonalTrades(session)
    setPersonalTradeLogs(nextPersonalTrades)
    if (!isLocalAdmin && !hasStoredPersonalTradeLogs(session)) {
      storePersonalTradeLogs(session, nextPersonalTrades)
    }

    const nextSettings = readStoredUserSettings(session)
    setWatchlistSortSettings(nextSettings.watchlistSort)
    if (isLocalAdmin) {
      storeOperatorWatchlistSortSettings(nextSettings.watchlistSort)
    }
    setNotificationPreferences(nextSettings.notificationPreferences)
    const nextInvestmentType = availableInvestmentType(nextSettings.investmentType)
    setInvestmentType(nextInvestmentType)
    setContributionSettings(readStoredContributionSettings(session))
    if (!isLocalAdmin && !nextSettings.investmentType) {
      storeUserSettings(session, nextSettings.watchlistSort, nextSettings.notificationPreferences, nextInvestmentType)
    }
  }

  function logStocksForTickers(tickers: unknown) {
    const tickerSet = new Set(
      (Array.isArray(tickers) ? tickers : apiStocks.map((stock) => stock.ticker))
        .map((ticker) => String(ticker).trim().toUpperCase())
        .filter(Boolean),
    )
    return apiStocks.filter((stock) => tickerSet.has(stock.ticker.toUpperCase())).slice(0, 80)
  }

  function technicalValue(row: Record<string, string> | undefined, candidates: string[]) {
    if (!row) return '-'
    const entries = Object.entries(row)
    for (const candidate of candidates) {
      const exact = row[candidate]
      if (exact !== undefined && String(exact).trim()) return exact
      const found = entries.find(([key]) => key.toLowerCase().includes(candidate.toLowerCase()))
      if (found && String(found[1]).trim()) return found[1]
    }
    return '-'
  }

  function buildValueAnalysisLogMetadata(metadata: Record<string, unknown>) {
    const rows = logStocksForTickers(metadata.tickers).map((stock) => {
      const metric = apiValuationMetrics[stock.ticker]
      return {
        ticker: stock.ticker,
        name: stock.name,
        market: stock.market,
        industry: displayIndustryLabel(stock.industry),
        currentPrice: displayCurrentPriceText(stock),
        fairPrice: stock.fairPrice || '-',
        valuation: displayStockValuation(stock),
        opinion: displayValueAnalysisOpinion(stock),
        per: metric?.per || '-',
        epsTtm: metric?.epsTtm || '-',
        roe: metric?.roe || '-',
        updatedAt: stock.updatedAt || '-',
      }
    })
    return {
      ...metadata,
      source: 'refresh-data',
      task: 'value-analysis',
      summary: '갱신 시점의 종목별 가치분석 스냅샷입니다.',
      total: rows.length,
      columns: [
        { key: 'ticker', label: '종목' },
        { key: 'name', label: '종목명' },
        { key: 'currentPrice', label: '현재가' },
        { key: 'fairPrice', label: '적정 주가 범위' },
        { key: 'valuation', label: '판단' },
        { key: 'opinion', label: '투자의견' },
        { key: 'per', label: 'PER' },
        { key: 'epsTtm', label: 'EPS(TTM)' },
        { key: 'roe', label: 'ROE' },
        { key: 'industry', label: '산업' },
      ],
      rows,
    }
  }

  function buildTechnicalAnalysisLogMetadata(metadata: Record<string, unknown>) {
    const rows = logStocksForTickers(metadata.tickers).map((stock) => {
      const technical = apiTechnicalRows[stock.ticker]
      const decision = technical?.decisionLog || technical?.conditionSummary || '-'
      return {
        ticker: stock.ticker,
        name: stock.name,
        market: stock.market,
        industry: displayIndustryLabel(stock.industry),
        opinion: displayStockOpinion(stock),
        strategy: (stock.strategies ?? []).join(', ') || technicalValue(technical, ['진입 전략']),
        decision,
        currentPrice: technicalValue(technical, ['현재가']) || displayCurrentPriceText(stock),
        rsi: technicalValue(technical, ['RSI']),
        pctB: technicalValue(technical, ['%B']),
        ma200: technicalValue(technical, ['MA200', '200일선']),
        updatedAt: stock.updatedAt || '-',
      }
    })
    return {
      ...metadata,
      source: 'refresh-data',
      task: 'technical-analysis',
      summary: '갱신 시점의 종목별 기술분석 판단 로그입니다.',
      total: rows.length,
      columns: [
        { key: 'ticker', label: '종목' },
        { key: 'name', label: '종목명' },
        { key: 'market', label: '시장' },
        { key: 'industry', label: '산업' },
        { key: 'opinion', label: '투자의견' },
        { key: 'strategy', label: '진입 전략' },
        { key: 'decision', label: '판단 로그' },
        { key: 'currentPrice', label: '현재가' },
        { key: 'rsi', label: 'RSI' },
        { key: 'pctB', label: '%B' },
        { key: 'ma200', label: 'MA200' },
        { key: 'updatedAt', label: '갱신' },
      ],
      rows,
    }
  }

  function buildMarketTrendsLogMetadata(metadata: Record<string, unknown>) {
    const rows = apiMarketTrendRows.slice(0, 12).flatMap((trend) => trend.ranks.map((rankText, index) => {
      const [sector = rankText, keywords = ''] = String(rankText).split('|').map((part) => part.trim())
      return {
        date: trend.date,
        rank: index + 1,
        sector,
        keywords,
        summary: trend.summary || '-',
      }
    }))
    return {
      ...metadata,
      source: 'refresh-data',
      task: 'market-trends',
      summary: '갱신 시점의 시장 트렌드 순위 데이터입니다.',
      total: rows.length,
      columns: [
        { key: 'date', label: '기준일' },
        { key: 'rank', label: '순위' },
        { key: 'sector', label: '섹터' },
        { key: 'keywords', label: '키워드' },
        { key: 'summary', label: '요약' },
      ],
      rows,
    }
  }

  function buildRefreshLogMetadata(tab: ApiLogTrigger, metadata: Record<string, unknown>) {
    if (tab === 'value-analysis') return buildValueAnalysisLogMetadata(metadata)
    if (tab === 'technical-analysis') return buildTechnicalAnalysisLogMetadata(metadata)
    return buildMarketTrendsLogMetadata(metadata)
  }

  async function recordRefreshDataLogs(status: 'success' | 'failure', message: string, metadata: Record<string, unknown> = {}) {
    const scope = typeof metadata.scope === 'string' ? metadata.scope : ''
    if (scope === 'market-events') return
    const tabs = refreshLogTabs(scope)
    const targets = tabs.length > 0 ? tabs : apiLogTabs.map((tab) => tab.key)
    await Promise.all(targets.map((tab) => recordApiLog(tab, status, message, buildRefreshLogMetadata(tab, metadata))))
  }

  async function loadWatchlist(scope: 'personal' | 'operator', session: UserSession | null): Promise<LoadedWatchlist> {
    if (!supabase) {
      return {
        tickers: scope === 'operator' ? readStoredOperatorWatchlist() : readStoredWatchlist(session),
        watchlistSort: scope === 'operator' ? readOperatorWatchlistSortSettings() : null,
        updatedAt: null,
      }
    }
    const client = supabase

    const selectWatchlist = async (columns: string) => {
      let query = client
        .from('watchlists')
        .select(columns)
        .eq('scope', scope)

      query = scope === 'operator'
        ? query.is('owner_id', null)
        : query.eq('owner_id', session?.id ?? '')

      return query.maybeSingle()
    }

    const baseColumns = scope === 'operator'
      ? 'tickers, watchlist_sort, updated_at, tickers_by_type'
      : 'tickers, watchlist_sort, updated_at, tickers_by_type'
    let { data, error } = await selectWatchlist(baseColumns)
    if (error) {
      // tickers_by_type 컬럼이 없는 구버전 DB 대비 폴백.
      const retry = await selectWatchlist('tickers, watchlist_sort, updated_at')
      data = retry.data
      error = retry.error
    }
    if (error) {
      const fallback = await selectWatchlist('tickers')
      if (fallback.error) throw error
      data = fallback.data
    }
    const row = data as { tickers?: unknown, watchlist_sort?: unknown, updated_at?: unknown, tickers_by_type?: unknown } | null

    const watchlistSort = scope === 'operator'
      ? normalizeWatchlistSortSettings(row?.watchlist_sort)
      : null

    return {
      tickers: normalizeWatchlistTickers(row?.tickers),
      watchlistSort,
      updatedAt: parseRemoteUpdatedAt(row?.updated_at),
      tickersByType: normalizeWatchlistByType(row?.tickers_by_type),
    }
  }

  async function persistWatchlist(
    scope: 'personal' | 'operator',
    tickers: string[],
    session = userSession,
    watchlistByTypeOverride?: Record<InvestmentType, string[]>,
  ): Promise<WatchlistPersistResult> {
    const nextWatchlistByType = watchlistByTypeOverride ?? watchlistByTypeWithActive(
      scope === 'operator' ? operatorWatchlistByType : personalWatchlistByType,
      displayedInvestmentType,
      tickers,
    )

    if (scope === 'operator') {
      storePendingOperatorWatchlist(tickers, operatorWatchlistRemoteUpdatedAtRef.current)
    } else if (session) {
      storePendingPersonalWatchlist(session, tickers, personalWatchlistRemoteUpdatedAtRef.current)
    }

    // 로컬 테스트 세션은 원격 인증 세션이 없어 원격 저장이 항상 실패한다.
    // 다른 동기화와 동일하게 로컬 저장만 하고 성공 처리한다. (잘못된 만료 알림 방지)
    if (!supabase || isLocalTestSession(session)) {
      if (scope === 'operator') {
        storeRemoteOperatorWatchlist(tickers)
        storeOperatorWatchlistByType(nextWatchlistByType)
        clearPendingOperatorWatchlist()
      } else if (session) {
        localStorage.setItem(personalWatchlistStorageKey(session), JSON.stringify(tickers))
        storePersonalWatchlistByType(session, nextWatchlistByType)
        clearPendingPersonalWatchlist(session)
      }
      return { ok: true }
    }

    if (scope === 'personal' && !session) return { ok: false, reason: 'auth' }
    const client = supabase
    const markWatchlistPersisted = () => {
      const persistedAt = Date.now()
      if (scope === 'operator') {
        operatorWatchlistRemoteUpdatedAtRef.current = persistedAt
        storeRemoteOperatorWatchlist(tickers)
        storeOperatorWatchlistByType(nextWatchlistByType)
        clearPendingOperatorWatchlist()
        return
      }
      if (session) {
        personalWatchlistRemoteUpdatedAtRef.current = persistedAt
        localStorage.setItem(personalWatchlistStorageKey(session), JSON.stringify(tickers))
        storePersonalWatchlistByType(session, nextWatchlistByType)
        clearPendingPersonalWatchlist(session)
      }
    }

    // Watchlist rows are protected by RLS: operator rows are world-readable but
    // admin-only for writes. An expired auth token therefore lets reads keep
    // showing the old list while writes silently fail, leaving local pending and
    // the server permanently out of sync. Require a valid session up front so the
    // failure surfaces (the pending change is kept and re-synced after re-login).
    const { data: sessionInfo } = await client.auth.getSession()
    if (!sessionInfo.session) {
      return { ok: false, reason: 'auth' }
    }

    const payload = scope === 'operator'
      ? { tickers, watchlist_sort: watchlistSortSettings, tickers_by_type: nextWatchlistByType }
      : { tickers, tickers_by_type: nextWatchlistByType }

    const updateWatchlist = async (nextPayload: Record<string, unknown>) => {
      let updateQuery = client
        .from('watchlists')
        .update(nextPayload)
        .eq('scope', scope)

      updateQuery = scope === 'operator'
        ? updateQuery.is('owner_id', null)
        : updateQuery.eq('owner_id', session?.id ?? '')

      return updateQuery.select('id')
    }

    try {
      let { data, error } = await updateWatchlist(payload)
      if (error) {
        const fallbackPayload = scope === 'operator'
          ? { tickers, watchlist_sort: watchlistSortSettings }
          : { tickers }
        const fallback = await updateWatchlist(fallbackPayload)
        data = fallback.data
        error = fallback.error
      }
      if (error) return { ok: false, error }
      if (data && data.length > 0) {
        markWatchlistPersisted()
        return { ok: true }
      }

      const insertPayload = {
        owner_id: scope === 'operator' ? null : session?.id,
        scope,
        ...payload,
      }
      const { error: insertError } = await client
        .from('watchlists')
        .insert(insertPayload as never)
      if (!insertError) {
        markWatchlistPersisted()
        return { ok: true }
      }
      if (scope !== 'operator') return { ok: false, error: insertError }

      const { error: fallbackInsertError } = await client
        .from('watchlists')
        .insert({
          owner_id: null,
          scope,
          tickers,
        })
      if (fallbackInsertError) return { ok: false, error: fallbackInsertError }
      markWatchlistPersisted()
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  function notifyWatchlistPersistFailure(result: WatchlistPersistResult) {
    if (result.ok) return
    const message = result.reason === 'auth'
      ? '로그인이 만료되어 관심 종목 변경이 저장되지 않았습니다.\n다시 로그인한 뒤 시도해 주세요. (변경 내용은 보관되어 재로그인 시 자동으로 반영됩니다.)'
      : '관심 종목 변경을 저장하지 못했습니다.\n잠시 후 다시 시도해 주세요. (변경 내용은 보관되어 다음 접속 시 다시 동기화됩니다.)'
    if (typeof window !== 'undefined') window.alert(message)
  }

  async function persistOperatorWatchlistSort(watchlistSort: WatchlistSortSettings, session = userSession) {
    storeOperatorWatchlistSortSettings(watchlistSort)
    if (!supabase || !session || !isConfiguredAdminEmail(session.email)) return
    const client = supabase

    try {
      const updateQuery = client
        .from('watchlists')
        .update({ watchlist_sort: watchlistSort })
        .eq('scope', 'operator')
        .is('owner_id', null)

      const { error } = await updateQuery.select('id')
      if (error) return
    } catch {
      // Older databases without watchlist_sort still use the local fallback.
    }
  }

  // 운영자 관심종목의 유형별 전체 목록을 DB에 저장한다. 일반 계정은 이 값을 읽어 자신의 성향에 맞는 목록만 가져온다.
  async function persistOperatorWatchlistByType(map: Record<InvestmentType, string[]>, session = userSession) {
    storeOperatorWatchlistByType(map)
    if (!supabase || !session || !isConfiguredAdminEmail(session.email)) return
    const client = supabase

    try {
      const { error } = await client
        .from('watchlists')
        .update({ tickers_by_type: map })
        .eq('scope', 'operator')
        .is('owner_id', null)
        .select('id')
      if (error) return
    } catch {
      // tickers_by_type 컬럼이 없는 구버전 DB는 로컬 저장으로만 유지한다.
    }
  }

  // 개인 관심종목의 유형별(가치투자/스윙) 전체 목록을 DB에 저장해 기기 간 동기화한다.
  // 활성 유형만 단일 tickers 컬럼으로 동기화되던 기존 구조 탓에 비활성 유형이 기기마다 달라지던 문제를 해결한다.
  async function persistPersonalWatchlistByType(map: Record<InvestmentType, string[]>, session = userSession) {
    storePersonalWatchlistByType(session, map)
    if (!supabase || !session || isLocalTestSession(session)) return
    const client = supabase

    try {
      const { data: sessionInfo } = await client.auth.getSession()
      if (!sessionInfo.session) return

      const { data, error } = await client
        .from('watchlists')
        .update({ tickers_by_type: map })
        .eq('scope', 'personal')
        .eq('owner_id', session.id)
        .select('id')
      if (error) return
      if (data && data.length > 0) return

      // 아직 개인 watchlist 행이 없으면 활성 유형 목록과 함께 새로 만든다.
      const activeType = (investmentType ?? DEFAULT_INVESTMENT_TYPE)
      await client
        .from('watchlists')
        .insert({
          owner_id: session.id,
          scope: 'personal',
          tickers: map[activeType] ?? [],
          tickers_by_type: map,
        } as never)
    } catch {
      // tickers_by_type 컬럼이 없는 구버전 DB는 로컬 저장으로만 유지한다.
    }
  }

  async function loadBoardPosts() {
    if (!supabase) return

    const { data, error } = await supabase
      .from('board_posts')
      .select('id, category, content, created_at, author_id, author_name, hidden, board_comments(id, post_id, content, created_at, author_id, author_name)')
      .order('created_at', { ascending: false })
      .limit(BOARD_POST_PAGE_SIZE)

    if (error) throw error
    setBoardPosts((data ?? []).map(mapBoardPost))
  }

  async function loadServiceData(session: UserSession | null) {
    serviceReadRecoveryRef.current?.stop()
    const recovery: ReturnType<typeof createReadRecovery<void>> = createReadRecovery<void>({
      load: () => readServiceData(session, () => serviceReadRecoveryRef.current === recovery),
      isVisible: () => document.visibilityState === 'visible',
      onSuccess: () => { setIsRemoteDataReady(true); setIsAccountConnectionDelayed(false) },
      onError: () => {
        setIsRemoteDataReady(false)
        setIsAccountConnectionDelayed(true)
      },
    })
    serviceReadRecoveryRef.current = recovery
    await recovery.refresh(true)
  }

  async function readServiceData(session: UserSession | null, isCurrent: () => boolean) {
    const accountRow = session && supabase ? loadAccountRow(session) : undefined
    const personalTickersPromise = session ? loadWatchlist('personal', session) : Promise.resolve(null)
    const loadedSettingsPromise = loadUserSettings(session, accountRow)
    const loadedPortfolioStatePromise = loadPortfolioState(session, accountRow)
    if (ADMIN_BOARD_FEATURE_ENABLED) {
      void loadBoardPosts().catch(() => undefined)
    }
    const [operatorTickersFromDb, personalTickers, loadedSettings, loadedPortfolioState] = await Promise.all([
      loadWatchlist('operator', session), personalTickersPromise, loadedSettingsPromise, loadedPortfolioStatePromise,
    ])
    if (!isCurrent()) return
    const operatorDefaultSort = operatorTickersFromDb?.watchlistSort
    const remoteOperatorTickers = operatorTickersFromDb?.tickers ?? null
    operatorWatchlistRemoteUpdatedAtRef.current = operatorTickersFromDb?.updatedAt ?? null
    const resolvedOperatorWatchlist = resolveWatchlistWithPending(
      { tickers: remoteOperatorTickers, updatedAt: operatorTickersFromDb?.updatedAt ?? null },
      readPendingOperatorWatchlist(),
    )
    if (resolvedOperatorWatchlist.clearPending) {
      clearPendingOperatorWatchlist()
    }

    const nextSortSettings = session ? loadedSettings.watchlistSort : operatorDefaultSort ?? loadedSettings.watchlistSort
    personalWatchlistRemoteUpdatedAtRef.current = personalTickers?.updatedAt ?? null
    setWatchlistSortSettings(nextSortSettings)
    if (session && isConfiguredAdminEmail(session.email)) {
      void persistOperatorWatchlistSort(loadedSettings.watchlistSort, session)
    } else if (operatorDefaultSort) {
      storeOperatorWatchlistSortSettings(operatorDefaultSort)
    }
    setNotificationPreferences(loadedSettings.notificationPreferences)
    setInvestmentType(loadedSettings.investmentType)
    setContributionSettings(loadedPortfolioState.contributionSettings)
    setPersonalTradeLogs(loadedPortfolioState.personalTradeLogs)

    const activeType = loadedSettings.investmentType ?? DEFAULT_INVESTMENT_TYPE
    const operatorByTypeFromDb = operatorTickersFromDb?.tickersByType
    const activeOperatorTickersFromDb = operatorByTypeFromDb?.[activeType]
    const resolvedActiveOperatorTickers = resolvedOperatorWatchlist.pendingToSync
      ? resolvedOperatorWatchlist.tickers
      : activeOperatorTickersFromDb ?? resolvedOperatorWatchlist.tickers
    const localOperatorByType = readOperatorWatchlistByType()
    const nextOperatorByType: Record<InvestmentType, string[]> = operatorByTypeFromDb
      ? {
          long_term: activeType === 'long_term'
            ? resolvedActiveOperatorTickers
            : resolvedStoredWatchlistForType(operatorByTypeFromDb, localOperatorByType, 'long_term'),
          swing: activeType === 'swing'
            ? resolvedActiveOperatorTickers
            : resolvedStoredWatchlistForType(operatorByTypeFromDb, localOperatorByType, 'swing'),
        }
      : watchlistByTypeFromCanonical(resolvedActiveOperatorTickers)
    setOperatorWatchlist(resolvedActiveOperatorTickers)
    storeRemoteOperatorWatchlist(resolvedActiveOperatorTickers)
    setOperatorWatchlistByType(nextOperatorByType)
    storeOperatorWatchlistByType(nextOperatorByType)
    operatorWatchlistByTypeLoadedRef.current = true
    if (!resolvedOperatorWatchlist.clearPending && resolvedOperatorWatchlist.pendingToSync && session && isConfiguredAdminEmail(session.email)) {
      void persistWatchlist('operator', resolvedOperatorWatchlist.pendingToSync, session, nextOperatorByType)
        .then(notifyWatchlistPersistFailure)
        .catch(() => notifyWatchlistPersistFailure({ ok: false }))
    }
    const legacyTickers = session ? readLegacyWatchlist(session) : null
    const remotePersonalTickers = personalTickers?.tickers ?? null
    const resolvedPersonalWatchlist = resolveWatchlistWithPending(
      { tickers: remotePersonalTickers, updatedAt: personalTickers?.updatedAt ?? null },
      readPendingPersonalWatchlist(session),
    )
    const personalByTypeFromDb = personalTickers?.tickersByType
    const activePersonalTickersFromDb = personalByTypeFromDb?.[activeType]
    // 서버의 유형별 목록(tickers_by_type)을 정본으로 삼는다. 비활성 유형은 서버값을 그대로 보존해
    // 활성 유형값으로 덮어쓰지 않도록 한다. (가치투자/스윙투자 독립 유지)
    const otherType: InvestmentType = activeType === 'long_term' ? 'swing' : 'long_term'
    const otherTypeTickersFromDb = personalByTypeFromDb?.[otherType] ?? null
    // 활성 유형 목록은 pending(미동기화 로컬 변경) > 서버 유형별 > 서버 flat > 로컬 폴백 순으로 결정한다.
    // 서버 flat(tickers)은 '마지막에 활성이던 유형'의 값이라 현재 유형과 다를 수 있으므로,
    // 유형별 값(tickers_by_type)이 있으면 반드시 그것을 우선해 유형 간 목록이 섞이지 않게 한다.
    const nextPersonalTickers = resolvedPersonalWatchlist.pendingToSync
      ? resolvedPersonalWatchlist.tickers
      : activePersonalTickersFromDb
        ?? remotePersonalTickers
        ?? (resolvedPersonalWatchlist.tickers.length > 0 ? resolvedPersonalWatchlist.tickers : legacyTickers ?? initialWatchlist)

    const resolvedActivePersonalTickers = session ? nextPersonalTickers : readStoredWatchlist(null)
    setWatchlist(resolvedActivePersonalTickers)
    if (resolvedPersonalWatchlist.clearPending) {
      clearPendingPersonalWatchlist(session)
    }

    // 활성 유형은 위에서 해결한 목록으로, 비활성 유형은 서버 유형별 값으로 채워 유형별 정본을 복원한다.
    if (session) {
      const localByType = readPersonalWatchlistByType(session)
      const nextPersonalByType: Record<InvestmentType, string[]> = {
        long_term: activeType === 'long_term'
          ? resolvedActivePersonalTickers
          : resolvedStoredWatchlistForType(personalByTypeFromDb, localByType, 'long_term'),
        swing: activeType === 'swing'
          ? resolvedActivePersonalTickers
          : resolvedStoredWatchlistForType(personalByTypeFromDb, localByType, 'swing'),
      }
      setPersonalWatchlistByType(nextPersonalByType)
      storePersonalWatchlistByType(session, nextPersonalByType)
      personalWatchlistByTypeLoadedRef.current = true
      if (resolvedPersonalWatchlist.pendingToSync) {
        void persistWatchlist('personal', resolvedPersonalWatchlist.pendingToSync, session, nextPersonalByType)
          .then(notifyWatchlistPersistFailure)
          .catch(() => notifyWatchlistPersistFailure({ ok: false }))
      }
      // 서버에 유형별 데이터가 전혀 없던 구버전 행이면, 현재 정본을 한 번 올려 다른 기기와 맞춘다.
      if (otherTypeTickersFromDb === null && activePersonalTickersFromDb === undefined && !resolvedPersonalWatchlist.pendingToSync && (legacyTickers || remotePersonalTickers)) {
        await persistWatchlist('personal', resolvedActivePersonalTickers, session, nextPersonalByType)
      }
    }
  }

  useEffect(() => {
    const resumeAccountRead = () => {
      if (document.visibilityState === 'visible') void serviceReadRecoveryRef.current?.refresh()
    }
    window.addEventListener('online', resumeAccountRead)
    window.addEventListener('focus', resumeAccountRead)
    document.addEventListener('visibilitychange', resumeAccountRead)
    return () => {
      serviceReadRecoveryRef.current?.stop()
      serviceReadRecoveryRef.current = null
      window.removeEventListener('online', resumeAccountRead)
      window.removeEventListener('focus', resumeAccountRead)
      document.removeEventListener('visibilitychange', resumeAccountRead)
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    const recovery = createReadRecovery({
      load: () => fetchAppData<Stock, ValuationMetric, MarketEventGroup, MarketTrendRow, TradeLog>(),
      isVisible: () => document.visibilityState === 'visible',
      onSuccess: (data, forceApply) => {
        if (!isMounted) return
        if (forceApply || appDataMetaChanged(data, apiMetasRef.current)) applyLoadedData(data)
        setIsInitialAppDataLoaded(true)
        setAppDataError('')
      },
      onError: (error, forceApply) => {
        if (isMounted && (forceApply || !apiMetasRef.current.stocks)) {
          const message = error instanceof Error && 'retryable' in error && error.retryable === false
            ? error.message : '최신 데이터 연결을 복구하고 있습니다. 잠시 기다려 주세요.'
          setAppDataError(message)
        }
      },
    })
    const loadLatestData = recovery.refresh

    const loadLatestDataWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        void loadLatestData()
      }
    }

    void loadLatestData(true)
    const refreshInterval = window.setInterval(loadLatestDataWhenVisible, APP_DATA_AUTO_REFRESH_INTERVAL_MS)
    window.addEventListener('focus', loadLatestDataWhenVisible)
    window.addEventListener('online', loadLatestDataWhenVisible)
    document.addEventListener('visibilitychange', loadLatestDataWhenVisible)

    return () => {
      isMounted = false
      recovery.stop()
      window.clearInterval(refreshInterval)
      window.removeEventListener('online', loadLatestDataWhenVisible)
      window.removeEventListener('focus', loadLatestDataWhenVisible)
      document.removeEventListener('visibilitychange', loadLatestDataWhenVisible)
    }
  }, [])

  useEffect(() => {
    if (isStockSearchLoaded) return

    let isMounted = true
    fetchStockSearchData<Stock>().then((data) => {
      const rows = data?.rows ?? []
      if (!isMounted || rows.length === 0) return
      setApiSearchStocks((currentStocks) => mergeStocks(rows, currentStocks))
      setIsStockSearchLoaded(true)
    })

    return () => {
      isMounted = false
    }
  }, [isStockSearchLoaded])

  useEffect(() => {
    const normalized = normalizeQuery(query)
    if (!normalized || isStockSearchLoaded) return

    let isMounted = true
    fetchStockSearchData<Stock>().then((data) => {
      const rows = data?.rows ?? []
      if (!isMounted || rows.length === 0) return
      setApiSearchStocks((currentStocks) => mergeStocks(apiStocks, [...currentStocks, ...rows]))
      setIsStockSearchLoaded(true)
    })

    return () => {
      isMounted = false
    }
  }, [apiStocks, isStockSearchLoaded, query])

  useEffect(() => {
    if (!activeTooltip) return

    const closeTooltip = () => setActiveTooltip(null)
    const closeTooltipOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setActiveTooltip(null)
    }

    // Defer so the opening tap/click does not immediately dismiss the tooltip.
    const timer = window.setTimeout(() => {
      document.addEventListener('click', closeTooltip)
    }, 0)
    document.addEventListener('keydown', closeTooltipOnEscape)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('click', closeTooltip)
      document.removeEventListener('keydown', closeTooltipOnEscape)
    }
  }, [activeTooltip])

  useEffect(() => {
    let isMounted = true

    if (!supabase) {
      return () => {
        isMounted = false
      }
    }
    const authClient = supabase
    const sessionRecovery = createReadRecovery({
      load: async () => {
        const result = await authClient.auth.getSession()
        const status = result.error?.status ?? 0
        if (result.error && (status === 0 || status >= 500 || [408, 429].includes(status))) throw result.error
        return result
      },
      isVisible: () => document.visibilityState === 'visible',
      onSuccess: ({ data }) => { void syncAuthUser(data.session?.user ?? null) },
      onError: () => { if (isMounted) setIsAccountConnectionDelayed(true) },
    })
    let syncingUserId: string | null | undefined

    const authErrorMessage = authCallbackMessage()
    const authSuccessMessage = authCallbackSuccessMessage()
    const syncAuthUser = async (user: User | null, keepLoginModal = false) => {
      if (!isMounted) return
      const nextUserId = user?.id ?? null
      if (syncingUserId === nextUserId && !keepLoginModal) return
      syncingUserId = nextUserId
      setIsRemoteDataReady(false)
      if (!user) {
        const storedTestSession = readStoredLocalTestSession()
        if (storedTestSession) {
          setUserSession(storedTestSession)
          setCanUseAccountSwitch(true)
          applyLocalTestSessionData(storedTestSession)
          setIsRemoteDataReady(true)
          return
        }
        setUserSession(null)
        setCanUseAccountSwitch(false)
        setWatchlist(readStoredWatchlist(null))
        setBoardPosts([])
        await loadServiceData(null)
        return
      }

      const nextSession = sessionFromSupabaseUser(user)
      const unsubscribeToken = pendingNotificationUnsubscribeToken()
      if (unsubscribeToken && processingUnsubscribeTokenRef.current === unsubscribeToken) return
      const storedTestSession = import.meta.env.DEV && isConfiguredAdminEmail(nextSession.email)
        ? readStoredLocalTestSession()
        : null
      if (unsubscribeToken && !storedTestSession) processingUnsubscribeTokenRef.current = unsubscribeToken
      const effectiveSession = storedTestSession ?? nextSession
      setUserSession(effectiveSession)
      setCanUseAccountSwitch(import.meta.env.DEV && isConfiguredAdminEmail(nextSession.email))
      if (hasAuthCallbackPayload()) {
        if (authSuccessMessage) {
          setAuthInfoMessage(authSuccessMessage)
          setIsLoginOpen(true)
        }
        clearAuthCallbackFromUrl()
      }
      if (hasNotificationSettingsDeepLink()) {
        setIsLoginOpen(true)
        setAuthMode('login')
        setAuthInfoMessage(unsubscribeToken ? '' : notificationSettingsDeepLinkMessage())
      } else if (!keepLoginModal && !authSuccessMessage) {
        setIsLoginOpen(false)
        setAuthMode('login')
      }
      localStorage.removeItem(LEGACY_AUTH_SESSION_STORAGE_KEY)
      if (!storedTestSession) {
        storeLocalTestSession(null, { allowProduction: true })
        await loadServiceData(nextSession)
        if (unsubscribeToken) {
          try {
            const { data: authData } = await authClient.auth.getSession()
            const response = await fetch('/api/notifications/unsubscribe', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${authData.session?.access_token ?? ''}`,
              },
              body: JSON.stringify({ token: unsubscribeToken }),
            })
            const result = await response.json().catch(() => ({})) as { error?: string; key?: string; ok?: boolean }
            if (!response.ok || !result.ok) throw new Error(result.error || '알림 해제를 완료하지 못했습니다.')
            await loadServiceData(nextSession)
            const preferenceName = result.key === 'weeklyTrendReport'
              ? '주간 트렌드 리포트'
              : result.key === 'earningsDayBefore'
                ? '실적 발표 전날 알림'
                : '이메일 알림'
            setAuthInfoMessage(`${preferenceName} 설정을 해제했습니다.`)
            setIsLoginOpen(true)
            const params = new URLSearchParams({ settings: 'notifications', notification: 'unsubscribed' })
            window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#home?${params.toString()}`)
          } catch (error) {
            processingUnsubscribeTokenRef.current = ''
            setAuthInfoMessage(error instanceof Error ? error.message : '알림 해제를 완료하지 못했습니다.')
            setIsLoginOpen(true)
          }
        }
        return
      }
      applyLocalTestSessionData(storedTestSession)
      setIsRemoteDataReady(true)
    }

    if (authErrorMessage) {
      Promise.resolve().then(() => {
        if (!isMounted) return
        setAuthMode('login')
        setAuthInfoMessage(authErrorMessage)
        setIsLoginOpen(true)
        clearAuthCallbackErrorFromUrl()
        authClient.auth.signOut().then(() => {
          void syncAuthUser(null, true)
        })
      })
    } else {
      void sessionRecovery.refresh()
    }

    const resumeSession = () => {
      if (document.visibilityState === 'visible') void sessionRecovery.refresh()
    }
    window.addEventListener('online', resumeSession)
    document.addEventListener('visibilitychange', resumeSession)

    const { data: authListener } = authClient.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        setAuthMode('reset')
        setLoginPassword('')
        setLoginPasswordConfirm('')
        setLoginError('')
        setAuthInfoMessage('')
        setIsLoginOpen(true)
      } else if (event === 'SIGNED_IN' && session?.user) {
        const successMessage = authCallbackSuccessMessage()
        if (successMessage) {
          setAuthInfoMessage(successMessage)
          setIsLoginOpen(true)
        }
        clearAuthCallbackFromUrl()
      }
      void syncAuthUser(session?.user ?? null, event === 'PASSWORD_RECOVERY')
    })

    return () => {
      isMounted = false
      sessionRecovery.stop()
      window.removeEventListener('online', resumeSession)
      document.removeEventListener('visibilitychange', resumeSession)
      authListener.subscription.unsubscribe()
    }
    // Supabase auth subscription is intentionally established once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!isAddingStock) return

    const closeInlineAddOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node

      if (inlineAddRef.current?.contains(target) || addStockButtonRef.current?.contains(target)) {
        return
      }

      setIsAddingStock(false)
    }

    document.addEventListener('mousedown', closeInlineAddOnOutsideClick)
    return () => document.removeEventListener('mousedown', closeInlineAddOnOutsideClick)
  }, [isAddingStock])

  useEffect(() => {
    if (!isWatchlistSortOpen) return

    const closeSortOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node
      if (watchlistSortMenuRef.current?.contains(target)) return
      setIsWatchlistSortOpen(false)
    }

    document.addEventListener('mousedown', closeSortOnOutsideClick)
    return () => document.removeEventListener('mousedown', closeSortOnOutsideClick)
  }, [isWatchlistSortOpen])

  const watchlistStocks = useMemo(
    () => watchlist
      .map((ticker) => resolveStockForTicker(ticker, apiStocks, apiSearchStocks))
      .filter((stock): stock is Stock => Boolean(stock)),
    [apiSearchStocks, apiStocks, watchlist],
  )

  const operatorFallbackTickers = useMemo(
    () => Array.from(new Set(systemTradeLogs.map((trade) => trade.ticker))).filter(Boolean),
    [systemTradeLogs],
  )
  const effectiveOperatorWatchlist = isSupabaseConfigured ? operatorWatchlist : operatorWatchlist.length > 0 ? operatorWatchlist : operatorFallbackTickers
  const operatorStocks = useMemo(
    () => effectiveOperatorWatchlist
      .map((ticker) => resolveStockForTicker(ticker, apiStocks, apiSearchStocks))
      .filter((stock): stock is Stock => Boolean(stock)),
    [apiSearchStocks, apiStocks, effectiveOperatorWatchlist],
  )

  const searchResults = useMemo(() => {
    const normalized = normalizeQuery(query)
    if (!normalized) return []

    return apiSearchStocks
      .map((stock) => ({ stock, rank: stockSearchRank(stock, normalized) }))
      .filter(({ rank }) => rank < 99)
      .sort((a, b) => a.rank - b.rank || a.stock.ticker.localeCompare(b.stock.ticker))
      .map(({ stock }) => stock)
  }, [apiSearchStocks, query])

  const trimmedLoginEmail = loginEmail.trim().toLowerCase()
  const isAdminUser = isConfiguredAdminEmail(userSession?.email)

  useEffect(() => {
    if (!isAdminUser) return undefined

    const timeoutId = window.setTimeout(() => {
      setCanUseAccountSwitch(true)
      void loadApiLogs()
    }, 0)

    return () => window.clearTimeout(timeoutId)
  }, [isAdminUser, userSession?.id])

  const effectiveViewMode = isAdminUser ? 'operator' : viewMode
  const isOperatorDataMode = effectiveViewMode === 'operator'
  const displayedInvestmentType = availableInvestmentType(investmentType)
  // Admins are forced into operator data, but the operator preview still needs profile-specific views.
  const shouldApplyInvestmentTypeView = serviceAvailability.swingMaintenance || isOperatorDataMode || !isAdminUser
  const isLongTermInvestor = shouldApplyInvestmentTypeView && displayedInvestmentType === 'long_term'
  const isPublicPortfolioView = isOperatorDataMode && !isAdminUser
  useEffect(() => {
    if (!isPublicPortfolioView) return
    const controller = new AbortController()
    setPublicOperatorError('')
    void fetch('/api/operator-portfolio', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('공수성가 계좌 설정을 불러오지 못했습니다.')
        const settings = normalizeContributionSettings(await response.json())
        if (!controller.signal.aborted) {
          setPublicOperatorSettings(settings)
          setContributionDraft((current) => current ? contributionSettingsDraftFrom(settings) : current)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setPublicOperatorError('공수성가 계좌 설정을 불러오지 못했습니다. 잠시 후 다시 열어 주세요.')
      })
    return () => controller.abort()
  }, [isPublicPortfolioView, contributionDraft !== null])
  const visibleContributionSettings = isPublicPortfolioView
    ? publicOperatorSettings ?? EMPTY_PUBLIC_CONTRIBUTION_SETTINGS
    : contributionSettings
  const portfolioAccountStorageKey = `${PORTFOLIO_ACCOUNT_STORAGE_KEY}:${effectiveViewMode}:${userSession?.id ?? 'guest'}`
  const portfolioAccountOrderKey = `${portfolioAccountStorageKey}:order`
  const storedPortfolioAccountOrder = useMemo<string[]>(() => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(portfolioAccountOrderKey) ?? '[]')
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
    } catch {
      return []
    }
  }, [portfolioAccountOrderKey])
  const portfolioAccountOrder = portfolioAccountOrders[portfolioAccountOrderKey] ?? storedPortfolioAccountOrder
  const orderPortfolioAccounts = useCallback((accounts: InvestmentAccount[]) => accounts.slice().sort((a, b) => {
    const rank = (id: string) => {
      const index = portfolioAccountOrder.indexOf(id)
      return index < 0 ? portfolioAccountOrder.length : index
    }
    return rank(a.id) - rank(b.id)
  }), [portfolioAccountOrder])
  const portfolioAccounts = useMemo(
    () => orderPortfolioAccounts(contributionSettingsDraftFrom(visibleContributionSettings).accounts),
    [orderPortfolioAccounts, visibleContributionSettings],
  )
  const storedPortfolioAccountId = useMemo(() => readSelectedPortfolioAccount(portfolioAccountStorageKey), [portfolioAccountStorageKey])
  const selectedPortfolioAccountId = portfolioAccountSelections[portfolioAccountStorageKey] ?? storedPortfolioAccountId
  const isAllPortfolioAccounts = selectedPortfolioAccountId === ALL_PORTFOLIO_ACCOUNTS_ID
  const selectedPortfolioAccount = isAllPortfolioAccounts
    ? { ...portfolioAccounts[0], id: ALL_PORTFOLIO_ACCOUNTS_ID, nickname: '통합 계좌' }
    : portfolioAccounts.find(({ id }) => id === (selectedPortfolioAccountId ?? 'default')) ?? portfolioAccounts[0]
  const portfolioAccountName = (trade: TradeLog) => portfolioAccounts.find(({ id }) => id === (trade.investmentAccountId ?? 'default'))?.nickname
    ?? trade.investmentAccountName ?? '기본 계좌'
  function movePortfolioAccount(id: string, targetId: string) {
    if (!contributionDraft) return
    const accounts = isPublicPortfolioView ? orderPortfolioAccounts(contributionDraft.accounts) : [...contributionDraft.accounts]
    const from = accounts.findIndex((account) => account.id === id)
    const to = accounts.findIndex((account) => account.id === targetId)
    if (from < 0 || to < 0 || from === to) return
    accounts.splice(to, 0, accounts.splice(from, 1)[0])
    if (!isPublicPortfolioView) {
      setContributionDraft((current) => current && { ...current, accounts })
      return
    }
    const order = accounts.map((account) => account.id)
    setPortfolioAccountOrders((current) => ({ ...current, [portfolioAccountOrderKey]: order }))
    try {
      localStorage.setItem(portfolioAccountOrderKey, JSON.stringify(order))
    } catch {
      // Reordering remains available when storage is blocked.
    }
  }
  const selectPortfolioAccount = (id: string) => {
    setSelectedHoldingTradeKeys([])
    setPortfolioAccountSelections((current) => ({ ...current, [portfolioAccountStorageKey]: id }))
    try {
      localStorage.setItem(portfolioAccountStorageKey, id)
    } catch {
      // The current selection still works when the browser blocks storage.
    }
  }
  const sourceTrades = isOperatorDataMode ? systemTradeLogs : personalTradeLogs
  const filterPortfolioInvestmentType = !isOperatorDataMode || shouldApplyInvestmentTypeView
  const useConfiguredInitialCash = Boolean(userSession || isOperatorDataMode)
  const portfolioDay = new Date().toISOString().slice(0, 10)
  const accountSummaries = useMemo(() => {
    const tradesByAccount = new Map<string, TradeLog[]>()
    for (const trade of sourceTrades) {
      if (filterPortfolioInvestmentType && !tradeMatchesInvestmentType(trade, displayedInvestmentType)) continue
      const accountId = trade.investmentAccountId ?? 'default'
      const trades = tradesByAccount.get(accountId)
      if (trades) trades.push(trade)
      else tradesByAccount.set(accountId, [trade])
    }
    return portfolioAccounts.map((account) => {
      const settings = account.id === 'default' ? visibleContributionSettings : {
        ...visibleContributionSettings,
        initialCapital: account.initialCapital ?? 0,
        amount: account.monthlyDeposit,
        frequency: account.frequency ?? 'monthly',
        monthOfYear: account.monthOfYear ?? 1,
        dayOfWeek: account.dayOfWeek ?? 1,
        dayOfMonth: account.dayOfMonth ?? 1,
      }
      return {
        account,
        nickname: account.nickname,
        summary: calculateAccountPortfolio(
          tradesByAccount.get(account.id) ?? [],
          apiStocks, apiMarketTrendRows, settings, displayedInvestmentType,
          useConfiguredInitialCash ? settings.initialCapital : 0, portfolioDay,
        ),
      }
    })
  }, [sourceTrades, filterPortfolioInvestmentType, portfolioAccounts, visibleContributionSettings,
    apiStocks, apiMarketTrendRows, displayedInvestmentType, useConfiguredInitialCash, portfolioDay])
  const selectedAccountId = selectedPortfolioAccount.id
  const portfolioSummary = useMemo(() => isAllPortfolioAccounts
    ? combineAccountPortfolios(accountSummaries.map(({ summary }) => summary))
    : accountSummaries.find(({ account }) => account.id === selectedAccountId)!.summary,
  [accountSummaries, isAllPortfolioAccounts, selectedAccountId])
  const visibleAccountReturns = isLongTermInvestor ? (() => {
    const totals = accountSummaries.reduce((total, { summary }) => ({
      principal: total.principal + summary.cumulativeInvestmentAmount,
      profit: total.profit + summary.profitAmount,
    }), { principal: 0, profit: 0 })
    const formatRate = (profit: number, principal: number) => {
      if (principal <= 0) return '—'
      const rate = profit / principal * 100
      return `${rate >= 0 ? '+' : ''}${rate.toFixed(1)}%`
    }
    return [
      `전체 ${formatRate(totals.profit, totals.principal)}`,
      ...accountSummaries.map(({ nickname, summary }) => (
        `${nickname} ${formatRate(summary.profitAmount, summary.cumulativeInvestmentAmount)}`
      )),
    ].join(' · ')
  })() : ''
  const scopedTrades: TradeLog[] = portfolioSummary.trades
  const scopedOpenTrades = useMemo(() => scopedTrades.filter((trade) => trade.status === '보유 중'), [scopedTrades])
  const visibleProfileTrades = scopedTrades
  const filteredTrades = useMemo(() => {
    const tradeSignalOrder = new Map(visibleProfileTrades.map((trade, index) => [tradeKey(trade), index]))
    return visibleProfileTrades
      .filter((trade) => selectedStrategy === '전체' || tradeStrategyCode(trade.strategy, displayedInvestmentType) === selectedStrategy)
      .sort((a, b) => compareTradeSignals(a, b, sortDirection, tradeSignalOrder.get(tradeKey(a)), tradeSignalOrder.get(tradeKey(b))))
  }, [visibleProfileTrades, selectedStrategy, displayedInvestmentType, sortDirection])
  const displayedTradeRows = filteredTrades.map((trade, index) => ({
    trade,
    rowNumber: index + 1,
  }))
  const activeStrategyFilters = strategyFiltersByInvestmentType[displayedInvestmentType]
  const visibleWinRates = [
    formatWinRate('통합', scopedTrades),
    ...activeStrategyFilters
      .map((code) => formatWinRate(code, scopedTrades.filter((trade) => tradeStrategyCode(trade.strategy, displayedInvestmentType) === code))),
  ].join(', ')
  const longTermCriteriaLine = '계좌별로 지정한 종목을 정기적으로 모으고, 매수 내역을 전략별로 기록합니다.'
  const investingDays = daysFromFirstTrade(visibleProfileTrades)
  const [, cashFxQuote, cashFxDate] = apiMarketSnapshot.find(([label]) => label === '원·달러 환율') ?? []
  const cashFxRate = Number(cashFxQuote?.replaceAll(',', ''))
  const cashAccount = contributionDraft?.accounts.find(({ id }) => id === cashAccountId)
  const cashDraft = cashAccount && cashAccount.id !== 'default' ? {
    initialCapital: String(cashAccount.initialCapital ?? 0),
    frequency: cashAccount.frequency ?? 'monthly',
    amount: String(cashAccount.monthlyDeposit),
    dayOfWeek: String(cashAccount.dayOfWeek ?? 1),
    monthOfYear: String(cashAccount.monthOfYear ?? 1),
    dayOfMonth: String(cashAccount.dayOfMonth ?? 1),
  } : contributionDraft
  const contributionDayValidationMessage = cashDraft && cashDraft.frequency !== 'weekly' ? contributionDayMessage(cashDraft.dayOfMonth) : ''
  const isContributionDayInvalid = Boolean(contributionDayValidationMessage
    && !contributionDayValidationMessage.includes('없는 달') && !contributionDayValidationMessage.includes('윤년'))
  const legacyDayMessage = contributionDraft?.frequency !== 'weekly' && contributionDraft ? contributionDayMessage(contributionDraft.dayOfMonth) : ''
  const collectingSettings = contributionSettingsMode === 'investment' && isLongTermInvestor
  const invalidCollecting = contributionDraft?.accounts.some(({ collecting = [] }) => collecting.length > 0 && (
    collecting.some(({ ticker, percent }) => !/^[A-Z0-9.^=-]+$/.test(ticker) || !Number.isInteger(percent) || percent < 1 || percent > 100)
    || new Set(collecting.map(({ ticker }) => ticker)).size !== collecting.length
    || collecting.reduce((sum, { percent }) => sum + percent, 0) !== 100))
  const isContributionSaveDisabled = (collectingSettings && Boolean(invalidCollecting)) || (contributionSettingsMode === 'cash' && (isContributionDayInvalid
    || Boolean(legacyDayMessage && !legacyDayMessage.includes('없는 달') && !legacyDayMessage.includes('윤년'))
    || Boolean(contributionDraft?.accounts.some((account) => !account.nickname.trim()
      || (account.id !== 'default' && account.frequency !== 'weekly' && !/^(?:[1-9]|[12][0-9]|3[01])$/.test(String(account.dayOfMonth ?? 1)))))))
  const canEditContributionSettings = Boolean(isRemoteDataReady && userSession && (!isOperatorDataMode || isAdminUser))
  const canManageHoldingTrades = isRemoteDataReady && (effectiveViewMode === 'personal' || isAdminUser)
  const activeAllocation = contributionDraft?.allocationByInvestmentType[displayedInvestmentType]
  const displayedAllocationSettings = contributionSettings.allocationByInvestmentType[displayedInvestmentType]
  const displayedAllocationLabel = displayedInvestmentType === 'swing' ? '스윙 투자' : '가치 투자'
  const displayedAllocationDescription = displayedInvestmentType === 'swing'
    ? '스윙 투자는 신호가 잡힌 순서대로 제한된 슬롯에 집중 배분합니다. 매도되어 슬롯이 비면 다음 새 매수 신호에서 현금 기준 비중을 다시 계산합니다.'
    : '가치 투자는 여러 종목을 오래 가져가는 전제로 슬롯을 넓게 나눕니다. 보유 중인 신호만 집계하고, 새 매수 신호가 들어올 때 빈 슬롯 비중만큼 배정합니다.'
  const displayedAllocationSummary = allocationSummaryText(displayedAllocationSettings)
  const investedPrincipalAmount = portfolioSummary.totalAsset - portfolioSummary.profitAmount
  const assetSummaryItems: Array<{
    label: string
    value: string
    action?: () => void
    clickable?: boolean
    strong?: boolean
    tone?: string
    detail?: string
    detailTooltipRows?: Array<{ label: string; value: string }>
  }> = [
    {
      label: '보유 현금',
      value: formatKrwAmount(portfolioSummary.cash),
      action: openContributionSettings,
      clickable: isPublicPortfolioView || canEditContributionSettings || (import.meta.env.DEV && !isOperatorDataMode),
    },
    {
      label: '평가액',
      value: formatKrwAmount(portfolioSummary.positionValue),
      detail: `매수원금 ${formatKrwAmount(portfolioSummary.openInvestmentAmount)} · 평가손익 ${formatKrwAmount(portfolioSummary.unrealizedProfitAmount)}`,
      detailTooltipRows: [
        { label: '매수원금', value: formatKrwAmount(portfolioSummary.openInvestmentAmount) },
        { label: '평가손익', value: formatKrwAmount(portfolioSummary.unrealizedProfitAmount) },
        { label: '평가액', value: formatKrwAmount(portfolioSummary.positionValue) },
      ],
      action: openInvestmentAllocationSettings,
      clickable: isPublicPortfolioView || canEditContributionSettings,
    },
    {
      label: '예상 손익',
      value: `${formatKrwAmount(portfolioSummary.profitAmount)} (${portfolioSummary.profitRate >= 0 ? '+' : ''}${portfolioSummary.profitRate.toFixed(1)}%)`,
      detail: `실현 ${formatKrwAmount(portfolioSummary.realizedProfitAmount)} · 평가 ${formatKrwAmount(portfolioSummary.unrealizedProfitAmount)}`,
      detailTooltipRows: [
        { label: '실현손익', value: formatKrwAmount(portfolioSummary.realizedProfitAmount) },
        { label: '평가손익', value: formatKrwAmount(portfolioSummary.unrealizedProfitAmount) },
      ],
      tone: tradeProfitClass(portfolioSummary.profitAmount),
    },
    {
      label: '총 자산',
      value: formatKrwAmount(portfolioSummary.totalAsset),
      detail: `보유현금 ${formatKrwAmount(portfolioSummary.cash)} · 평가액 ${formatKrwAmount(portfolioSummary.positionValue)} · 투입원금 ${formatKrwAmount(investedPrincipalAmount)}`,
      detailTooltipRows: [
        { label: '보유현금', value: formatKrwAmount(portfolioSummary.cash) },
        { label: '평가액', value: formatKrwAmount(portfolioSummary.positionValue) },
        { label: '투입원금', value: formatKrwAmount(investedPrincipalAmount) },
        { label: '총자산', value: formatKrwAmount(portfolioSummary.totalAsset) },
      ],
      strong: true,
    },
  ]
  const visibleGnbMenus = isAdminUser ? adminGnbMenus : gnbMenus
  const currentActivePage = (() => {
    if ((!isAdminUser || !isRemoteDataReady) && (activePage === 'board' || activePage === 'admin-logs' || activePage === 'dashboard')) return 'home'
    if (!ADMIN_BOARD_FEATURE_ENABLED && activePage === 'board') return 'home'
    return activePage
  })()
  const homeSheetResetKey = `${currentActivePage}-${effectiveViewMode}-${displayedInvestmentType}-${userSession?.id ?? 'guest'}`
  const refreshPageData = async () => {
    const data = await fetchAppData<Stock, ValuationMetric, MarketEventGroup, MarketTrendRow, TradeLog>()
    applyLoadedData(data)
    await loadServiceData(userSession)
    if (currentActivePage === 'admin-logs' && isAdminUser) {
      await loadApiLogs()
    }
  }

  const resetPullRefresh = () => {
    pullRefreshStartYRef.current = null
    pullRefreshDistanceRef.current = 0
    setPullRefreshDistance(0)
  }

  const startPullRefresh = (event: TouchEvent<HTMLElement>) => {
    if (isPullRefreshing || event.touches.length !== 1 || window.scrollY > 0) return
    if (!isMobilePullRefreshViewport() || isInteractivePullRefreshTarget(event.target)) return
    pullRefreshStartYRef.current = event.touches[0].clientY
  }

  const movePullRefresh = (event: TouchEvent<HTMLElement>) => {
    const startY = pullRefreshStartYRef.current
    if (startY === null || event.touches.length !== 1) return
    if (window.scrollY > 0) {
      resetPullRefresh()
      return
    }

    const deltaY = event.touches[0].clientY - startY
    if (deltaY <= 0) {
      pullRefreshDistanceRef.current = 0
      setPullRefreshDistance(0)
      return
    }

    if (deltaY > 8) event.preventDefault()
    const nextDistance = Math.min(PULL_REFRESH_MAX_DISTANCE, deltaY * 0.55)
    pullRefreshDistanceRef.current = nextDistance
    setPullRefreshDistance(nextDistance)
  }

  const finishPullRefresh = () => {
    const shouldRefresh = pullRefreshDistanceRef.current >= PULL_REFRESH_TRIGGER_DISTANCE
    pullRefreshStartYRef.current = null
    if (isPullRefreshing) return
    if (!shouldRefresh) {
      pullRefreshDistanceRef.current = 0
      setPullRefreshDistance(0)
      return
    }

    pullRefreshDistanceRef.current = PULL_REFRESH_TRIGGER_DISTANCE
    setPullRefreshDistance(PULL_REFRESH_TRIGGER_DISTANCE)
    setIsPullRefreshing(true)
    void Promise.all([refreshPageData(), wait(420)]).finally(() => {
      setIsPullRefreshing(false)
      resetPullRefresh()
    })
  }

  useLayoutEffect(() => {
    resetHomeSheetScroll()
  }, [currentActivePage, displayedInvestmentType, effectiveViewMode, userSession?.id])
  const isLoginEmailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedLoginEmail)
  const shouldShowEmailValidation = loginEmail.trim().length > 0 && !isLoginEmailValid
  const shouldShowPasswordValidation = loginPassword.trim().length > 0 && loginPassword.trim().length < 8
  const shouldShowPasswordConfirmValidation = (authMode === 'signup' || authMode === 'reset')
    && loginPasswordConfirm.trim().length > 0
    && loginPassword.trim() !== loginPasswordConfirm.trim()
  const isAuthSubmitDisabled = authMode === 'recover'
    ? !isLoginEmailValid || isRecoverySent
    : authMode === 'reset'
      ? loginPassword.trim().length < 8 || loginPasswordConfirm.trim().length < 8 || loginPassword.trim() !== loginPasswordConfirm.trim()
      : authMode === 'signup'
        ? !isLoginEmailValid || loginPassword.trim().length < 8 || loginPasswordConfirm.trim().length < 8 || loginPassword.trim() !== loginPasswordConfirm.trim()
        : !isLoginEmailValid || loginPassword.trim().length < 8
  const serviceStatusMessage = !isSupabaseConfigured
    ? (import.meta.env.DEV
      ? 'Supabase 프로젝트 URL과 anon key를 .env에 입력해 주세요.'
      : '일시적으로 로그인을 사용할 수 없습니다. 잠시 후 다시 시도해 주세요.')
    : !isRemoteDataReady
      ? '계정 데이터를 불러오는 중입니다.'
      : ''
  const canUseLocalAuthBypass = import.meta.env.DEV
  const shouldShowInvestmentProfileOnboarding = Boolean(isRemoteDataReady && userSession && !isAdminUser && !investmentType && !isLoginOpen)

  const markViewModeHintSeen = () => {
    localStorage.setItem(VIEW_MODE_HINT_STORAGE_KEY, 'true')
    setShowViewModeHint(false)
  }

  const changeViewMode = (nextViewMode: 'personal' | 'operator') => {
    if (isAdminUser && nextViewMode === 'personal') return
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, nextViewMode)
    setViewMode(nextViewMode)
    setSelectedTickers([])
    setSelectedHoldingTradeKeys([])
    markViewModeHintSeen()
    resetHomeSheetScroll()
  }

  const openLoginForAddStock = () => {
    setIsAddingStock(false)
    setAuthMode('login')
    setIsRecoverySent(false)
    setLoginError('')
    setIsLoginOpen(true)
  }

  const requestAddStock = () => {
    if (!userSession) {
      openLoginForAddStock()
      return
    }

    setIsAddingStock((value) => !value)
  }

  const refreshAddedWatchlistStock = async (ticker: string) => {
    if (!isAdminUser || !supabase) return
    try {
      const { data: authData } = await supabase.auth.getSession()
      const accessToken = authData.session?.access_token
      await refreshAppData([ticker], accessToken, 'valuation')
      setRefreshDataMessage(`${ticker} 산업군/가치 데이터 갱신 워크플로를 실행했습니다.`)
      void recordRefreshDataLogs('success', `${ticker} 관심종목 추가 후 산업군/가치 데이터 갱신을 실행했습니다.`, { tickers: [ticker], scope: 'valuation' })
    } catch (error) {
      void recordRefreshDataLogs('failure', error instanceof Error ? error.message : `${ticker} 산업군/가치 데이터 갱신 실행에 실패했습니다.`, { tickers: [ticker], scope: 'valuation' })
    }
  }

  // 관심종목 추가의 코어 로직. 검색창 UI를 건드리지 않아 보유 종목 직접 추가 등에서도 재사용한다.
  const addTickerToWatchlist = (ticker: string) => {
    resetSyncGenerationRef.current += 1

    const stockToAdd = resolveStockForTicker(ticker, apiStocks, apiSearchStocks)
    if (stockToAdd) {
      setApiStocks((currentStocks) => mergeStocks(currentStocks, [stockToAdd]))
    }
    const resolvedTicker = stockToAdd?.ticker ?? ticker

    if (isOperatorDataMode) {
      const isNewTicker = !operatorWatchlist.includes(resolvedTicker)
      const nextWatchlist = operatorWatchlist.includes(resolvedTicker)
        ? operatorWatchlist
        : [...operatorWatchlist, resolvedTicker]
      const nextWatchlistByType = watchlistByTypeWithActive(operatorWatchlistByType, displayedInvestmentType, nextWatchlist)
      setOperatorWatchlist(nextWatchlist)
      setOperatorWatchlistByType(nextWatchlistByType)
      storeOperatorWatchlistByType(nextWatchlistByType)
      void persistWatchlist('operator', nextWatchlist, userSession, nextWatchlistByType).then((result) => {
        notifyWatchlistPersistFailure(result)
        if (result.ok && isNewTicker) void refreshAddedWatchlistStock(resolvedTicker)
      })
    } else {
      const isNewTicker = !watchlist.includes(resolvedTicker)
      const nextWatchlist = watchlist.includes(resolvedTicker) ? watchlist : [...watchlist, resolvedTicker]
      const nextWatchlistByType = watchlistByTypeWithActive(personalWatchlistByType, displayedInvestmentType, nextWatchlist)
      setWatchlist(nextWatchlist)
      setPersonalWatchlistByType(nextWatchlistByType)
      if (userSession) storePersonalWatchlistByType(userSession, nextWatchlistByType)
      void persistWatchlist('personal', nextWatchlist, userSession, nextWatchlistByType).then((result) => {
        notifyWatchlistPersistFailure(result)
        if (result.ok && isNewTicker) void refreshAddedWatchlistStock(resolvedTicker)
      })
    }
  }

  const addToWatchlist = async (ticker: string) => {
    if (!userSession) {
      openLoginForAddStock()
      return
    }

    const targetWatchlist = isOperatorDataMode ? operatorWatchlist : watchlist
    if (targetWatchlist.length >= MAX_WATCHLIST_ITEMS) {
      setIsAddingStock(true)
      return
    }

    addTickerToWatchlist(ticker)
    setQuery('')
    setIsAddingStock(true)
  }

  const removeSelectedStocks = async () => {
    let result: WatchlistPersistResult
    if (isOperatorDataMode) {
      const nextWatchlist = operatorWatchlist.filter((ticker) => !selectedTickers.includes(ticker))
      const nextWatchlistByType = watchlistByTypeWithActive(operatorWatchlistByType, displayedInvestmentType, nextWatchlist)
      setOperatorWatchlist(nextWatchlist)
      setOperatorWatchlistByType(nextWatchlistByType)
      storeOperatorWatchlistByType(nextWatchlistByType)
      result = await persistWatchlist('operator', nextWatchlist, userSession, nextWatchlistByType)
    } else {
      const nextWatchlist = watchlist.filter((ticker) => !selectedTickers.includes(ticker))
      const nextWatchlistByType = watchlistByTypeWithActive(personalWatchlistByType, displayedInvestmentType, nextWatchlist)
      setWatchlist(nextWatchlist)
      setPersonalWatchlistByType(nextWatchlistByType)
      if (userSession) storePersonalWatchlistByType(userSession, nextWatchlistByType)
      result = await persistWatchlist('personal', nextWatchlist, userSession, nextWatchlistByType)
    }
    notifyWatchlistPersistFailure(result)
    setSelectedTickers([])
  }

  const toggleSelectedTicker = (ticker: string) => {
    setSelectedTickers((current) => (
      current.includes(ticker)
        ? current.filter((item) => item !== ticker)
        : [...current, ticker]
    ))
  }

  const toggleSelectAllTickers = (tickers: string[]) => {
    setSelectedTickers((current) => (
      tickers.length > 0 && tickers.every((ticker) => current.includes(ticker)) ? [] : tickers
    ))
  }

  const closeOperatorImportModal = () => {
    setIsOperatorImportOpen(false)
    setOperatorImportTickers([])
  }

  const toggleSelectedHoldingTrade = (key: string) => {
    setSelectedHoldingTradeKeys((current) => (
      current.includes(key)
        ? current.filter((item) => item !== key)
        : [...current, key]
    ))
  }

  const toggleSelectAllHoldingTrades = (keys: string[]) => {
    setSelectedHoldingTradeKeys((current) => (
      keys.length > 0 && keys.every((key) => current.includes(key)) ? [] : keys
    ))
  }

  const commitPersonalTradeLogs = (updater: (current: TradeLog[]) => TradeLog[]) => {
    setPersonalTradeLogs((current) => {
      const next = updater(current)
      void persistPortfolioState(next, contributionSettings)
      return next
    })
  }

  const saveAdminSystemTradeLogs = async (nextTrades: TradeLog[]) => {
    if (!supabase) {
      throw new Error('Supabase 연결값이 설정되지 않았습니다.')
    }

    const { data: authData } = await supabase.auth.getSession()
    const saved = await saveTradeLogs(nextTrades, apiMetas.tradeLogs, {
      accessToken: authData.session?.access_token,
    })
    setSystemTradeLogs(saved.rows)
    setApiMetas((current) => ({ ...current, tradeLogs: saved.meta }))
    setRefreshDataMessage('보유 종목 변경이 반영됐습니다.')
  }

  const commitManagedHoldingTradeLogs = async (
    updater: (current: TradeLog[]) => TradeLog[],
    mergeBeforeUpdate = false,
  ) => {
    if (isAdminUser && isOperatorDataMode) {
      const nextTrades = updater(systemTradeLogs)
      if (import.meta.env.DEV || isLocalTestSession(userSession)) {
        setSystemTradeLogs(nextTrades)
        setRefreshDataMessage('로컬 테스트용으로 보유 종목 변경이 반영됐습니다.')
        return
      }
      setIsSavingTradeLogs(true)
      try {
        await saveAdminSystemTradeLogs(nextTrades)
      } catch (error) {
        setRefreshDataMessage(error instanceof Error ? error.message : '트레이딩 로그 저장에 실패했습니다.')
        throw error
      } finally {
        setIsSavingTradeLogs(false)
      }
      return
    }

    if (mergeBeforeUpdate) {
      setIsSavingTradeLogs(true)
      try {
        const nextTrades = await persistPortfolioState(personalTradeLogs, contributionSettings, userSession, updater)
        setPersonalTradeLogs(nextTrades)
      } finally {
        setIsSavingTradeLogs(false)
      }
    } else {
      commitPersonalTradeLogs(updater)
    }
  }

  function updateCashAccount(id: string, change: Partial<InvestmentAccount>) {
    if (isPublicPortfolioView) return
    setContributionDraft((current) => current && ({
      ...current,
      accounts: current.accounts.map((account) => account.id === id ? { ...account, ...change } : account),
    }))
  }

  function updateCashDraft(field: 'initialCapital' | 'frequency' | 'amount' | 'dayOfWeek' | 'dayOfMonth' | 'monthOfYear', value: string) {
    if (!cashAccount || cashAccount.id === 'default') {
      setContributionDraft((current) => current && ({ ...current, [field]: value }))
    } else if (field === 'frequency') {
      updateCashAccount(cashAccount.id, { frequency: value === 'weekly' ? 'weekly' : value === 'yearly' ? 'yearly' : 'monthly' })
    } else {
      const amount = Number(value)
      if (Number.isSafeInteger(amount)) {
        updateCashAccount(cashAccount.id, { [field === 'amount' ? 'monthlyDeposit' : field]: amount })
      }
    }
  }

  const cashAccountLimit = (contributionDraft?.accounts.length ?? 0) >= 5

  function addCashAccount() {
    if (isPublicPortfolioView || cashAccountLimit) return
    const id = crypto.randomUUID()
    setContributionDraft((current) => current && current.accounts.length < 5 ? {
      ...current,
      accounts: [...current.accounts, {
        id, nickname: '', accountNumber: '', type: '일반증권', monthlyDeposit: 0, buyTiming: '월초',
      }],
    } : current)
    setCashAccountId(id)
  }

  function cancelCollectingAccountAdd() {
    if (collectingAccountReturnId === null) return
    setContributionDraft((current) => current && {
      ...current, accounts: current.accounts.filter(({ id }) => id !== cashAccountId),
    })
    setCashAccountId(collectingAccountReturnId)
    setCollectingAccountReturnId(null)
  }

  function openContributionSettings() {
    setCollectingAccountReturnId(null)
    setCashAccountId('')
    setContributionSettingsMode('cash')
    setContributionDraft({
      ...contributionSettingsDraftFrom(visibleContributionSettings),
      accounts: portfolioAccounts,
    })
  }

  function openInvestmentAllocationSettings() {
    setCollectingAccountReturnId(null)
    setCashAccountId(isAllPortfolioAccounts ? '' : selectedPortfolioAccount.id)
    setContributionSettingsMode(isAllPortfolioAccounts ? 'cash' : 'investment')
    setContributionDraft({
      ...contributionSettingsDraftFrom(visibleContributionSettings),
      accounts: portfolioAccounts,
    })
  }

  const saveContributionSettings = () => {
    if (isPublicPortfolioView || !contributionDraft || isContributionSaveDisabled) return
    const dayMessage = contributionDayMessage(contributionDraft.dayOfMonth)
    if (contributionSettingsMode === 'cash' && contributionDraft.frequency !== 'weekly' && dayMessage && !dayMessage.includes('없는 달') && !dayMessage.includes('윤년')) {
      return
    }
    const dayOfMonth = Number(contributionDraft.dayOfMonth)
    const nextSettings = {
      accounts: normalizeInvestmentAccounts(contributionDraft.accounts),
      collectingSince: contributionSettings.collectingSince ?? (collectingSettings ? new Date().toISOString() : undefined),
      initialCapital: parseAmountValue(contributionDraft.initialCapital) ?? DEFAULT_CONTRIBUTION_SETTINGS.initialCapital,
      frequency: contributionDraft.frequency,
      amount: parseAmountValue(contributionDraft.amount) ?? 0,
      dayOfWeek: Number(contributionDraft.dayOfWeek),
      dayOfMonth,
      monthOfYear: Number(contributionDraft.monthOfYear),      allocationByInvestmentType: {
        swing: normalizeAllocationSettings({
          slotCount: Number(contributionDraft.allocationByInvestmentType.swing.slotCount),
          slotPercents: contributionDraft.allocationByInvestmentType.swing.slotPercents.map((value) => Number(value)),
          megaTrendOnly: contributionDraft.allocationByInvestmentType.swing.megaTrendOnly,
        }, 'swing'),
        long_term: normalizeAllocationSettings({
          slotCount: Number(contributionDraft.allocationByInvestmentType.long_term.slotCount),
          slotPercents: contributionDraft.allocationByInvestmentType.long_term.slotPercents.map((value) => Number(value)),
          megaTrendOnly: contributionDraft.allocationByInvestmentType.long_term.megaTrendOnly,
        }, 'long_term'),
      },
    }
    setContributionSettings(nextSettings)
    // The saved account array now carries the order from the settings list.
    setPortfolioAccountOrders((current) => ({ ...current, [portfolioAccountOrderKey]: [] }))
    try {
      localStorage.removeItem(portfolioAccountOrderKey)
    } catch {
      // Browser storage may be unavailable.
    }
    if (collectingSettings && cashAccount) {
      selectPortfolioAccount(cashAccount.id)
    }
    void persistPortfolioState(personalTradeLogs, nextSettings)
    setContributionDraft(null)
  }

  const removeSelectedHoldingTrades = async () => {
    if (selectedHoldingTradeKeys.length === 0 || isSavingTradeLogs) return
    try {
      if (!(isAdminUser && isOperatorDataMode)) {
        // 저장 병합 시 서버 자동 기록 엔진이 방금 삭제한 항목을 되살리지 않게 기록한다.
        for (const key of selectedHoldingTradeKeys) deletedPersonalTradeKeysRef.current.add(key)
      }
      await commitManagedHoldingTradeLogs((current) => current.filter((trade) => !selectedHoldingTradeKeys.includes(tradeKey(trade))))
      setSelectedHoldingTradeKeys([])
      setIsHoldingDeleteConfirmOpen(false)
    } catch {
      // The user-facing save error is surfaced in the refresh message area.
    }
  }

  const openManualHoldingModal = () => {
    if (!userSession) {
      openLoginForAddStock()
      return
    }
    setManualHoldingDraft({ ticker: '', buyDate: todayTradeDateString(), buyPrice: '', strategy: '1' })
  }

  const updateManualHoldingDraft = (field: keyof ManualHoldingDraft, value: string) => {
    setManualHoldingDraft((current) => (current ? { ...current, [field]: value } : current))
  }

  const manualInvestmentAccounts = contributionSettings.accounts?.length
    ? contributionSettings.accounts
    : [{ id: 'default', nickname: '기본 계좌' }]
  const manualInvestmentAccount = manualInvestmentAccounts.find(({ id }) => id === manualHoldingDraft?.investmentAccountId)
    ?? manualInvestmentAccounts.find(({ id }) => id === selectedPortfolioAccount.id) ?? manualInvestmentAccounts[0]
  const manualHoldingResolved = manualHoldingDraft
    ? resolveStockForTicker(manualHoldingDraft.ticker, apiStocks, apiSearchStocks)
    : null
  const manualHoldingRiskBlockReason = displayedInvestmentType === 'swing' && manualHoldingResolved?.ticker
    ? manualSwingEntryBlockReason(
      manualHoldingResolved,
      scopedOpenTrades,
      [...apiStocks, ...apiSearchStocks],
      contributionSettings.allocationByInvestmentType.swing.slotCount,
    )
    : ''
  const isManualHoldingReady = manualHoldingDraft !== null
    && manualHoldingDraft.ticker.trim().length > 0
    && (parsePriceValue(manualHoldingDraft.buyPrice) ?? 0) > 0
    && !Number.isNaN(parseTradeDate(manualHoldingDraft.buyDate))
    && (manualHoldingDraft.strategy !== '6' || ((parsePriceValue(manualHoldingDraft.supportStopPrice ?? '') ?? 0) >= (parsePriceValue(manualHoldingDraft.buyPrice) ?? 0) * 0.92 && (parsePriceValue(manualHoldingDraft.supportStopPrice ?? '') ?? 0) < (parsePriceValue(manualHoldingDraft.buyPrice) ?? 0)))
    && (!isLongTermInvestor || (parseAmountValue(manualHoldingDraft.collectingAmount ?? '') ?? 0) > 0)
    && !manualHoldingRiskBlockReason

  const confirmManualHoldingAdd = async () => {
    if (!manualHoldingDraft || !isManualHoldingReady || isSavingTradeLogs) return

    const resolved = resolveStockForTicker(manualHoldingDraft.ticker, apiStocks, apiSearchStocks)
    const resolvedTicker = resolved.ticker
    const buyPriceValue = parsePriceValue(manualHoldingDraft.buyPrice) ?? 0
    const newTrade: TradeLog = {
      slotId: `manual_${resolvedTicker}_${displayedInvestmentType}_${manualHoldingDraft.strategy}_${Date.now()}`,
      investmentType: displayedInvestmentType,
      ticker: resolvedTicker,
      name: resolved.name || resolvedTicker,
      market: resolved.market,
      currentPrice: resolved.currentPrice && resolved.currentPrice !== '-' ? resolved.currentPrice : undefined,
      strategy: manualHoldingDraft.strategy === STRATEGY_FREE_SELECT_VALUE
        ? STRATEGY_FREE_LOG_LABEL
        : isLongTermInvestor
          ? manualHoldingDraft.strategy === '3' ? strategyDisplayName('1')
            : manualHoldingDraft.strategy === '4' ? strategyDisplayName('2')
              : longTermStrategyNames[manualHoldingDraft.strategy]
          : strategyDisplayName(manualHoldingDraft.strategy),
      buyDate: normalizeTradeDateInput(manualHoldingDraft.buyDate),
      buyPrice: '',
      sellDate: '-',
      sellPrice: '-',
      returnPct: 0,
      holdingDays: '-',
      status: '보유 중',
      ...(isLongTermInvestor ? {
        collectingEntry: true,
        collectingRecordedAt: new Date().toISOString(),
        investmentAccountId: manualInvestmentAccount.id,
        investmentAccountName: manualInvestmentAccount.nickname,
        investmentAmount: parseAmountValue(manualHoldingDraft.collectingAmount ?? '') ?? 0,
      } : {}),
      manualEntry: true,
    }
    newTrade.buyPrice = formatTradePrice(newTrade, buyPriceValue, manualHoldingDraft.buyPrice)
    if (manualHoldingDraft.strategy === '5' || manualHoldingDraft.strategy === '6') {
      newTrade.supportStopPrice = manualHoldingDraft.strategy === '5' ? buyPriceValue * .92 : parsePriceValue(manualHoldingDraft.supportStopPrice ?? '') ?? undefined
      newTrade.supportLevel = manualHoldingDraft.strategy === '5' ? '매수가 -8%' : '직접 입력한 진입 시 고정 손절가'
      newTrade.entrySessionDate = newTrade.buyDate
    }
    if (displayedInvestmentType === 'swing') {
      newTrade.riskGroup = swingRiskGroupForFields(resolvedTicker, resolved.name, resolved.industry)
      newTrade.recommendedAllocationPercent = isLeveragedEtfFields(resolvedTicker, resolved.name, resolved.industry)
        ? 5
        : (displayedAllocationSettings.slotPercents[0] ?? 10)
      newTrade.allocationStatus = '진입 가능'
    }

    try {
      await commitManagedHoldingTradeLogs((current) => [...current, newTrade])
      // 관심종목에 없으면 자동으로 추가한다. 관심종목에 있어야 매수 신호·데이터 갱신이 유지된다.
      const targetWatchlist = isOperatorDataMode ? operatorWatchlist : watchlist
      if (!targetWatchlist.includes(resolvedTicker) && targetWatchlist.length < MAX_WATCHLIST_ITEMS) {
        addTickerToWatchlist(resolvedTicker)
      }
      setManualHoldingDraft(null)
    } catch {
      // The user-facing save error is surfaced in the refresh message area.
    }
  }

  const openHoldingEditModal = () => {
    setHoldingEditError('')
    setHoldingEditDrafts(scopedOpenTrades.filter((trade) => selectedHoldingTradeKeys.includes(tradeKey(trade))).map((trade) => ({
      trade,
      buyPrice: trade.buyPrice === '-' ? '' : trade.buyPrice,
      buyQuantity: null,
    })))
  }

  const holdingEditRows = holdingEditDrafts.map((draft) => ({ draft, ...holdingEditValues(draft, cashFxRate) }))
  const isHoldingEditReady = holdingEditRows.some(({ edit }) => edit !== null)
    && holdingEditRows.every(({ isEdited, edit }) => !isEdited || edit !== null)

  const confirmHoldingEdit = async () => {
    if (!canManageHoldingTrades || !isHoldingEditReady || isSavingTradeLogs) return

    const edits = new Map(holdingEditRows.flatMap(({ draft, edit }) => edit ? [[tradeKey(draft.trade), edit] as const] : []))
    setHoldingEditError('')
    try {
      await commitManagedHoldingTradeLogs((current) => {
        const openKeys = new Set(current.filter((trade) => isOpenTradeStatus(trade.status)).map(tradeKey))
        if ([...edits.keys()].some((key) => !openKeys.has(key))) {
          throw new Error('보유 상태가 바뀐 종목이 있습니다. 새로고침 후 다시 선택해 주세요.')
        }
        return current.map((trade) => {
          const edit = edits.get(tradeKey(trade))
          return edit ? { ...trade, ...edit } : trade
        })
      }, true)
      setHoldingEditDrafts([])
      setSelectedHoldingTradeKeys([])
    } catch (error) {
      setHoldingEditError(error instanceof Error ? error.message : '보유 종목을 저장하지 못했습니다. 다시 시도해 주세요.')
    }
  }

  const openHoldingLiquidationModal = () => {
    const targetTrades = scopedOpenTrades.filter((trade) => (
      trade.status === '보유 중' && selectedHoldingTradeKeys.includes(tradeKey(trade))
    ))
    if (targetTrades.length === 0) return

    setHoldingLiquidationDrafts(targetTrades.map((trade) => {
      return {
        key: tradeKey(trade),
        ticker: trade.ticker,
        name: tradeName(trade),
        buyDate: trade.buyDate,
        buyPrice: trade.buyPrice === '-' ? '' : trade.buyPrice,
        sellDate: todayTradeDateString(),
        sellPrice: tradeCurrentPriceText(trade, apiStocks).replace(/^-$/, ''),
      }
    }))
    setIsHoldingLiquidationOpen(true)
  }

  const closeHoldingLiquidationModal = () => {
    setIsHoldingLiquidationOpen(false)
    setHoldingLiquidationDrafts([])
  }

  const updateHoldingLiquidationDraft = (key: string, field: 'buyPrice' | 'sellDate' | 'sellPrice', value: string) => {
    setHoldingLiquidationDrafts((current) => current.map((draft) => (
      draft.key === key ? { ...draft, [field]: value } : draft
    )))
  }

  const isHoldingLiquidationReady = holdingLiquidationDrafts.length > 0 && holdingLiquidationDrafts.every((draft) => (
    parsePriceValue(draft.buyPrice) !== null
    && parsePriceValue(draft.sellPrice) !== null
    && !Number.isNaN(parseTradeDate(draft.sellDate))
  ))

  const confirmHoldingLiquidation = async () => {
    if (!isHoldingLiquidationReady || isSavingTradeLogs) return

    const draftMap = new Map(holdingLiquidationDrafts.map((draft) => [draft.key, draft]))
    try {
      await commitManagedHoldingTradeLogs((current) => current.map((trade) => {
        const draft = draftMap.get(tradeKey(trade))
        if (!draft) return trade

        const buyPrice = parsePriceValue(draft.buyPrice) ?? 0
        const sellPrice = parsePriceValue(draft.sellPrice) ?? 0
        const returnPct = buyPrice > 0 ? ((sellPrice - buyPrice) / buyPrice) * 100 : 0
        const sellDate = normalizeTradeDateInput(draft.sellDate)
        const holdingDays = Math.max(0, Math.ceil((parseTradeDate(sellDate) - parseTradeDate(trade.buyDate)) / 86_400_000))

        return {
          ...trade,
          buyPrice: formatTradePrice(trade, buyPrice > 0 ? buyPrice : null, draft.buyPrice),
          sellDate,
          sellPrice: formatTradePrice(trade, sellPrice > 0 ? sellPrice : null, draft.sellPrice),
          returnPct,
          holdingDays,
          status: returnPct >= 0 ? '익절' : '손절',
          manualExit: true,
        }
      }))
      setSelectedHoldingTradeKeys([])
      closeHoldingLiquidationModal()
    } catch {
      // The user-facing save error is surfaced in the refresh message area.
    }
  }

  // 세션이 바뀌면(로그인/로그아웃/계정 전환) 해당 세션의 유형별 보관소를 다시 읽어온다.
  // (아래 동기화 effect보다 먼저 정의해 마운트/세션 전환 시 활성 유형 값이 덮어써지지 않게 한다.)
  useEffect(() => {
    personalWatchlistByTypeLoadedRef.current = !userSession || isLocalTestSession(userSession)
    const stored = readPersonalWatchlistByType(userSession)
    setPersonalWatchlistByType({
      long_term: stored?.long_term ?? [],
      swing: stored?.swing ?? [],
    })
    // 활성 유형은 아래 동기화 effect가 watchlist 기준으로 곧바로 채운다.
  }, [userSession?.id])

  // 어드민이 유형별 운영자 관심종목을 변경하면 DB에 반영해 일반 계정이 성향별로 가져올 수 있게 한다.
  // DB에서 한 번 복원(operatorWatchlistByTypeLoadedRef)한 뒤에만 저장해 초기 로드 시 빈 값으로 덮어쓰지 않는다.
  useEffect(() => {
    if (!isAdminUser) return undefined
    if (!operatorWatchlistByTypeLoadedRef.current) return undefined
    const timeoutId = window.setTimeout(() => {
      void persistOperatorWatchlistByType(operatorWatchlistByType)
    }, 500)
    return () => window.clearTimeout(timeoutId)
  }, [operatorWatchlistByType, isAdminUser])

  // 개인 유형별 관심종목이 바뀌면 DB에 동기화해 다른 기기에서도 같은 목록을 보게 한다.
  // DB에서 한 번 복원(personalWatchlistByTypeLoadedRef)한 뒤에만 저장해 초기 로드 시 빈 값으로 덮어쓰지 않는다.
  useEffect(() => {
    if (!userSession) return undefined
    if (!personalWatchlistByTypeLoadedRef.current) return undefined
    const timeoutId = window.setTimeout(() => {
      void persistPersonalWatchlistByType(personalWatchlistByType)
    }, 500)
    return () => window.clearTimeout(timeoutId)
  }, [personalWatchlistByType, userSession?.id])

  const selectInvestmentType = (nextInvestmentType: InvestmentType) => {
    if (serviceAvailability.swingMaintenance && nextInvestmentType === 'swing') return // 공사 중: 백엔드 기록은 유지하고 화면 진입만 차단
    const currentType = investmentType ?? DEFAULT_INVESTMENT_TYPE
    // 투자 유형 전환은 표시 기준과 함께 '활성 관심종목 목록'을 해당 유형의 보관소 값으로 바꾼다.
    // 현재 유형의 변경분은 미러링 effect가 이미 유형별 보관소에 반영해 두므로 여기선 다음 유형 목록만 로드한다.
    if (nextInvestmentType !== currentType) {
      if (isOperatorDataMode) {
        const nextOperatorList = operatorWatchlistByType[nextInvestmentType] ?? []
        setOperatorWatchlist(nextOperatorList)
        // 운영자 관심종목 쓰기는 어드민만 가능하다. 일반 계정이 공수성가 탭에서
        // 성향만 바꿀 때 operator scope에 저장하려다 RLS로 실패하던 문제를 막는다.
        if (userSession && isAdminUser) {
          void persistWatchlist('operator', nextOperatorList, userSession, operatorWatchlistByType).then(notifyWatchlistPersistFailure)
        }
      }

      // 개인 계정은 보고 있는 탭과 관계없이 개인 관심종목·성향만 저장한다.
      if (!isAdminUser) {
        const nextPersonalList = personalWatchlistByType[nextInvestmentType] ?? []
        setWatchlist(nextPersonalList)
        if (userSession) {
          void persistWatchlist('personal', nextPersonalList, userSession, personalWatchlistByType).then(notifyWatchlistPersistFailure)
        }
      }
    }
    setInvestmentType(nextInvestmentType)
    void persistUserSettings(watchlistSortSettings, notificationPreferences, nextInvestmentType)
    resetHomeSheetScroll()
  }

  const confirmInvestmentProfileOnboarding = () => {
    selectInvestmentType(onboardingInvestmentType)
  }

  const closeInvestmentProfileOnboarding = () => {
    selectInvestmentType(DEFAULT_INVESTMENT_TYPE)
  }

  const resetSystemRecords = () => {
    if (isAdminUser) {
      setIsResetConfirmOpen(false)
      return
    }

    const session = userSession
    const emptyTrades: TradeLog[] = []

    setWatchlist([])
    const emptyWatchlistByType: Record<InvestmentType, string[]> = { long_term: [], swing: [] }
    setPersonalWatchlistByType(emptyWatchlistByType)
    storePersonalWatchlistByType(session, emptyWatchlistByType)
    setPersonalTradeLogs(emptyTrades)
    storePersonalTradeLogs(session, emptyTrades)
    if (session) {
      storePendingPersonalWatchlist(session, [], personalWatchlistRemoteUpdatedAtRef.current)
    }

    setSelectedTickers([])
    setSelectedHoldingTradeKeys([])
    setQuery('')
    setIsAddingStock(false)
    setSelectedStrategy('전체')
    setIsResetConfirmOpen(false)
    setIsHoldingDeleteConfirmOpen(false)
    setIsHoldingLiquidationOpen(false)
    setHoldingEditDrafts([])

    if (!session || !supabase || isLocalTestSession(session)) return

    resetSyncGenerationRef.current += 1
    const syncGeneration = resetSyncGenerationRef.current
    const ownerId = session.id
    void Promise.all([
      persistWatchlist('personal', [], session, emptyWatchlistByType),
      persistPortfolioState(emptyTrades, contributionSettings, session),
    ]).catch(() => {
      if (resetSyncGenerationRef.current !== syncGeneration) return
      if (userSession?.id !== ownerId) return
      storePendingPersonalWatchlist(session, [], personalWatchlistRemoteUpdatedAtRef.current)
    })
  }

  const clearAuthForm = () => {
    setShowLoginPassword(false)
    setLoginEmail('')
    setLoginPassword('')
    setLoginPasswordConfirm('')
    setLoginError('')
    setAuthInfoMessage('')
    setSignupConfirmationEmail('')
    setIsRecoverySent(false)
  }

  const clearSessionLocalData = (session: UserSession | null) => {
    if (!session) return
    localStorage.removeItem(personalWatchlistStorageKey(session))
    localStorage.removeItem(personalWatchlistPendingStorageKey(session))
    localStorage.removeItem(personalTradeLogsStorageKey(session))
    localStorage.removeItem(contributionSettingsStorageKey(session))
    localStorage.removeItem(userSettingsStorageKey(session))
  }

  const switchAuthMode = (mode: AuthMode) => {
    setAuthMode(mode)
    clearAuthForm()
  }

  const submitLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()

    const email = trimmedLoginEmail
    const password = loginPassword.trim()
    const passwordConfirm = loginPasswordConfirm.trim()

    if (!supabase) {
      setLoginError(
        import.meta.env.DEV
          ? 'Supabase 연결값이 설정되지 않았습니다.\n.env에 VITE_SUPABASE_URL과 VITE_SUPABASE_ANON_KEY를 입력해 주세요.'
          : '일시적으로 로그인을 사용할 수 없습니다.\n잠시 후 다시 시도해 주세요.',
      )
      return
    }

    if (authMode !== 'reset' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setLoginError('이메일 형식이 올바르지 않습니다.')
      return
    }

    if (authMode === 'recover') {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin,
      })
      if (error) {
        setLoginError('비밀번호 재설정 안내를 보내지 못했습니다.')
        return
      }
      setLoginError('')
      setAuthInfoMessage('계정이 등록된 이메일이라면 재설정 안내가 발송됩니다.\n입력한 이메일함을 확인해 주세요.')
      setIsRecoverySent(true)
      return
    }

    if (password.length < 8) {
      setLoginError('비밀번호는 8자 이상이어야 합니다.\n8자 이상 입력하면 계속 진행할 수 있습니다.')
      return
    }

    if (authMode === 'reset') {
      if (password !== passwordConfirm) {
        setLoginError('비밀번호가 일치하지 않습니다.\n비밀번호 확인란을 다시 입력해 주세요.')
        return
      }

      const { data, error } = await supabase.auth.updateUser({ password })
      if (error || !data.user) {
        setLoginError('비밀번호를 변경하지 못했습니다.\n재설정 링크를 다시 요청해 주세요.')
        return
      }

      const nextSession = sessionFromSupabaseUser(data.user)
      setUserSession(nextSession)
      await ensureProfile(nextSession)
      await loadServiceData(nextSession)
      setSelectedTickers([])
      setSelectedHoldingTradeKeys([])
      clearAuthForm()
      setAuthMode('login')
      setIsLoginOpen(false)
      return
    }

    if (authMode === 'signup') {
      if (password !== passwordConfirm) {
        setLoginError('비밀번호가 일치하지 않습니다.\n비밀번호 확인란을 다시 입력해 주세요.')
        return
      }

      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: window.location.origin,
          data: {
            name: email.split('@')[0],
          },
        },
      })
      if (error) {
        const alreadyRegistered = /already registered|already been registered|user already exists/i.test(error.message)
        setLoginError(alreadyRegistered
          ? '이미 가입된 이메일입니다.\n로그인 탭에서 기존 계정으로 로그인해 주세요.'
          : '회원가입을 완료하지 못했습니다.')
        return
      }
      if (Array.isArray(data.user?.identities) && data.user.identities.length === 0) {
        clearAuthForm()
        setAuthMode('login')
        setSignupConfirmationEmail(email)
        setAuthInfoMessage('이미 가입 요청된 이메일이거나 확인 대기 중인 계정일 수 있습니다.\n메일이 오지 않았다면 확인 메일을 다시 보내고, 이미 인증한 계정이면 로그인 또는 비밀번호 재설정을 이용해 주세요.')
        return
      }

      clearAuthForm()
      setAuthMode('login')
      setSignupConfirmationEmail(email)
      setAuthInfoMessage('가입 확인 메일을 보냈습니다.\n이메일 인증 후 로그인해 주세요. 메일이 안 오면 아래 재발송을 눌러 주세요.')
      return
    }

    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    })
    if (error || !data.user) {
      setLoginError('이메일 또는 비밀번호가 일치하지 않습니다.\n입력한 계정 정보를 다시 확인해 주세요.')
      return
    }

    const nextSession = sessionFromSupabaseUser(data.user)
    setUserSession(nextSession)
    await ensureProfile(nextSession)
    await loadServiceData(nextSession)
    if (pendingNotificationUnsubscribeToken()) {
      setLoginEmail('')
      setLoginPassword('')
      setLoginError('')
      setAuthMode('login')
      return
    }
    setSelectedTickers([])
    setSelectedHoldingTradeKeys([])
    clearAuthForm()
    setAuthMode('login')
    setIsLoginOpen(false)
  }

  const logout = async () => {
    await supabase?.auth.signOut()
    storeLocalTestSession(null, { allowProduction: true })
    setUserSession(null)
    setCanUseAccountSwitch(false)
    setWatchlist(readStoredWatchlist(null))
    setPersonalTradeLogs(readStoredPersonalTradeLogs(null))
    const guestSettings = readStoredUserSettings(null)
    setWatchlistSortSettings(guestSettings.watchlistSort)
    setInvestmentType(guestSettings.investmentType)
    setContributionSettings(readStoredContributionSettings(null))
    setSelectedTickers([])
    setSelectedHoldingTradeKeys([])
    closeHoldingLiquidationModal()
    setHoldingEditDrafts([])
    clearAuthForm()
    setAuthMode('login')
    setIsLoginOpen(false)
  }

  const logoutAndOpenLogin = async () => {
    await logout()
    setAuthMode('login')
    setAuthInfoMessage('기존 계정에서 로그아웃했습니다.\n다른 메일로 로그인하거나 회원가입 탭에서 새 계정을 추가해 주세요.')
    setIsLoginOpen(true)
  }

  const resendSignupConfirmation = async () => {
    if (!supabase || !signupConfirmationEmail) return
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email: signupConfirmationEmail,
      options: {
        emailRedirectTo: window.location.origin,
      },
    })
    if (error) {
      setLoginError('확인 메일을 다시 보내지 못했습니다.')
      return
    }
    setLoginError('')
    setAuthInfoMessage(`확인 메일을 다시 보냈습니다.\n${signupConfirmationEmail} 메일함과 스팸함을 확인해 주세요.`)
  }

  const deleteAccount = async () => {
    if (!userSession || isDeletingAccount) return
    if (!supabase) {
      setAccountDeleteError('Supabase 연결값이 없어 회원탈퇴를 처리할 수 없습니다.')
      setIsAccountDeleteConfirmOpen(false)
      return
    }

    setIsDeletingAccount(true)
    setAccountDeleteError('')
    const deletingSession = userSession
    try {
      const { error } = await supabase.rpc('delete_own_account')
      if (error) {
        setAccountDeleteError('회원탈퇴를 완료하지 못했습니다.')
        setIsAccountDeleteConfirmOpen(false)
        setIsLoginOpen(true)
        return
      }

      await supabase.auth.signOut()
      clearSessionLocalData(deletingSession)
      storeLocalTestSession(null, { allowProduction: true })
      setUserSession(null)
      setCanUseAccountSwitch(false)
      setWatchlist(readStoredWatchlist(null))
      setPersonalTradeLogs(readStoredPersonalTradeLogs(null))
      const guestSettings = readStoredUserSettings(null)
      setWatchlistSortSettings(guestSettings.watchlistSort)
      setInvestmentType(guestSettings.investmentType)
      setContributionSettings(readStoredContributionSettings(null))
      setSelectedTickers([])
      setSelectedHoldingTradeKeys([])
      closeHoldingLiquidationModal()
      setHoldingEditDrafts([])
      clearAuthForm()
      setAuthMode('login')
      setIsAccountDeleteConfirmOpen(false)
      setIsLoginOpen(false)
    } finally {
      setIsDeletingAccount(false)
    }
  }

  const closeLoginModalAfterAccountSwitch = () => {
    setIsLoginOpen(false)
    window.setTimeout(() => setIsLoginOpen(false), 0)
  }

  const switchTestSession = (mode: 'admin' | 'user') => {
    if (!canUseLocalAuthBypass && !canUseAccountSwitch) return
    closeLoginModalAfterAccountSwitch()
    setRefreshDataMessage('')
    const adminEmail = configuredAdminEmails()[0] ?? DEFAULT_ADMIN_EMAILS[0]
    const nextSession = mode === 'admin'
      ? {
          id: 'local-test-admin',
          email: adminEmail,
          name: '어드민',
          loggedInAt: new Date().toISOString(),
        }
      : {
          ...TEST_USER_SESSION,
          loggedInAt: new Date().toISOString(),
        }

    setUserSession(nextSession)
    storeLocalTestSession(nextSession, { allowProduction: true })
    setCanUseAccountSwitch(true)
    applyLocalTestSessionData(nextSession)
    setSelectedTickers([])
    setSelectedHoldingTradeKeys([])
    closeHoldingLiquidationModal()
    setHoldingEditDrafts([])
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode === 'admin' ? 'operator' : 'personal')
    setViewMode(mode === 'admin' ? 'operator' : 'personal')
    resetHomeSheetScroll()
    clearAuthForm()
    setAuthMode('login')
    closeLoginModalAfterAccountSwitch()
  }

  const closeLoginModal = () => {
    setIsLoginOpen(false)
    clearAuthForm()
    setAuthMode('login')
  }

  const updateMarketEventEntry = (
    groupIndex: number,
    entryIndex: number,
    field: keyof MarketEventEntry,
    value: string,
  ) => {
    setIsMarketEventsDirty(true)
    setApiMarketEventGroups((current) => current.map((group, currentGroupIndex) => {
      if (currentGroupIndex !== groupIndex) return group
      return {
        ...group,
        entries: group.entries.map((entry, currentEntryIndex) => (
          currentEntryIndex === entryIndex
            ? { ...entry, [field]: value, ...(field === 'date' ? { status: undefined } : {}) }
            : entry
        )),
      }
    }))
  }

  const updateMarketEventYearLabel = (value: string) => {
    setMarketEventYearLabel(value)
    setIsMarketEventsDirty(true)
  }

  const updateMarketEventMonth = (monthIndex: number, value: string) => {
    setMarketEventMonths((current) => current.map((month, index) => (index === monthIndex ? value : month)))
    setApiMarketEventGroups((current) => current.map((group) => ({
      ...group,
      entries: group.entries.map((entry, index) => (index === monthIndex ? { ...entry, month: value } : entry)),
    })))
    setIsMarketEventsDirty(true)
  }

  const toggleSelectedMarketTrendRow = (rowKey: string) => {
    setSelectedMarketTrendRowKeys((current) => (
      current.includes(rowKey)
        ? current.filter((key) => key !== rowKey)
        : [...current, rowKey]
    ))
  }

  const openMarketTrendDeleteConfirm = () => {
    if (selectedMarketTrendRowKeys.length === 0) return
    setPendingMarketTrendDeleteKeys(selectedMarketTrendRowKeys)
  }

  const updateWatchlistSortSetting = (value: WatchlistSortKey) => {
    const nextSort = { primary: value, secondary: 'registered' as WatchlistSortKey }
    setWatchlistSortSettings(nextSort)
    if (isAdminUser && isOperatorDataMode) {
      void persistOperatorWatchlistSort(nextSort)
    }
    setIsWatchlistSortOpen(false)
    void persistUserSettings(nextSort, notificationPreferences)
  }

  const updateNotificationPreference = (key: NotificationPreferenceKey, value: boolean) => {
    const nextPreferences = { ...notificationPreferences, [key]: value }
    setNotificationPreferences(nextPreferences)
    void persistUserSettings(watchlistSortSettings, nextPreferences)
  }

  const updateNotificationRecipientEmail = (value: string) => {
    const nextPreferences = { ...notificationPreferences, recipientEmail: value }
    setNotificationPreferences(nextPreferences)
    void persistUserSettings(watchlistSortSettings, nextPreferences)
  }

  const selectEmailNotificationChannel = () => {
    const nextPreferences = { ...notificationPreferences, notificationChannel: 'email' as const }
    setNotificationPreferences(nextPreferences)
    void persistUserSettings(watchlistSortSettings, nextPreferences)
  }

  const selectNotificationIntegrationChannel = (channel: NotificationIntegrationChannel) => {
    if (!isNotificationIntegrationConnected(channel)) return
    const nextPreferences = { ...notificationPreferences, notificationChannel: channel }
    setNotificationPreferences(nextPreferences)
    void persistUserSettings(watchlistSortSettings, nextPreferences)
  }

  const connectNotificationChannel = async (channel: NotificationIntegrationChannel) => {
    if (channel === 'kakaoTalk') return
    if (isNotificationIntegrationConnected(channel)) {
      selectNotificationIntegrationChannel(channel)
      return
    }
    if (!userSession || !supabase) {
      setAuthInfoMessage('슬랙 알림을 연동하려면 먼저 로그인해 주세요.')
      setIsLoginOpen(true)
      return
    }

    setConnectingNotificationChannel(channel)
    const oauthWindow = window.open('about:blank', '_blank')
    try {
      const { data } = await supabase.auth.getSession()
      const accessToken = data.session?.access_token
      if (!accessToken) {
        throw new Error('로그인이 필요합니다.')
      }
      const response = await fetch('/api/slack/oauth/start', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
        },
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || !payload?.url) {
        throw new Error(typeof payload?.error === 'string' ? payload.error : 'Slack start failed')
      }
      if (oauthWindow) {
        oauthWindow.opener = null
        oauthWindow.location.assign(String(payload.url))
      } else {
        window.open(String(payload.url), '_blank', 'noopener,noreferrer')
      }
    } catch (error) {
      oauthWindow?.close()
      const detail = error instanceof Error ? error.message : ''
      setAuthInfoMessage(`슬랙 연동을 시작하지 못했습니다.${detail ? `\n${detail}` : ''}`)
    } finally {
      setConnectingNotificationChannel(null)
    }
  }

  const disconnectNotificationChannel = async (channel: NotificationIntegrationChannel) => {
    const nextPreferences: NotificationPreferences = {
      ...notificationPreferences,
      notificationChannel: notificationPreferences.notificationChannel === channel ? 'email' : notificationPreferences.notificationChannel,
      ...(channel === 'kakaoTalk'
        ? { kakaoTalkConnected: false, kakaoTalkConnectedAt: '' }
        : { slackConnected: false, slackConnectedAt: '' }),
    }
    setNotificationPreferences(nextPreferences)
    void persistUserSettings(watchlistSortSettings, nextPreferences)
    if (channel !== 'slack' || !supabase) return

    try {
      const { data } = await supabase.auth.getSession()
      const accessToken = data.session?.access_token
      if (!accessToken) return
      await fetch('/api/slack/integration', {
        method: 'DELETE',
        headers: {
          authorization: `Bearer ${accessToken}`,
        },
      })
    } catch {
      // Local preference already falls back to email; the server cleanup can be retried by reconnecting/disconnecting later.
    }
  }

  const saveMarketEventEntries = async () => {
    if (!isAdminUser || !isMarketEventsDirty) return
    const normalizedGroups = normalizeMarketEventDdays(apiMarketEventGroups)
    setIsSavingMarketEvents(true)
    try {
      const { data: authData } = supabase ? await supabase.auth.getSession() : { data: { session: null } }
      const saved = await saveMarketEvents(normalizedGroups, marketEventsMeta, {
        yearLabel: marketEventYearLabel,
        months: marketEventMonths,
        accessToken: authData.session?.access_token,
      })
      setApiMarketEventGroups(saved.groups)
      setMarketEventsMeta(saved.meta)
      setApiMetas((current) => ({ ...current, marketEvents: saved.meta }))
      if (saved.yearLabel) {
        setMarketEventYearLabel(saved.yearLabel)
      }
      if (saved.months) {
        setMarketEventMonths(saved.months)
      }
      setIsMarketEventsDirty(false)
      await recordApiLog('market-events', 'success', '시장 주요 이벤트를 저장했습니다.', { groups: normalizedGroups.length })
    } catch (error) {
      await recordApiLog('market-events', 'failure', error instanceof Error ? error.message : '시장 주요 이벤트 저장에 실패했습니다.')
    } finally {
      setIsSavingMarketEvents(false)
    }
  }

  const removeSelectedMarketTrendRows = async () => {
    if (!isAdminUser || pendingMarketTrendDeleteKeys.length === 0) return
    const deleteKeys = new Set(pendingMarketTrendDeleteKeys)
    const deletedRowCount = pendingMarketTrendDeleteKeys.length
    const previousRows = apiMarketTrendRows
    const previousSelectedRowKeys = selectedMarketTrendRowKeys
    const nextRows = apiMarketTrendRows.filter((row) => !deleteKeys.has(marketTrendRowKey(row)))

    setIsSavingMarketTrends(true)
    setApiMarketTrendRows(nextRows)
    setSelectedMarketTrendRowKeys((current) => current.filter((key) => !deleteKeys.has(key)))
    setPendingMarketTrendDeleteKeys([])
    try {
      const { data: authData } = supabase ? await supabase.auth.getSession() : { data: { session: null } }
      const saved = await saveMarketTrends(nextRows, apiMetas.marketTrends, {
        accessToken: authData.session?.access_token,
      })
      setApiMarketTrendRows(saved.rows)
      setApiMetas((current) => ({ ...current, marketTrends: saved.meta }))
      void recordApiLog('market-trends', 'success', '시장 트렌드 row를 삭제했습니다.', { rows: deletedRowCount })
    } catch (error) {
      setApiMarketTrendRows(previousRows)
      setSelectedMarketTrendRowKeys(previousSelectedRowKeys)
      void recordApiLog('market-trends', 'failure', error instanceof Error ? error.message : '시장 트렌드 삭제에 실패했습니다.')
    } finally {
      setIsSavingMarketTrends(false)
    }
  }

  const refreshCurrentData = async () => {
    if (!isAdminUser) return

    const page = activePageFromHash() ?? currentActivePage
    const scope = refreshScopeForPage(page)
    const tickers = refreshScopeNeedsTickers(scope)
      ? Array.from(new Set(tableStocks.map((stock) => stock.ticker)))
      : []
    if (refreshScopeNeedsTickers(scope) && tickers.length === 0) {
      setRefreshDataMessage('먼저 관심종목을 추가해 주세요.')
      return
    }

    setIsRefreshingData(true)
    setRefreshDataMessage('데이터 갱신 작업을 실행하는 중입니다...')
    try {
      if (!supabase) {
        throw new Error('Supabase 연결값이 설정되지 않았습니다.')
      }

      const { data: authData } = await supabase.auth.getSession()
      const accessToken = authData.session?.access_token
      const previousMetas = apiMetas
      const result = await refreshAppData(tickers, accessToken, scope, page)
      if (result.scope && result.scope !== scope) {
        setRefreshDataMessage('데이터 갱신 범위가 맞지 않습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.')
        await recordRefreshDataLogs('failure', `요청 scope=${scope}와 실행 scope=${result.scope}가 다릅니다.`, { tickers, scope, page })
        return
      }

      if (result.mode === 'workflow_dispatch') {
        setRefreshDataMessage('데이터 갱신 워크플로를 실행했습니다. 최신 데이터 반영 여부를 확인하는 중입니다...')
        for (let attempt = 1; attempt <= 40; attempt += 1) {
          await wait(attempt <= 3 ? 8000 : 15000)
          const data = await fetchAppData<Stock, ValuationMetric, MarketEventGroup, MarketTrendRow, TradeLog>()
          const isRefreshed = refreshScopeMetaChanged(data, previousMetas, scope)
          if (isRefreshed) {
            applyLoadedData(data)
            const successMessage = refreshScopeSuccessMessage(scope, data, result.refreshedTickers)
            setRefreshDataMessage(successMessage)
            await recordRefreshDataLogs('success', successMessage, { tickers: result.refreshedTickers, scope, page })
            return
          }
          if (attempt === 3 || attempt % 4 === 0) {
            setRefreshDataMessage(`데이터 갱신 워크플로가 진행 중입니다. 최신 데이터 반영을 확인하는 중입니다... (${attempt}/40)`)
          }
        }
        setRefreshDataMessage('데이터 갱신 워크플로를 실행했습니다. 아직 반영 확인이 끝나지 않았습니다. 잠시 후 새로고침해 주세요.')
        return
      }

      const data = await fetchAppData<Stock, ValuationMetric, MarketEventGroup, MarketTrendRow, TradeLog>()
      applyLoadedData(data)
      const successMessage = refreshScopeSuccessMessage(scope, data, result.refreshedTickers)
      setRefreshDataMessage(successMessage)
      await recordRefreshDataLogs('success', successMessage, { tickers: result.refreshedTickers, scope, page })
    } catch (error) {
      setRefreshDataMessage('즉시 갱신에 실패했습니다. GitHub Actions 토큰과 Vercel 환경 변수를 확인해 주세요.')
      await recordRefreshDataLogs('failure', error instanceof Error ? error.message : '데이터 즉시 갱신에 실패했습니다.', { tickers, scope, page })
    } finally {
      setIsRefreshingData(false)
    }
  }

  const submitBoardPost = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const nextContent = boardContent.trim()
    if (!nextContent || !userSession) return

    if (supabase) {
      const { data, error } = await supabase
        .from('board_posts')
        .insert({
          category: boardCategory,
          content: nextContent,
          author_id: userSession.id,
          author_name: boardCurrentUserName(userSession),
        })
        .select('id, category, content, created_at, author_id, author_name, hidden, board_comments(id, post_id, content, created_at, author_id, author_name)')
        .single()

      if (error) return
      setBoardPosts((currentPosts) => [mapBoardPost(data), ...currentPosts])
    } else {
      setBoardPosts((currentPosts) => [
        {
          id: String(Date.now()),
          category: boardCategory,
          content: nextContent,
          createdAt: new Date().toISOString(),
          authorId: boardCurrentUserId(userSession),
          authorName: boardCurrentUserName(userSession),
          comments: [],
        },
        ...currentPosts,
      ])
    }
    setBoardContent('')
    setBoardFilter('전체')
    setBoardPage(1)
    setShowMineOnly(false)
    setBoardSortDirection('desc')
  }

  const updateBoardCommentDraft = (postId: string, content: string) => {
    setBoardCommentDrafts((current) => ({ ...current, [postId]: content.slice(0, MAX_BOARD_COMMENT_LENGTH) }))
  }

  const submitBoardComment = async (event: FormEvent<HTMLFormElement>, post: BoardPost) => {
    event.preventDefault()
    const nextContent = (boardCommentDrafts[post.id] ?? '').trim()
    if (!nextContent || !userSession || post.comments.length >= MAX_BOARD_COMMENTS_PER_POST) return

    const draftComment: BoardComment = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      postId: post.id,
      content: nextContent,
      createdAt: new Date().toISOString(),
      authorId: boardCurrentUserId(userSession),
      authorName: boardCurrentUserName(userSession),
    }

    if (supabase) {
      const { data, error } = await supabase
        .from('board_comments')
        .insert({
          post_id: post.id,
          content: nextContent,
          author_id: userSession.id,
          author_name: boardCurrentUserName(userSession),
        })
        .select('id, post_id, content, created_at, author_id, author_name')
        .single()
      if (error) return
      draftComment.id = data.id
      draftComment.createdAt = data.created_at
      draftComment.authorId = data.author_id
      draftComment.authorName = data.author_name
    }

    setBoardPosts((currentPosts) => currentPosts.map((currentPost) => (
      currentPost.id === post.id
        ? { ...currentPost, comments: [...currentPost.comments, draftComment] }
        : currentPost
    )))
    setBoardCommentDrafts((current) => ({ ...current, [post.id]: '' }))
  }

  const deleteBoardPost = (postId: string) => {
    setPendingBoardDeleteIds([postId])
  }

  const hideSelectedBoardPosts = async () => {
    if (selectedBoardPostIds.length === 0) return
    const selectedIds = new Set(selectedBoardPostIds)
    if (supabase) {
      const { error } = await supabase
        .from('board_posts')
        .update({ hidden: true })
        .in('id', selectedBoardPostIds)
      if (error) return
    }
    setBoardPosts((currentPosts) => currentPosts.map((post) => (
      selectedIds.has(post.id) ? { ...post, hidden: true } : post
    )))
    setSelectedBoardPostIds([])
    setBoardPage(1)
  }

  const removeSelectedBoardPosts = () => {
    if (selectedBoardPostIds.length === 0) return
    setPendingBoardDeleteIds(selectedBoardPostIds)
  }

  function closeTopModal() {
    if (collectingImportTickers !== null) {
      setCollectingImportTickers(null)
      return
    }
    if (pendingMarketTrendDeleteKeys.length > 0 && !isSavingMarketTrends) {
      setPendingMarketTrendDeleteKeys([])
      return
    }
    if (isHoldingDeleteConfirmOpen) {
      setIsHoldingDeleteConfirmOpen(false)
      return
    }
    if (isHoldingLiquidationOpen) {
      closeHoldingLiquidationModal()
      return
    }
    if (holdingEditDrafts.length > 0) {
      if (!isSavingTradeLogs) setHoldingEditDrafts([])
      return
    }
    if (cashAccountDeleteOpen) {
      setCashAccountDeleteOpen(false)
      return
    }
    if (collectingAccountReturnId !== null) {
      cancelCollectingAccountAdd()
      return
    }
    if (contributionDraft) {
      setContributionDraft(null)
      return
    }
    if (pendingBoardDeleteIds.length > 0) {
      setPendingBoardDeleteIds([])
      return
    }
    if (isResetConfirmOpen) {
      setIsResetConfirmOpen(false)
      return
    }
    if (isAccountDeleteConfirmOpen && !isDeletingAccount) {
      setIsAccountDeleteConfirmOpen(false)
      return
    }
    if (isLoginOpen) {
      closeLoginModal()
      return
    }
    if (shouldShowInvestmentProfileOnboarding) {
      closeInvestmentProfileOnboarding()
      return
    }
    if (isWatchlistTypeImportOpen) {
      closeWatchlistTypeImportModal()
      return
    }
    if (isOperatorImportOpen) {
      closeOperatorImportModal()
    }
  }

  const confirmBoardPostDeletion = async () => {
    if (pendingBoardDeleteIds.length === 0) return
    const deleteIds = new Set(pendingBoardDeleteIds)
    if (supabase) {
      const { error } = await supabase
        .from('board_posts')
        .delete()
        .in('id', pendingBoardDeleteIds)
      if (error) return
    }
    setBoardPosts((currentPosts) => currentPosts.filter((post) => (
      !deleteIds.has(post.id) || (!isAdminUser && post.authorId !== boardCurrentUserId(userSession))
    )))
    setSelectedBoardPostIds([])
    setPendingBoardDeleteIds([])
    setBoardPage(1)
  }

  const currentWatchlistTickers = isOperatorDataMode ? effectiveOperatorWatchlist : watchlist
  const collectingImportCandidates = collectingImportTickers !== null && cashAccount
    ? [...new Set(currentWatchlistTickers)]
      .filter((ticker) => !cashAccount.collecting?.some((target) => target.ticker === ticker))
      .map((ticker) => resolveStockForTicker(ticker, apiStocks, apiSearchStocks))
    : []
  const collectingImportSelection = collectingImportCandidates.filter(({ ticker }) => collectingImportTickers?.includes(ticker))
  const allCollectingImportSelected = collectingImportCandidates.length > 0
    && collectingImportSelection.length === collectingImportCandidates.length

  useEffect(() => {
    const handleModalEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      closeTopModal()
    }

    document.addEventListener('keydown', handleModalEscape)
    return () => document.removeEventListener('keydown', handleModalEscape)
  })

  useEffect(() => {
    if (isSupabaseConfigured || import.meta.env.DEV) return
    if (typeof window === 'undefined') return
    const storageKey = 'gongsu-supabase-missing-alert-at'
    const lastRaw = window.localStorage.getItem(storageKey)
    const lastAt = lastRaw ? Number(lastRaw) : 0
    if (Number.isFinite(lastAt) && Date.now() - lastAt < 6 * 60 * 60 * 1000) return

    window.localStorage.setItem(storageKey, String(Date.now()))
    void fetch('/api/admin/runtime-alert', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: 'supabase_client_missing',
        hostname: window.location.hostname,
        href: window.location.href,
      }),
    }).catch(() => {
      // Best-effort admin paging; ignore network failures.
    })
  }, [])

  useEffect(() => {
    setRefreshDataMessage('')
  }, [userSession?.id])

  useEffect(() => {
    const guestPersonalView = !userSession && effectiveViewMode === 'personal'
    document.body.classList.toggle('guest-personal-view', guestPersonalView)
    return () => document.body.classList.remove('guest-personal-view')
  }, [effectiveViewMode, userSession?.id])

  useEffect(() => {
    if (hasAuthCallbackPayload()) return
    const page = normalizeActivePage(activePage)
    localStorage.setItem(ACTIVE_PAGE_STORAGE_KEY, page)
    if (page === 'dashboard') {
      if (!isUsageDashboardPath() || window.location.hash) {
        window.history.replaceState(null, '', '/dashboard')
      }
      return
    }
    if (!isUsageDashboardPath() && activePageFromHash() === page) return
    const pathname = isUsageDashboardPath() ? '/' : window.location.pathname
    window.history.replaceState(null, '', `${pathname}${window.location.search}${activePageHash(page)}`)
  }, [activePage])

  useEffect(() => {
    if (!isRemoteDataReady || activePage !== 'dashboard' || isAdminUser) return
    setActivePage('home')
  }, [activePage, isAdminUser, isRemoteDataReady])

  useEffect(() => {
    if (usageRecordingUnavailable || !isRemoteDataReady || !supabase || !userSession || isAdminUser) return
    if (!isUsagePage(currentActivePage)) return
    const page = currentActivePage
    const key = `gongsu-usage-v1:${userSession.id}:${seoulDate(new Date())}:${page}`
    try {
      if (localStorage.getItem(key) === '1') return
    } catch {
      // Private mode can block localStorage. The server still deduplicates the day.
    }
    let cancelled = false
    void supabase.rpc('record_usage', { visited_page: page }).then(({ error }) => {
      if (cancelled || !error) {
        if (!cancelled && !error) {
          try {
            localStorage.setItem(key, '1')
          } catch {
            // The visit is already stored.
          }
        }
        return
      }
      const code = error.code ?? ''
      if (code === 'PGRST202' || code === '42883' || (error.message ?? '').includes('record_usage')) {
        usageRecordingUnavailable = true
      }
    })
    return () => {
      cancelled = true
    }
  }, [currentActivePage, isAdminUser, isRemoteDataReady, userSession])

  useEffect(() => {
    const syncPageFromLocation = () => {
      if (isUsageDashboardPath()) {
        setActivePage('dashboard')
      } else {
        const page = activePageFromHash()
        if (page) setActivePage(page)
      }
      if (hasNotificationSettingsDeepLink()) {
        setAuthMode('login')
        setAuthInfoMessage(notificationSettingsDeepLinkMessage())
        setIsLoginOpen(true)
        if (userSession) {
          void loadServiceData(userSession)
        }
      }
    }
    window.addEventListener('hashchange', syncPageFromLocation)
    window.addEventListener('popstate', syncPageFromLocation)
    return () => {
      window.removeEventListener('hashchange', syncPageFromLocation)
      window.removeEventListener('popstate', syncPageFromLocation)
    }
  }, [userSession?.id])

  const rawTableStocks = isOperatorDataMode ? operatorStocks : watchlistStocks
  const tableStocks = sortWatchlistStocks(rawTableStocks, watchlistSortSettings, currentWatchlistTickers, scopedTrades)
  const canEditCurrentWatchlist = isRemoteDataReady && (effectiveViewMode === 'personal' || isAdminUser)
  const isCurrentWatchlistEmpty = tableStocks.length === 0
  const shouldDimPanelsForFirstVisitGuide = isCurrentWatchlistEmpty && scopedTrades.length === 0
  const isCurrentWatchlistFull = canEditCurrentWatchlist && currentWatchlistTickers.length >= MAX_WATCHLIST_ITEMS
  const personalRemainingSlots = Math.max(0, MAX_WATCHLIST_ITEMS - watchlist.length)
  // 일반 계정의 '공수성가 가져오기' 후보는 단일 운영자(공용) 목록에서 자신이 아직 담지 않은 종목만 노출한다.
  const operatorImportCandidates = useMemo(() => {
    return effectiveOperatorWatchlist
      .filter((ticker) => !watchlist.includes(ticker))
      .map((ticker) => apiStocks.find((stock) => stock.ticker === ticker) ?? apiSearchStocks.find((stock) => stock.ticker === ticker))
      .filter((stock): stock is Stock => Boolean(stock))
      .sort((a, b) => marketSortRank(a.market) - marketSortRank(b.market))
  }, [apiSearchStocks, apiStocks, effectiveOperatorWatchlist, watchlist])
  const isOperatorImportSelectionFull = operatorImportTickers.length >= personalRemainingSlots
  const canShowOperatorImport = Boolean(userSession) && effectiveViewMode === 'personal' && canEditCurrentWatchlist
  const toggleOperatorImportTicker = (ticker: string) => {
    setOperatorImportTickers((current) => {
      if (current.includes(ticker)) return current.filter((item) => item !== ticker)
      if (current.length >= personalRemainingSlots) return current
      return [...current, ticker]
    })
  }
  // 남은 슬롯 한도 안에서 선택 가능한 종목 전체를 토글한다.
  const operatorImportSelectableTickers = operatorImportCandidates.slice(0, personalRemainingSlots).map((stock) => stock.ticker)
  const isAllOperatorImportSelected = operatorImportSelectableTickers.length > 0
    && operatorImportSelectableTickers.every((ticker) => operatorImportTickers.includes(ticker))
  const toggleSelectAllOperatorImport = () => {
    setOperatorImportTickers(isAllOperatorImportSelected ? [] : operatorImportSelectableTickers)
  }
  const importOperatorStocks = async () => {
    if (!userSession || operatorImportTickers.length === 0 || personalRemainingSlots <= 0) return

    const tickersToImport = operatorImportTickers
      .filter((ticker) => !watchlist.includes(ticker))
      .slice(0, personalRemainingSlots)
    if (tickersToImport.length === 0) {
      closeOperatorImportModal()
      return
    }

    const nextWatchlist = [...watchlist, ...tickersToImport]
    const nextWatchlistByType = watchlistByTypeWithActive(personalWatchlistByType, displayedInvestmentType, nextWatchlist)
    setWatchlist(nextWatchlist)
    setPersonalWatchlistByType(nextWatchlistByType)
    storePersonalWatchlistByType(userSession, nextWatchlistByType)
    await persistWatchlist('personal', nextWatchlist, userSession, nextWatchlistByType)

    const importedStocks = tickersToImport
      .map((ticker) => operatorImportCandidates.find((stock) => stock.ticker === ticker))
      .filter((stock): stock is Stock => Boolean(stock))
    if (importedStocks.length > 0) {
      setApiStocks((currentStocks) => {
        const currentTickers = new Set(currentStocks.map((stock) => stock.ticker))
        return [...currentStocks, ...importedStocks.filter((stock) => !currentTickers.has(stock.ticker))]
      })
    }
    closeOperatorImportModal()
  }

  // 상대 투자 유형(가치투자 ↔ 스윙투자)의 관심종목을 현재 유형으로 불러오는 기능.
  const otherInvestmentType: InvestmentType = displayedInvestmentType === 'long_term' ? 'swing' : 'long_term'
  const investmentTypeLabel = (type: InvestmentType) => (type === 'swing' ? '스윙 투자' : '가치 투자')
  const otherInvestmentTypeLabel = investmentTypeLabel(otherInvestmentType)
  const currentInvestmentTypeLabel = investmentTypeLabel(displayedInvestmentType)
  // 운영자(어드민)는 운영자 보관소를, 개인은 개인 보관소를 원본으로 사용한다.
  const activeWatchlistByType = isOperatorDataMode ? operatorWatchlistByType : personalWatchlistByType
  const otherTypeWatchlistTickers = activeWatchlistByType[otherInvestmentType] ?? []
  const activeWatchlistRemainingSlots = Math.max(0, MAX_WATCHLIST_ITEMS - currentWatchlistTickers.length)
  const watchlistTypeImportCandidates = useMemo(
    () => otherTypeWatchlistTickers
      .filter((ticker) => !currentWatchlistTickers.includes(ticker))
      .map((ticker) => resolveStockForTicker(ticker, apiStocks, apiSearchStocks))
      .sort((a, b) => marketSortRank(a.market) - marketSortRank(b.market)),
    [apiSearchStocks, apiStocks, otherTypeWatchlistTickers, currentWatchlistTickers],
  )
  const isWatchlistTypeImportSelectionFull = watchlistTypeImportTickers.length >= activeWatchlistRemainingSlots
  const canShowWatchlistTypeImport = !serviceAvailability.swingMaintenance && Boolean(userSession) && canEditCurrentWatchlist
  const closeWatchlistTypeImportModal = () => {
    setIsWatchlistTypeImportOpen(false)
    setWatchlistTypeImportTickers([])
  }
  const toggleWatchlistTypeImportTicker = (ticker: string) => {
    setWatchlistTypeImportTickers((current) => {
      if (current.includes(ticker)) return current.filter((item) => item !== ticker)
      if (current.length >= activeWatchlistRemainingSlots) return current
      return [...current, ticker]
    })
  }
  // 남은 슬롯 한도 안에서 선택 가능한 종목 전체를 토글한다.
  const watchlistTypeImportSelectableTickers = watchlistTypeImportCandidates.slice(0, activeWatchlistRemainingSlots).map((stock) => stock.ticker)
  const isAllWatchlistTypeImportSelected = watchlistTypeImportSelectableTickers.length > 0
    && watchlistTypeImportSelectableTickers.every((ticker) => watchlistTypeImportTickers.includes(ticker))
  const toggleSelectAllWatchlistTypeImport = () => {
    setWatchlistTypeImportTickers(isAllWatchlistTypeImportSelected ? [] : watchlistTypeImportSelectableTickers)
  }
  const importWatchlistTypeStocks = async () => {
    if (!userSession || watchlistTypeImportTickers.length === 0 || activeWatchlistRemainingSlots <= 0) return

    const tickersToImport = watchlistTypeImportTickers
      .filter((ticker) => !currentWatchlistTickers.includes(ticker))
      .slice(0, activeWatchlistRemainingSlots)
    if (tickersToImport.length === 0) {
      closeWatchlistTypeImportModal()
      return
    }

    const nextWatchlist = [...currentWatchlistTickers, ...tickersToImport]
    if (isOperatorDataMode) {
      const nextWatchlistByType = watchlistByTypeWithActive(operatorWatchlistByType, displayedInvestmentType, nextWatchlist)
      setOperatorWatchlist(nextWatchlist)
      setOperatorWatchlistByType(nextWatchlistByType)
      storeOperatorWatchlistByType(nextWatchlistByType)
      await persistWatchlist('operator', nextWatchlist, userSession, nextWatchlistByType)
    } else {
      const nextWatchlistByType = watchlistByTypeWithActive(personalWatchlistByType, displayedInvestmentType, nextWatchlist)
      setWatchlist(nextWatchlist)
      setPersonalWatchlistByType(nextWatchlistByType)
      storePersonalWatchlistByType(userSession, nextWatchlistByType)
      await persistWatchlist('personal', nextWatchlist, userSession, nextWatchlistByType)
    }

    const importedStocks = tickersToImport
      .map((ticker) => watchlistTypeImportCandidates.find((stock) => stock.ticker === ticker))
      .filter((stock): stock is Stock => Boolean(stock))
    if (importedStocks.length > 0) {
      setApiStocks((currentStocks) => {
        const currentTickers = new Set(currentStocks.map((stock) => stock.ticker))
        return [...currentStocks, ...importedStocks.filter((stock) => !currentTickers.has(stock.ticker))]
      })
    }
    closeWatchlistTypeImportModal()
  }

  function megaTrendStatus(trade: TradeLog) {
    const match = trendReportMatchForTrade(trade)

    return match !== null && match.rank <= MEGA_TREND_INVESTMENT_RANK_LIMIT
      ? `충족(${match.theme})`
      : '미충족'
  }

  function trendReportMatchForTrade(trade: TradeLog) {
    const stock = apiStocks.find((candidate) => candidate.ticker === trade.ticker)
    const trendThemes = trendThemesForIndustry(stock?.industry)
    if (trendThemes.length === 0) return null

    const matchedTrend = apiMarketTrendRows.find((row) => isSameTrendWeek(trade.buyDate, row.date))
    const matchedIndex = matchedTrend?.ranks.slice(0, 10).findIndex((rankText) => (
      trendThemes.some((rule) => trendRuleMatchesRank(rule, rankText))
    )) ?? -1

    if (matchedIndex < 0 || !matchedTrend) return null
    const rankText = matchedTrend.ranks[matchedIndex]
    const matchedTheme = trendThemes.find((rule) => trendRuleMatchesRank(rule, rankText))
    return {
      rank: matchedIndex + 1,
      theme: matchedTheme?.displayLabel ?? trendThemeLabel(rankText),
    }
  }

  const exampleStock = rawTableStocks[0]
  const fairPricePendingLabel = nextMidnightUpdateLabel()
  const currentPricePendingLabel = nextTwoHourUpdateLabel()
  const industryPendingLabel = nextTwoHourUpdateLabel()
  const showEmptyTradeExample = tableStocks.length > 0 && scopedTrades.length === 0
  const showEmptyHoldingExample = tableStocks.length > 0 && scopedOpenTrades.length === 0
  const tradeBlankRows = Math.max(0, tradingVisibleRowCapacity - filteredTrades.length - (showEmptyTradeExample ? 1 : 0))
  const watchlistBlankRows = Math.max(0, 10 - tableStocks.length)
  const holdingBlankRows = Math.max(0, holdingVisibleRowCapacity - scopedOpenTrades.length - (showEmptyHoldingExample ? 1 : 0))
  useLayoutEffect(() => {
    const scroller = holdingSheetRef.current
    const tradingScroller = tradingLogScrollRef.current
    const grid = scroller?.closest<HTMLElement>('.dashboard-grid')
    if (!scroller || !tradingScroller || !grid) return
    const updateCapacity = () => {
      if (window.innerWidth <= 1024) {
        setHoldingVisibleRowCapacity(12)
        setTradingVisibleRowCapacity(isLongTermInvestor ? 23 : 22)
        grid.style.removeProperty('--home-trading-height')
        grid.style.removeProperty('--home-holding-height')
        grid.style.removeProperty('--home-holding-offset')
        return
      }
      const tradingTop = tradingScroller.parentElement!.getBoundingClientRect().top
      const previousOffset = parseFloat(grid.style.getPropertyValue('--home-holding-offset')) || 0
      const holdingTop = scroller.parentElement!.getBoundingClientRect().top - previousOffset
      const rowHeight = 44
      const headerAndBorder = 44
      const baseTradingRows = isLongTermInvestor ? 23 : 22
      const targetBottom = Math.max(tradingTop + headerAndBorder + baseTradingRows * rowHeight, holdingTop + headerAndBorder + 12 * rowHeight)
      const tradingRows = Math.ceil((targetBottom - tradingTop - headerAndBorder) / rowHeight - 0.001)
      const bottom = tradingTop + headerAndBorder + tradingRows * rowHeight
      const holdingRows = Math.max(12, Math.floor((bottom - holdingTop - headerAndBorder) / rowHeight + 0.001))
      const holdingOffset = bottom - holdingTop - headerAndBorder - holdingRows * rowHeight
      grid.style.setProperty('--home-trading-height', `${headerAndBorder + tradingRows * rowHeight}px`)
      grid.style.setProperty('--home-holding-height', `${headerAndBorder + holdingRows * rowHeight}px`)
      grid.style.setProperty('--home-holding-offset', `${Math.max(0, holdingOffset)}px`)
      setTradingVisibleRowCapacity(tradingRows)
      setHoldingVisibleRowCapacity(holdingRows)
    }
    updateCapacity()
    const observer = new ResizeObserver(updateCapacity)
    grid.querySelectorAll('.log-header, .asset-summary-box, .watchlist-panel, .holding-heading-main').forEach((element) => observer.observe(element))
    window.addEventListener('resize', updateCapacity)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateCapacity)
    }
  }, [currentActivePage, isInitialAppDataLoaded, isRemoteDataReady, isLongTermInvestor, homeSheetResetKey, scopedOpenTrades.length, showEmptyHoldingExample])
  const visibleWatchlistSortOptions = isLongTermInvestor
    ? watchlistSortOptions.filter((option) => option.value !== 'opinion_sell_first')
    : watchlistSortOptions
  const currentWatchlistSortOption = visibleWatchlistSortOptions.find((option) => option.value === watchlistSortSettings.primary) ?? visibleWatchlistSortOptions[0]
  const isEmailNotificationChannel = notificationPreferences.notificationChannel === 'email'
  const isNotificationIntegrationConnected = (channel: NotificationIntegrationChannel) => (
    channel === 'kakaoTalk' ? notificationPreferences.kakaoTalkConnected : notificationPreferences.slackConnected
  )
  const shouldApplyHomePinnedInlineStyle = typeof window !== 'undefined' && window.innerWidth > 760
  const watchlistPinnedStyle = isWatchlistPinned && shouldApplyHomePinnedInlineStyle ? homePinnedStyles.watchlist : undefined
  const holdingPinnedStyle = isHoldingPinned && shouldApplyHomePinnedInlineStyle ? homePinnedStyles.holding : undefined
  const tradingPinnedStyle = isTradingPinned && shouldApplyHomePinnedInlineStyle ? homePinnedStyles.trading : undefined

  useEffect(() => {
    if (!isTradingPinned && !isWatchlistPinned && !isHoldingPinned) return

    const refreshAllPinnedStyles = () => {
      if (window.innerWidth <= 760) {
        setHomePinnedStyles({})
        return
      }

      setHomePinnedStyles((current) => ({
        trading: isTradingPinned ? homePinnedStyleFor(tradingLogScrollRef.current, 'trading') : current.trading,
        watchlist: isWatchlistPinned ? homePinnedStyleFor(watchlistSheetRef.current, 'watchlist') : current.watchlist,
        holding: isHoldingPinned ? homePinnedStyleFor(holdingSheetRef.current, 'holding') : current.holding,
      }))
    }

    refreshAllPinnedStyles()
    const onResize = () => refreshAllPinnedStyles()
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [
    isTradingPinned,
    isWatchlistPinned,
    isHoldingPinned,
    canManageHoldingTrades,
    canEditCurrentWatchlist,
    isLongTermInvestor,
  ])

  const addStockInlineControl = isAddingStock && canEditCurrentWatchlist && !isCurrentWatchlistFull ? (
    <div className="inline-add analysis-inline-add" ref={inlineAddRef}>
      {(canShowOperatorImport || canShowWatchlistTypeImport) && (
        <div className="inline-add-toolbar">
          <span>직접 검색하거나 목록에서 가져올 수 있습니다.</span>
          <div className="inline-add-toolbar-actions">
            {canShowWatchlistTypeImport && (
              <button
                className="import-operator-button"
                type="button"
                onClick={() => setIsWatchlistTypeImportOpen(true)}
              >
                {otherInvestmentTypeLabel} 관심종목 불러오기
              </button>
            )}
            {canShowOperatorImport && (
              <button
                className="import-operator-button"
                type="button"
                onClick={() => setIsOperatorImportOpen(true)}
              >
                공수성가 종목 가져오기
              </button>
            )}
          </div>
        </div>
      )}
      <input
        autoFocus
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="삼성전자, 005930, AAPL"
      />
      {query && (
        <div className="inline-results">
          {searchResults.length > 0 ? searchResults.slice(0, 50).map((stock) => {
            const watchlistTickerSet = new Set(currentWatchlistTickers.map((item) => item.trim().toUpperCase()))
            const isAlreadyAdded = watchlistTickerSet.has(stock.ticker.trim().toUpperCase())

            return (
              <button
                disabled={isAlreadyAdded}
                key={stock.ticker}
                type="button"
                onClick={() => addToWatchlist(stock.ticker)}
              >
                <span>
                  <strong>{stock.name}</strong>
                  <small>{stock.ticker} · {stock.market}</small>
                </span>
                <span className="inline-result-action">{isAlreadyAdded ? '추가됨' : '추가'}</span>
              </button>
            )
          }) : (
            <div className="empty-result">
              검색 결과가 없습니다.<br />
              다른 종목명이나 티커로 다시 검색해 주세요.<br />
              현재는 한국, 미국 주식만 추가가 가능합니다.
            </div>
          )}
        </div>
      )}
    </div>
  ) : null

  const pullRefreshIndicatorDistance = isPullRefreshing ? PULL_REFRESH_TRIGGER_DISTANCE : pullRefreshDistance
  const isPullRefreshIndicatorVisible = isPullRefreshing || pullRefreshIndicatorDistance >= 36

  return (
    <main
      className={`app-shell ${showViewModeHint ? 'onboarding-active' : ''} ${isPullRefreshing ? 'pull-refreshing' : ''}`}
      style={{ '--mobile-view-scale': mobileViewScale / 100 } as CSSProperties}
      onTouchCancel={() => {
        if (!isPullRefreshing) resetPullRefresh()
      }}
      onTouchEnd={finishPullRefresh}
      onTouchMove={movePullRefresh}
      onTouchStart={startPullRefresh}
    >
      {showViewModeHint && <button className="view-mode-scrim" type="button" aria-label="안내 닫기" onClick={markViewModeHintSeen} />}
      {isOperatorImportOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, closeOperatorImportModal)}>
          <section
            aria-labelledby="operator-import-title"
            aria-modal="true"
            className="confirm-modal operator-import-modal"
            role="dialog"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={closeOperatorImportModal}>×</button>
            <h3 id="operator-import-title">공수성가 종목 가져오기</h3>
            <p>
              내 관심종목에 없는 공수성가 종목만 가져옵니다. 남은 슬롯 {personalRemainingSlots}개.
            </p>
            <div className="operator-import-status">
              <div className="operator-import-status-head">
                <strong>{operatorImportTickers.length}개 선택</strong>
                <button
                  className="operator-import-select-all"
                  type="button"
                  disabled={operatorImportSelectableTickers.length === 0}
                  onClick={toggleSelectAllOperatorImport}
                >
                  {isAllOperatorImportSelected ? '선택 해제' : '전체 선택'}
                </button>
              </div>
              <span>
                {personalRemainingSlots > 0
                  ? `${personalRemainingSlots}개까지 선택할 수 있어요. 한도에 도달하면 기존 관심종목을 제거한 뒤 다시 추가해 주세요.`
                  : '관심종목 50개 한도에 도달했습니다. 기존 종목을 제거한 뒤 다시 가져올 수 있습니다.'}
              </span>
            </div>
            <div className="operator-import-list">
              {operatorImportCandidates.length > 0 ? operatorImportCandidates.map((stock) => {
                const isChecked = operatorImportTickers.includes(stock.ticker)
                const isDisabled = !isChecked && isOperatorImportSelectionFull

                return (
                  <label className={`operator-import-option ${isDisabled ? 'disabled' : ''}`} key={stock.ticker}>
                    <input
                      checked={isChecked}
                      disabled={isDisabled}
                      type="checkbox"
                      onChange={() => toggleOperatorImportTicker(stock.ticker)}
                    />
                    <span className="market-flag" aria-hidden="true">{marketFlag(stock.market)}</span>
                    <span>
                      <strong>{stock.name}</strong>
                      <small>{stock.ticker} · {displayIndustryLabel(stock.industry)}</small>
                    </span>
                  </label>
                )
              }) : (
                <div className="operator-import-empty">
                  가져올 수 있는 공수성가 종목이 없습니다. 이미 모두 추가했거나 공수성가 목록을 불러오는 중입니다.
                </div>
              )}
            </div>
            {isOperatorImportSelectionFull && operatorImportCandidates.length > operatorImportTickers.length && (
              <div className="operator-import-limit-message">
                남은 {personalRemainingSlots}개를 모두 선택했습니다. 더 가져오려면 기존 관심종목을 제거한 다음 다시 추가해 주세요.
              </div>
            )}
            <div className="modal-actions">
              <button className="modal-cancel" type="button" onClick={closeOperatorImportModal}>취소</button>
              <button
                className="modal-confirm"
                disabled={operatorImportTickers.length === 0}
                type="button"
                onClick={() => void importOperatorStocks()}
              >
                선택한 종목 가져오기
              </button>
            </div>
          </section>
        </div>
      )}
      {!serviceAvailability.swingMaintenance && isWatchlistTypeImportOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, closeWatchlistTypeImportModal)}>
          <section
            aria-labelledby="watchlist-type-import-title"
            aria-modal="true"
            className="confirm-modal operator-import-modal"
            role="dialog"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={closeWatchlistTypeImportModal}>×</button>
            <h3 id="watchlist-type-import-title">{otherInvestmentTypeLabel} 관심종목 불러오기</h3>
            <p>
              {currentInvestmentTypeLabel} 관심종목에 없는 {otherInvestmentTypeLabel} 종목만 가져옵니다. 남은 슬롯 {activeWatchlistRemainingSlots}개.
            </p>
            <div className="operator-import-status">
              <div className="operator-import-status-head">
                <strong>{watchlistTypeImportTickers.length}개 선택</strong>
                <button
                  className="operator-import-select-all"
                  type="button"
                  disabled={watchlistTypeImportSelectableTickers.length === 0}
                  onClick={toggleSelectAllWatchlistTypeImport}
                >
                  {isAllWatchlistTypeImportSelected ? '선택 해제' : '전체 선택'}
                </button>
              </div>
              <span>
                {activeWatchlistRemainingSlots > 0
                  ? `${activeWatchlistRemainingSlots}개까지 선택할 수 있어요. 한도에 도달하면 기존 관심종목을 제거한 뒤 다시 추가해 주세요.`
                  : `관심종목 ${MAX_WATCHLIST_ITEMS}개 한도에 도달했습니다. 기존 종목을 제거한 뒤 다시 가져올 수 있습니다.`}
              </span>
            </div>
            <div className="operator-import-list">
              {watchlistTypeImportCandidates.length > 0 ? watchlistTypeImportCandidates.map((stock) => {
                const isChecked = watchlistTypeImportTickers.includes(stock.ticker)
                const isDisabled = !isChecked && isWatchlistTypeImportSelectionFull

                return (
                  <label className={`operator-import-option ${isDisabled ? 'disabled' : ''}`} key={stock.ticker}>
                    <input
                      checked={isChecked}
                      disabled={isDisabled}
                      type="checkbox"
                      onChange={() => toggleWatchlistTypeImportTicker(stock.ticker)}
                    />
                    <span className="market-flag" aria-hidden="true">{marketFlag(stock.market)}</span>
                    <span>
                      <strong>{stock.name}</strong>
                      <small>{stock.ticker} · {displayIndustryLabel(stock.industry)}</small>
                    </span>
                  </label>
                )
              }) : (
                <div className="operator-import-empty">
                  가져올 수 있는 {otherInvestmentTypeLabel} 종목이 없습니다. 이미 모두 추가했거나 {otherInvestmentTypeLabel} 관심종목이 비어 있습니다.
                </div>
              )}
            </div>
            {isWatchlistTypeImportSelectionFull && watchlistTypeImportCandidates.length > watchlistTypeImportTickers.length && (
              <div className="operator-import-limit-message">
                남은 {activeWatchlistRemainingSlots}개를 모두 선택했습니다. 더 가져오려면 기존 관심종목을 제거한 다음 다시 추가해 주세요.
              </div>
            )}
            <div className="modal-actions">
              <button className="modal-cancel" type="button" onClick={closeWatchlistTypeImportModal}>취소</button>
              <button
                className="modal-confirm"
                disabled={watchlistTypeImportTickers.length === 0}
                type="button"
                onClick={() => void importWatchlistTypeStocks()}
              >
                선택한 종목 가져오기
              </button>
            </div>
          </section>
        </div>
      )}
      <div
        aria-hidden="true"
        className={`pull-refresh-indicator ${isPullRefreshIndicatorVisible ? 'visible' : ''} ${isPullRefreshing ? 'refreshing' : ''}`}
        style={{ height: Math.round(pullRefreshIndicatorDistance) }}
      >
        <span className="pull-refresh-spinner" />
      </div>
      <header className={`app-header ${showViewModeHint ? 'onboarding-header' : ''}`}>
        <div className="brand">
          <img alt="공수성가 로고" className="brand-logo" src="/gongsu-logo.png" />
          <span>공수성가</span>
        </div>
        <nav className="gnb-menu" aria-label="주요 메뉴">
          {visibleGnbMenus.map((menu) => {
            const isActive = (menu === 'HOME' && currentActivePage === 'home') || (menu === '가치 분석' && currentActivePage === 'value-analysis') || (menu === '기술 분석' && currentActivePage === 'technical-analysis') || (menu === '시장 주요 이벤트' && currentActivePage === 'market-events') || (menu === '시장 트렌드' && currentActivePage === 'market-trends') || (menu === '운영 로그' && currentActivePage === 'admin-logs') || (menu === '사용 현황' && currentActivePage === 'dashboard') || (menu === '게시판' && currentActivePage === 'board')

            return (
              <button
                className={isActive ? 'active' : ''}
                key={menu}
                type="button"
                onClick={() => {
                  if (menu === 'HOME') setActivePage('home')
                  if (menu === '가치 분석') setActivePage('value-analysis')
                  if (menu === '기술 분석') setActivePage('technical-analysis')
                  if (menu === '시장 주요 이벤트') setActivePage('market-events')
                  if (menu === '시장 트렌드') setActivePage('market-trends')
                  if (menu === '운영 로그') setActivePage('admin-logs')
                  if (menu === '사용 현황') setActivePage('dashboard')
                  if (menu === '게시판') setActivePage('board')
                }}
              >
                {menu}
              </button>
            )
          })}
        </nav>
        <div className="updated-text">
          <span>데이터는 분석 별로 정해진 주기에 맞춰 업데이트됩니다.</span>
          <span>공수성가 또한 실제 데이터이며, 참고할 수 있게 제공됩니다.</span>
          <span>단, 모든 투자의 책임은 본인에게 있습니다.</span>
          {isAdminUser && refreshDataMessage && (
            <strong className={`refresh-data-message ${isRefreshingData ? 'refresh-data-message-active' : ''} ${refreshDataMessage.includes('반영됐습니다') ? 'refresh-data-message-success' : ''}`}>
              {refreshDataMessage}
            </strong>
          )}
        </div>
        <div className={`segmented-tabs global-tabs view-mode-tabs ${showViewModeHint ? 'view-mode-tabs-highlight' : ''}`} aria-label="화면 기준">
          <button
            className={effectiveViewMode === 'personal' ? 'active' : ''}
            disabled={isAdminUser}
            title={isAdminUser ? '어드민 계정은 공수성가 탭만 사용할 수 있습니다.' : undefined}
            type="button"
            onClick={() => changeViewMode('personal')}
          >
            본인
          </button>
          <button className={effectiveViewMode === 'operator' ? 'active' : ''} type="button" onClick={() => changeViewMode('operator')}>
            공수성가
          </button>
          {showViewModeHint && (
            <div className="view-mode-hint">
              <div className="view-mode-hint-copy">
                <span className="view-mode-hint-kicker">TIP</span>
                <span>본인과 공수성가 데이터를 이 탭에서 바로 바꿔볼 수 있어요. 잘 모르겠다면 먼저 공수성가부터 구경하면 돼요.</span>
              </div>
              <button className="view-mode-hint-close" type="button" aria-label="안내 닫기" onClick={markViewModeHintSeen} />
            </div>
          )}
        </div>
        {userSession && !isAdminUser && (
          <button className="reset-button" type="button" onClick={() => setIsResetConfirmOpen(true)}>
            초기화
          </button>
        )}
        {isAdminUser && (
          <button className="refresh-data-button" disabled={isRefreshingData} type="button" onClick={refreshCurrentData}>
            {isRefreshingData ? '갱신 중' : '즉시 갱신'}
          </button>
        )}
        <button
          className={`login-button ${userSession ? 'logged-in-button' : ''}`}
          type="button"
          onClick={() => setIsLoginOpen(true)}
        >
          {userSession ? userSession.name : '로그인'}
        </button>
      </header>

      {isInitialAppDataLoaded && !isRemoteDataReady && isAccountConnectionDelayed && (
        <section className="panel account-connection-notice" role="status">
          <div>
            <p>계정 연결이 지연되고 있습니다. 공개 분석은 계속 이용할 수 있습니다.</p>
            <button className="add-stock-button" type="button" onClick={() => window.location.reload()}>다시 시도</button>
          </div>
        </section>
      )}
      {!isInitialAppDataLoaded ? (
        appDataError ? (
        <section className="panel app-data-loading" role="status" aria-live="polite">
            <div>
              <p>{appDataError}</p>
              <button type="button" onClick={() => window.location.reload()}>다시 시도</button>
            </div>
        </section>
        ) : <AppDataSkeleton page={currentActivePage} isLongTermInvestor={isLongTermInvestor} />
      ) : currentActivePage === 'home' ? (
      <section className={`dashboard-grid ${isLongTermInvestor ? 'long-term-home-grid' : 'swing-home-grid'}`}>
        <section className={`panel trading-log-panel ${shouldDimPanelsForFirstVisitGuide ? 'dimmed-panel' : ''}`}>
          <div className="log-header">
            <div className="log-title-row">
              <h2>{isLongTermInvestor ? '투자 로그' : '트레이딩 로그'}</h2>
              <div className="strategy-filter" aria-label="전략 필터">
                <StrategyCriteriaLauncher investmentType={displayedInvestmentType} />
                {['전체', ...activeStrategyFilters].map((code) => (
                  <button
                    className={selectedStrategy === code ? 'active' : ''}
                    key={code}
                    type="button"
                    onClick={() => setSelectedStrategy(code)}
                  >
                    {code}
                  </button>
                ))}
              </div>
            </div>
            <div className="log-sub-row">
              <div className="log-meta">
                <p>총 투자 기간 {investingDays}일</p>
                {isLongTermInvestor
                  ? <p className="log-account-returns" tabIndex={0}>수익률: {visibleAccountReturns}</p>
                  : <p className="log-win-rate">승률: {visibleWinRates}</p>}
              </div>
              <div className="log-criteria-sort-row">
                {isLongTermInvestor
                  ? <p className="log-criteria-line">{longTermCriteriaLine}</p>
                  : <StrategyCriteriaSentence investmentType={displayedInvestmentType} />}
                <button
                  className="sort-button"
                  type="button"
                  onClick={() => setSortDirection((current) => current === 'desc' ? 'asc' : 'desc')}
                >
                  정렬
                  <span aria-hidden="true">{sortDirection === 'desc' ? '↓' : '↑'}</span>
                </button>
              </div>
            </div>
          </div>

          <div className="asset-summary-box" aria-label="현재 자산 요약">
            <AssetSummaryItem item={{
              label: '계좌', value: selectedPortfolioAccount.nickname, clickable: true,
              action: openContributionSettings,
            }} />
            {assetSummaryItems.map((item) => <AssetSummaryItem item={item} key={item.label} />)}
          </div>

          <SheetScrollSurface className="trading-log-scroll" wheelRef={tradingLogWheelRef} key={`trades-${homeSheetResetKey}`}>
            <table
              className={`sheet-table trading-log-table ${isLongTermInvestor ? 'long-term-trading-log-table' : ''} ${isTradingPinned ? 'pinned-home-table' : 'unpinned-home-table'}`}
              style={tradingPinnedStyle}
            >
              <thead>
                <tr>
                  <th>No</th>
                  <th className="home-name-header">
                    <span>종목명</span>
                    <button
                      aria-label={`${isLongTermInvestor ? '투자 로그' : '트레이딩 로그'} 종목명 고정 ${isTradingPinned ? '끄기' : '켜기'}`}
                      aria-pressed={isTradingPinned}
                      className={`home-pin-toggle ${isTradingPinned ? 'active' : ''}`}
                      title={isTradingPinned ? '종목명 고정 끄기' : '종목명 고정 켜기'}
                      type="button"
                      onClick={toggleTradingPinned}
                    >
                      <span aria-hidden="true">📌</span>
                    </button>
                  </th>
                  <th>티커</th>
                  {isAllPortfolioAccounts && <th>계좌명</th>}
                  <th>매수 신호일</th>
                  <th>매수 신호 가격</th>
                  {isLongTermInvestor && <th>현재/청산가(수익률)</th>}
                  {!isLongTermInvestor && <th>권장 매도가</th>}
                  {!isLongTermInvestor && <th>매도 신호일</th>}
                  {!isLongTermInvestor && <th>매도 신호 가격</th>}
                  {isLongTermInvestor && <th>청산일</th>}
                  <th>전략</th>
                  {!isLongTermInvestor && (
                    <th>
                      <MetricValue
                        tooltip={`매수한 종목의 산업군이 그 주 시장 트렌드 Top ${MEGA_TREND_INVESTMENT_RANK_LIMIT}에 있으면 충족입니다. 아니면 미충족으로 표시합니다.`}
                        onTooltipClose={() => setActiveTooltip(null)}
                        onTooltipOpen={openFloatingTooltip}
                      >
                        메가 트렌드
                      </MetricValue>
                    </th>
                  )}
                  {!isLongTermInvestor && <th>가격(수익률)</th>}
                  <th>투자금</th>
                  <th title={BUY_QUANTITY_DESCRIPTION}>매수 수량</th>
                  <th>예상 손익</th>
                  <th>보유 기간</th>
                  <th>결과</th>
                </tr>
              </thead>
              <tbody>
                {showEmptyTradeExample && exampleStock && (
                  <tr className="example-row">
                    <td className="numbering-cell">예시</td>
                    <td className="name-data-cell">
                      <StockNameCell
                        market={exampleStock.market}
                        name={exampleStock.name}
                        onTooltipClose={() => setActiveTooltip(null)}
                        onTooltipOpen={openFloatingTooltip}
                      />
                    </td>
                    <td className="ticker-cell">{exampleStock.ticker}</td>
                    {isAllPortfolioAccounts && <td className="dash-cell">-</td>}
                    <td>신호 발생 시</td>
                    <td className="number-cell">{displayCurrentPriceText(exampleStock)}</td>
                    {isLongTermInvestor && <td className="dash-cell">-</td>}
                    {!isLongTermInvestor && <td className="dash-cell">-</td>}
                    {!isLongTermInvestor && <td className="dash-cell">-</td>}
                    {!isLongTermInvestor && <td className="dash-cell">-</td>}
                    {isLongTermInvestor && <td className="dash-cell">-</td>}
                    <td><span className="example-note">매수 시그널 충족 시 기록됩니다.</span></td>
                    {!isLongTermInvestor && <td className="dash-cell">미충족</td>}
                    {!isLongTermInvestor && <td className="dash-cell">-</td>}
                    <td className="dash-cell">-</td>
                    <td className="dash-cell">-</td>
                    <td className="dash-cell">-</td>
                    <td className="dash-cell">-</td>
                    <td><span className="example-note">예시</span></td>
                  </tr>
                )}
                {displayedTradeRows.map(({ trade, rowNumber }) => {
                  const profileReturnPct = displayedTradeReturnPct(trade, apiStocks)
                  const returnPriceText = tradeReturnPriceText(trade, apiStocks)
                  const recommendedSellPrice = recommendedSellPriceText(trade)
                  const investedAmount = tradeInvestmentAmount(trade, portfolioSummary.amountByTradeKey)
                  const profitAmount = tradeProfitAmount(trade, apiStocks, portfolioSummary.amountByTradeKey)
                  const returnPriceCell = profileReturnPct === null ? (
                    <td className={returnPriceText === '-' ? 'dash-cell' : 'number-cell'}>{returnPriceText === '-' ? '-' : formatPriceWithReturn(returnPriceText, null)}</td>
                  ) : (
                    <td className={`number-cell ${tradeReturnClass(profileReturnPct)}`}>
                      {formatPriceWithReturn(returnPriceText, profileReturnPct)}
                    </td>
                  )
                  return (
                    <tr key={tradeKey(trade)}>
                      <td className="numbering-cell">{rowNumber}</td>
                      <td className="name-data-cell">
                        <StockNameCell
                          market={tradeMarket(trade)}
                          name={tradeName(trade)}
                          onTooltipClose={() => setActiveTooltip(null)}
                          onTooltipOpen={openFloatingTooltip}
                        />
                      </td>
                      <td className="ticker-cell">{trade.ticker}</td>
                      {isAllPortfolioAccounts && <td className="portfolio-account-cell">{portfolioAccountName(trade)}</td>}
                      <td>{tradeBuySignalDate(trade)}</td>
                      <td className="number-cell">{trade.buyPrice}</td>
                      {isLongTermInvestor && returnPriceCell}
                      {!isLongTermInvestor && (
                        <td
                          className={recommendedSellPrice === '-' ? 'dash-cell' : 'number-cell'}
                          title={recommendedSellPriceNote(trade.strategy)}
                        >
                          {recommendedSellPrice}
                        </td>
                      )}
                      {!isLongTermInvestor && <td>{trade.sellDate}</td>}
                      {!isLongTermInvestor && <td className={trade.sellPrice === '-' ? 'dash-cell' : 'number-cell'}>{trade.sellPrice}</td>}
                      {isLongTermInvestor && (
                        <td className={trade.status !== '보유 중' && trade.sellDate !== '-' ? '' : 'dash-cell'}>
                          {trade.status !== '보유 중' && trade.sellDate !== '-' ? trade.sellDate : '-'}
                        </td>
                      )}
                      <td className="strategy-data-cell">
                        <StrategyTag
                          investmentType={displayedInvestmentType}
                          onTooltipClose={() => setActiveTooltip(null)}
                          onTooltipOpen={openFloatingTooltip}
                          strategy={trade.strategy}
                        />
                      </td>
                      {!isLongTermInvestor && (
                        <td className={megaTrendStatus(trade).startsWith('충족') ? 'mega-trend-cell positive' : 'mega-trend-cell neutral'}>
                          {megaTrendStatus(trade)}
                        </td>
                      )}
                      {!isLongTermInvestor && returnPriceCell}
                      <td className="number-cell">{formatKrwAmount(investedAmount)}</td>
                      <td className="number-cell">{tradeBuyQuantityText(trade, investedAmount, cashFxRate)}</td>
                      <td className={`number-cell ${tradeProfitClass(profitAmount)}`}>{profitAmount === null ? '-' : formatKrwAmount(profitAmount)}</td>
                      <td>{holdingPeriodDays(trade)}</td>
                      <td>
                        <ResultBadge
                          onTooltipClose={() => setActiveTooltip(null)}
                          onTooltipOpen={openFloatingTooltip}
                          trade={trade}
                        />
                      </td>
                    </tr>
                  )
                })}
                {Array.from({ length: tradeBlankRows }).map((_, index) => (
                  <tr className="blank-row" key={`trade-blank-${index}`}>
                    {Array.from({ length: (isLongTermInvestor ? 13 : 16) + Number(isAllPortfolioAccounts) }).map((_, cellIndex) => (
                      <td className={cellIndex === 0 ? 'numbering-cell' : undefined} key={`trade-blank-${index}-${cellIndex}`}>{cellIndex === 0 ? '\u00a0' : ''}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </SheetScrollSurface>
        </section>

        <div className="right-column">
          <section className="panel watchlist-panel">
            <div className="section-heading">
              <div className="section-title-inline">
                <h2>관심 종목</h2>
                <span>총 {tableStocks.length}개</span>
              </div>
              <div className="heading-actions">
                {canEditCurrentWatchlist ? (
                  <>
                    {isCurrentWatchlistFull && (
                      <span className="watchlist-limit-copy">
                        관심 종목은 최대 {MAX_WATCHLIST_ITEMS}개까지 등록할 수 있습니다.
                        <br />
                        새 종목을 추가하려면 기존 관심 종목을 제거해 주세요.
                      </span>
                    )}
                    {selectedTickers.length > 0 && (
                      <button className="remove-selected-button" type="button" onClick={removeSelectedStocks}>
                        제거
                      </button>
                    )}
                    <button
                      className={`add-stock-button ${isCurrentWatchlistFull ? 'watchlist-limit-button' : ''}`}
                      disabled={isCurrentWatchlistFull}
                      ref={addStockButtonRef}
                      type="button"
                      onClick={requestAddStock}
                    >
                      + 추가
                    </button>
                  </>
                ) : (
                  <button
                    aria-disabled="true"
                    className="add-stock-button readonly-mode-button"
                    tabIndex={-1}
                    type="button"
                  >
                    공수성가 기준
                  </button>
                )}
                <div className="watchlist-sort-menu" ref={watchlistSortMenuRef}>
                  <button
                    aria-expanded={isWatchlistSortOpen}
                    aria-label={`관심 종목 정렬: ${currentWatchlistSortOption.label}`}
                    className={`sort-icon-button ${isWatchlistSortOpen ? 'active' : ''}`}
                    type="button"
                    onClick={() => setIsWatchlistSortOpen((current) => !current)}
                  >
                    <svg aria-hidden="true" viewBox="0 0 24 24">
                      <path d="M4 7h10" />
                      <path d="M18 7h2" />
                      <path d="M16 5v4" />
                      <path d="M4 12h3" />
                      <path d="M11 12h9" />
                      <path d="M9 10v4" />
                      <path d="M4 17h8" />
                      <path d="M16 17h4" />
                      <path d="M14 15v4" />
                    </svg>
                  </button>
                  {isWatchlistSortOpen && (
                    <div className="watchlist-sort-popover">
                      <div className="watchlist-sort-popover-header">
                        <strong>관심종목 정렬</strong>
                        <span>지금 보고 싶은 기준 하나만 선택하세요.</span>
                      </div>
                      <div className="watchlist-sort-options">
                        {visibleWatchlistSortOptions.map((option) => (
                          <button
                            className={watchlistSortSettings.primary === option.value ? 'active' : ''}
                            key={option.value}
                            type="button"
                            onClick={() => updateWatchlistSortSetting(option.value)}
                          >
                            <span>
                              <strong>{option.label}</strong>
                              <small>{option.description}</small>
                            </span>
                            {watchlistSortSettings.primary === option.value && <b aria-hidden="true">✓</b>}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {addStockInlineControl}

            <SheetScrollSurface className="watchlist-sheet" wheelRef={watchlistSheetWheelRef} key={`watchlist-${homeSheetResetKey}`}>
              {tableStocks.length === 0 ? (
                <div className="watchlist-empty-panel">
                  <div className="empty-watchlist">
                    <strong>관심 종목이 없습니다.</strong>
                    <span>
                      {isOperatorDataMode ? (
                        '포트폴리오 조정 중, 조금만 기다려 주세요.'
                      ) : '먼저 종목을 추가해 주세요.'}
                    </span>
                    {canEditCurrentWatchlist && (
                      <button type="button" onClick={requestAddStock}>관심 종목 추가</button>
                    )}
                  </div>
                </div>
              ) : (
                <table
                  className={`sheet-table watchlist-table ${canEditCurrentWatchlist ? 'editable-home-table' : 'readonly-home-table'} ${isWatchlistPinned ? 'pinned-home-table' : 'unpinned-home-table'}`}
                  style={watchlistPinnedStyle}
                >
                  <thead>
                    <tr>
                      {canEditCurrentWatchlist && (
                        <th
                          className="select-all-header"
                          role="button"
                          tabIndex={0}
                          onClick={() => toggleSelectAllTickers(tableStocks.map((stock) => stock.ticker))}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              toggleSelectAllTickers(tableStocks.map((stock) => stock.ticker))
                            }
                          }}
                        >
                          선택
                        </th>
                      )}
                      <th>No</th>
                      <th className="home-name-header">
                        <span>종목명</span>
                        <button
                          aria-label={isWatchlistPinned ? '관심 종목명 고정 끄기' : '관심 종목명 고정 켜기'}
                          aria-pressed={isWatchlistPinned}
                          className={`home-pin-toggle ${isWatchlistPinned ? 'active' : ''}`}
                          title={isWatchlistPinned ? '종목명 고정 끄기' : '종목명 고정 켜기'}
                          type="button"
                          onClick={toggleWatchlistPinned}
                        >
                          <span aria-hidden="true">📌</span>
                        </button>
                      </th>
                      <th>티커</th>
                      <th>산업군</th>
                      <th>
                        <MetricValue
                          tooltip={FAIR_PRICE_RANGE_TOOLTIP}
                          onTooltipClose={() => setActiveTooltip(null)}
                          onTooltipOpen={openFloatingTooltip}
                        >
                          적정 주가 범위
                        </MetricValue>
                      </th>
                      <th>현재가</th>
                      <th>가치 분석</th>
                      <th>기술 분석</th>
                      <th>보유 여부</th>
                      <th>매수 전략</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tableStocks.map((stock, index) => {
                      const displayValuation = displayStockValuation(stock)
                      const displayOpinion = isLongTermInvestor && stock.opinion === '매도' ? '관망' : displayStockOpinion(stock)
                      const isHolding = isSystemHolding(stock.ticker, scopedTrades)
                      const buyStrategies = displayStrategiesForStock(stock, scopedTrades)

                      return (
                      <tr key={stock.ticker}>
                        {canEditCurrentWatchlist && (
                          <td className="checkbox-cell">
                            <input
                              aria-label={`${stock.name} 선택`}
                              checked={selectedTickers.includes(stock.ticker)}
                              onChange={() => toggleSelectedTicker(stock.ticker)}
                              type="checkbox"
                            />
                          </td>
                        )}
                        <td className="numbering-cell">
                          <span>{index + 1}</span>
                        </td>
                        <td className="name-data-cell">
                          <StockNameCell
                            market={stock.market}
                            name={stock.name}
                            onTooltipClose={() => setActiveTooltip(null)}
                            onTooltipOpen={openFloatingTooltip}
                          />
                        </td>
                        <td className="ticker-cell">{stock.ticker}</td>
                        <td className="industry-cell">
                          {isPendingValue(displayIndustryLabel(stock.industry)) ? (
                            <span className="pending-update-label">{industryPendingLabel}</span>
                          ) : displayIndustryLabel(stock.industry)}
                        </td>
                        <td className="number-cell">
                          {isFairPriceUnavailable(stock) || stock.fairPriceReason === 'insufficient_financials' ? (
                            <span className="unavailable-value-label">{displayFairPriceText(stock)}</span>
                          ) : isPendingValue(stock.fairPrice) ? (
                            <span className="pending-update-label">{fairPricePendingLabel}</span>
                          ) : displayFairPriceText(stock)}
                        </td>
                        <td className="number-cell">
                          {isPendingValue(stock.currentPrice) ? (
                            <span className="pending-update-label">{currentPricePendingLabel}</span>
                          ) : <CurrentQuote stock={stock} />}
                        </td>
                        <td><span className={`status-badge ${valuationBadgeClass(displayValuation)}`}>{displayValuation}</span></td>
                        <td><span className={`status-badge ${statusClass(displayOpinion)}`}>{displayOpinion}</span></td>
                        <td>
                          <span className={`status-badge ${isHolding ? 'positive' : 'neutral'}`}>{isHolding ? '보유중' : '미보유'}</span>
                        </td>
                        <td className={isHolding ? 'strategy-data-cell' : 'strategy-data-cell dash-cell'}>
                          {isHolding && buyStrategies.length > 0 ? buyStrategies.map((strategy) => (
                            <StrategyTag
                              investmentType={displayedInvestmentType}
                              key={strategy}
                              onTooltipClose={() => setActiveTooltip(null)}
                              onTooltipOpen={openFloatingTooltip}
                              strategy={strategy}
                            />
                          )) : '-'}
                        </td>
                      </tr>
                      )
                    })}
                    {Array.from({ length: watchlistBlankRows }).map((_, index) => (
                      <tr className="blank-row" key={`watchlist-blank-${index}`}>
                        {canEditCurrentWatchlist && <td></td>}
                        <td className="numbering-cell">&nbsp;</td>
                        <td>&nbsp;</td>
                        <td></td>
                        <td></td>
                        <td></td>
                        <td></td>
                        <td></td>
                        <td></td>
                        <td></td>
                        <td></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </SheetScrollSurface>
          </section>

          <section className={`panel ${shouldDimPanelsForFirstVisitGuide ? 'dimmed-panel' : ''}`}>
            <div className="section-heading holding-heading">
              <div className="holding-heading-main">
                <div className="section-title-inline">
                  <h2>보유중인 종목 (전략 단위)</h2>
                  <span>총 {scopedOpenTrades.length}개</span>
                </div>
                <p className="section-note holding-section-note">앱 서비스 기준이라 실제 보유와는 무관합니다.</p>
              </div>
              <div className="heading-actions">
                {canManageHoldingTrades && (
                  <>
                    {selectedHoldingTradeKeys.length > 0 && (
                      <button className="add-stock-button" disabled={isSavingTradeLogs} type="button" onClick={openHoldingEditModal}>
                        수정
                      </button>
                    )}
                    <button
                      aria-hidden={selectedHoldingTradeKeys.length === 0}
                      className={`liquidation-selected-button ${selectedHoldingTradeKeys.length === 0 ? 'reserved-action-button' : ''}`}
                      tabIndex={selectedHoldingTradeKeys.length === 0 ? -1 : 0}
                      type="button"
                      onClick={() => {
                        if (selectedHoldingTradeKeys.length > 0 && !isSavingTradeLogs) openHoldingLiquidationModal()
                      }}
                    >
                      {isSavingTradeLogs ? '저장 중' : '청산'}
                    </button>
                    <button
                      aria-hidden={selectedHoldingTradeKeys.length === 0}
                      className={`remove-selected-button ${selectedHoldingTradeKeys.length === 0 ? 'reserved-action-button' : ''}`}
                      tabIndex={selectedHoldingTradeKeys.length === 0 ? -1 : 0}
                      type="button"
                      onClick={() => {
                        if (selectedHoldingTradeKeys.length > 0 && !isSavingTradeLogs) setIsHoldingDeleteConfirmOpen(true)
                      }}
                    >
                      삭제
                    </button>
                    <button
                      className="add-stock-button"
                      disabled={isSavingTradeLogs}
                      type="button"
                      onClick={() => {
                        if (!isSavingTradeLogs) openManualHoldingModal()
                      }}
                    >
                      + 직접 추가
                    </button>
                  </>
                )}
              </div>
            </div>

            <SheetScrollSurface className="holding-sheet" wheelRef={holdingSheetWheelRef} key={`holdings-${homeSheetResetKey}`}>
              <table
                className={`sheet-table holding-table ${isLongTermInvestor ? 'long-term-holding-table' : ''} ${canManageHoldingTrades ? 'editable-home-table' : 'readonly-home-table'} ${isHoldingPinned ? 'pinned-home-table' : 'unpinned-home-table'}`}
                style={holdingPinnedStyle}
              >
                <thead>
                  <tr>
                    {canManageHoldingTrades && (
                      <th
                        className="select-all-header"
                        role="button"
                        tabIndex={0}
                        onClick={() => toggleSelectAllHoldingTrades(scopedOpenTrades.map((trade) => tradeKey(trade)))}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            toggleSelectAllHoldingTrades(scopedOpenTrades.map((trade) => tradeKey(trade)))
                          }
                        }}
                      >
                        선택
                      </th>
                    )}
                    <th>No</th>
                    <th className="home-name-header">
                      <span>종목명</span>
                      <button
                        aria-label={isHoldingPinned ? '보유 종목명 고정 끄기' : '보유 종목명 고정 켜기'}
                        aria-pressed={isHoldingPinned}
                        className={`home-pin-toggle ${isHoldingPinned ? 'active' : ''}`}
                        title={isHoldingPinned ? '종목명 고정 끄기' : '종목명 고정 켜기'}
                        type="button"
                        onClick={toggleHoldingPinned}
                      >
                        <span aria-hidden="true">📌</span>
                      </button>
                    </th>
                    <th>티커</th>
                    {isAllPortfolioAccounts && <th>계좌명</th>}
                    <th>매수 신호일</th>
                    <th>매수 신호 가격</th>
                    <th title={BUY_QUANTITY_DESCRIPTION}>매수 수량</th>
                    {!isLongTermInvestor && <th>권장 매도가</th>}
                    <th>매수 전략</th>
                    <th>현재가(수익률)</th>
                    <th>보유 기간</th>
                  </tr>
                </thead>
                <tbody>
                  {showEmptyHoldingExample && exampleStock && (
                    <tr className="example-row">
                      {canManageHoldingTrades && <td></td>}
                      <td className="numbering-cell">예시</td>
                      <td className="name-data-cell">
                        <StockNameCell
                          market={exampleStock.market}
                          name={exampleStock.name}
                          onTooltipClose={() => setActiveTooltip(null)}
                          onTooltipOpen={openFloatingTooltip}
                        />
                      </td>
                      <td className="ticker-cell">{exampleStock.ticker}</td>
                      {isAllPortfolioAccounts && <td className="dash-cell">-</td>}
                      <td>신호 발생 시</td>
                      <td className="number-cell">{displayCurrentPriceText(exampleStock)}</td>
                      <td className="dash-cell">-</td>
                      {!isLongTermInvestor && <td className="dash-cell">-</td>}
                      <td className="holding-example-note-cell"><span className="example-note">보유 전환 시 표시됩니다.</span></td>
                      <td className="dash-cell">-</td>
                      <td className="dash-cell">-</td>
                    </tr>
                  )}
                  {scopedOpenTrades.map((trade, index) => {
                    const openReturnPct = currentReturnPct(trade, apiStocks)
                    const currentPriceText = tradeCurrentPriceText(trade, apiStocks)
                    const recommendedSellPrice = recommendedSellPriceText(trade)
                    const investedAmount = tradeInvestmentAmount(trade, portfolioSummary.amountByTradeKey)

                    return (
                      <tr key={`open-${tradeKey(trade)}`}>
                        {canManageHoldingTrades && (
                          <td className="checkbox-cell">
                            <input
                              aria-label={`${tradeName(trade)} 보유 항목 선택`}
                              checked={selectedHoldingTradeKeys.includes(tradeKey(trade))}
                              disabled={isSavingTradeLogs}
                              onChange={() => toggleSelectedHoldingTrade(tradeKey(trade))}
                              type="checkbox"
                            />
                          </td>
                        )}
                        <td className="numbering-cell">{index + 1}</td>
                        <td className="name-data-cell">
                          <StockNameCell
                            market={tradeMarket(trade)}
                            name={tradeName(trade)}
                            onTooltipClose={() => setActiveTooltip(null)}
                            onTooltipOpen={openFloatingTooltip}
                          />
                        </td>
                        <td className="ticker-cell">{trade.ticker}</td>
                        {isAllPortfolioAccounts && <td className="portfolio-account-cell">{portfolioAccountName(trade)}</td>}
                        <td>{tradeBuySignalDate(trade)}</td>
                        <td className="number-cell">{trade.buyPrice}</td>
                        <td className="number-cell">{tradeBuyQuantityText(trade, investedAmount, cashFxRate)}</td>
                        {!isLongTermInvestor && (
                          <td
                            className={recommendedSellPrice === '-' ? 'dash-cell' : 'number-cell'}
                            title={recommendedSellPriceNote(trade.strategy)}
                          >
                            {recommendedSellPrice}
                          </td>
                        )}
                        <td className="strategy-data-cell">
                          <StrategyTag
                            investmentType={displayedInvestmentType}
                            onTooltipClose={() => setActiveTooltip(null)}
                            onTooltipOpen={openFloatingTooltip}
                            strategy={trade.strategy}
                          />
                        </td>
                        {currentPriceText === '-' ? (
                          <td className="dash-cell">-</td>
                        ) : (
                          <td className={`number-cell ${openReturnPct === null ? '' : returnClass(openReturnPct)}`}>
                            {formatPriceWithReturn(currentPriceText, openReturnPct)}
                          </td>
                        )}
                        <td>{holdingPeriodDays(trade)}</td>
                      </tr>
                    )
                  })}
                  {Array.from({ length: holdingBlankRows }).map((_, index) => (
                    <tr className="blank-row" key={`holding-blank-${index}`}>
                      {canManageHoldingTrades && <td></td>}
                      <td className="numbering-cell">&nbsp;</td>
                      <td></td>
                      <td>&nbsp;</td>
                      {isAllPortfolioAccounts && <td></td>}
                      <td></td>
                      <td></td>
                      <td></td>
                      <td></td>
                      <td></td>
                      {!isLongTermInvestor && <td></td>}
                      <td></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </SheetScrollSurface>
          </section>
        </div>
      </section>
      ) : currentActivePage === 'market-events' ? (
        <MarketEventsPage
          groups={apiMarketEventGroups}
          yearLabel={marketEventYearLabel}
          months={marketEventMonths}
          isAdmin={isAdminUser}
          isSaving={isSavingMarketEvents}
          isDirty={isMarketEventsDirty}
          onTooltipClose={() => setActiveTooltip(null)}
          onTooltipOpen={openFloatingTooltip}
          onYearLabelChange={updateMarketEventYearLabel}
          onMonthChange={updateMarketEventMonth}
          onEventChange={updateMarketEventEntry}
          onSave={saveMarketEventEntries}
        />
      ) : currentActivePage === 'market-trends' ? (
        <MarketTrendsPage
          rows={apiMarketTrendRows}
          updateLabel={formatUpdateLabel(apiMetas.marketTrends)}
          isAdmin={isAdminUser}
          selectedRowKeys={selectedMarketTrendRowKeys}
          isSaving={isSavingMarketTrends}
          onToggleRow={toggleSelectedMarketTrendRow}
          onDeleteSelected={openMarketTrendDeleteConfirm}
          onTooltipClose={() => setActiveTooltip(null)}
          onTooltipOpen={openFloatingTooltip}
        />
      ) : currentActivePage === 'dashboard' && isAdminUser ? (
        <UsageDashboard excludeEmails={configuredAdminEmails()} />
      ) : currentActivePage === 'admin-logs' && isAdminUser ? (
        <AdminLogsPage logs={apiLogs} isLoading={isLoadingApiLogs} onRefresh={loadApiLogs} />
      ) : currentActivePage === 'board' && isAdminUser && ADMIN_BOARD_FEATURE_ENABLED ? (
        <BoardPage
          category={boardCategory}
          content={boardContent}
          commentDrafts={boardCommentDrafts}
          currentUserId={boardCurrentUserId(userSession)}
          filter={boardFilter}
          page={boardPage}
          posts={boardPosts}
          selectedPostIds={selectedBoardPostIds}
          showMineOnly={showMineOnly}
          sortDirection={boardSortDirection}
          onCategoryChange={setBoardCategory}
          onCommentChange={updateBoardCommentDraft}
          onContentChange={setBoardContent}
          onDeletePost={deleteBoardPost}
          onFilterChange={setBoardFilter}
          onHideSelectedPosts={hideSelectedBoardPosts}
          onPageChange={setBoardPage}
          onRemoveSelectedPosts={removeSelectedBoardPosts}
          onSelectedPostIdsChange={setSelectedBoardPostIds}
          onShowMineOnlyChange={setShowMineOnly}
          onSortDirectionChange={setBoardSortDirection}
          onSubmit={submitBoardPost}
          onSubmitComment={submitBoardComment}
        />
      ) : currentActivePage === 'value-analysis' ? (
        <ValueAnalysisPage
          stocks={tableStocks}
          viewMode={effectiveViewMode}
          valuationRows={apiValuationMetrics}
          updateLabel={formatUpdateLabel(apiMetas.valuation)}
          addStockControl={addStockInlineControl}
          onTooltipClose={() => setActiveTooltip(null)}
          onTooltipOpen={openFloatingTooltip}
          onAddStock={requestAddStock}
        />
      ) : (
        <TechnicalAnalysisPage
          stocks={tableStocks}
          viewMode={effectiveViewMode}
          marketSnapshot={apiMarketSnapshot}
          technicalRows={apiTechnicalRows}
          tradeLogs={systemTradeLogs}
          hideSellSignals={isLongTermInvestor}
          updateLabel={formatUpdateLabel(apiMetas.technical)}
          addStockControl={addStockInlineControl}
          onTooltipClose={() => setActiveTooltip(null)}
          onTooltipOpen={openFloatingTooltip}
          onAddStock={requestAddStock}
        />
      )}
      {activeTooltip && (
        <div
          className={`floating-tooltip mobile-floating-tooltip ${currentActivePage === 'market-events' ? 'market-events-floating-tooltip' : ''} ${activeTooltip.className ?? ''}`}
          style={{
            left: activeTooltip.x,
            top: activeTooltip.y,
          }}
          onClick={(event) => event.stopPropagation()}
        >
          {activeTooltip.text}
        </div>
      )}
      {shouldShowInvestmentProfileOnboarding && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, closeInvestmentProfileOnboarding)}>
          <section aria-modal="true" className="confirm-modal investment-profile-modal" role="dialog">
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={closeInvestmentProfileOnboarding}>
              ×
            </button>
            <div className="investment-profile-header">
              <span>첫 설정</span>
              <h3>투자성향을 선택해 주세요</h3>
              <p>원하는 성향을 선택한 뒤 확인을 눌러 주세요. 닫으면 기본값인 가치투자로 시작합니다.</p>
            </div>
            <div className="investment-option-grid">
              {investmentProfileOptions.map((option) => (
                <button
                  className={`investment-option-card ${onboardingInvestmentType === option.value ? 'active' : ''}`}
                  key={option.value}
                  type="button"
                  disabled={serviceAvailability.swingMaintenance && option.value === 'swing'}
                  onClick={() => setOnboardingInvestmentType(option.value)}
                >
                  <strong className="investment-option-title">
                    <span>{option.title}</span>
                    {option.recommended && <em className="investment-recommended-tag">권장</em>}
                  </strong>
                  <span>{option.description}</span>
                  <ul>
                    {option.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
                  </ul>
                </button>
              ))}
            </div>
            <div className="modal-actions investment-profile-actions">
              <button className="modal-confirm" type="button" onClick={confirmInvestmentProfileOnboarding}>
                확인
              </button>
            </div>
          </section>
        </div>
      )}
      {isLoginOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, closeLoginModal)}>
          <form
            aria-modal="true"
            className={`confirm-modal login-modal ${userSession && authMode !== 'reset' ? 'account-modal' : ''}`}
            role="dialog"
            onSubmit={submitLogin}
          >
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={closeLoginModal}>
              ×
            </button>
            <h3>{userSession && authMode !== 'reset' ? '내 계정' : authMode === 'recover' ? '비밀번호 찾기' : authMode === 'reset' ? '비밀번호 변경' : '로그인'}</h3>
            {!userSession && pendingNotificationUnsubscribeToken() && (
              <span className="field-message field-message-note">로그인하면 이 이메일의 알림 설정을 자동으로 해제합니다.</span>
            )}
            {userSession && authMode !== 'reset' ? (
              <>
                {authInfoMessage && (
                  <div className="recovery-sent-card account-auth-feedback">
                    {authInfoMessage.split('\n').map((line, index) => (
                      index === 0 ? <strong key={`${line}-${index}`}>{line}</strong> : <span key={`${line}-${index}`}>{line}</span>
                    ))}
                  </div>
                )}
                <div className="account-settings-stack">
                  <div className="login-account-card">
                    <span>로그인 계정</span>
                    <strong>{userSession.email}</strong>
                  </div>
                  <div className="account-alert-card notification-channel-card">
                    <div className="account-alert-header">
                      <span>알림 수신처</span>
                    </div>
                    <div className="notification-channel-options">
                      <div className="notification-channel-option">
                        <button
                          className={`notification-channel-button email-channel-button ${isEmailNotificationChannel ? 'active' : ''}`}
                          disabled={isEmailNotificationChannel}
                          type="button"
                          onClick={selectEmailNotificationChannel}
                        >
                          <span className="notification-integration-logo email-logo" aria-hidden="true">@</span>
                          <span>
                            <strong>이메일</strong>
                            <small>{isEmailNotificationChannel ? '수신 중' : '메일로 받기'}</small>
                          </span>
                        </button>
                      </div>
                      {notificationIntegrationOptions.map((option) => {
                        const isConnected = isNotificationIntegrationConnected(option.channel)
                        const isActive = notificationPreferences.notificationChannel === option.channel
                        const isUnavailable = Boolean(option.disabled)
                        const isConnecting = connectingNotificationChannel === option.channel

                        return (
                          <div
                            className={`notification-channel-option ${isConnected && !isUnavailable ? 'connected' : ''}`}
                            key={option.channel}
                          >
                            <button
                              className={`notification-channel-button ${option.channel === 'kakaoTalk' ? 'kakao-card' : 'slack-card'} ${isActive ? 'active' : ''} ${isUnavailable ? 'unavailable' : ''}`}
                              disabled={isActive || isUnavailable || isConnecting}
                              type="button"
                              onClick={() => {
                                if (isConnected) {
                                  selectNotificationIntegrationChannel(option.channel)
                                  return
                                }
                                void connectNotificationChannel(option.channel)
                              }}
                            >
                              <span className="notification-integration-logo" aria-hidden="true">
                                {option.channel === 'slack' ? (
                                  <span className="slack-logo-mark">
                                    <i className="slack-dot slack-dot-green"></i>
                                    <i className="slack-dot slack-dot-blue"></i>
                                    <i className="slack-dot slack-dot-yellow"></i>
                                    <i className="slack-dot slack-dot-red"></i>
                                  </span>
                                ) : (
                                  <svg className="kakao-logo-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                                    <path
                                      fill="#3C1E1E"
                                      d="M12 3C6.477 3 2 6.463 2 10.733c0 2.76 1.84 5.18 4.6 6.54-.2.74-.726 2.69-.83 3.107-.13.516.19.51.4.37.165-.11 2.62-1.78 3.685-2.51.69.1 1.4.153 2.145.153 5.523 0 10-3.463 10-7.733S17.523 3 12 3z"
                                    />
                                  </svg>
                                )}
                              </span>
                              <span>
                                <strong>{option.shortTitle}</strong>
                                <small>{isUnavailable ? '비용 문제로 당분간 도입 계획 없음' : isConnecting ? '연동 중' : isActive ? '수신 중' : isConnected ? '연동됨' : '연동'}</small>
                              </span>
                            </button>
                            {isConnected && !isUnavailable && (
                              <button
                                className="notification-channel-disconnect"
                                type="button"
                                onClick={() => disconnectNotificationChannel(option.channel)}
                              >
                                해제
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                    {isEmailNotificationChannel && (
                      <label className="account-alert-email-field notification-channel-email-field">
                        <div className="account-alert-email-field-header">
                          <span>알림 받을 이메일</span>
                          <small>비워두면 가입한 이메일을 사용합니다.</small>
                        </div>
                        <input
                          autoComplete="email"
                          inputMode="email"
                          placeholder={userSession.email}
                          type="email"
                          value={notificationPreferences.recipientEmail}
                          onChange={(event) => updateNotificationRecipientEmail(event.target.value)}
                        />
                      </label>
                    )}
                  </div>
                  <div className="account-alert-card">
                    <div className="account-alert-header">
                      <span>알림 설정</span>
                    </div>
                    {[...notificationOptions, ...(isAdminUser ? adminNotificationOptions : [])].map((option) => (
                      <label className="account-alert-toggle" key={option.key}>
                        <span>
                          <strong>{option.title}</strong>
                          <small>{option.description}</small>
                        </span>
                        <input
                          checked={notificationPreferences[option.key]}
                          type="checkbox"
                          onChange={(event) => updateNotificationPreference(option.key, event.target.checked)}
                        />
                      </label>
                    ))}
                  </div>
                  <div className="account-alert-card investment-settings-card">
                    <div className="account-alert-header">
                      <span>성향</span>
                      <small>성향에 따라 신호가 달라집니다.</small>
                    </div>
                    <div className="investment-option-grid compact">
                      {investmentProfileOptions.map((option) => (
                        <button
                          className={`investment-option-card ${displayedInvestmentType === option.value ? 'active' : ''}`}
                          key={option.value}
                          type="button"
                          disabled={serviceAvailability.swingMaintenance && option.value === 'swing'}
                          onClick={() => selectInvestmentType(option.value)}
                        >
                          <strong className="investment-option-title">
                            <span>{option.title}</span>
                            {option.recommended && <em className="investment-recommended-tag">권장</em>}
                          </strong>
                          <span>{option.description}</span>
                          <ul>
                            {option.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
                          </ul>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                {canUseAccountSwitch && (
                  <div className="account-bypass-card">
                    <span>테스트 전환</span>
                    <div className="account-bypass-actions">
                      <button
                        className={!isAdminUser ? 'active' : ''}
                        type="button"
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          switchTestSession('user')
                        }}
                      >
                        일반 계정
                      </button>
                      <button
                        className={isAdminUser ? 'active' : ''}
                        type="button"
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          switchTestSession('admin')
                        }}
                      >
                        어드민 계정
                      </button>
                    </div>
                  </div>
                )}
                <div className="modal-actions auth-modal-actions">
                  <button className="modal-confirm logout-confirm auth-submit-button" type="button" onClick={logout}>
                    로그아웃
                  </button>
                </div>
                <button className="auth-secondary-text-button" type="button" onClick={() => void logoutAndOpenLogin()}>
                  다른 메일로 로그인
                </button>
                {accountDeleteError && (
                  <span className="login-error account-delete-error">
                    {accountDeleteError.split('\n').map((line, index) => (
                      <Fragment key={`${line}-${index}`}>
                        {line}
                        {index < accountDeleteError.split('\n').length - 1 && <br />}
                      </Fragment>
                    ))}
                  </span>
                )}
                <div className="account-delete-footer">
                  <button
                    className="account-delete-text-button"
                    type="button"
                    onClick={() => {
                      setAccountDeleteError('')
                      setIsAccountDeleteConfirmOpen(true)
                    }}
                  >
                    회원탈퇴
                  </button>
                </div>
              </>
            ) : (
              <>
                {authMode !== 'recover' && authMode !== 'reset' ? (
                  <div className="auth-mode-tabs" aria-label="인증 방식">
                    <button className={authMode === 'login' ? 'active' : ''} type="button" onClick={() => switchAuthMode('login')}>
                      로그인
                    </button>
                    <button className={authMode === 'signup' ? 'active' : ''} type="button" onClick={() => switchAuthMode('signup')}>
                      회원가입
                    </button>
                  </div>
                ) : (
                  <button className="auth-back-button" type="button" onClick={() => switchAuthMode('login')}>
                    로그인으로 돌아가기
                  </button>
                )}
                {authMode !== 'signup' && (
                  <p>{authMode === 'login' ? '가입한 이메일과 비밀번호로 로그인해 주세요.' : authMode === 'reset' ? '새 비밀번호를 입력해 변경을 완료해 주세요.' : '가입한 이메일을 입력하면 비밀번호 재설정 안내를 받을 수 있습니다.'}</p>
                )}
                {serviceStatusMessage && (
                  <div className="recovery-sent-card">
                    <strong>
                      {isSupabaseConfigured
                        ? '계정 동기화 중입니다.'
                        : import.meta.env.DEV
                          ? '서비스 계정 설정이 필요합니다.'
                          : '로그인 일시 불가'}
                    </strong>
                    <span>{serviceStatusMessage}</span>
                  </div>
                )}
                {canUseLocalAuthBypass && authMode !== 'reset' && (
                  <div className="account-bypass-card">
                    <span>로컬 테스트 우회</span>
                    <div className="account-bypass-actions">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          switchTestSession('user')
                        }}
                      >
                        일반 계정으로 입장
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          switchTestSession('admin')
                        }}
                      >
                        어드민 계정으로 입장
                      </button>
                    </div>
                  </div>
                )}
                {authMode !== 'reset' && (
                  <label className="login-field">
                    <span>이메일</span>
                  <input
                    autoFocus
                    aria-invalid={shouldShowEmailValidation}
                    value={loginEmail}
                    onChange={(event) => {
                      setLoginEmail(event.target.value)
                      setLoginError('')
                      setIsRecoverySent(false)
                    }}
                    placeholder="name@example.com"
                    type="email"
                    />
                    {authMode === 'signup' && (
                      <span className="field-message field-message-note">
                        가입 확인 메일을 받을 실제 이메일 주소를 입력해 주세요.
                      </span>
                    )}
                  </label>
                )}
                {authMode !== 'reset' && shouldShowEmailValidation && <span className="login-error">이메일 형식이 올바르지 않습니다.</span>}
                {authMode !== 'recover' && (
                  <>
                    <div className="login-field">
                      <label htmlFor="login-password"><span>비밀번호</span></label>
                      <div className="login-password-control">
                        <input
                          id="login-password"
                          aria-invalid={shouldShowPasswordValidation}
                          autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
                          value={loginPassword}
                          onChange={(event) => {
                            setLoginPassword(event.target.value)
                            setLoginError('')
                          }}
                          placeholder="8자 이상"
                          type={authMode === 'login' && showLoginPassword ? 'text' : 'password'}
                        />
                        {authMode === 'login' && (
                          <button aria-label={showLoginPassword ? '비밀번호 숨기기' : '비밀번호 표시'}
                            className="login-password-toggle" type="button"
                            onClick={() => setShowLoginPassword((visible) => !visible)}>
                            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
                              <circle cx="12" cy="12" r="2.5" />
                              {showLoginPassword && <path d="m3 3 18 18" />}
                            </svg>
                          </button>
                        )}
                      </div>
                    </div>
                    {shouldShowPasswordValidation && <span className="login-error">비밀번호는 8자 이상이어야 합니다.</span>}
                    {authMode === 'login' && (
                      <button className="forgot-password-button" type="button" onClick={() => switchAuthMode('recover')}>
                        비밀번호를 잊으셨나요?
                      </button>
                    )}
                    {(authMode === 'signup' || authMode === 'reset') && (
                      <label className="login-field">
                        <span>비밀번호 확인</span>
                        <input
                          aria-invalid={shouldShowPasswordConfirmValidation}
                          value={loginPasswordConfirm}
                          onChange={(event) => {
                            setLoginPasswordConfirm(event.target.value)
                            setLoginError('')
                          }}
                          placeholder="비밀번호 재입력"
                          type="password"
                        />
                      </label>
                    )}
                    {shouldShowPasswordConfirmValidation && <span className="login-error">비밀번호가 일치하지 않습니다.</span>}
                  </>
                )}
                {authInfoMessage && (
                  <div className="recovery-sent-card">
                    {authInfoMessage.split('\n').map((line, index) => (
                      index === 0 ? <strong key={line}>{line}</strong> : <span key={line}>{line}</span>
                    ))}
                    {signupConfirmationEmail && (
                      <button className="auth-resend-button" type="button" onClick={() => void resendSignupConfirmation()}>
                        확인 메일 다시 보내기
                      </button>
                    )}
                  </div>
                )}
                {loginError && <span className="login-error">{loginError}</span>}
                <div className="modal-actions auth-modal-actions">
                  <button className="modal-confirm auth-submit-button" disabled={isAuthSubmitDisabled} type="submit">
                    {authMode === 'login' ? '로그인' : authMode === 'signup' ? '회원가입' : authMode === 'reset' ? '비밀번호 변경하기' : '재설정 안내 받기'}
                  </button>
                </div>
              </>
            )}
          </form>
        </div>
      )}
      {isResetConfirmOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => setIsResetConfirmOpen(false))}>
          <div aria-modal="true" className="confirm-modal" role="dialog">
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={() => setIsResetConfirmOpen(false)}>×</button>
            <h3>{isAdminUser ? '공수성가 기록을 모두 초기화할까요?' : '본인 기록을 모두 초기화할까요?'}</h3>
            <p>
              {isAdminUser
                ? '어드민 계정에서는 본인 탭과 공수성가 탭이 같은 데이터를 사용합니다. 초기화하면 공수성가 관심 종목 데이터가 삭제됩니다.'
                : '본인 관심 종목, 보유중인 종목, 트레이딩 로그 등 시스템에 기록된 본인 데이터를 모두 삭제합니다. 단, 공수성가 데이터는 유지됩니다.'}
            </p>
            <div className="modal-actions">
              <button className="modal-cancel" type="button" onClick={() => setIsResetConfirmOpen(false)}>
                취소
              </button>
              <button className="modal-confirm" type="button" onClick={resetSystemRecords}>
                초기화
              </button>
            </div>
          </div>
        </div>
      )}
      {pendingBoardDeleteIds.length > 0 && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => setPendingBoardDeleteIds([]))}>
          <div aria-modal="true" className="confirm-modal" role="dialog">
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={() => setPendingBoardDeleteIds([])}>×</button>
            <h3>게시글을 삭제할까요?</h3>
            <p>
              선택한 게시글 {pendingBoardDeleteIds.length}개를 삭제합니다. 삭제한 게시글은 다시 되돌릴 수 없습니다.
            </p>
            <div className="modal-actions">
              <button className="modal-cancel" type="button" onClick={() => setPendingBoardDeleteIds([])}>
                취소
              </button>
              <button className="modal-confirm" type="button" onClick={confirmBoardPostDeletion}>
                삭제
              </button>
            </div>
          </div>
        </div>
      )}
      {isAccountDeleteConfirmOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => { if (!isDeletingAccount) setIsAccountDeleteConfirmOpen(false) })}>
          <div aria-modal="true" className="confirm-modal account-delete-modal" role="dialog">
            <button
              className="modal-close-button"
              disabled={isDeletingAccount}
              type="button"
              aria-label="닫기"
              onClick={() => setIsAccountDeleteConfirmOpen(false)}
            >
              ×
            </button>
            <h3>정말 회원탈퇴할까요?</h3>
            <p>
              계정, 관심종목, 투자 설정, 개인 트레이딩 로그, 게시글과 댓글, 알림 연동 정보가 DB에서 삭제됩니다.
              삭제 후에는 되돌릴 수 없습니다.
            </p>
            <div className="modal-actions">
              <button className="modal-cancel" disabled={isDeletingAccount} type="button" onClick={() => setIsAccountDeleteConfirmOpen(false)}>
                취소
              </button>
              <button className="modal-confirm danger-confirm" disabled={isDeletingAccount} type="button" onClick={() => void deleteAccount()}>
                {isDeletingAccount ? '탈퇴 처리 중' : '회원탈퇴'}
              </button>
            </div>
          </div>
        </div>
      )}
      {contributionDraft && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, collectingAccountReturnId !== null ? cancelCollectingAccountAdd : () => setContributionDraft(null))}>
          <div aria-modal="true" className="confirm-modal amount-edit-modal" role="dialog">
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={collectingAccountReturnId !== null ? cancelCollectingAccountAdd : () => setContributionDraft(null)}>×</button>
            {isPublicPortfolioView && !publicOperatorSettings && <p role="status">{publicOperatorError || '공수성가 계좌 설정을 불러오는 중입니다.'}</p>}
            {contributionSettingsMode === 'cash' || collectingAccountReturnId !== null ? (
              <>
                <h3>계좌 설정</h3>
                {!cashAccount ? (
                  <div className="cash-account-picker">
                    <div className="cash-account-list" aria-label="계좌 목록" role="list">
                      <div className="custom-select-trigger cash-account-row cash-account-total" role="listitem">
                        <div className="cash-account-row-name"><strong>통합 계좌</strong><small>전체 계좌</small></div>
                        <div className="cash-account-row-actions">
                          <button className="cash-account-icon-button" type="button" aria-label="통합 계좌 선택"
                            aria-pressed={isAllPortfolioAccounts}
                            onClick={() => { selectPortfolioAccount(ALL_PORTFOLIO_ACCOUNTS_ID); setContributionDraft(null) }}>
                            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
                              fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="m5 12 4 4L19 6" />
                            </svg>
                          </button>
                        </div>
                      </div>
                      {(isPublicPortfolioView ? orderPortfolioAccounts(contributionDraft.accounts) : contributionDraft.accounts).map((account, index, accounts) => {
                        const isDragging = accountDrag?.from === index
                        let offset = 0
                        if (accountDrag) {
                          const { from, to, rowSpace } = accountDrag
                          if (isDragging) offset = accountDrag.offset
                          else if (from < index && index <= to) offset = -rowSpace
                          else if (to <= index && index < from) offset = rowSpace
                        }
                        return (
                          <div
                            className={`custom-select-trigger cash-account-row ${accountDrag ? 'cash-account-sorting' : ''} ${isDragging ? 'dragging' : ''}`}
                            key={account.id}
                            data-cash-account-id={account.id}
                            role="listitem"
                            style={offset ? { transform: `translateY(${offset}px)` } : undefined}
                          >
                            {accounts.length > 1 && (
                              <button
                                className="cash-account-icon-button cash-account-drag-handle"
                                type="button"
                                aria-label={`${account.nickname.trim() || '새 계좌'} 순서 변경`}
                                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                                title="드래그하여 순서 변경"
                                onPointerDown={(event) => {
                                  if (!event.isPrimary || event.button !== 0) return
                                  const list = event.currentTarget.closest<HTMLElement>('.cash-account-list')
                                  if (!list) return
                                  const top = list.getBoundingClientRect().top
                                  const rows = Array.from(list.querySelectorAll('[data-cash-account-id]'), (row) => row.getBoundingClientRect())
                                  const gap = rows[1].top - rows[0].bottom
                                  const centers = rows.map((row) => row.top + row.height / 2 - top)
                                  accountDragRef.current = {
                                    list, startY: event.clientY - top, center: centers[index], centers,
                                    from: index, to: index, rowSpace: rows[index].height + gap,
                                  }
                                  event.currentTarget.setPointerCapture(event.pointerId)
                                }}
                                onPointerMove={(event) => {
                                  const drag = accountDragRef.current
                                  if (!event.isPrimary || !drag) return
                                  const offset = event.clientY - drag.list.getBoundingClientRect().top - drag.startY
                                  if (!accountDrag && Math.abs(offset) < 6) return
                                  // Keep the original row positions as the drag thresholds while cards animate.
                                  const center = drag.center + offset
                                  drag.to = drag.centers.filter((position, index) => index !== drag.from && position <= center).length
                                  setAccountDrag({ from: drag.from, to: drag.to, offset, rowSpace: drag.rowSpace })
                                }}
                                onPointerUp={(event) => {
                                  if (!event.isPrimary) return
                                  const drag = accountDragRef.current
                                  accountDragRef.current = null
                                  setAccountDrag(null)
                                  if (drag && drag.from !== drag.to) movePortfolioAccount(account.id, accounts[drag.to].id)
                                }}
                                onLostPointerCapture={() => {
                                  accountDragRef.current = null
                                  setAccountDrag(null)
                                }}
                                onKeyDown={(event) => {
                                  if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
                                  event.preventDefault()
                                  const target = accounts[index + (event.key === 'ArrowUp' ? -1 : 1)]
                                  if (target) movePortfolioAccount(account.id, target.id)
                                }}
                              >
                                <span className="cash-account-grip" aria-hidden="true" />
                              </button>
                            )}
                            <div className="cash-account-row-name">
                              <strong>{account.nickname.trim() || '새 계좌'}</strong>
                              <small>{account.type}</small>
                            </div>
                            <div className="cash-account-row-actions">
                              <button className="cash-account-icon-button" type="button"
                                aria-label={`${account.nickname} 계좌 선택`} title="계좌 선택"
                                disabled={!portfolioAccounts.some(({ id }) => id === account.id)}
                                aria-pressed={selectedPortfolioAccount.id === account.id}
                                onClick={() => {
                                  selectPortfolioAccount(account.id)
                                  setContributionDraft(null)
                                }}>
                                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
                                  fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="m5 12 4 4L19 6" />
                                </svg>
                              </button>
                              <button className="cash-account-icon-button" type="button"
                                aria-label={`${account.nickname} 계좌 ${isPublicPortfolioView ? '보기' : '수정'}`} title={isPublicPortfolioView ? '계좌 보기' : '계좌 수정'}
                                onClick={() => setCashAccountId(account.id)}>
                                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
                                  fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                                  {isPublicPortfolioView ? <>
                                    <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
                                    <circle cx="12" cy="12" r="2.5" />
                                  </> : <>
                                    <path d="m16 3 5 5-12 12-6 1 1-6L16 3Z" />
                                    <path d="m14 5 5 5" />
                                  </>}
                                </svg>
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                    {!isPublicPortfolioView && (<button className="add-stock-button" disabled={isPublicPortfolioView || cashAccountLimit} type="button" onClick={addCashAccount}>+ 계좌 추가</button>)}
                  </div>
                ) : (
                <>
                <fieldset className="cash-account-layout account-settings-fields" disabled={isPublicPortfolioView}>
                  <div className="cash-account-fields cash-account-identity">
                  {cashAccount && <>
                    <label className="login-field">
                      <span>닉네임 (필수)</span>
                      <input maxLength={40} required value={cashAccount.nickname}
                        onChange={(event) => updateCashAccount(cashAccount.id, { nickname: event.target.value })} />
                    </label>
                    <label className="login-field">
                      <span>계좌번호 (선택)</span>
                      <input inputMode="numeric" maxLength={32} value={isPublicPortfolioView ? '비공개' : cashAccount.accountNumber}
                        onChange={(event) => updateCashAccount(cashAccount.id, { accountNumber: event.target.value.replace(/[^0-9-]/g, '') })} />
                    </label>
                    <label className="login-field">
                      <span>증권사</span>
                      <CustomSelect ariaLabel="증권사" value={cashAccount.brokerage ?? ''}
                        options={[{ value: '', label: '증권사 선택' }, ...brokerages.map((name) => ({ value: name, label: name }))]}
                        onChange={(brokerage) => updateCashAccount(cashAccount.id, { brokerage })} />
                    </label>
                    <label className="login-field">
                      <span>계좌 유형 (필수)</span>
                      <CustomSelect ariaLabel="계좌 유형" value={cashAccount.type} options={accountTypes.map((type) => ({ value: type, label: type }))}
                        onChange={(type) => updateCashAccount(cashAccount.id, { type })} />
                    </label>
                  </>}
                  </div>
                  <div className="cash-account-fields cash-account-money">
                  <label className="login-field">
                    <span>초기 자금</span>
                    <input
                      inputMode="numeric"
                      value={amountInputValue(cashDraft!.initialCapital)}
                      onChange={(event) => updateCashDraft('initialCapital', amountDraftValue(event.target.value))}
                    />
                  </label>
                  <label className="login-field">
                    <span>{cashDraft!.frequency === 'yearly' ? '연 입금액' : cashDraft!.frequency === 'monthly' ? '월 입금액' : '주 입금액'}</span>
                    <input
                      inputMode="numeric"
                      value={amountInputValue(cashDraft!.amount)}
                      onChange={(event) => updateCashDraft('amount', amountDraftValue(event.target.value))}
                    />
                    {cashFxRate > 0 && Number(cashDraft!.amount) > 0 && (
                      <span className="field-message field-message-note">
                        약 {(Number(cashDraft!.amount) / cashFxRate).toLocaleString('ko-KR', { style: 'currency', currency: 'USD' })}
                        {cashFxDate && ` · ${cashFxDate} 기준`}
                      </span>
                    )}
                  </label>
                  </div>
                  <div className={`cash-account-fields cash-account-schedule ${cashDraft!.frequency === 'yearly' ? 'yearly' : ''}`}>
                  <label className="login-field">
                    <span>입금 주기 (필수)</span>
                    <CustomSelect
                      ariaLabel="입금 주기"
                      value={cashDraft!.frequency}
                      options={[
                        { value: 'weekly', label: '매주' },
                        { value: 'monthly', label: '매월' },
                        { value: 'yearly', label: '매년' },
                      ]}
                      onChange={(nextFrequency) => updateCashDraft('frequency', nextFrequency)}
                    />
                  </label>
                  {cashDraft!.frequency === 'yearly' && (
                    <label className="login-field">
                      <span>입금 월 (필수)</span>
                      <CustomSelect ariaLabel="입금 월" value={Number(cashDraft!.monthOfYear)}
                        options={Array.from({ length: 12 }, (_, index) => ({ value: index + 1, label: `${index + 1}월` }))}
                        onChange={(month) => updateCashDraft('monthOfYear', String(month))} />
                    </label>
                  )}
                  {cashDraft!.frequency === 'weekly' ? (
                    <label className="login-field">
                      <span>입금 요일 (필수)</span>
                      <CustomSelect
                        ariaLabel="입금 요일"
                        value={Number(cashDraft!.dayOfWeek)}
                        options={weekdayOptions}
                        onChange={(nextDay) => updateCashDraft('dayOfWeek', String(nextDay))}
                      />
                    </label>
                  ) : (
                    <label className="login-field">
                      <span>입금일 (필수)</span>
                      <input
                        inputMode="numeric"
                        max="31"
                        min="1"
                        step="1"
                        value={cashDraft!.dayOfMonth}
                        onChange={(event) => updateCashDraft('dayOfMonth', event.target.value)}
                      />
                      {contributionDayValidationMessage && (
                        <span className={isContributionDayInvalid ? 'field-message field-message-error' : 'field-message field-message-note'}>
                          {contributionDayValidationMessage}
                        </span>
                      )}
                    </label>
                  )}
                  {cashAccount && (
                    <label className="login-field">
                      <span>매수 시점 (필수)</span>
                      <CustomSelect ariaLabel="매수 시점" value={cashAccount.buyTiming}
                        options={(Object.keys(buyTimings) as InvestmentAccount['buyTiming'][]).map((value) => ({ value, label: value }))}
                        onChange={(buyTiming) => updateCashAccount(cashAccount.id, { buyTiming })} />
                      <span className="field-message field-message-note">{buyTimings[cashAccount.buyTiming]}</span>
                    </label>
                  )}                  </div>
                </fieldset>

                </>
                )}
              </>
            ) : collectingSettings && cashAccount ? (
              <>
                <h3>주식 모으기</h3>
                <p>계좌별로 꾸준히 매수할 종목과 비중을 정하세요.</p>
                <div className="collecting-account-section">
                <div className="cash-account-picker">
                  <div className="cash-account-list login-field">
                    <span>계좌</span>
                    <CustomSelect ariaLabel="모으기 계좌" value={cashAccount.id}
                      options={contributionDraft.accounts.map(({ id, nickname }) => ({ value: id, label: nickname }))}
                      onChange={setCashAccountId} />
                  </div>
                  {!isPublicPortfolioView && (<button className="add-stock-button" disabled={isPublicPortfolioView || cashAccountLimit} type="button" onClick={() => {
                    setCollectingAccountReturnId(cashAccount.id)
                    addCashAccount()
                  }}>+ 계좌 추가</button>)}
                </div>
                <div className="allocation-rule-note">
                  <span>{cashDraft?.frequency === 'yearly' ? `매년 ${cashDraft.monthOfYear}월 ` : ''}{cashAccount.buyTiming} 매수 · {cashDraft?.frequency === 'yearly' ? `연 입금액 ${formatKrwAmount(Number(cashDraft.amount))}` : cashDraft?.frequency === 'monthly' ? `월 입금액 ${formatKrwAmount(Number(cashDraft.amount))}` : '주 단위 입금'}</span>
                </div>
                </div>
                <fieldset className={`collecting-target-section account-settings-fields ${isPublicPortfolioView ? 'portfolio-read-only' : ''}`} disabled={isPublicPortfolioView}>
                  {(cashAccount.collecting ?? []).map(({ ticker, percent }, index) => (
                    <div className="collecting-target-row" key={index}>
                      <label className="login-field">
                        <span>종목 티커</span>
                        <input value={ticker} readOnly />
                      </label>
                      <label className="login-field">
                        <span>비중 (%)</span>
                        <input type="number" min="1" max="100" value={percent || ''} onChange={(event) => updateCashAccount(cashAccount.id, {
                          collecting: cashAccount.collecting?.map((item, i) => i === index ? { ...item, percent: Number(event.target.value) } : item),
                        })} />
                      </label>
                      {!isPublicPortfolioView && <div className="modal-actions collecting-row-actions">
                        <button className="modal-cancel" type="button" aria-label={`${index + 1}번째 종목 삭제`} onClick={() => updateCashAccount(cashAccount.id, {
                          collecting: cashAccount.collecting?.filter((_, i) => i !== index),
                        })}>삭제</button>
                      </div>}
                    </div>
                  ))}
                  {!isPublicPortfolioView && <div className="collecting-target-actions">
                    <button className="add-stock-button" type="button" onClick={() => setCollectingImportTickers([])}>관심종목에서 불러오기</button>
                  </div>}
                  {!isPublicPortfolioView && invalidCollecting && <p className="field-message field-message-error">계좌별 종목 비중을 입력하고 합계를 100%로 맞춰 주세요.</p>}
                </fieldset>
              </>
            ) : (
              <>
                <h3>{displayedAllocationLabel} 투자금 배정</h3>
                <p>{displayedAllocationDescription}</p>
                <div className="allocation-rule-note">
                  <strong>현재 배정 기준</strong>
                  <span>{displayedAllocationSummary}</span>
                  <em>0원으로 기록된 신호는 나중에 매도 현금이 생겨도 다시 배정하지 않고, 다음 새 매수 신호부터 현금이 있으면 배정합니다.</em>
                </div>
                {activeAllocation && (
                  <>
                    <label className="allocation-megatrend-toggle">
                      <input
                        type="checkbox"
                        checked={activeAllocation.megaTrendOnly}
                        onChange={(event) => {
                          const nextChecked = event.target.checked
                          setContributionDraft((current) => {
                            if (!current) return current
                            const currentAllocation = current.allocationByInvestmentType[displayedInvestmentType]
                            return {
                              ...current,
                              allocationByInvestmentType: {
                                ...current.allocationByInvestmentType,
                                [displayedInvestmentType]: {
                                  ...currentAllocation,
                                  megaTrendOnly: nextChecked,
                                },
                              },
                            }
                          })
                        }}
                      />
                      <span>
                        메가 트렌드만 매수 허용
                        <em>체크 시, 매수 시점에 시장 트렌드 Top {MEGA_TREND_INVESTMENT_RANK_LIMIT}를 충족한 종목만 투자금을 배정합니다. 해제하면 보유 현금이 있을 때 원래 기준대로 매수합니다. (로그 기록은 동일)</em>
                      </span>
                    </label>
                    <label className="login-field">
                      <span>제한 슬롯 수</span>
                      <input
                        autoFocus
                        inputMode="numeric"
                        value={activeAllocation.slotCount}
                        onChange={(event) => {
                          const nextSlotCount = event.target.value.replace(/[^0-9]/g, '')
                          const parsedSlotCount = Math.min(20, Math.max(1, Number(nextSlotCount) || 1))
                          setContributionDraft((current) => {
                            if (!current) return current
                            const currentAllocation = current.allocationByInvestmentType[displayedInvestmentType]
                            const slotCountChanged = parsedSlotCount !== currentAllocation.slotPercents.length
                            const slotPercents = slotCountChanged
                              ? equalSlotPercents(parsedSlotCount).map(String)
                              : currentAllocation.slotPercents
                            return {
                              ...current,
                              allocationByInvestmentType: {
                                ...current.allocationByInvestmentType,
                                [displayedInvestmentType]: {
                                  ...currentAllocation,
                                  slotCount: nextSlotCount,
                                  slotPercents,
                                },
                              },
                            }
                          })
                        }}
                      />
                    </label>
                    <div className="allocation-percent-grid" aria-label={`${displayedAllocationLabel} 슬롯 비중`}>
                      {activeAllocation.slotPercents.map((percent, index) => (
                        <label className="login-field" key={`${displayedInvestmentType}-slot-${index + 1}`}>
                          <span>{index + 1}번 슬롯 비중(%)</span>
                          <input
                            inputMode="decimal"
                            value={percent}
                            onChange={(event) => {
                              const nextPercent = slotPercentDraftValue(event.target.value)
                              setContributionDraft((current) => {
                                if (!current) return current
                                const currentAllocation = current.allocationByInvestmentType[displayedInvestmentType]
                                const slotPercents = currentAllocation.slotPercents.map((value, percentIndex) => percentIndex === index ? nextPercent : value)
                                return {
                                  ...current,
                                  allocationByInvestmentType: {
                                    ...current.allocationByInvestmentType,
                                    [displayedInvestmentType]: {
                                      ...currentAllocation,
                                      slotPercents,
                                    },
                                  },
                                }
                              })
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
            {!isPublicPortfolioView && (contributionSettingsMode === 'cash' || collectingSettings) && cashAccountLimit && <p className="field-message field-message-note">계좌는 최대 5개까지 등록할 수 있습니다.</p>}
            {collectingAccountReturnId !== null ? (
              <div className="modal-actions">
                <button className="modal-cancel" type="button" onClick={cancelCollectingAccountAdd}>취소</button>
                <button className="modal-confirm" disabled={!cashAccount?.nickname.trim() || isContributionDayInvalid} type="button"
                  onClick={() => setCollectingAccountReturnId(null)}>완료</button>
              </div>
            ) : (
            <div className="modal-actions">
              {contributionSettingsMode === 'cash' && cashAccount ? (
                <>
                  <button className="modal-cancel" type="button" onClick={() => {
                    if (!cashAccount.nickname.trim() && cashAccount.id !== 'default') {
                      setContributionDraft((current) => current && { ...current, accounts: current.accounts.filter(({ id }) => id !== cashAccount.id) })
                    }
                    setCashAccountId('')
                  }}>목록</button>
                  {!isPublicPortfolioView && (<button className="modal-cancel" disabled={isPublicPortfolioView || cashAccountLimit || !cashAccount.nickname.trim()} type="button" onClick={addCashAccount}>계좌 추가</button>)}
                  {!isPublicPortfolioView && cashAccount.id !== 'default' && (
                    <button className="modal-cancel" type="button" disabled={isPublicPortfolioView} onClick={() => setCashAccountDeleteOpen(true)}>계좌 삭제</button>
                  )}
                </>
              ) : (
                <button className="modal-cancel" type="button" onClick={() => setContributionDraft(null)}>{isPublicPortfolioView ? '닫기' : '취소'}</button>
              )}
              {!isPublicPortfolioView && <button className="modal-confirm" disabled={isContributionSaveDisabled} type="button" onClick={saveContributionSettings}>저장</button>}
            </div>
            )}
          </div>
        </div>
      )}
      {collectingImportTickers !== null && cashAccount && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => setCollectingImportTickers(null))}>
          <div aria-labelledby="collecting-import-title" aria-modal="true" className="confirm-modal operator-import-modal" role="dialog">
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={() => setCollectingImportTickers(null)}>×</button>
            <h3 id="collecting-import-title">관심종목 불러오기</h3>
            <div className="operator-import-status">
              <div className="operator-import-status-head">
                <strong>{collectingImportSelection.length}개 선택</strong>
                <button className="operator-import-select-all" type="button" disabled={!collectingImportCandidates.length}
                  onClick={() => setCollectingImportTickers(allCollectingImportSelected ? [] : collectingImportCandidates.map(({ ticker }) => ticker))}>
                  {allCollectingImportSelected ? '선택 해제' : '전체 선택'}
                </button>
              </div>
            </div>
            <div className="operator-import-list">
              {collectingImportCandidates.length ? collectingImportCandidates.map((stock) => (
                <label className="operator-import-option" key={stock.ticker}>
                  <input type="checkbox" checked={collectingImportTickers.includes(stock.ticker)}
                    onChange={(event) => {
                      const checked = event.target.checked
                      setCollectingImportTickers((current) => current && (checked ? [...current, stock.ticker] : current.filter((ticker) => ticker !== stock.ticker)))
                    }} />
                  <span className="market-flag" aria-hidden="true">{marketFlag(stock.market)}</span>
                  <span><strong>{stock.name}</strong><small>{stock.ticker}</small></span>
                </label>
              )) : <div className="operator-import-empty">불러올 관심종목이 없습니다.</div>}
            </div>
            <div className="modal-actions">
              <button className="modal-cancel" type="button" onClick={() => setCollectingImportTickers(null)}>취소</button>
              <button className="modal-confirm" type="button" disabled={!collectingImportSelection.length} onClick={() => {
                const existing = cashAccount.collecting ?? []
                const count = collectingImportSelection.length
                const share = Math.floor(100 / count)
                updateCashAccount(cashAccount.id, {
                  collecting: [...existing, ...collectingImportSelection.map(({ ticker }, index) => ({
                    ticker, percent: existing.length ? 0 : share + Number(index < 100 % count),
                  }))],
                })
                setCollectingImportTickers(null)
              }}>불러오기</button>
            </div>
          </div>
        </div>
      )}
      {cashAccountDeleteOpen && cashAccount && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => setCashAccountDeleteOpen(false))}>
          <div aria-labelledby="cash-account-delete-title" aria-modal="true" className="confirm-modal" role="dialog">
            <button className="modal-close-button" type="button" aria-label="닫기" onClick={() => setCashAccountDeleteOpen(false)}>×</button>
            <h3 id="cash-account-delete-title">계좌를 삭제할까요?</h3>
            <p>{cashAccount.nickname.trim() || '새 계좌'}의 설정이 삭제됩니다.</p>
            <div className="modal-actions">
              <button className="modal-cancel" type="button" onClick={() => setCashAccountDeleteOpen(false)}>취소</button>
              <button className="modal-confirm" type="button" onClick={() => {
                setContributionDraft((current) => current && {
                  ...current, accounts: current.accounts.filter(({ id }) => id !== cashAccount.id),
                })
                setCashAccountDeleteOpen(false)
                setCashAccountId('')
              }}>삭제</button>
            </div>
          </div>
        </div>
      )}
      {manualHoldingDraft && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => { if (!isSavingTradeLogs) setManualHoldingDraft(null) })}>
          <div aria-modal="true" className="confirm-modal holding-liquidation-modal manual-holding-modal" role="dialog">
            <button className="modal-close-button" disabled={isSavingTradeLogs} type="button" aria-label="닫기" onClick={() => setManualHoldingDraft(null)}>×</button>
            <h3>보유 종목을 직접 추가할까요?</h3>
            <p>
              이미 보유 중인 종목을 매수일·평단가와 함께 입력하면 보유 목록과 트레이딩 로그에 기록됩니다.
              관심종목에 없는 종목은 자동으로 추가되며, 추가 시점부터 자동 청산 로직이 동일하게 적용됩니다.
              이미 청산 조건에 해당하는 종목은 다음 데이터 갱신 때 바로 청산될 수 있습니다.
              단, ‘전략과 무관’으로 추가한 항목은 자동 청산에서 제외되며 직접 청산으로만 정리됩니다.
            </p>
            <div className="holding-liquidation-list manual-holding-list">
              <div className="holding-liquidation-row manual-holding-row">
                <label>
                  <span>티커</span>
                  <input
                    autoFocus
                    disabled={isSavingTradeLogs}
                    placeholder="예: AAPL, 005930"
                    value={manualHoldingDraft.ticker}
                    onChange={(event) => updateManualHoldingDraft('ticker', event.target.value.toUpperCase())}
                  />
                </label>
                <label>
                  <span>최종 매수일</span>
                  <input
                    disabled={isSavingTradeLogs}
                    type="date"
                    value={tradeDateInputValue(manualHoldingDraft.buyDate)}
                    onChange={(event) => updateManualHoldingDraft('buyDate', normalizeTradeDateInput(event.target.value))}
                  />
                </label>
                <label>
                  <span>평단가</span>
                  <input
                    inputMode="decimal"
                    disabled={isSavingTradeLogs}
                    value={manualHoldingDraft.buyPrice}
                    onChange={(event) => updateManualHoldingDraft('buyPrice', event.target.value)}
                  />
                </label>
                {isLongTermInvestor && (
                  <label>
                    <span>매수 계좌</span>
                    <CustomSelect ariaLabel="매수 계좌" value={manualInvestmentAccount.id}
                      options={manualInvestmentAccounts.map(({ id, nickname }) => ({ value: id, label: nickname }))}
                      onChange={(id) => updateManualHoldingDraft('investmentAccountId', id)} />
                  </label>
                )}
                {isLongTermInvestor && (
                  <label>
                    <span>실제 매수금 (원)</span>
                    <input inputMode="numeric" disabled={isSavingTradeLogs} value={amountInputValue(manualHoldingDraft.collectingAmount ?? '')}
                      onChange={(event) => updateManualHoldingDraft('collectingAmount', amountDraftValue(event.target.value))} />
                  </label>
                )}
                {manualHoldingDraft.strategy === '6' && (
                  <label>
                    <span>고정 손절가 (매수 신호 당시 20거래일 최저가의 97%)</span>
                    <input inputMode="decimal" disabled={isSavingTradeLogs} value={manualHoldingDraft.supportStopPrice ?? ''} onChange={(event) => updateManualHoldingDraft('supportStopPrice', event.target.value)} placeholder="매수가의 92% 이상, 매수가 미만" />
                  </label>
                )}
                <label>
                  <span>적용할 전략</span>
                  <CustomSelect
                    ariaLabel="적용할 전략 선택"
                    options={[
                      ...activeStrategyFilters.map((code) => ({ value: code, label: profileStrategyName(code, displayedInvestmentType) })),
                      { value: STRATEGY_FREE_SELECT_VALUE, label: '전략과 무관' },
                    ]}
                    value={manualHoldingDraft.strategy}
                    onChange={(value) => updateManualHoldingDraft('strategy', String(value))}
                  />
                </label>
              </div>
            </div>
            {manualHoldingRiskBlockReason && (
              <p style={{ color: '#c0392b', fontSize: 13 }}>{manualHoldingRiskBlockReason}</p>
            )}
            <div className="modal-actions">
              <button className="modal-cancel" disabled={isSavingTradeLogs} type="button" onClick={() => setManualHoldingDraft(null)}>
                취소
              </button>
              <button className="modal-confirm" disabled={!isManualHoldingReady || isSavingTradeLogs} type="button" onClick={() => void confirmManualHoldingAdd()}>
                {isSavingTradeLogs ? '저장 중...' : '추가'}
              </button>
            </div>
          </div>
        </div>
      )}
      {holdingEditDrafts.length > 0 && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => { if (!isSavingTradeLogs) setHoldingEditDrafts([]) })}>
          <div aria-labelledby="holding-edit-title" aria-modal="true" className="confirm-modal holding-liquidation-modal" role="dialog">
            <button className="modal-close-button" disabled={isSavingTradeLogs} type="button" aria-label="닫기" onClick={() => setHoldingEditDrafts([])}>×</button>
            <h3 id="holding-edit-title">보유 종목 수정</h3>
            <div className="holding-liquidation-list">
              {holdingEditRows.map(({ draft, quantityInput, investmentAmount }, index) => {
                const { trade } = draft
                const currency = tradeMarket(trade) === 'KR' ? '원' : '달러'
                return (
                  <div className="holding-liquidation-row manual-holding-row" key={tradeKey(trade)}>
                    <div className="holding-liquidation-title">
                      <strong>{tradeName(trade)}</strong>
                      <span>{trade.ticker} · {tradeBuySignalDate(trade)}</span>
                    </div>
                    <label>
                      <span>매수가 ({currency})</span>
                      <input inputMode="decimal" disabled={isSavingTradeLogs} value={draft.buyPrice}
                        onChange={(event) => {
                          const buyPrice = event.target.value
                          setHoldingEditDrafts((current) => current.map((row, i) => i === index ? { ...row, buyPrice } : row))
                        }} />
                    </label>
                    <label>
                      <span>매수 수량 (주)</span>
                      <input inputMode="numeric" disabled={isSavingTradeLogs} value={quantityInput}
                        onChange={(event) => {
                          const buyQuantity = event.target.value
                          setHoldingEditDrafts((current) => current.map((row, i) => i === index ? { ...row, buyQuantity } : row))
                        }} />
                    </label>
                    <label>
                      <span>투자금 (원)</span>
                      <output className="holding-liquidation-return">{investmentAmount === null ? '-' : formatKrwAmount(investmentAmount)}</output>
                    </label>
                  </div>
                )
              })}
            </div>
            {holdingEditError && <p role="alert">{holdingEditError}</p>}
            <div className="modal-actions">
              <button className="modal-cancel" disabled={isSavingTradeLogs} type="button" onClick={() => setHoldingEditDrafts([])}>취소</button>
              <button className="modal-confirm" disabled={!isHoldingEditReady || isSavingTradeLogs} type="button" onClick={() => void confirmHoldingEdit()}>
                {isSavingTradeLogs ? '저장 중...' : '저장'}
              </button>
            </div>
          </div>
        </div>
      )}
      {isHoldingLiquidationOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => { if (!isSavingTradeLogs) closeHoldingLiquidationModal() })}>
          <div aria-modal="true" className="confirm-modal holding-liquidation-modal" role="dialog">
            <button className="modal-close-button" disabled={isSavingTradeLogs} type="button" aria-label="닫기" onClick={closeHoldingLiquidationModal}>×</button>
            <h3>선택한 보유 종목을 청산할까요?</h3>
            <p>실제 매수가와 매도가를 확인해 수정하면, 해당 거래가 보유 목록에서 빠지고 트레이딩 로그에 반영됩니다.</p>
            <div className="holding-liquidation-list">
              {holdingLiquidationDrafts.map((draft) => {
                const buyPrice = parsePriceValue(draft.buyPrice)
                const sellPrice = parsePriceValue(draft.sellPrice)
                const draftReturn = buyPrice && sellPrice !== null ? ((sellPrice - buyPrice) / buyPrice) * 100 : null

                return (
                  <div className="holding-liquidation-row" key={draft.key}>
                    <div className="holding-liquidation-title">
                      <strong>{draft.name}</strong>
                      <span>{draft.ticker} · 매수 신호일 {draft.buyDate}</span>
                    </div>
                    <label>
                      <span>매수가</span>
                      <input
                        inputMode="decimal"
                        disabled={isSavingTradeLogs}
                        value={draft.buyPrice}
                        onChange={(event) => updateHoldingLiquidationDraft(draft.key, 'buyPrice', event.target.value)}
                      />
                    </label>
                    <label>
                      <span>매도일</span>
                      <input
                        disabled={isSavingTradeLogs}
                        type="date"
                        value={tradeDateInputValue(draft.sellDate)}
                        onChange={(event) => updateHoldingLiquidationDraft(draft.key, 'sellDate', normalizeTradeDateInput(event.target.value))}
                      />
                    </label>
                    <label>
                      <span>매도가</span>
                      <input
                        inputMode="decimal"
                        disabled={isSavingTradeLogs}
                        value={draft.sellPrice}
                        onChange={(event) => updateHoldingLiquidationDraft(draft.key, 'sellPrice', event.target.value)}
                      />
                    </label>
                    <label className="holding-liquidation-return-field">
                      <span>수익률</span>
                      <output className={`holding-liquidation-return ${draftReturn === null ? '' : returnClass(draftReturn)}`}>
                        {draftReturn === null ? '-' : `${draftReturn >= 0 ? '+' : ''}${draftReturn.toFixed(1)}%`}
                      </output>
                    </label>
                  </div>
                )
              })}
            </div>
            <div className="modal-actions">
              <button className="modal-cancel" disabled={isSavingTradeLogs} type="button" onClick={closeHoldingLiquidationModal}>
                취소
              </button>
              <button className="modal-confirm" disabled={!isHoldingLiquidationReady || isSavingTradeLogs} type="button" onClick={() => void confirmHoldingLiquidation()}>
                {isSavingTradeLogs ? '저장 중...' : '청산 반영'}
              </button>
            </div>
          </div>
        </div>
      )}
      {isHoldingDeleteConfirmOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => { if (!isSavingTradeLogs) setIsHoldingDeleteConfirmOpen(false) })}>
          <div aria-modal="true" className="confirm-modal" role="dialog">
            <button className="modal-close-button" disabled={isSavingTradeLogs} type="button" aria-label="닫기" onClick={() => setIsHoldingDeleteConfirmOpen(false)}>×</button>
            <h3>선택한 보유 종목을 삭제할까요?</h3>
            <p>선택한 보유중인 종목 기록이 삭제되며, 연결된 트레이딩 로그도 함께 삭제됩니다. 이 작업은 복구할 수 없습니다.</p>
            <div className="modal-actions">
              <button className="modal-cancel" disabled={isSavingTradeLogs} type="button" onClick={() => setIsHoldingDeleteConfirmOpen(false)}>
                취소
              </button>
              <button className="modal-confirm" disabled={isSavingTradeLogs} type="button" onClick={() => void removeSelectedHoldingTrades()}>
                {isSavingTradeLogs ? '삭제 중...' : '삭제'}
              </button>
            </div>
          </div>
        </div>
      )}
      {pendingMarketTrendDeleteKeys.length > 0 && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => closeModalOnBackdropMouseDown(event, () => { if (!isSavingMarketTrends) setPendingMarketTrendDeleteKeys([]) })}>
          <div aria-modal="true" className="confirm-modal" role="dialog">
            <button className="modal-close-button" disabled={isSavingMarketTrends} type="button" aria-label="닫기" onClick={() => setPendingMarketTrendDeleteKeys([])}>×</button>
            <h3>선택한 시장 트렌드를 삭제할까요?</h3>
            <p>선택한 시장 트렌드 row {pendingMarketTrendDeleteKeys.length}개를 삭제합니다. 저장되면 일반 계정에도 삭제된 row는 보이지 않습니다.</p>
            <div className="modal-actions">
              <button className="modal-cancel" disabled={isSavingMarketTrends} type="button" onClick={() => setPendingMarketTrendDeleteKeys([])}>
                취소
              </button>
              <button className="modal-confirm" disabled={isSavingMarketTrends} type="button" onClick={() => void removeSelectedMarketTrendRows()}>
                {isSavingMarketTrends ? '삭제 중...' : '삭제'}
              </button>
            </div>
          </div>
        </div>
      )}
      <footer className="app-footer">
        <p>© 2026 공수성가 All rights reserved.</p>
        <div className="footer-links" aria-label="서비스 정책">
          <a href="/terms.html" target="_blank" rel="noreferrer">이용약관</a>
          <span aria-hidden="true">|</span>
          <a href="/privacy.html" target="_blank" rel="noreferrer">개인정보처리방침</a>
        </div>
      </footer>
      {createPortal(
        <div className={`mobile-view-zoom ${isMobileZoomOpen ? 'is-open' : ''}`}>
          {isMobileZoomOpen && (
            <div className="mobile-view-zoom-controls" role="group" aria-label="화면 배율">
              <button type="button" aria-label="화면 축소" disabled={mobileViewScale <= 70} onClick={() => setMobileViewScale((scale) => Math.max(70, scale - 10))}>−</button>
              <button className="mobile-view-zoom-reset" type="button" aria-label={`현재 ${mobileViewScale}%, 기본 배율로 복원`} onClick={() => setMobileViewScale(100)}>{mobileViewScale}%</button>
              <button type="button" aria-label="화면 확대" disabled={mobileViewScale >= 130} onClick={() => setMobileViewScale((scale) => Math.min(130, scale + 10))}>+</button>
            </div>
          )}
          <button className="mobile-view-zoom-toggle" type="button" aria-label={isMobileZoomOpen ? '배율 조절 닫기' : '화면 확대·축소'} aria-expanded={isMobileZoomOpen} onClick={() => setIsMobileZoomOpen((open) => !open)}>
            {isMobileZoomOpen ? <span aria-hidden="true">×</span> : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="10" cy="10" r="6.5" /><path d="m15 15 5 5M7 10h6M10 7v6" /></svg>}
          </button>
        </div>, document.body,
      )}
    </main>
  )
}

export default App
