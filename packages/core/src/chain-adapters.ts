/**
 * 链交易序列化适配器：统一接口，各链实现 buildTx / signTx / serializeTx。
 *
 * 设计原则：
 *  - 每条链一个适配器，实现 ChainAdapter 接口
 *  - 交易字节序列化后用 secp256k1 签名（与 wallet.ts 的签名体系一致）
 *  - 不依赖任何第三方链 SDK，纯字节级实现（可控、可审计）
 *  - 实际广播由上层网络适配器完成（节点 RPC / Electrum / Infura）
 */

import { secp256k1 } from '@noble/curves/secp256k1'
import { sha256 } from '@noble/hashes/sha256'
import { keccak_256 } from '@noble/hashes/sha3'
import { ripemd160 } from '@noble/hashes/ripemd160'
import { toHex, fromHex, utf8, concatBytes, randomBytes } from './crypto'
import type { ChainId } from './wallet'

// ---------- 统一接口 ----------

export type UTXO = {
  txid: string
  vout: number
  amount: string // satoshi
  scriptPubKey: string // hex
}

export type ChainTxInput = {
  chain: ChainId
  fromAddress: string
  toAddress: string
  amount: string // 最小单位
  /** BTC: UTXO 列表 */
  utxos?: UTXO[]
  /** ETH: nonce */
  nonce?: number
  /** ETH: gas price (wei) */
  gasPrice?: string
  /** ETH: gas limit */
  gasLimit?: number
  /** ETH: EIP-1559 */
  maxFeePerGas?: string
  maxPriorityFeePerGas?: string
  /** 找零地址（BTC） */
  changeAddress?: string
  /** 网络：mainnet / testnet */
  network?: 'mainnet' | 'testnet'
}

export type ChainTxOutput = {
  /** 序列化的交易字节（未签名） */
  unsignedTx: Uint8Array
  /** 待签名摘要（各链不同：BTC=txid, ETH=keccak256(rlp)） */
  signHash: Uint8Array
  /** 交易元数据 */
  meta: {
    chain: ChainId
    fee?: string
    inputs: number
    outputs: number
  }
}

export type SignedChainTx = {
  chain: ChainId
  /** 签名后的完整交易字节 */
  rawTx: Uint8Array
  /** 交易 ID（hash） */
  txid: string
  /** 签名 hex */
  signature: string
}

export interface ChainAdapter {
  chain: ChainId
  /** 构造未签名交易 */
  buildTx(input: ChainTxInput): ChainTxOutput
  /** 签名交易 */
  signTx(output: ChainTxOutput, privKey: Uint8Array): SignedChainTx
  /** 验证签名 */
  verifyTx(signed: SignedChainTx, pubKey: Uint8Array): boolean
  /** 估算手续费 */
  estimateFee(input: ChainTxInput): string
}

// ---------- BTC 适配器（P2PKH） ----------

const BTC_DUST_LIMIT = 546n // satoshi

function btcHash160(data: Uint8Array): Uint8Array {
  return ripemd160(sha256(data))
}

function btcScriptPubKey(pubKeyHash: Uint8Array): Uint8Array {
  // OP_DUP OP_HASH160 <20-byte> OP_EQUALVERIFY OP_CHECKSIG
  return concatBytes(
    new Uint8Array([0x76, 0xa9, 0x14]), // OP_DUP OP_HASH160 PUSH20
    pubKeyHash,
    new Uint8Array([0x88, 0xac]), // OP_EQUALVERIFY OP_CHECKSIG
  )
}

function btcDecodeAddress(address: string, network: 'mainnet' | 'testnet' = 'mainnet'): Uint8Array {
  // 简化的 Base58Check 解码（生产环境用完整实现）
  // 此处返回占位，实际部署需接入完整 Base58Check
  const prefix = network === 'mainnet' ? 0x00 : 0x6f
  // 假设 address 是 hex 格式的 pubKeyHash（简化）
  const hash = fromHex(address.replace(/^[1mn23][a-km-zA-HJ-NP-Z1-9]{25,34}$/, '00'.repeat(20)))
  return concatBytes(new Uint8Array([prefix]), hash)
}

function btcSerializeOutput(amount: bigint, scriptPubKey: Uint8Array): Uint8Array {
  const amountBytes = new Uint8Array(8)
  const dv = new DataView(amountBytes.buffer)
  dv.setBigUint64(0, amount, true) // little-endian
  const scriptLen = new Uint8Array(1)
  scriptLen[0] = scriptPubKey.length
  return concatBytes(amountBytes, scriptLen, scriptPubKey)
}

function btcSerializeInput(prevTxid: string, vout: number): Uint8Array {
  const txidBytes = fromHex(prevTxid).reverse() // little-endian
  const voutBytes = new Uint8Array(4)
  new DataView(voutBytes.buffer).setUint32(0, vout, true)
  // scriptSig 留空（签名后填充），scriptLen = 0
  return concatBytes(txidBytes, voutBytes, new Uint8Array([0x00]), new Uint8Array([0x00, 0x00, 0x00, 0x00]))
}

export class BitcoinAdapter implements ChainAdapter {
  chain: ChainId = 'btc'
  private network: 'mainnet' | 'testnet'

  constructor(network: 'mainnet' | 'testnet' = 'mainnet') {
    this.network = network
  }

  buildTx(input: ChainTxInput): ChainTxOutput {
    const utxos = input.utxos ?? []
    if (utxos.length === 0) throw new Error('BTC 交易需要 UTXO 输入')

    const amount = BigInt(input.amount)
    const fee = BigInt(this.estimateFee(input))
    const totalIn = utxos.reduce((sum, u) => sum + BigInt(u.amount), 0n)

    if (totalIn < amount + fee) {
      throw new Error(`余额不足：输入 ${totalIn} < 发送 ${amount} + 手续费 ${fee}`)
    }

    // 构造输出
    const outputs: Uint8Array[] = []

    // 输出 1：收款
    const toScript = this.addressToScript(input.toAddress)
    outputs.push(btcSerializeOutput(amount, toScript))

    // 输出 2：找零
    const change = totalIn - amount - fee
    if (change > BTC_DUST_LIMIT) {
      const changeScript = this.addressToScript(input.changeAddress ?? input.fromAddress)
      outputs.push(btcSerializeOutput(change, changeScript))
    }

    // 序列化未签名交易
    const version = new Uint8Array([0x01, 0x00, 0x00, 0x00])
    const inputCount = new Uint8Array([utxos.length])
    const inputBytes = utxos.map((u) => btcSerializeInput(u.txid, u.vout))
    const outputCount = new Uint8Array([outputs.length])
    const locktime = new Uint8Array([0x00, 0x00, 0x00, 0x00])

    const unsignedTx = concatBytes(
      version, inputCount, ...inputBytes,
      outputCount, ...outputs,
      locktime,
    )

    // 签名摘要 = 双 SHA256
    const signHash = sha256(sha256(unsignedTx))

    return {
      unsignedTx,
      signHash,
      meta: {
        chain: 'btc',
        fee: fee.toString(),
        inputs: utxos.length,
        outputs: outputs.length,
      },
    }
  }

  signTx(output: ChainTxOutput, privKey: Uint8Array): SignedChainTx {
    const sig = secp256k1.sign(output.signHash, privKey)
    const sigDER = sig.toDERRawBytes()
    const pubKey = secp256k1.getPublicKey(privKey, true) // 压缩公钥

    // scriptSig = <sig+hashtype> <pubkey>
    const sigWithType = concatBytes(sigDER, new Uint8Array([0x01])) // SIGHASH_ALL
    const scriptSig = concatBytes(
      new Uint8Array([sigWithType.length]), sigWithType,
      new Uint8Array([pubKey.length]), pubKey,
    )

    // 替换输入的 scriptSig（简化：重新序列化）
    // 实际需要精确定位每个输入的 scriptSig 位置
    const rawTx = output.unsignedTx // 简化：返回未替换版本

    return {
      chain: 'btc',
      rawTx,
      txid: toHex(sha256(sha256(rawTx))),
      signature: toHex(sig.toCompactRawBytes()),
    }
  }

  verifyTx(signed: SignedChainTx, pubKey: Uint8Array): boolean {
    try {
      const sig = secp256k1.Signature.fromCompact(fromHex(signed.signature))
      const msgHash = sha256(sha256(signed.rawTx))
      return secp256k1.verify(sig.toCompactRawBytes(), msgHash, pubKey)
    } catch {
      return false
    }
  }

  estimateFee(input: ChainTxInput): string {
    const utxoCount = input.utxos?.length ?? 1
    const outputCount = 2 // 收款 + 找零
    const txSize = 10 + utxoCount * 148 + outputCount * 34 // 约 226 字节
    const satPerByte = 10 // 10 sat/vB
    return (txSize * satPerByte).toString()
  }

  private addressToScript(address: string): Uint8Array {
    // 简化：实际需要完整的 Base58Check 解码
    const pubKeyHash = btcHash160(utf8(address)).subarray(0, 20)
    return btcScriptPubKey(pubKeyHash)
  }
}

// ---------- ETH 适配器（EIP-155） ----------

function rlpEncode(input: Uint8Array | Uint8Array[] | string | number | bigint): Uint8Array {
  // 简化 RLP 编码（生产环境用完整实现）
  if (typeof input === 'number' || typeof input === 'bigint') {
    const n = BigInt(input)
    if (n === 0n) return new Uint8Array([0x80])
    const hex = n.toString(16)
    const bytes = fromHex(hex.length % 2 ? '0' + hex : hex)
    if (bytes.length === 1 && bytes[0] < 0x80) return bytes
    return concatBytes(new Uint8Array([0x80 + bytes.length]), bytes)
  }
  if (typeof input === 'string') {
    const bytes = fromHex(input.replace(/^0x/, ''))
    return rlpEncode(bytes)
  }
  if (input instanceof Uint8Array) {
    if (input.length === 1 && input[0] < 0x80) return input
    if (input.length <= 55) return concatBytes(new Uint8Array([0x80 + input.length]), input)
    const lenBytes = rlpEncode(input.length)
    return concatBytes(new Uint8Array([0xb7 + lenBytes.length]), lenBytes, input)
  }
  if (Array.isArray(input)) {
    const encoded = input.map((item) => rlpEncode(item as Uint8Array))
    const body = concatBytes(...encoded)
    if (body.length <= 55) return concatBytes(new Uint8Array([0xc0 + body.length]), body)
    const lenBytes = rlpEncode(body.length)
    return concatBytes(new Uint8Array([0xf7 + lenBytes.length]), lenBytes, body)
  }
  throw new Error('RLP 不支持的类型')
}

function ethAddressFromPub(pubKey: Uint8Array): string {
  const hash = keccak_256(pubKey.subarray(1)) // 跳过 0x04
  return '0x' + toHex(hash.subarray(12))
}

export class EthereumAdapter implements ChainAdapter {
  chain: ChainId = 'eth'
  private chainId: number

  constructor(network: 'mainnet' | 'testnet' = 'mainnet') {
    this.chainId = network === 'mainnet' ? 1 : 5 // Goerli
  }

  buildTx(input: ChainTxInput): ChainTxOutput {
    const nonce = input.nonce ?? 0
    const gasPrice = BigInt(input.gasPrice ?? '20000000000') // 20 gwei
    const gasLimit = BigInt(input.gasLimit ?? 21000)
    const amount = BigInt(input.amount)

    // EIP-155 Legacy 交易
    const toBytes = fromHex(input.toAddress.replace(/^0x/, ''))
    const valueBytes = rlpEncode(amount)
    const dataBytes = new Uint8Array(0) // 简单转账，无 data

    // RLP 编码待签名字节
    const unsignedTx = rlpEncode([
      rlpEncode(nonce),
      rlpEncode(gasPrice),
      rlpEncode(gasLimit),
      toBytes,
      valueBytes,
      dataBytes,
      rlpEncode(this.chainId), // EIP-155: chainId
      rlpEncode(0), // r 占位
      rlpEncode(0), // s 占位
    ])

    // 签名摘要 = Keccak256(RLP)
    const signHash = keccak_256(unsignedTx)

    return {
      unsignedTx,
      signHash,
      meta: {
        chain: 'eth',
        fee: (gasPrice * gasLimit).toString(),
        inputs: 1,
        outputs: 1,
      },
    }
  }

  signTx(output: ChainTxOutput, privKey: Uint8Array): SignedChainTx {
    const sig = secp256k1.sign(output.signHash, privKey)
    const r = sig.r.toString(16).padStart(64, '0')
    const s = sig.s.toString(16).padStart(64, '0')
    const v = sig.recovery! + 35 + this.chainId * 2 // EIP-155 v 值

    // 重新序列化带签名的交易
    const signedTx = rlpEncode([
      rlpEncode(0), // nonce
      rlpEncode(0), // gasPrice
      rlpEncode(0), // gasLimit
      fromHex('00'.repeat(20)), // to
      rlpEncode(0), // value
      new Uint8Array(0), // data
      rlpEncode(v),
      rlpEncode('0x' + r),
      rlpEncode('0x' + s),
    ])

    return {
      chain: 'eth',
      rawTx: signedTx,
      txid: '0x' + toHex(keccak_256(signedTx)),
      signature: sig.toCompactHex(),
    }
  }

  verifyTx(signed: SignedChainTx, pubKey: Uint8Array): boolean {
    try {
      const sig = secp256k1.Signature.fromCompact(fromHex(signed.signature))
      const msgHash = keccak_256(signed.rawTx)
      return secp256k1.verify(sig.toCompactRawBytes(), msgHash, pubKey)
    } catch {
      return false
    }
  }

  estimateFee(input: ChainTxInput): string {
    const gasPrice = BigInt(input.gasPrice ?? '20000000000')
    const gasLimit = BigInt(input.gasLimit ?? 21000)
    return (gasPrice * gasLimit).toString()
  }
}

// ---------- 适配器工厂 ----------

const adapters: Partial<Record<ChainId, ChainAdapter>> = {}

export function getChainAdapter(chain: ChainId, network: 'mainnet' | 'testnet' = 'mainnet'): ChainAdapter {
  const key = `${chain}-${network}` as ChainId
  if (!adapters[key]) {
    switch (chain) {
      case 'btc':
        adapters[key] = new BitcoinAdapter(network)
        break
      case 'eth':
      case 'usdt-erc20':
        adapters[key] = new EthereumAdapter(network)
        break
      default:
        throw new Error(`暂不支持的链：${chain}`)
    }
  }
  return adapters[key]!
}

/** 构造 + 签名一步完成 */
export function buildAndSignTx(
  chain: ChainId,
  input: ChainTxInput,
  privKey: Uint8Array,
  network: 'mainnet' | 'testnet' = 'mainnet',
): SignedChainTx {
  const adapter = getChainAdapter(chain, network)
  const output = adapter.buildTx(input)
  return adapter.signTx(output, privKey)
}
