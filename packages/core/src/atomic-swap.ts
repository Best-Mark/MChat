/**
 * 原子交换（HTLC）：哈希时间锁定合约，跨链无信任币币交换。
 *
 * 协议流程（以 A 用 BTC 换 B 的 ETH 为例）：
 *  1. A 生成随机秘密 S，计算哈希 H = SHA256(S)
 *  2. A 在 BTC 链上锁定：转账给 H 的 HTLC（需要 S 才能取，超时退款）
 *  3. B 在 ETH 链上锁定：转账给 H 的 HTLC（需要 S 才能取，超时退款）
 *  4. A 用 S 取走 ETH → S 暴露在 ETH 链上
 *  5. B 从 ETH 链上看到 S → 用 S 取走 BTC
 *  6. 超时未完成 → 双方自动退款
 *
 * 安全模型：
 *  - 任何一方作弊都拿不到对方的币（时间锁保护）
 *  - 哈希锁保证只有知道 S 的人才能取款
 *  - 协议消息走 NexusChat 密文信道
 */

import { sha256 } from '@noble/hashes/sha256'
import { toHex, fromHex, utf8, concatBytes, randomBytes, sign, verify } from './crypto'
import type { ChainId } from './wallet'

// ---------- 类型 ----------

export type SwapState =
  | 'initiated'    // A 发起
  | 'locked_a'     // A 已锁定
  | 'locked_b'     // B 已锁定
  | 'redeemed_a'   // A 已取款（S 暴露）
  | 'redeemed_b'   // B 已取款
  | 'refunded_a'   // A 超时退款
  | 'refunded_b'   // B 超时退款
  | 'completed'    // 双方都取款
  | 'cancelled'    // 取消

export type SwapOffer = {
  swapId: string
  /** A 方（发起方） */
  didA: string
  chainA: ChainId
  amountA: string
  addressA: string
  /** B 方（响应方） */
  didB: string
  chainB: ChainId
  amountB: string
  addressB: string
  /** A 方报价：1 单位 chainA 换多少 chainB（1e6 精度） */
  rate: string
  /** 创建时间 */
  ts: number
}

export type SwapContract = {
  offer: SwapOffer
  /** 状态 */
  state: SwapState
  /** 哈希锁 H = SHA256(S) */
  hashLock: string
  /** 秘密 S（仅 A 知道，取款时暴露）hex */
  secret?: string
  /** 超时时间（A 方） */
  timeoutA: number
  /** 超时时间（B 方，比 A 晚） */
  timeoutB: number
  /** A 方锁定交易 ID */
  lockTxA?: string
  /** B 方锁定交易 ID */
  lockTxB?: string
  /** A 方取款交易 ID */
  redeemTxA?: string
  /** B 方取款交易 ID */
  redeemTxB?: string
  /** 创建时间 */
  createdAt: number
  /** 更新时间 */
  updatedAt: number
}

export type HTLCParams = {
  /** 哈希锁 */
  hashLock: string
  /** 超时块高/时间 */
  timeout: number
  /** 收款方地址 */
  recipient: string
  /** 退款方地址 */
  refundTo: string
  /** 金额 */
  amount: string
}

// ---------- 交换 ID ----------

export function generateSwapId(offer: Omit<SwapOffer, 'swapId' | 'ts'>): string {
  const canonical = JSON.stringify([offer.didA, offer.didB, offer.chainA, offer.chainB, offer.amountA, offer.amountB])
  return toHex(sha256(utf8(canonical)).subarray(0, 16))
}

// ---------- 哈希锁 ----------

/** 生成秘密 S */
export function generateSecret(): Uint8Array {
  return randomBytes(32)
}

/** 计算哈希锁 H = SHA256(S) */
export function computeHashLock(secret: Uint8Array): string {
  return toHex(sha256(secret))
}

/** 验证秘密 S 是否匹配哈希锁 H（接受 hex 字符串或 Uint8Array） */
export function verifySecret(secret: Uint8Array | string, hashLock: string): boolean {
  const secretBytes = typeof secret === 'string' ? fromHex(secret) : secret
  return computeHashLock(secretBytes) === hashLock
}

// ---------- 交换流程 ----------

/**
 * A 方发起交换：生成秘密和哈希锁，创建交换合约。
 */
export function initiateSwap(offer: Omit<SwapOffer, 'swapId' | 'ts'>): SwapContract {
  const secret = generateSecret()
  const hashLock = computeHashLock(secret)
  const now = Date.now()
  const swapId = generateSwapId(offer)

  return {
    offer: { ...offer, swapId, ts: now },
    state: 'initiated',
    hashLock,
    secret: toHex(secret),
    timeoutA: now + 24 * 60 * 60 * 1000, // 24 小时
    timeoutB: now + 48 * 60 * 60 * 1000, // 48 小时（比 A 晚，保证 A 能先取款）
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * A 方锁定资金（构造 HTLC 脚本）。
 */
export function lockFundsA(contract: SwapContract, lockTxId: string): SwapContract {
  if (contract.state !== 'initiated') throw new Error(`状态错误：${contract.state}`)
  return {
    ...contract,
    state: 'locked_a',
    lockTxA: lockTxId,
    updatedAt: Date.now(),
  }
}

/**
 * B 方锁定资金（看到 A 方已锁定后）。
 */
export function lockFundsB(contract: SwapContract, lockTxId: string): SwapContract {
  if (contract.state !== 'locked_a') throw new Error(`状态错误：${contract.state}`)
  return {
    ...contract,
    state: 'locked_b',
    lockTxB: lockTxId,
    updatedAt: Date.now(),
  }
}

/**
 * A 方取款：提交秘密 S，取走 B 方的币。
 * 此时 S 暴露在链上，B 方可以观察到。
 */
export function redeemA(contract: SwapContract, redeemTxId: string): SwapContract {
  if (contract.state !== 'locked_b') throw new Error(`状态错误：${contract.state}`)
  return {
    ...contract,
    state: 'redeemed_a',
    redeemTxA: redeemTxId,
    updatedAt: Date.now(),
  }
}

/**
 * B 方取款：从 A 方的取款交易中提取秘密 S，取走 A 方的币。
 */
export function redeemB(contract: SwapContract, secret: Uint8Array | string, redeemTxId: string): SwapContract {
  if (contract.state !== 'redeemed_a') throw new Error(`状态错误：${contract.state}`)
  if (!verifySecret(secret, contract.hashLock)) throw new Error('秘密与哈希锁不匹配')

  return {
    ...contract,
    state: 'completed',
    redeemTxB: redeemTxId,
    updatedAt: Date.now(),
  }
}

/**
 * A 方超时退款（B 方未锁定或未取款）。
 */
export function refundA(contract: SwapContract): SwapContract {
  if (contract.state !== 'initiated' && contract.state !== 'locked_a') {
    throw new Error(`状态错误：${contract.state}`)
  }
  if (Date.now() < contract.timeoutA) throw new Error('未到退款时间')
  return {
    ...contract,
    state: 'refunded_a',
    updatedAt: Date.now(),
  }
}

/**
 * B 方超时退款（A 方未取款）。
 */
export function refundB(contract: SwapContract): SwapContract {
  if (contract.state !== 'locked_b') throw new Error(`状态错误：${contract.state}`)
  if (Date.now() < contract.timeoutB) throw new Error('未到退款时间')
  return {
    ...contract,
    state: 'refunded_b',
    updatedAt: Date.now(),
  }
}

/**
 * 取消交换（双方同意）。
 */
export function cancelSwap(contract: SwapContract): SwapContract {
  if (contract.state === 'completed' || contract.state === 'refunded_a' || contract.state === 'refunded_b') {
    throw new Error('交换已完成或已退款，无法取消')
  }
  return {
    ...contract,
    state: 'cancelled',
    updatedAt: Date.now(),
  }
}

// ---------- HTLC 脚本 ----------

/**
 * 构造 HTLC 锁定脚本（链无关的逻辑描述）。
 * 实际部署需各链适配器转换为具体脚本/合约。
 */
export function buildHTLC(params: HTLCParams): {
  script: string
  description: string
} {
  const script = [
    'OP_IF',
    `  OP_SHA256 ${params.hashLock} OP_EQUALVERIFY`,
    `  OP_DUP OP_HASH160 ${params.recipient} OP_EQUALVERIFY OP_CHECKSIG`,
    'OP_ELSE',
    `  ${params.timeout} OP_CHECKLOCKTIMEVERIFY OP_DROP`,
    `  OP_DUP OP_HASH160 ${params.refundTo} OP_EQUALVERIFY OP_CHECKSIG`,
    'OP_ENDIF',
  ].join('\n')

  return {
    script,
    description: `HTLC: ${params.amount} → ${params.recipient}（需秘密解锁）或超时退款 → ${params.refundTo}`,
  }
}

// ---------- 状态查询 ----------

/** 交换状态的用户友好描述 */
export function swapStatusLabel(state: SwapState): string {
  const labels: Record<SwapState, string> = {
    initiated: '已发起',
    locked_a: 'A 已锁定',
    locked_b: '双方已锁定',
    redeemed_a: 'A 已取款',
    redeemed_b: 'B 已取款',
    refunded_a: 'A 已退款',
    refunded_b: 'B 已退款',
    completed: '交换完成',
    cancelled: '已取消',
  }
  return labels[state] ?? state
}

/** 交换是否已终结（不可再变更） */
export function isSwapFinal(state: SwapState): boolean {
  return ['completed', 'refunded_a', 'refunded_b', 'cancelled'].includes(state)
}

/** 验证交换合约完整性 */
export function validateSwap(contract: SwapContract): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  if (!contract.offer.swapId) errors.push('缺少交换 ID')
  if (!contract.hashLock) errors.push('缺少哈希锁')
  if (contract.timeoutB <= contract.timeoutA) errors.push('B 方超时必须晚于 A 方')
  if (BigInt(contract.offer.amountA) <= 0n) errors.push('A 方金额无效')
  if (BigInt(contract.offer.amountB) <= 0n) errors.push('B 方金额无效')

  // 验证哈希锁
  if (contract.secret && !verifySecret(contract.secret, contract.hashLock)) {
    errors.push('秘密与哈希锁不匹配')
  }

  return { valid: errors.length === 0, errors }
}

// ---------- 交换消息（走加密信道） ----------

export type SwapMessage =
  | { type: 'offer'; contract: SwapContract }
  | { type: 'accept'; contract: SwapContract; lockTxId: string }
  | { type: 'locked'; contract: SwapContract; lockTxId: string }
  | { type: 'redeem'; contract: SwapContract; redeemTxId: string; secret?: string }
  | { type: 'refund'; contract: SwapContract; side: 'A' | 'B' }
  | { type: 'cancel'; contract: SwapContract }

/** 序列化交换消息（用于加密传输） */
export function serializeSwapMessage(msg: SwapMessage): Uint8Array {
  return utf8(JSON.stringify(msg))
}

/** 反序列化交换消息 */
export function deserializeSwapMessage(data: Uint8Array): SwapMessage {
  return JSON.parse(new TextDecoder().decode(data))
}
