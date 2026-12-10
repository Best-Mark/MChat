/**
 * DEX 聚合路由：多 DEX 报价比价 → 最优路径拆单 → 滑点保护 → 链上执行。
 *
 * 设计原则：
 *  - 路由引擎纯计算（不依赖链上查询），报价由外部适配器喂入
 *  - 支持多路径拆单（1000 USDT → 60% Uniswap + 40% Curve）
 *  - 滑点保护：最终成交价不低于报价的 (1 - slippage%)
 *  - 集成风格类似 1inch / 0x / ParaSwap
 *
 * 后续扩展：
 *  - 接入真实 DEX 报价 API（Uniswap V2/V3、Curve、Balancer）
 *  - 链上执行：构造 SwapRouter 调用数据
 *  - MEV 保护：Flashbots / 私有内存池
 */

import { sha256 } from '@noble/hashes/sha256'
import { toHex, fromHex, utf8, concatBytes } from './crypto'
import type { ChainId } from './wallet'

// ---------- 类型 ----------

export type TokenInfo = {
  symbol: string
  address: string
  decimals: number
  chain: ChainId
}

export type DexQuote = {
  /** DEX 名称 */
  dex: string
  /** 输入代币 */
  tokenIn: TokenInfo
  /** 输出代币 */
  tokenOut: TokenInfo
  /** 输入金额（最小单位） */
  amountIn: string
  /** 预期输出金额（最小单位） */
  amountOut: string
  /** 手续费（最小单位） */
  fee: string
  /** 滑点（1e6 精度，10000 = 1%） */
  priceImpact: string
  /** 报价路径 */
  path: string[]
  /** 报价时间 */
  ts: number
  /** 报价有效期（ms） */
  ttl: number
}

export type RouteLeg = {
  dex: string
  tokenIn: TokenInfo
  tokenOut: TokenInfo
  amountIn: string
  amountOut: string
  percentage: number // 0-100
}

export type SwapRoute = {
  routeId: string
  tokenIn: TokenInfo
  tokenOut: TokenInfo
  amountIn: string
  /** 预期总输出 */
  expectedOut: string
  /** 最小可接受输出（含滑点保护） */
  minOut: string
  /** 路由分段 */
  legs: RouteLeg[]
  /** 总价格影响 */
  totalPriceImpact: string
  /** 总手续费 */
  totalFee: string
  /** 最优路由来源 */
  bestDex: string
}

export type SwapOrder = {
  orderId: string
  route: SwapRoute
  /** 用户地址 */
  userAddress: string
  /** 滑点容忍度（1e6 精度） */
  slippageTolerance: string
  /** 创建时间 */
  ts: number
  /** 状态 */
  status: 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'expired'
}

// ---------- 报价管理 ----------

/** 报价缓存 */
const quoteCache = new Map<string, DexQuote>()

function quoteKey(tokenIn: TokenInfo, tokenOut: TokenInfo, amountIn: string): string {
  return `${tokenIn.address}-${tokenOut.address}-${amountIn}`
}

/** 存储报价 */
export function storeQuote(quote: DexQuote): void {
  quoteCache.set(quoteKey(quote.tokenIn, quote.tokenOut, quote.amountIn), quote)
}

/** 获取报价 */
export function getQuote(tokenIn: TokenInfo, tokenOut: TokenInfo, amountIn: string): DexQuote | null {
  const quote = quoteCache.get(quoteKey(tokenIn, tokenOut, amountIn))
  if (!quote) return null
  if (Date.now() > quote.ts + quote.ttl) {
    quoteCache.delete(quoteKey(tokenIn, tokenOut, amountIn))
    return null
  }
  return quote
}

/** 批量获取多 DEX 报价 */
export function getMultiDexQuotes(
  tokenIn: TokenInfo,
  tokenOut: TokenInfo,
  amountIn: string,
  dexes: string[],
): DexQuote[] {
  return dexes
    .map((dex) => {
      // 模拟报价（实际应调用各 DEX 的报价接口）
      const mockQuote = generateMockQuote(dex, tokenIn, tokenOut, amountIn)
      storeQuote(mockQuote)
      return mockQuote
    })
    .sort((a, b) => BigInt(b.amountOut) > BigInt(a.amountOut) ? 1 : -1)
}

// ---------- 模拟报价（实际部署替换为真实 DEX API） ----------

function generateMockQuote(dex: string, tokenIn: TokenInfo, tokenOut: TokenInfo, amountIn: string): DexQuote {
  const amount = BigInt(amountIn)
  // 模拟不同 DEX 的汇率差异
  const rates: Record<string, number> = {
    'uniswap-v2': 0.998,
    'uniswap-v3': 0.9995,
    'curve': 0.999,
    'balancer': 0.9985,
    'sushiswap': 0.997,
  }
  const rate = rates[dex] ?? 0.995
  const amountOut = BigInt(Math.floor(Number(amount) * rate))
  const fee = BigInt(Math.floor(Number(amount) * 0.003)) // 0.3%

  return {
    dex,
    tokenIn,
    tokenOut,
    amountIn,
    amountOut: amountOut.toString(),
    fee: fee.toString(),
    priceImpact: (10000 - Math.floor(rate * 10000)).toString(), // 1e6 精度
    path: [tokenIn.address, tokenOut.address],
    ts: Date.now(),
    ttl: 30 * 1000, // 30 秒有效期
  }
}

// ---------- 路由优化 ----------

/**
 * 计算最优路由：比价 + 拆单。
 *
 * 策略：
 *  1. 单路径：选最优 DEX
 *  2. 拆单：当单个 DEX 的价格影响超过阈值时，拆到多个 DEX
 *  3. 多跳：通过中间代币（如 USDT→USDC→ETH）优化路径
 */
export function findBestRoute(
  tokenIn: TokenInfo,
  tokenOut: TokenInfo,
  amountIn: string,
  maxSlippage: string = '50', // 0.5% (1e6 精度)
  maxLegs: number = 3,
): SwapRoute {
  const dexes = ['uniswap-v2', 'uniswap-v3', 'curve', 'balancer', 'sushiswap']
  const quotes = getMultiDexQuotes(tokenIn, tokenOut, amountIn, dexes)

  if (quotes.length === 0) throw new Error('无可用报价')

  // 单路径最优
  const bestSingle = quotes[0]!

  // 检查是否需要拆单（价格影响超过 0.5%）
  const priceImpact = BigInt(bestSingle.priceImpact)
  const needsSplit = priceImpact > BigInt(maxSlippage) && quotes.length >= 2

  if (!needsSplit || maxLegs <= 1) {
    // 单路径
    const minOut = calculateMinOut(bestSingle.amountOut, maxSlippage)
    return {
      routeId: generateRouteId(tokenIn, tokenOut, amountIn),
      tokenIn,
      tokenOut,
      amountIn,
      expectedOut: bestSingle.amountOut,
      minOut,
      legs: [{
        dex: bestSingle.dex,
        tokenIn,
        tokenOut,
        amountIn: bestSingle.amountIn,
        amountOut: bestSingle.amountOut,
        percentage: 100,
      }],
      totalPriceImpact: bestSingle.priceImpact,
      totalFee: bestSingle.fee,
      bestDex: bestSingle.dex,
    }
  }

  // 拆单路由（2-3 个 DEX 按比例分配）
  const topQuotes = quotes.slice(0, Math.min(maxLegs, 3))
  const legs: RouteLeg[] = []
  let totalExpectedOut = 0n
  let totalFee = 0n
  let remainingIn = BigInt(amountIn)

  for (let i = 0; i < topQuotes.length; i++) {
    const q = topQuotes[i]!
    const isLast = i === topQuotes.length - 1
    const legAmountIn = isLast ? remainingIn : (BigInt(amountIn) * BigInt(Math.floor(100 / topQuotes.length))) / 100n
    remainingIn -= legAmountIn

    const legAmountOut = BigInt(q.amountOut) * legAmountIn / BigInt(q.amountIn)
    totalExpectedOut += legAmountOut
    totalFee += BigInt(q.fee)

    legs.push({
      dex: q.dex,
      tokenIn,
      tokenOut,
      amountIn: legAmountIn.toString(),
      amountOut: legAmountOut.toString(),
      percentage: Math.floor(100 / topQuotes.length),
    })
  }

  const minOut = calculateMinOut(totalExpectedOut.toString(), maxSlippage)

  return {
    routeId: generateRouteId(tokenIn, tokenOut, amountIn),
    tokenIn,
    tokenOut,
    amountIn,
    expectedOut: totalExpectedOut.toString(),
    minOut,
    legs,
    totalPriceImpact: bestSingle.priceImpact,
    totalFee: totalFee.toString(),
    bestDex: topQuotes[0]!.dex,
  }
}

// ---------- 滑点保护 ----------

/** 计算最小可接受输出（滑点保护） */
function calculateMinOut(expectedOut: string, slippage: string): string {
  const expected = BigInt(expectedOut)
  const slippageBps = BigInt(slippage)
  const minOut = expected - (expected * slippageBps / 1000000n)
  return minOut.toString()
}

/** 检查实际输出是否满足滑点要求 */
export function checkSlippage(route: SwapRoute, actualOut: string): { acceptable: boolean; slippage: string } {
  const expected = BigInt(route.expectedOut)
  const actual = BigInt(actualOut)
  const diff = expected - actual
  const slippage = expected > 0n ? (diff * 1000000n / expected).toString() : '0'
  return {
    acceptable: actual >= BigInt(route.minOut),
    slippage,
  }
}

// ---------- 订单管理 ----------

export function createOrder(route: SwapRoute, userAddress: string, slippageTolerance: string): SwapOrder {
  return {
    orderId: toHex(sha256(utf8(route.routeId + userAddress)).subarray(0, 16)),
    route,
    userAddress,
    slippageTolerance,
    ts: Date.now(),
    status: 'pending',
  }
}

export function approveOrder(order: SwapOrder): SwapOrder {
  if (order.status !== 'pending') throw new Error(`订单状态错误：${order.status}`)
  return { ...order, status: 'approved' }
}

export function executeOrder(order: SwapOrder): SwapOrder {
  if (order.status !== 'approved') throw new Error(`订单状态错误：${order.status}`)
  return { ...order, status: 'executing' }
}

export function completeOrder(order: SwapOrder): SwapOrder {
  if (order.status !== 'executing') throw new Error(`订单状态错误：${order.status}`)
  return { ...order, status: 'completed' }
}

export function failOrder(order: SwapOrder): SwapOrder {
  return { ...order, status: 'failed' }
}

// ---------- 工具函数 ----------

function generateRouteId(tokenIn: TokenInfo, tokenOut: TokenInfo, amountIn: string): string {
  const canonical = JSON.stringify([tokenIn.address, tokenOut.address, amountIn])
  return toHex(sha256(utf8(canonical)).subarray(0, 16))
}

/** 订单状态的用户友好描述 */
export function orderStatusLabel(status: SwapOrder['status']): string {
  const labels: Record<SwapOrder['status'], string> = {
    pending: '待确认',
    approved: '已授权',
    executing: '执行中',
    completed: '已完成',
    failed: '失败',
    expired: '已过期',
  }
  return labels[status] ?? status
}

/** 验证路由完整性 */
export function validateRoute(route: SwapRoute): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  if (!route.routeId) errors.push('缺少路由 ID')
  if (BigInt(route.amountIn) <= 0n) errors.push('输入金额无效')
  if (BigInt(route.expectedOut) <= 0n) errors.push('预期输出无效')
  if (BigInt(route.minOut) > BigInt(route.expectedOut)) errors.push('最小输出不应大于预期输出')

  // 检查每段路由
  let totalPercentage = 0
  for (const leg of route.legs) {
    totalPercentage += leg.percentage
    if (BigInt(leg.amountIn) <= 0n) errors.push(`路由段 ${leg.dex} 输入金额无效`)
    if (BigInt(leg.amountOut) <= 0n) errors.push(`路由段 ${leg.dex} 输出金额无效`)
  }
  if (route.legs.length > 0 && totalPercentage !== 100) {
    errors.push(`路由比例不等于 100%：${totalPercentage}%`)
  }

  return { valid: errors.length === 0, errors }
}

/** 报价刷新（过期后重新获取） */
export function refreshQuote(tokenIn: TokenInfo, tokenOut: TokenInfo, amountIn: string): DexQuote {
  quoteCache.delete(quoteKey(tokenIn, tokenOut, amountIn))
  const dexes = ['uniswap-v2', 'uniswap-v3', 'curve']
  const quotes = getMultiDexQuotes(tokenIn, tokenOut, amountIn, dexes)
  return quotes[0]!
}
