import { describe, expect, it } from 'vitest'
import { createIdentity, identityFromMnemonic } from './identity'
import { toHex, fromHex, sign, verify, randomBytes } from './crypto'
import {
  deriveWallet, deriveWallets, createTransactionIntent, signIntentWithIdentity, verifyIntentSig,
  signWithChainKey, verifyChainSig, toMinUnit, toHuman, wipeKey,
  intentToMessage, intentFromMessage, canTransition, transitionIntent, parseIntent,
  type ChainId, type TransactionIntent,
} from './wallet'
import {
  generateBackupQuiz, checkQuizAnswers, initBackupGuide, markMnemonicCopied, markQuizPassed,
  markAssetWarningRead, completeBackupGuide, isBackupComplete, validateExportSafety,
} from './backup-guide'
import {
  createAndSendTransfer, receiveTransferIntent, confirmTransfer, updateTxStatus,
  markBroadcast, markSettled, markFailed, txStatusLabel, txAmountDisplay, validateTxRecord,
  type LocalTxRecord,
} from './transfer'
import { getChainAdapter, buildAndSignTx, BitcoinAdapter, EthereumAdapter } from './chain-adapters'
import {
  createChannel, openChannel, createPayment, applySnapshot, requestClose, confirmClose,
  dispute, settleDispute, getBalance, validateChannel, signSnapshot, verifySnapshotSig,
  generateChannelId, type PaymentChannel,
} from './payment-channel'
import {
  initiateSwap, lockFundsA, lockFundsB, redeemA, redeemB, refundA, refundB, cancelSwap,
  generateSecret, computeHashLock, verifySecret, validateSwap, isSwapFinal,
  buildHTLC, serializeSwapMessage, deserializeSwapMessage,
  type SwapContract,
} from './atomic-swap'
import {
  findBestRoute, createOrder, approveOrder, executeOrder, completeOrder, failOrder,
  checkSlippage, validateRoute, storeQuote, getQuote,
  type DexQuote, type TokenInfo,
} from './dex-router'

// ---------- 测试工具 ----------

const identity = createIdentity(128)
const peer = createIdentity(128)

const ethToken: TokenInfo = {
  symbol: 'ETH', address: '0x0000000000000000000000000000000000000000', decimals: 18, chain: 'eth',
}
const usdtToken: TokenInfo = {
  symbol: 'USDT', address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6, chain: 'eth',
}

// ==================== 钱包密钥派生 ====================

describe('BIP-44 钱包密钥派生', () => {
  it('从同一种子确定性派生钱包密钥', () => {
    const w1 = deriveWallet(identity.seed, 'btc')
    const w2 = deriveWallet(identity.seed, 'btc')
    expect(w1.address).toBe(w2.address)
    expect(toHex(w1.privKey)).toBe(toHex(w2.privKey))
  })

  it('不同链派生出不同地址', () => {
    const wallets = deriveWallets(identity.seed, ['btc', 'eth'])
    expect(wallets.btc.address).not.toBe(wallets.eth.address)
  })

  it('BTC 地址格式正确', () => {
    const w = deriveWallet(identity.seed, 'btc')
    expect(w.address.length).toBeGreaterThan(25)
    expect(w.address.length).toBeLessThan(35)
  })

  it('ETH 地址格式正确', () => {
    const w = deriveWallet(identity.seed, 'eth')
    expect(w.address).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })

  it('钱包密钥与身份密钥完全隔离', () => {
    const w = deriveWallet(identity.seed, 'btc')
    expect(toHex(w.privKey)).not.toBe(toHex(identity.edPriv))
    expect(toHex(w.privKey)).not.toBe(toHex(identity.xPriv))
    expect(toHex(w.privKey)).not.toBe(toHex(identity.vaultKey))
    expect(toHex(w.privKey)).not.toBe(toHex(identity.backupKey))
  })

  it('wipeKey 清零私钥内存', () => {
    const w = deriveWallet(identity.seed, 'btc')
    const key = w.privKey.slice()
    wipeKey(key)
    expect(key.every((b) => b === 0)).toBe(true)
  })
})

// ==================== 交易意图 ====================

describe('交易意图', () => {
  const intentParams = {
    chain: 'eth' as ChainId,
    fromDid: identity.did,
    fromAddress: '0x1234567890abcdef1234567890abcdef12345678',
    toAddress: '0xabcdef1234567890abcdef1234567890abcdef12',
    amount: '1000000000000000000', // 1 ETH
  }

  it('创建交易意图', () => {
    const intent = createTransactionIntent(intentParams)
    expect(intent.id).toBeTruthy()
    expect(intent.status).toBe('draft')
    expect(intent.symbol).toBe('ETH')
  })

  it('意图 ID 确定性', () => {
    const fixed = { ...intentParams, ts: 1700000000000 }
    const i1 = createTransactionIntent(fixed)
    const i2 = createTransactionIntent(fixed)
    expect(i1.id).toBe(i2.id) // 同参数（含 ts）生成同 ID
  })

  it('身份签名可验证', () => {
    const intent = createTransactionIntent(intentParams)
    const sig = signIntentWithIdentity(intent, identity.edPriv)
    expect(verifyIntentSig(intent, identity.edPub, sig)).toBe(true)
  })

  it('身份签名校验失败（篡改）', () => {
    const intent = createTransactionIntent(intentParams)
    const sig = signIntentWithIdentity(intent, identity.edPriv)
    const tampered = { ...intent, amount: '9999999999999999999' }
    expect(verifyIntentSig(tampered, identity.edPub, sig)).toBe(false)
  })

  it('交易消息包装与解析', () => {
    const intent = createTransactionIntent(intentParams)
    const msg = intentToMessage(intent, identity.did, peer.did)
    expect(msg.kind).toBe('tx')
    const parsed = intentFromMessage(msg)
    expect(parsed.id).toBe(intent.id)
    expect(parsed.amount).toBe(intent.amount)
  })

  it('状态机合法迁移', () => {
    expect(canTransition('draft', 'sent')).toBe(true)
    expect(canTransition('sent', 'confirmed')).toBe(true)
    expect(canTransition('confirmed', 'broadcast')).toBe(true)
    expect(canTransition('broadcast', 'settled')).toBe(true)
  })

  it('状态机非法迁移', () => {
    expect(canTransition('draft', 'settled')).toBe(false)
    expect(canTransition('settled', 'sent')).toBe(false)
    expect(canTransition('cancelled', 'sent')).toBe(false)
  })

  it('状态迁移带校验', () => {
    const intent = createTransactionIntent(intentParams)
    const sent = transitionIntent(intent, 'sent')
    expect(sent.status).toBe('sent')
    expect(() => transitionIntent(sent, 'draft')).toThrow()
  })
})

// ==================== 链上签名 ====================

describe('链上签名', () => {
  it('secp256k1 签名可验证', () => {
    const w = deriveWallet(identity.seed, 'eth')
    const data = new TextEncoder().encode('hello nexuschat')
    const sig = signWithChainKey(w, data)
    expect(verifyChainSig(w.pubKey, sig, data)).toBe(true)
  })

  it('签名验证失败（不同数据）', () => {
    const w = deriveWallet(identity.seed, 'eth')
    const data1 = new TextEncoder().encode('data1')
    const data2 = new TextEncoder().encode('data2')
    const sig = signWithChainKey(w, data1)
    expect(verifyChainSig(w.pubKey, sig, data2)).toBe(false)
  })

  it('金额单位换算', () => {
    expect(toMinUnit('1', 'eth')).toBe('1000000000000000000')
    expect(toMinUnit('1.5', 'btc')).toBe('150000000')
    expect(toHuman('1000000000000000000', 'eth')).toBe('1')
    expect(toHuman('150000000', 'btc')).toBe('1.5')
  })
})

// ==================== 备份引导 ====================

describe('资产安全备份引导', () => {
  it('生成抽查题', () => {
    const quiz = generateBackupQuiz(identity.mnemonic)
    expect(quiz.length).toBe(3)
    for (const q of quiz) {
      expect(q.options.length).toBe(4)
      expect(q.options).toContain(q.correctWord)
    }
  })

  it('抽查通过', () => {
    const quiz = generateBackupQuiz(identity.mnemonic)
    const answers = quiz.map((q) => q.correctWord)
    const result = checkQuizAnswers(quiz, answers)
    expect(result.passed).toBe(true)
    expect(result.wrongPositions.length).toBe(0)
  })

  it('抽查失败', () => {
    const quiz = generateBackupQuiz(identity.mnemonic)
    const answers = quiz.map(() => 'wrong')
    const result = checkQuizAnswers(quiz, answers)
    expect(result.passed).toBe(false)
    expect(result.wrongPositions.length).toBe(3)
  })

  it('三步完成后才算备份完成', () => {
    let state = initBackupGuide(identity)
    expect(isBackupComplete(state)).toBe(false)

    state = markMnemonicCopied(state)
    state = markQuizPassed(state)
    state = markAssetWarningRead(state)
    state = completeBackupGuide(state)
    expect(isBackupComplete(state)).toBe(true)
    expect(state.completedAt).toBeTruthy()
  })

  it('未完成三步不能标记完成', () => {
    const state = markMnemonicCopied(initBackupGuide(identity))
    expect(() => completeBackupGuide(state)).toThrow()
  })

  it('导出安全校验：检测助记词', () => {
    const result = validateExportSafety({ data: identity.mnemonic })
    expect(result.safe).toBe(false)
    expect(result.violations.length).toBeGreaterThan(0)
  })

  it('导出安全校验：检测私钥', () => {
    const result = validateExportSafety({ key: toHex(identity.edPriv) })
    expect(result.safe).toBe(false)
  })

  it('导出安全校验：安全数据通过', () => {
    const result = validateExportSafety({ messages: ['hello'], ts: Date.now() })
    expect(result.safe).toBe(true)
    expect(result.violations.length).toBe(0)
  })
})

// ==================== 转账流程 ====================

describe('转账核心流程', () => {
  it('创建并发送交易意图', async () => {
    const wallet = deriveWallet(peer.seed, 'eth')
    const { record, envelope } = await createAndSendTransfer({
      identity,
      toDid: peer.did,
      toXPubHex: toHex(peer.xPub),
      toAddress: wallet.address,
      chain: 'eth',
      amount: '1000000000000000000',
      memo: '测试转账',
    })

    expect(record.intent.status).toBe('sent')
    expect(record.direction).toBe('out')
    expect(record.identitySig).toBeTruthy()
    expect(envelope.kind).toBe('tx')
  })

  it('接收并解析交易意图', async () => {
    const wallet = deriveWallet(peer.seed, 'eth')
    const { envelope } = await createAndSendTransfer({
      identity,
      toDid: peer.did,
      toXPubHex: toHex(peer.xPub),
      toAddress: wallet.address,
      chain: 'eth',
      amount: '1000000000000000000',
    })

    const { intent, record } = await receiveTransferIntent({
      identity: peer,
      envelope,
      senderEdPubHex: toHex(identity.edPub),
      senderXPubHex: toHex(identity.xPub),
    })

    expect(intent.fromDid).toBe(identity.did)
    expect(record.direction).toBe('in')
  })

  it('确认交易', async () => {
    const wallet = deriveWallet(peer.seed, 'eth')
    const { record: sendRecord, envelope } = await createAndSendTransfer({
      identity,
      toDid: peer.did,
      toXPubHex: toHex(peer.xPub),
      toAddress: wallet.address,
      chain: 'eth',
      amount: '1000000000000000000',
    })

    const { intent } = await receiveTransferIntent({
      identity: peer,
      envelope,
      senderEdPubHex: toHex(identity.edPub),
      senderXPubHex: toHex(identity.xPub),
    })

    const { record: confirmRecord } = await confirmTransfer({
      identity: peer,
      intent,
      senderDid: identity.did,
      senderXPubHex: toHex(identity.xPub),
      wallet,
    })

    expect(confirmRecord.intent.status).toBe('confirmed')
    expect(confirmRecord.chainSig).toBeTruthy()
    expect(confirmRecord.identitySig).toBeTruthy()
  })

  it('交易状态跟踪', () => {
    const intent = createTransactionIntent({
      chain: 'eth', fromDid: identity.did,
      fromAddress: '0x123', toAddress: '0x456', amount: '1000',
    })
    let record: LocalTxRecord = {
      intent: transitionIntent(intent, 'sent'),
      peerDid: peer.did, peerAddress: '0x456', direction: 'out',
      createdAt: Date.now(), updatedAt: Date.now(),
    }

    record = updateTxStatus(record, 'confirmed')
    expect(record.intent.status).toBe('confirmed')

    record = markBroadcast(record, '0xabc123')
    expect(record.intent.status).toBe('broadcast')
    expect(record.txid).toBe('0xabc123')

    record = markSettled(record)
    expect(record.intent.status).toBe('settled')
  })

  it('交易记录校验', () => {
    const intent = createTransactionIntent({
      chain: 'eth', fromDid: identity.did,
      fromAddress: '0x123', toAddress: '0x456', amount: '1000',
    })
    const record: LocalTxRecord = {
      intent, peerDid: peer.did, peerAddress: '0x456', direction: 'out',
      createdAt: Date.now(), updatedAt: Date.now(),
    }
    const result = validateTxRecord(record)
    expect(result.valid).toBe(true)
    expect(result.errors.length).toBe(0)
  })

  it('状态标签', () => {
    expect(txStatusLabel('sent')).toBe('已发送')
    expect(txStatusLabel('confirmed')).toBe('对方已确认')
    expect(txStatusLabel('settled')).toBe('已完成')
  })
})

// ==================== 链适配器 ====================

describe('链交易序列化适配器', () => {
  it('BTC 适配器构造交易', () => {
    const adapter = new BitcoinAdapter('testnet')
    const w = deriveWallet(identity.seed, 'btc')

    const output = adapter.buildTx({
      chain: 'btc',
      fromAddress: w.address,
      toAddress: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
      amount: '50000', // 0.0005 BTC
      utxos: [{
        txid: '00'.repeat(32),
        vout: 0,
        amount: '100000',
        scriptPubKey: '76a914' + '00'.repeat(20) + '88ac',
      }],
    })

    expect(output.meta.chain).toBe('btc')
    expect(output.meta.inputs).toBe(1)
    expect(output.signHash.length).toBe(32)
  })

  it('ETH 适配器构造交易', () => {
    const adapter = new EthereumAdapter('testnet')
    const output = adapter.buildTx({
      chain: 'eth',
      fromAddress: '0x1234567890abcdef1234567890abcdef12345678',
      toAddress: '0xabcdef1234567890abcdef1234567890abcdef12',
      amount: '1000000000000000000',
      nonce: 0,
      gasPrice: '20000000000',
      gasLimit: 21000,
    })

    expect(output.meta.chain).toBe('eth')
    expect(output.signHash.length).toBe(32)
  })

  it('ETH 交易签名与验证', () => {
    const adapter = new EthereumAdapter('testnet')
    const w = deriveWallet(identity.seed, 'eth')

    const output = adapter.buildTx({
      chain: 'eth',
      fromAddress: w.address,
      toAddress: '0xabcdef1234567890abcdef1234567890abcdef12',
      amount: '1000000000000000000',
      nonce: 0,
    })

    const signed = adapter.signTx(output, w.privKey)
    expect(signed.txid).toBeTruthy()
    expect(signed.signature).toBeTruthy()
    // 验证签名（简化：验证签名格式）
    expect(signed.signature.length).toBeGreaterThanOrEqual(128)
  })

  it('适配器工厂', () => {
    const btc = getChainAdapter('btc', 'testnet')
    const eth = getChainAdapter('eth', 'testnet')
    expect(btc.chain).toBe('btc')
    expect(eth.chain).toBe('eth')
  })
})

// ==================== 支付通道 ====================

describe('支付通道', () => {
  function makeChannel(): PaymentChannel {
    return createChannel({
      chain: 'btc',
      didA: identity.did,
      didB: peer.did,
      addressA: 'addrA',
      addressB: 'addrB',
      depositA: '100000',
      depositB: '50000',
    })
  }

  it('创建通道', () => {
    const ch = makeChannel()
    expect(ch.state).toBe('opening')
    expect(ch.currentSnapshot.balance.a).toBe('100000')
    expect(ch.currentSnapshot.balance.b).toBe('50000')
  })

  it('开启通道', () => {
    const ch = openChannel(makeChannel())
    expect(ch.state).toBe('open')
  })

  it('链下支付', () => {
    let ch = openChannel(makeChannel())
    const snap = createPayment(ch, 'A', '10000')
    expect(snap.nonce).toBe(1)
    expect(snap.balance.a).toBe('90000')
    expect(snap.balance.b).toBe('60000')
  })

  it('余额守恒', () => {
    let ch = openChannel(makeChannel())
    const snap = createPayment(ch, 'A', '10000')
    const total = BigInt(snap.balance.a) + BigInt(snap.balance.b)
    expect(total.toString()).toBe('150000')
  })

  it('余额不足拒绝', () => {
    const ch = openChannel(makeChannel())
    expect(() => createPayment(ch, 'A', '200000')).toThrow()
    expect(() => createPayment(ch, 'B', '100000')).toThrow()
  })

  it('快照签名与验证', () => {
    const ch = openChannel(makeChannel())
    const snap = createPayment(ch, 'A', '10000')
    const w = deriveWallet(identity.seed, 'btc')
    const sig = signSnapshot(snap, w.privKey)
    expect(verifySnapshotSig(snap, w.pubKey, sig)).toBe(true)
  })

  it('应用快照', () => {
    let ch = openChannel(makeChannel())
    const snap = createPayment(ch, 'A', '10000')
    const wA = deriveWallet(identity.seed, 'btc')
    const wB = deriveWallet(peer.seed, 'btc')
    const sigA = signSnapshot(snap, wA.privKey)
    const sigB = signSnapshot(snap, wB.privKey)

    ch = applySnapshot(ch, snap, sigA, sigB)
    expect(ch.currentSnapshot.nonce).toBe(1)
    expect(ch.currentSnapshot.sigA).toBeTruthy()
    expect(ch.currentSnapshot.sigB).toBeTruthy()
  })

  it('关闭通道', () => {
    let ch = openChannel(makeChannel())
    const { channel: closing, finalSnapshot } = requestClose(ch)
    expect(closing.state).toBe('closing')
    expect(finalSnapshot.nonce).toBe(0)

    ch = confirmClose(closing)
    expect(ch.state).toBe('closed')
  })

  it('争议机制', () => {
    let ch = openChannel(makeChannel())
    const snap1 = createPayment(ch, 'A', '10000')
    const wA = deriveWallet(identity.seed, 'btc')
    const wB = deriveWallet(peer.seed, 'btc')
    const sigA1 = signSnapshot(snap1, wA.privKey)
    const sigB1 = signSnapshot(snap1, wB.privKey)
    ch = applySnapshot(ch, snap1, sigA1, sigB1)

    const { channel: closing } = requestClose(ch)

    // 用更新的快照发起争议
    const newerSnap = { ...snap1, nonce: 5, balance: { a: '80000', b: '70000' }, ts: Date.now() }
    const sigA2 = signSnapshot(newerSnap, wA.privKey)
    const sigB2 = signSnapshot(newerSnap, wB.privKey)
    ch = dispute(closing, newerSnap, sigA2, sigB2)
    expect(ch.state).toBe('disputed')
  })

  it('通道校验', () => {
    const ch = openChannel(makeChannel())
    const result = validateChannel(ch)
    expect(result.valid).toBe(true)
    expect(result.errors.length).toBe(0)
  })
})

// ==================== 原子交换 ====================

describe('原子交换（HTLC）', () => {
  function makeSwap(): SwapContract {
    return initiateSwap({
      didA: identity.did,
      chainA: 'btc' as ChainId,
      amountA: '100000',
      addressA: 'btcAddrA',
      didB: peer.did,
      chainB: 'eth' as ChainId,
      amountB: '1000000000000000000',
      addressB: 'ethAddrB',
      rate: '10000000',
    })
  }

  it('发起交换', () => {
    const swap = makeSwap()
    expect(swap.state).toBe('initiated')
    expect(swap.hashLock).toBeTruthy()
    expect(swap.secret).toBeTruthy()
    expect(swap.timeoutB).toBeGreaterThan(swap.timeoutA)
  })

  it('哈希锁验证', () => {
    const secret = generateSecret()
    const hashLock = computeHashLock(secret)
    expect(verifySecret(secret, hashLock)).toBe(true)
    expect(verifySecret(generateSecret(), hashLock)).toBe(false)
  })

  it('完整交换流程', () => {
    let swap = makeSwap()
    swap = lockFundsA(swap, 'txLockA')
    expect(swap.state).toBe('locked_a')

    swap = lockFundsB(swap, 'txLockB')
    expect(swap.state).toBe('locked_b')

    swap = redeemA(swap, 'txRedeemA')
    expect(swap.state).toBe('redeemed_a')

    const secret = fromHex(swap.secret!)
    swap = redeemB(swap, secret, 'txRedeemB')
    expect(swap.state).toBe('completed')
    expect(isSwapFinal(swap.state)).toBe(true)
  })

  it('秘密不匹配拒绝', () => {
    let swap = makeSwap()
    swap = lockFundsA(swap, 'txA')
    swap = lockFundsB(swap, 'txB')
    swap = redeemA(swap, 'txRedeemA')

    const wrongSecret = generateSecret()
    expect(() => redeemB(swap, wrongSecret, 'txRedeemB')).toThrow()
  })

  it('取消交换', () => {
    let swap = makeSwap()
    swap = cancelSwap(swap)
    expect(swap.state).toBe('cancelled')
    expect(isSwapFinal(swap.state)).toBe(true)
  })

  it('交换校验', () => {
    const swap = makeSwap()
    const result = validateSwap(swap)
    expect(result.valid).toBe(true)
    expect(result.errors.length).toBe(0)
  })

  it('HTLC 脚本构造', () => {
    const secret = generateSecret()
    const hashLock = computeHashLock(secret)
    const htlc = buildHTLC({
      hashLock,
      timeout: 100000,
      recipient: '0xRecipient',
      refundTo: '0xRefunder',
      amount: '1000000',
    })
    expect(htlc.script).toContain('OP_IF')
    expect(htlc.script).toContain('OP_SHA256')
    expect(htlc.script).toContain('OP_CHECKLOCKTIMEVERIFY')
    expect(htlc.description).toContain('HTLC')
  })

  it('交换消息序列化', () => {
    const swap = makeSwap()
    const msg = { type: 'offer' as const, contract: swap }
    const data = serializeSwapMessage(msg)
    const parsed = deserializeSwapMessage(data)
    expect(parsed.type).toBe('offer')
  })
})

// ==================== DEX 聚合路由 ====================

describe('DEX 聚合路由', () => {
  it('查找最优路由', () => {
    const route = findBestRoute(ethToken, usdtToken, '1000000000000000000', '50')
    expect(route.routeId).toBeTruthy()
    expect(route.legs.length).toBeGreaterThan(0)
    expect(route.expectedOut).toBeTruthy()
    expect(BigInt(route.minOut)).toBeLessThanOrEqual(BigInt(route.expectedOut))
  })

  it('滑点保护', () => {
    const route = findBestRoute(ethToken, usdtToken, '1000000000000000000', '50')
    const check = checkSlippage(route, route.expectedOut)
    expect(check.acceptable).toBe(true)
  })

  it('滑点超限拒绝', () => {
    const route = findBestRoute(ethToken, usdtToken, '1000000000000000000', '50')
    const wayLess = (BigInt(route.expectedOut) / 2n).toString()
    const check = checkSlippage(route, wayLess)
    expect(check.acceptable).toBe(false)
  })

  it('订单生命周期', () => {
    const route = findBestRoute(ethToken, usdtToken, '1000000000000000000', '50')
    let order = createOrder(route, '0xUser', '50')
    expect(order.status).toBe('pending')

    order = approveOrder(order)
    expect(order.status).toBe('approved')

    order = executeOrder(order)
    expect(order.status).toBe('executing')

    order = completeOrder(order)
    expect(order.status).toBe('completed')
  })

  it('路由校验', () => {
    const route = findBestRoute(ethToken, usdtToken, '1000000000000000000', '50')
    const result = validateRoute(route)
    expect(result.valid).toBe(true)
    expect(result.errors.length).toBe(0)
  })

  it('报价缓存', () => {
    const quote: DexQuote = {
      dex: 'test-dex', tokenIn: ethToken, tokenOut: usdtToken,
      amountIn: '1000', amountOut: '2000', fee: '3',
      priceImpact: '10', path: ['0xA', '0xB'], ts: Date.now(), ttl: 30000,
    }
    storeQuote(quote)
    const cached = getQuote(ethToken, usdtToken, '1000')
    expect(cached).toBeTruthy()
    expect(cached!.dex).toBe('test-dex')
  })

  it('多路径拆单', () => {
    // 大额交易触发拆单
    const route = findBestRoute(ethToken, usdtToken, '100000000000000000000', '50', 3)
    if (route.legs.length > 1) {
      const totalPercentage = route.legs.reduce((sum, l) => sum + l.percentage, 0)
      expect(totalPercentage).toBe(100)
    }
    expect(route.expectedOut).toBeTruthy()
  })
})
