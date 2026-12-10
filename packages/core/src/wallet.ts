/**
 * 钱包模块：从 BIP-39 种子派生链上钱包密钥。
 *
 * 架构对齐 identity.ts：
 *  - 同一种子，不同 HKDF info 字串 → 钱包密钥（与身份密钥完全隔离）
 *  - 私钥不出内存，签名通过函数调用完成，不落盘
 *  - 导出备份绝不包含钱包私钥（红线）
 *
 * 派生路径命名规范：NEXUS/wallet/{chain}/{purpose}/v1
 *  - btc  : secp256k1, 地址 = P2PKH(Hash160)
 *  - eth  : secp256k1, 地址 = Keccak256(未压缩公钥)[-20:]
 *  - usdt : 同 eth（ERC-20 / TRC-20 由链 ID 区分）
 *
 * 后续升级到标准 BIP-32/BIP-44 时，只需替换 deriveWalletKey 的内部实现，
 * 对外接口（WalletKey / deriveWallet / signTransaction）不变。
 */
import { secp256k1 } from '@noble/curves/secp256k1'
import { sha256 } from '@noble/hashes/sha256'
import { keccak_256 } from '@noble/hashes/sha3'
import { ripemd160 } from '@noble/hashes/ripemd160'
import { derive, toHex, fromHex, utf8, concatBytes, toB64, fromB64, sign, verify } from './crypto'
import type { PlainMessage } from './types'

// ---------- 类型 ----------

export type ChainId = 'btc' | 'eth' | 'usdt-trc20' | 'usdt-erc20'

export type WalletKey = {
  chain: ChainId
  /** secp256k1 私钥（32 字节，仅内存中存在） */
  privKey: Uint8Array
  /** 未压缩公钥（65 字节，04||X||Y） */
  pubKey: Uint8Array
  /** 链上地址（hex 或 bech32，取决于链） */
  address: string
  /** 地址的十六进制表示（统一用于签名/验证） */
  addressHex: string
}

export type TransactionIntent = {
  /** 意图唯一 ID */
  id: string
  chain: ChainId
  /** 发送方 DID */
  fromDid: string
  /** 发送方链上地址 */
  fromAddress: string
  /** 收款方链上地址 */
  toAddress: string
  /** 金额（最小单位：satoshi / wei） */
  amount: string
  /** 币种符号（BTC / ETH / USDT） */
  symbol: string
  /** 备注（加密传输，链上不公开） */
  memo?: string
  /** 创建时间 */
  ts: number
  /** 状态 */
  status: 'draft' | 'sent' | 'confirmed' | 'broadcast' | 'settled' | 'failed' | 'cancelled'
}

export type SignedTransaction = {
  intent: TransactionIntent
  /** 链上交易原始字节（hex） */
  rawTx: string
  /** 发送方 Ed25519 签名（覆盖 intent 字段，身份层签名） */
  identitySig: string
  /** 发送方 secp256k1 签名（覆盖交易字节，链上签名） */
  chainSig: string
  /** 广播时间 */
  broadcastTs?: number
  /** 链上交易 ID */
  txid?: string
}

// ---------- 链配置 ----------

export const CHAIN_CONFIG: Record<ChainId, { name: string; symbol: string; decimals: number; minUnit: string }> = {
  btc: { name: 'Bitcoin', symbol: 'BTC', decimals: 8, minUnit: 'satoshi' },
  eth: { name: 'Ethereum', symbol: 'ETH', decimals: 18, minUnit: 'wei' },
  'usdt-trc20': { name: 'TRON USDT', symbol: 'USDT', decimals: 6, minUnit: 'sun' },
  'usdt-erc20': { name: 'Ethereum USDT', symbol: 'USDT', decimals: 6, minUnit: 'gwei' },
}

// ---------- 地址编码工具 ----------

/** Base58 编码（BTC 地址用） */
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function base58Encode(bytes: Uint8Array): string {
  let n = BigInt('0x' + toHex(bytes))
  let result = ''
  while (n > 0n) {
    const mod = n % 58n
    result = B58_ALPHABET[Number(mod)] + result
    n /= 58n
  }
  // 前导零字节 → '1'
  for (const b of bytes) {
    if (b === 0) result = '1' + result
    else break
  }
  return result
}

function base58CheckEncode(payload: Uint8Array): string {
  const checksum = sha256(sha256(payload)).subarray(0, 4)
  return base58Encode(concatBytes(payload, checksum))
}

/** BTC P2PKH 地址（主网 0x00 前缀） */
function btcAddressFromPub(pubKey: Uint8Array): string {
  const pubHash = ripemd160(sha256(pubKey.subarray(1))) // 跳过 0x04 前缀
  const payload = concatBytes(new Uint8Array([0x00]), pubHash)
  return base58CheckEncode(payload)
}

/** ETH 地址（Keccak256 末 20 字节，0x 前缀 hex） */
function ethAddressFromPub(pubKey: Uint8Array): string {
  const hash = keccak_256(pubKey.subarray(1)) // 跳过 0x04 前缀
  return '0x' + toHex(hash.subarray(12))
}

// ---------- 核心派生 ----------

/**
 * 从种子派生指定链的钱包密钥。
 * 与 identity.ts 的 derive 同源，但 info 路径完全隔离。
 */
export function deriveWallet(seed: Uint8Array, chain: ChainId): WalletKey {
  const info = `NEXUS/wallet/${chain}/keypair/v1`
  const privKey = derive(seed, info, 32)

  // 确保私钥在 secp256k1 有效范围内（概率极低但必须防御）
  const privHex = toHex(privKey)
  if (BigInt('0x' + privHex) === 0n || BigInt('0x' + privHex) >= secp256k1.CURVE.n) {
    throw new Error('派生出无效的私钥，请重新创建身份')
  }

  const pubKey = secp256k1.getPublicKey(privKey, false) // 未压缩 65 字节

  let address: string
  switch (chain) {
    case 'btc':
      address = btcAddressFromPub(pubKey)
      break
    case 'eth':
    case 'usdt-erc20':
      address = ethAddressFromPub(pubKey)
      break
    case 'usdt-trc20':
      // TRON 地址 = 0x41 + Keccak256(pub)[-20:] 的 Base58Check
      const tronHash = keccak_256(pubKey.subarray(1)).subarray(12)
      address = base58CheckEncode(concatBytes(new Uint8Array([0x41]), tronHash))
      break
    default:
      throw new Error(`不支持的链：${chain}`)
  }

  return {
    chain,
    privKey,
    pubKey,
    address,
    addressHex: chain === 'btc' || chain === 'usdt-trc20' ? address : address.toLowerCase(),
  }
}

/** 一次性派生多条链的钱包 */
export function deriveWallets(seed: Uint8Array, chains: ChainId[] = ['btc', 'eth']): Record<ChainId, WalletKey> {
  const out = {} as Record<ChainId, WalletKey>
  for (const c of chains) out[c] = deriveWallet(seed, c)
  return out
}

// ---------- 交易意图 ----------

/** 生成交易意图 ID（确定性，基于内容哈希） */
export function txIntentId(intent: Omit<TransactionIntent, 'id' | 'status'>): string {
  const canonical = JSON.stringify([
    intent.chain, intent.fromDid, intent.fromAddress,
    intent.toAddress, intent.amount, intent.ts,
  ])
  return toHex(sha256(utf8(canonical)).subarray(0, 16))
}

/** 创建交易意图 */
export function createTransactionIntent(params: {
  chain: ChainId
  fromDid: string
  fromAddress: string
  toAddress: string
  amount: string
  memo?: string
  /** 时间戳（默认当前毫秒；传入固定值可得到确定性 ID） */
  ts?: number
}): TransactionIntent {
  const intent: TransactionIntent = {
    ...params,
    id: '',
    symbol: CHAIN_CONFIG[params.chain].symbol,
    ts: params.ts ?? Date.now(),
    status: 'draft',
  }
  intent.id = txIntentId(intent)
  return intent
}

/** 交易意图的规范序列化（签名/加密必须逐字节一致） */
export function canonicalIntent(intent: TransactionIntent): Uint8Array {
  return utf8(JSON.stringify([
    intent.id, intent.chain, intent.fromDid, intent.fromAddress,
    intent.toAddress, intent.amount, intent.symbol, intent.memo ?? '',
    intent.ts,
  ]))
}

// ---------- 交易签名 ----------

/**
 * 用链上私钥签名交易字节（secp256k1 ECDSA）。
 * 实际交易序列化由各链适配器完成，此处签通用摘要。
 */
export function signWithChainKey(wallet: WalletKey, txBytes: Uint8Array): string {
  const msgHash = sha256(txBytes)
  const sig = secp256k1.sign(msgHash, wallet.privKey)
  return sig.toCompactHex() // 64 字节 r||s
}

/** 验证链上签名 */
export function verifyChainSig(pubKey: Uint8Array, signature: string, txBytes: Uint8Array): boolean {
  try {
    const msgHash = sha256(txBytes)
    return secp256k1.verify(fromHex(signature), msgHash, pubKey)
  } catch {
    return false
  }
}

/**
 * 对交易意图做身份层签名（Ed25519，与信封签名同体系）。
 * 用于接收方验证"这个交易意图确实来自该 DID"。
 */
export function signIntentWithIdentity(intent: TransactionIntent, edPriv: Uint8Array): string {
  return toHex(sign(edPriv, canonicalIntent(intent)))
}

/** 验证交易意图的身份签名 */
export function verifyIntentSig(intent: TransactionIntent, edPub: Uint8Array, signature: string): boolean {
  return verify(edPub, fromHex(signature), canonicalIntent(intent))
}

// ---------- 金额工具 ----------

/** 人类可读金额 → 最小单位 */
export function toMinUnit(human: string, chain: ChainId): string {
  const { decimals } = CHAIN_CONFIG[chain]
  const [int, frac = ''] = human.split('.')
  const fracPadded = (frac + '0'.repeat(decimals)).slice(0, decimals)
  return (BigInt(int || '0') * 10n ** BigInt(decimals) + BigInt(fracPadded || '0')).toString()
}

/** 最小单位 → 人类可读金额 */
export function toHuman(minUnit: string, chain: ChainId): string {
  const { decimals } = CHAIN_CONFIG[chain]
  const n = BigInt(minUnit)
  const int = n / 10n ** BigInt(decimals)
  const frac = (n % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '')
  return frac ? `${int}.${frac}` : int.toString()
}

// ---------- 安全工具 ----------

/** 清零私钥内存（用后即焚） */
export function wipeKey(key: Uint8Array): void {
  key.fill(0)
}

/** 从序列化意图恢复 */
export function parseIntent(json: string): TransactionIntent {
  const d = JSON.parse(json)
  if (!d.id || !d.chain || !d.fromDid || !d.toAddress || !d.amount) {
    throw new Error('交易意图格式不正确')
  }
  return d as TransactionIntent
}

// ---------- 交易消息（走现有加密信封） ----------

/** 把交易意图包装为 PlainMessage（kind: 'tx'），可直接传入 sealMessage 加密发送 */
export function intentToMessage(intent: TransactionIntent, fromDid: string, toDid: string): PlainMessage {
  return {
    kind: 'tx',
    from: fromDid,
    to: toDid,
    tx: {
      id: intent.id,
      chain: intent.chain,
      fromAddress: intent.fromAddress,
      toAddress: intent.toAddress,
      amount: intent.amount,
      symbol: intent.symbol,
      memo: intent.memo,
      status: intent.status,
    },
    ts: intent.ts,
  }
}

/** 从收到的 PlainMessage 中提取交易意图（仅 kind === 'tx'） */
export function intentFromMessage(msg: PlainMessage): TransactionIntent {
  if (msg.kind !== 'tx' || !msg.tx) throw new Error('这不是交易消息')
  return {
    id: msg.tx.id,
    chain: msg.tx.chain as ChainId,
    fromDid: msg.from,
    fromAddress: msg.tx.fromAddress,
    toAddress: msg.tx.toAddress,
    amount: msg.tx.amount,
    symbol: msg.tx.symbol,
    memo: msg.tx.memo,
    ts: msg.ts,
    status: msg.tx.status as TransactionIntent['status'],
  }
}

/** 交易状态机合法迁移表 */
const TX_TRANSITIONS: Record<TransactionIntent['status'], TransactionIntent['status'][]> = {
  draft: ['sent', 'cancelled'],
  sent: ['confirmed', 'failed', 'cancelled'],
  confirmed: ['broadcast', 'failed'],
  broadcast: ['settled', 'failed'],
  settled: [],
  failed: [],
  cancelled: [],
}

/** 校验状态迁移是否合法 */
export function canTransition(from: TransactionIntent['status'], to: TransactionIntent['status']): boolean {
  return TX_TRANSITIONS[from]?.includes(to) ?? false
}

/** 更新交易状态（带状态机校验） */
export function transitionIntent(intent: TransactionIntent, to: TransactionIntent['status']): TransactionIntent {
  if (!canTransition(intent.status, to)) {
    throw new Error(`交易状态不能从 ${intent.status} 迁移到 ${to}`)
  }
  return { ...intent, status: to }
}
