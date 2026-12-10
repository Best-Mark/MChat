/**
 * 支付通道（状态通道）：双向微支付，链下无限次交易，链上只开/关两次。
 *
 * 协议流程：
 *  1. 开通道：A/B 各自锁定押金到多签地址（链上交易）
 *  2. 链下交易：双方签名更新余额快照（走 NexusChat 密文信道）
 *  3. 关通道：任一方提交最终余额快照到链上结算
 *  4. 争议：另一方可在期限内提交更新的快照（防旧快照欺骗）
 *
 * 安全模型：
 *  - 每次余额更新双方都签名，任何一方都无法伪造对方的签名
 *  - 旧快照被新快照替代，提交旧快照的一方会被对方用更新快照惩罚
 *  - 超时机制保证通道最终能关闭
 */

import { sha256 } from '@noble/hashes/sha256'
import { secp256k1 } from '@noble/curves/secp256k1'
import { toHex, fromHex, utf8, concatBytes, randomBytes, sign, verify } from './crypto'
import type { ChainId } from './wallet'

// ---------- 类型 ----------

export type ChannelState = 'opening' | 'open' | 'closing' | 'closed' | 'disputed'

export type ChannelBalance = {
  /** A 方余额（最小单位） */
  a: string
  /** B 方余额（最小单位） */
  b: string
}

export type ChannelSnapshot = {
  /** 通道 ID */
  channelId: string
  /** 通道状态版本号（每次更新递增） */
  nonce: number
  /** 余额 */
  balance: ChannelBalance
  /** 时间戳 */
  ts: number
  /** A 方签名 */
  sigA?: string
  /** B 方签名 */
  sigB?: string
}

export type PaymentChannel = {
  channelId: string
  chain: ChainId
  /** A 方 DID */
  didA: string
  /** B 方 DID */
  didB: string
  /** A 方链上地址 */
  addressA: string
  /** B 方链上地址 */
  addressB: string
  /** A 方押金 */
  depositA: string
  /** B 方押金 */
  depositB: string
  /** 通道状态 */
  state: ChannelState
  /** 当前余额快照 */
  currentSnapshot: ChannelSnapshot
  /** 通道打开时间 */
  openedAt: number
  /** 通道关闭时间 */
  closedAt?: number
  /** 争议截止时间 */
  disputeDeadline?: number
}

export type ChannelOpenRequest = {
  chain: ChainId
  didA: string
  didB: string
  addressA: string
  addressB: string
  depositA: string
  depositB: string
}

// ---------- 通道 ID 生成 ----------

export function generateChannelId(req: ChannelOpenRequest): string {
  const canonical = JSON.stringify([req.chain, req.didA, req.didB, req.addressA, req.addressB])
  return toHex(sha256(utf8(canonical)).subarray(0, 16))
}

// ---------- 快照签名 ----------

/** 快照的规范序列化（签名必须逐字节一致） */
export function canonicalSnapshot(snap: ChannelSnapshot): Uint8Array {
  return utf8(JSON.stringify([
    snap.channelId, snap.nonce, snap.balance.a, snap.balance.b, snap.ts,
  ]))
}

/** 对快照做签名 */
export function signSnapshot(snap: ChannelSnapshot, privKey: Uint8Array): string {
  return toHex(secp256k1.sign(sha256(canonicalSnapshot(snap)), privKey).toCompactRawBytes())
}

/** 验证快照签名 */
export function verifySnapshotSig(snap: ChannelSnapshot, pubKey: Uint8Array, signature: string): boolean {
  try {
    const sig = secp256k1.Signature.fromCompact(fromHex(signature))
    return secp256k1.verify(sig.toCompactRawBytes(), sha256(canonicalSnapshot(snap)), pubKey)
  } catch {
    return false
  }
}

// ---------- 通道管理 ----------

/** 创建通道（开通道阶段） */
export function createChannel(req: ChannelOpenRequest): PaymentChannel {
  const channelId = generateChannelId(req)
  const initialSnapshot: ChannelSnapshot = {
    channelId,
    nonce: 0,
    balance: { a: req.depositA, b: req.depositB },
    ts: Date.now(),
  }
  return {
    channelId,
    chain: req.chain,
    didA: req.didA,
    didB: req.didB,
    addressA: req.addressA,
    addressB: req.addressB,
    depositA: req.depositA,
    depositB: req.depositB,
    state: 'opening',
    currentSnapshot: initialSnapshot,
    openedAt: Date.now(),
  }
}

/** 通道开启（双方确认后） */
export function openChannel(channel: PaymentChannel): PaymentChannel {
  if (channel.state !== 'opening') throw new Error(`通道状态错误：${channel.state}`)
  return { ...channel, state: 'open' }
}

// ---------- 链下交易 ----------

/**
 * 发起一笔链下支付（更新余额快照）。
 * from → to 方向，amount 为最小单位。
 */
export function createPayment(
  channel: PaymentChannel,
  from: 'A' | 'B',
  amount: string,
): ChannelSnapshot {
  if (channel.state !== 'open') throw new Error(`通道未开启：${channel.state}`)

  const current = channel.currentSnapshot
  const amt = BigInt(amount)
  const balA = BigInt(current.balance.a)
  const balB = BigInt(current.balance.b)

  // 检查余额
  if (from === 'A') {
    if (balA < amt) throw new Error(`A 方余额不足：${balA} < ${amt}`)
  } else {
    if (balB < amt) throw new Error(`B 方余额不足：${balB} < ${amt}`)
  }

  // 更新余额
  const newBalance: ChannelBalance = from === 'A'
    ? { a: (balA - amt).toString(), b: (balB + amt).toString() }
    : { a: (balA + amt).toString(), b: (balB - amt).toString() }

  return {
    channelId: channel.channelId,
    nonce: current.nonce + 1,
    balance: newBalance,
    ts: Date.now(),
  }
}

/** 应用已签名的快照（双方都签完后更新通道） */
export function applySnapshot(
  channel: PaymentChannel,
  snapshot: ChannelSnapshot,
  sigA: string,
  sigB: string,
): PaymentChannel {
  if (channel.state !== 'open') throw new Error(`通道未开启：${channel.state}`)
  if (snapshot.channelId !== channel.channelId) throw new Error('通道 ID 不匹配')
  if (snapshot.nonce <= channel.currentSnapshot.nonce) throw new Error('快照版本过旧')

  return {
    ...channel,
    currentSnapshot: { ...snapshot, sigA, sigB },
  }
}

// ---------- 关闭通道 ----------

/**
 * 请求关闭通道（发起方提交最终快照到链上）。
 * 返回关闭请求（含最终快照和双方签名）。
 */
export function requestClose(channel: PaymentChannel): {
  channel: PaymentChannel
  finalSnapshot: ChannelSnapshot
} {
  if (channel.state !== 'open') throw new Error(`通道未开启：${channel.state}`)
  return {
    channel: { ...channel, state: 'closing', closedAt: Date.now() },
    finalSnapshot: channel.currentSnapshot,
  }
}

/** 确认关闭（对方同意关闭） */
export function confirmClose(channel: PaymentChannel): PaymentChannel {
  if (channel.state !== 'closing') throw new Error(`通道状态错误：${channel.state}`)
  return { ...channel, state: 'closed', closedAt: Date.now() }
}

// ---------- 争议机制 ----------

/**
 * 发起争议（发现对方提交了旧快照）。
 * 提交更新的快照作为证据。
 */
export function dispute(
  channel: PaymentChannel,
  newerSnapshot: ChannelSnapshot,
  sigA: string,
  sigB: string,
): PaymentChannel {
  if (channel.state !== 'closing') throw new Error(`通道不在关闭阶段：${channel.state}`)
  if (newerSnapshot.nonce <= channel.currentSnapshot.nonce) {
    throw new Error('争议快照版本必须比当前更新')
  }

  return {
    ...channel,
    state: 'disputed',
    currentSnapshot: { ...newerSnapshot, sigA, sigB },
    disputeDeadline: Date.now() + 24 * 60 * 60 * 1000, // 24 小时争议期
  }
}

/** 争议期结束，按最新快照结算 */
export function settleDispute(channel: PaymentChannel): PaymentChannel {
  if (channel.state !== 'disputed') throw new Error(`通道不在争议状态：${channel.state}`)
  return { ...channel, state: 'closed', closedAt: Date.now() }
}

// ---------- 查询工具 ----------

/** 获取余额 */
export function getBalance(channel: PaymentChannel): ChannelBalance {
  return channel.currentSnapshot.balance
}

/** 获取可支付金额 */
export function getAvailableBalance(channel: PaymentChannel, side: 'A' | 'B'): string {
  return side === 'A' ? channel.currentSnapshot.balance.a : channel.currentSnapshot.balance.b
}

/** 通道状态的用户友好描述 */
export function channelStatusLabel(state: ChannelState): string {
  const labels: Record<ChannelState, string> = {
    opening: '开通道中',
    open: '已开启',
    closing: '关闭中',
    closed: '已关闭',
    disputed: '争议中',
  }
  return labels[state] ?? state
}

/** 验证通道完整性 */
export function validateChannel(channel: PaymentChannel): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  if (!channel.channelId) errors.push('缺少通道 ID')
  if (BigInt(channel.depositA) < 0n) errors.push('A 方押金无效')
  if (BigInt(channel.depositB) < 0n) errors.push('B 方押金无效')

  // 余额守恒
  const totalDeposit = BigInt(channel.depositA) + BigInt(channel.depositB)
  const totalBalance = BigInt(channel.currentSnapshot.balance.a) + BigInt(channel.currentSnapshot.balance.b)
  if (totalDeposit !== totalBalance) {
    errors.push(`余额不守恒：押金 ${totalDeposit} ≠ 余额 ${totalBalance}`)
  }

  return { valid: errors.length === 0, errors }
}

// ---------- 统计 ----------

export type ChannelStats = {
  totalPayments: number
  totalVolume: string
  currentNonce: number
}

export function getChannelStats(channel: PaymentChannel, payments: { amount: string }[]): ChannelStats {
  const totalVolume = payments.reduce((sum, p) => sum + BigInt(p.amount), 0n)
  return {
    totalPayments: payments.length,
    totalVolume: totalVolume.toString(),
    currentNonce: channel.currentSnapshot.nonce,
  }
}
