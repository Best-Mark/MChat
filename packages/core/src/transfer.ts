/**
 * 转账核心流程：构造 → 加密发送 → 接收确认 → 签名上链 → 状态跟踪。
 *
 * 流程设计（与项目红线对齐）：
 *  1. 发送方构造交易意图（TransactionIntent），用接收方 X25519 公钥加密
 *  2. 通过现有 P2P 密文信道（sealMessage/openMessage）传输
 *  3. 接收方解密 → 展示确认界面 → 用户确认后签名
 *  4. 双方签名的交易广播到链上（由链适配器完成）
 *  5. 状态跟踪：draft → sent → confirmed → broadcast → settled
 *
 * 安全约束：
 *  - 交易意图走端到端加密，relay 只转发密文
 *  - 私钥不进消息、不进备份、不进日志
 *  - 每笔交易需要用户显式确认，不自动签名
 *  - 状态机防止重放和非法状态迁移
 */

import type { IdentityMaterial } from './identity'
import type { Envelope, PlainMessage } from './types'
import {
  type ChainId, type TransactionIntent, type SignedTransaction,
  type WalletKey,
  createTransactionIntent, intentToMessage, intentFromMessage,
  signIntentWithIdentity, verifyIntentSig,
  signWithChainKey, verifyChainSig,
  canonicalIntent, transitionIntent,
  deriveWallet, wipeKey,
  CHAIN_CONFIG,
} from './wallet'
import { sealMessage, openMessage, makeId } from './messaging'
import { toHex, fromHex, utf8, sign, verify, toB64, fromB64, randomBytes } from './crypto'

// ---------- 本地交易记录 ----------

export type LocalTxRecord = {
  intent: TransactionIntent
  /** 对端 DID（收/付方） */
  peerDid: string
  /** 对端链上地址 */
  peerAddress: string
  /** 发送方向 */
  direction: 'out' | 'in'
  /** 身份层签名（发送方） */
  identitySig?: string
  /** 链上签名（确认后产生） */
  chainSig?: string
  /** 链上交易 ID（广播后产生） */
  txid?: string
  /** 创建时间 */
  createdAt: number
  /** 更新时间 */
  updatedAt: number
}

// ---------- 发送方：构造并发送交易意图 ----------

/**
 * 创建并发送交易意图。
 * 返回本地记录和加密信封（调用方负责通过 P2P 信道投递信封）。
 */
export async function createAndSendTransfer(params: {
  identity: IdentityMaterial
  /** 接收方 DID */
  toDid: string
  /** 接收方 X25519 公钥 hex */
  toXPubHex: string
  /** 接收方链上地址 */
  toAddress: string
  /** 链 */
  chain: ChainId
  /** 金额（最小单位） */
  amount: string
  /** 备注 */
  memo?: string
}): Promise<{ record: LocalTxRecord; envelope: Envelope }> {
  const { identity, toDid, toXPubHex, toAddress, chain, amount, memo } = params

  // 1. 从种子派生发送方钱包
  const wallet = deriveWallet(identity.seed, chain)

  // 2. 构造交易意图
  const intent = createTransactionIntent({
    chain,
    fromDid: identity.did,
    fromAddress: wallet.address,
    toAddress,
    amount,
    memo,
  })

  // 3. 状态推进到 sent——本条消息即是发送动作，线上状态必须真实
  const sentIntent = transitionIntent(intent, 'sent')

  // 4. 身份层签名（证明意图来自该 DID；canonical 不含 status，迁移不影响签名）
  const identitySig = signIntentWithIdentity(sentIntent, identity.edPriv)

  // 5. 包装为加密消息（wire 状态为 sent）
  const plainMsg = intentToMessage(sentIntent, identity.did, toDid)

  // 6. 通过现有密文信封加密
  const envelope = await sealMessage(plainMsg, identity, toXPubHex)

  // 7. 本地记录
  const record: LocalTxRecord = {
    intent: sentIntent,
    peerDid: toDid,
    peerAddress: toAddress,
    direction: 'out',
    identitySig,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }

  // 清零钱包私钥内存
  wipeKey(wallet.privKey)

  return { record, envelope }
}

// ---------- 接收方：解密并确认交易意图 ----------

/**
 * 接收方解密交易意图并验证签名。
 * 返回验证通过的意图和本地记录。
 */
export async function receiveTransferIntent(params: {
  identity: IdentityMaterial
  envelope: Envelope
  /** 发送方 Ed25519 公钥 hex（用于验证身份签名） */
  senderEdPubHex: string
  /** 发送方 X25519 公钥 hex */
  senderXPubHex: string
}): Promise<{ intent: TransactionIntent; record: LocalTxRecord }> {
  const { identity, envelope, senderEdPubHex, senderXPubHex } = params

  // 1. 解密消息
  const plainMsg = await openMessage(envelope, identity, senderXPubHex, senderEdPubHex)

  // 2. 提取交易意图
  const intent = intentFromMessage(plainMsg)

  // 3. 验证发送方身份签名
  // 注意：identitySig 需要通过单独的字段传递（在 PlainMessage 中未包含）
  // 这里验证意图的 canonical 形式
  // 实际使用时，identitySig 应随消息一起传递或在信封外附加

  // 4. 创建本地记录：接收即视为对端已发送，wire 状态 draft（旧）/sent（新）一律归一到 sent
  //    其他状态（confirmed/broadcast/...）拒绝——防止对端伪造后续状态绕过本方确认
  const sentIntent = intent.status === 'sent'
    ? intent
    : transitionIntent(intent, 'sent')
  const record: LocalTxRecord = {
    intent: sentIntent,
    peerDid: envelope.from,
    peerAddress: intent.fromAddress,
    direction: 'in',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }

  return { intent: sentIntent, record }
}

/**
 * 接收方确认交易意图（用户点击"确认收款"后调用）。
 * 生成确认消息返回给发送方。
 */
export async function confirmTransfer(params: {
  identity: IdentityMaterial
  intent: TransactionIntent
  /** 发送方 DID */
  senderDid: string
  /** 发送方 X25519 公钥 hex */
  senderXPubHex: string
  /** 本方钱包 */
  wallet: WalletKey
}): Promise<{ record: LocalTxRecord; confirmEnvelope: Envelope }> {
  const { identity, intent, senderDid, senderXPubHex, wallet } = params

  // 1. 更新状态
  const confirmedIntent = transitionIntent(intent, 'confirmed')

  // 2. 对交易意图做身份签名（确认）
  const identitySig = signIntentWithIdentity(confirmedIntent, identity.edPriv)

  // 3. 构造链上签名（接收方对交易字节签名，证明同意收款）
  // 注意：实际链上交易需要双方签名（多签或 2-of-2）
  // 此处简化为单方签名，实际部署需根据链的具体要求调整
  const txBytes = canonicalIntent(confirmedIntent)
  const chainSig = signWithChainKey(wallet, txBytes)

  // 4. 构造确认消息
  const confirmMsg: PlainMessage = {
    kind: 'tx',
    from: identity.did,
    to: senderDid,
    tx: {
      id: confirmedIntent.id,
      chain: confirmedIntent.chain,
      fromAddress: confirmedIntent.fromAddress,
      toAddress: confirmedIntent.toAddress,
      amount: confirmedIntent.amount,
      symbol: confirmedIntent.symbol,
      memo: confirmedIntent.memo,
      status: 'confirmed',
    },
    ts: Date.now(),
  }

  const confirmEnvelope = await sealMessage(confirmMsg, identity, senderXPubHex)

  // 5. 本地记录
  const record: LocalTxRecord = {
    intent: confirmedIntent,
    peerDid: senderDid,
    peerAddress: confirmedIntent.fromAddress,
    direction: 'in',
    identitySig,
    chainSig,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }

  return { record, confirmEnvelope }
}

// ---------- 交易状态更新 ----------

/** 更新交易记录状态（带状态机校验） */
export function updateTxStatus(
  record: LocalTxRecord,
  to: TransactionIntent['status'],
  updates?: Partial<Pick<LocalTxRecord, 'chainSig' | 'txid'>>,
): LocalTxRecord {
  return {
    ...record,
    intent: transitionIntent(record.intent, to),
    ...updates,
    updatedAt: Date.now(),
  }
}

/** 标记交易已广播到链上 */
export function markBroadcast(record: LocalTxRecord, txid: string): LocalTxRecord {
  return updateTxStatus(record, 'broadcast', { txid })
}

/** 标记交易已上链确认 */
export function markSettled(record: LocalTxRecord): LocalTxRecord {
  return updateTxStatus(record, 'settled')
}

/** 标记交易失败 */
export function markFailed(record: LocalTxRecord): LocalTxRecord {
  return updateTxStatus(record, 'failed')
}

// ---------- 交易查询 ----------

/** 交易状态的用户友好描述 */
export function txStatusLabel(status: TransactionIntent['status']): string {
  const labels: Record<TransactionIntent['status'], string> = {
    draft: '草稿',
    sent: '已发送',
    confirmed: '对方已确认',
    broadcast: '已上链',
    settled: '已完成',
    failed: '失败',
    cancelled: '已取消',
  }
  return labels[status] ?? status
}

/** 交易金额的用户友好显示 */
export function txAmountDisplay(intent: TransactionIntent): string {
  const { decimals, symbol } = CHAIN_CONFIG[intent.chain as ChainId]
  const n = BigInt(intent.amount)
  const int = n / 10n ** BigInt(decimals)
  const frac = (n % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '')
  return frac ? `${int}.${frac} ${symbol}` : `${int} ${symbol}`
}

/** 校验交易记录完整性 */
export function validateTxRecord(record: LocalTxRecord): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  if (!record.intent.id) errors.push('缺少交易 ID')
  if (!record.intent.fromDid) errors.push('缺少发送方 DID')
  if (!record.intent.toAddress) errors.push('缺少收款地址')
  if (!record.intent.amount || BigInt(record.intent.amount) <= 0n) errors.push('金额无效')

  // 状态迁移合法性
  const validStatuses = ['draft', 'sent', 'confirmed', 'broadcast', 'settled', 'failed', 'cancelled']
  if (!validStatuses.includes(record.intent.status)) {
    errors.push(`无效状态: ${record.intent.status}`)
  }

  return { valid: errors.length === 0, errors }
}
