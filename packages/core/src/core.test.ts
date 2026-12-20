import { describe, expect, it } from 'vitest'
import { fromUtf8, toB64, toHex } from './crypto'
import { contactDisplayName, contactFromQr, createIdentity, identityFromMnemonic, identityFromSeed, identityQrPayload, MNEMONIC_KEY, parseTransferQr, persistIdentity, loadPersistedIdentity, clearPersistedIdentity, transferQrPayload } from './identity'
import { getDeviceAddr, getDeviceId } from './device'
import { clearProfile, emptyProfile, loadProfile, qrAvatarOf, saveProfile } from './profile'
import { makeId, openMessage, sealMessage, toStored } from './messaging'
import { createBackup, importBackup } from './backup'
import { bindOutbox, dequeueOutbox, enqueueOutbox, listOutbox } from './outbox'
import { RelayTransport, type RelaySocket, type RelaySocketFactory } from './relay-transport'
import { burnMessages, deleteContact, deleteMessage, listContacts, listMessages, putContact, putMessage, resetVaultForTest } from './vault'
import type { Envelope, PlainMessage } from './types'
import {
  attachMnemonic, changeLockPassword, getLockStatus, passwordStrengthError, removeLocalLock, setBiometricEnabled, setLocalLock,
  unlockWithBiometric, unlockWithPassword,
} from './applock'
import { getSecureStore, setBiometricStore } from './platform'

const plain: PlainMessage = {
  kind: 'text',
  from: '',
  to: '',
  text: '你好，NexusChat',
  ts: 1730000000000,
}

describe('身份与加密', () => {
  it('助记词可确定性恢复同一身份', () => {
    const a = createIdentity(128)
    const b = identityFromMnemonic(a.mnemonic)
    expect(b.did).toBe(a.did)
    expect(b.backupKey).toEqual(a.backupKey)
  })

  it('接收方与发送方都能解开同一密文，第三方不能', async () => {
    const alice = createIdentity()
    const bob = createIdentity()
    const carol = createIdentity()
    const body = { ...plain, from: alice.did, to: bob.did }
    const env = await sealMessage(body, alice, bob.xPubHex)
    expect((await openMessage(env, bob, alice.xPubHex, alice.edPubHex)).text).toBe(body.text)
    expect((await openMessage(env, alice, bob.xPubHex)).text).toBe(body.text)
    await expect(openMessage(env, carol, alice.xPubHex)).rejects.toThrow('不属于当前身份')
    await expect(openMessage({ ...env, sig: env.sig.slice(0, -4) + 'AAAA' }, bob, alice.xPubHex, alice.edPubHex)).rejects.toThrow('签名校验失败')
  })

  it('语音消息随信封端到端传输', async () => {
    const alice = createIdentity()
    const bob = createIdentity()
    const body: PlainMessage = {
      kind: 'voice',
      from: alice.did,
      to: bob.did,
      voice: { dataB64: toB64(new Uint8Array([1, 2, 3, 4])), mime: 'audio/webm', durationMs: 3200 },
      ts: Date.now(),
    }
    const env = await sealMessage(body, alice, bob.xPubHex)
    const got = await openMessage(env, bob, alice.xPubHex, alice.edPubHex)
    expect(got.kind).toBe('voice')
    expect(got.voice?.durationMs).toBe(3200)
    expect(got.voice?.dataB64).toBe(body.voice?.dataB64)
  })

  it('附件消息随信封端到端传输（内联 dataB64）', async () => {
    const alice = createIdentity()
    const bob = createIdentity()
    const body: PlainMessage = {
      kind: 'media',
      from: alice.did,
      to: bob.did,
      media: {
        name: '照片.jpg',
        size: 4,
        mime: 'image/jpeg',
        dataB64: toB64(new Uint8Array([9, 8, 7, 6])),
      },
      text: '一张照片',
      ts: Date.now(),
    }
    const env = await sealMessage(body, alice, bob.xPubHex)
    const got = await openMessage(env, bob, alice.xPubHex, alice.edPubHex)
    expect(got.kind).toBe('media')
    expect(got.media?.dataB64).toBe(body.media?.dataB64)
    expect(got.media?.mime).toBe('image/jpeg')
    expect(got.text).toBe('一张照片')
  })
})

describe('备份身份隔离与纯净度', () => {
  const makeMessage = (env: Envelope) => toStored(env, 'out')

  it('导出文件不含助记词/私钥/种子，且拒绝其他身份导入', async () => {
    const alice = createIdentity()
    const bob = createIdentity()
    const env = await sealMessage({ ...plain, from: alice.did, to: bob.did }, alice, bob.xPubHex)
    const message = makeMessage(env)
    const { bytes } = await createBackup([message], alice)
    const text = fromUtf8(bytes)
    expect(text).not.toContain(alice.mnemonic)
    expect(text).not.toContain(toHex(alice.seed))
    expect(text).not.toContain(toHex(alice.xPriv))
    expect(text).not.toContain(toHex(alice.backupKey))

    expect((await importBackup(bytes, alice)).ok).toBe(true)
    const foreign = await importBackup(bytes, bob)
    expect(foreign.ok).toBe(false)
    if (!foreign.ok) expect(foreign.code).toBe('FOREIGN_IDENTITY')
  })

  it('签名被篡改时拒绝导入', async () => {
    const alice = createIdentity()
    const { bytes } = await createBackup([], alice)
    const file = JSON.parse(fromUtf8(bytes))
    file.signature = file.signature.slice(0, -4) + 'AAAA'
    const result = await importBackup(new TextEncoder().encode(JSON.stringify(file)), alice)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('BAD_SIGNATURE')
  })
})

describe('退出即焚', () => {
  it('清空消息但保留联系人', async () => {
    await resetVaultForTest()
    const alice = createIdentity()
    const bob = createIdentity()
    const env = await sealMessage({ ...plain, from: bob.did, to: alice.did }, bob, alice.xPubHex)
    await putMessage(toStored(env, 'in'), alice.vaultKey)
    await putContact({ did: bob.did, alias: 'Bob', edPub: toHex(bob.edPub), xPub: bob.xPubHex, createdAt: 1 }, alice.vaultKey)
    expect(await listMessages(alice.vaultKey)).toHaveLength(1)
    await burnMessages()
    expect(await listMessages(alice.vaultKey)).toHaveLength(0)
    expect(await listContacts(alice.vaultKey)).toHaveLength(1)
  })
})

describe('自愈清理', () => {
  it('deleteContact 按 did 删除联系人，deleteMessage 删除指定消息', async () => {
    await resetVaultForTest()
    const alice = createIdentity()
    const bob = createIdentity()
    const selfContact = { did: alice.did, alias: '我自己', edPub: toHex(alice.edPub), xPub: alice.xPubHex, createdAt: 1 }
    await putContact(selfContact, alice.vaultKey)
    await putContact({ did: bob.did, alias: 'Bob', edPub: toHex(bob.edPub), xPub: bob.xPubHex, createdAt: 2 }, alice.vaultKey)
    // 自发自收的脏消息（chatDid=自己）应可单独删除
    const selfEnv = await sealMessage({ ...plain, from: alice.did, to: alice.did }, alice, alice.xPubHex)
    await putMessage(toStored(selfEnv, 'out'), alice.vaultKey)
    await deleteContact(alice.did)
    await deleteMessage(selfEnv.id ?? '')
    const cs = await listContacts(alice.vaultKey)
    expect(cs.map((c) => c.did)).toEqual([bob.did])
    expect(await listMessages(alice.vaultKey)).toHaveLength(0)
    // 幂等：不存在的 did/id 再删不抛错
    await deleteContact(alice.did)
    await deleteMessage('no-such-id')
  })
})

/** 内存版无状态 relay：按主题转发，可模拟对端离线（未订阅即丢弃） */
function makeMockRelayFactory(): RelaySocketFactory {
  const sockets: (RelaySocket & { subscriptions: Set<string> })[] = []
  return () => {
    const socket = {
      readyState: 0,
      subscriptions: new Set<string>(),
      onopen: null as ((event?: unknown) => void) | null,
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as ((event?: unknown) => void) | null,
      send(data: string) {
        const frame = JSON.parse(data) as { type: string; topic: string; payload?: unknown }
        if (frame.type === 'subscribe') socket.subscriptions.add(frame.topic)
        if (frame.type === 'publish') {
          const message = JSON.stringify({ topic: frame.topic, payload: frame.payload })
          for (const peer of sockets) {
            if (peer.subscriptions.has(frame.topic)) peer.onmessage?.({ data: message })
          }
        }
      },
      close() { socket.readyState = 3 },
    }
    sockets.push(socket)
    setTimeout(() => { socket.readyState = 1; socket.onopen?.() }, 0)
    return socket
  }
}

describe('Relay 网络传输', () => {
  it('两个客户端通过无状态 relay 交换密文信封', async () => {
    const factory = makeMockRelayFactory()
    const alice = createIdentity()
    const bob = createIdentity()
    const a = new RelayTransport(alice.did, 'A', ['ws://mock'], factory)
    const b = new RelayTransport(bob.did, 'B', ['ws://mock'], factory)
    a.start()
    b.start()
    await new Promise((r) => setTimeout(r, 10))
    const received: Envelope[] = []
    b.onEnvelope((env) => received.push(env))
    const env = await sealMessage({ ...plain, from: alice.did, to: bob.did }, alice, bob.xPubHex)
    a.sendEnvelope(env)
    expect(received).toHaveLength(1)
    expect(await openMessage(received[0], bob, alice.xPubHex, alice.edPubHex)).toMatchObject({ text: plain.text })
    a.stop()
    b.stop()
  })
})

describe('离线消息队列与 ACK 补发', () => {
  it('信封带唯一 id 且被签名覆盖，篡改 id 拒收', async () => {
    const alice = createIdentity()
    const bob = createIdentity()
    const env = await sealMessage({ ...plain, from: alice.did, to: bob.did }, alice, bob.xPubHex)
    expect(env.id).toBeTruthy()
    expect((await openMessage(env, bob, alice.xPubHex, alice.edPubHex)).text).toBe(plain.text)
    await expect(openMessage({ ...env, id: makeId() }, bob, alice.xPubHex, alice.edPubHex)).rejects.toThrow('签名校验失败')
  })

  it('未确认信封入队，ACK 出队，退出即焚清队列', async () => {
    await resetVaultForTest()
    const alice = createIdentity()
    const bob = createIdentity()
    const env = await sealMessage({ ...plain, from: alice.did, to: bob.did }, alice, bob.xPubHex)
    await enqueueOutbox(env, alice.vaultKey)
    expect(await listOutbox(alice.vaultKey)).toHaveLength(1)
    await dequeueOutbox(env.id!)
    expect(await listOutbox(alice.vaultKey)).toHaveLength(0)
    await enqueueOutbox(env, alice.vaultKey)
    await burnMessages()
    expect(await listOutbox(alice.vaultKey)).toHaveLength(0)
  })

  it('对端离线先排队，上线补发，ACK 后出队', async () => {
    await resetVaultForTest()
    const factory = makeMockRelayFactory()
    const alice = createIdentity()
    const bob = createIdentity()
    const a = new RelayTransport(alice.did, 'A', ['ws://mock'], factory)
    const binding = bindOutbox(a, alice.vaultKey)
    a.start()
    await new Promise((r) => setTimeout(r, 10))
    const env = await sealMessage({ ...plain, from: alice.did, to: bob.did }, alice, bob.xPubHex)
    await enqueueOutbox(env, alice.vaultKey)
    a.sendEnvelope(env) // B 不在线：仅排队，无法投递
    await new Promise((r) => setTimeout(r, 10))
    expect(await listOutbox(alice.vaultKey)).toHaveLength(1)

    const received: Envelope[] = []
    const b = new RelayTransport(bob.did, 'B', ['ws://mock'], factory)
    b.onEnvelope((e) => received.push(e))
    b.start()
    await new Promise((r) => setTimeout(r, 10))
    await binding.flush(bob.did) // 上线补发
    await new Promise((r) => setTimeout(r, 10))
    expect(received.map((e) => e.id)).toEqual([env.id])
    expect((await openMessage(received[0], bob, alice.xPubHex, alice.edPubHex)).text).toBe(plain.text)
    expect(await listOutbox(alice.vaultKey)).toHaveLength(0) // 接收端自动 ACK，已出队
    a.stop()
    b.stop()
  })

  it('重复投递按信封 id 幂等落库，不产生副本', async () => {
    await resetVaultForTest()
    const alice = createIdentity()
    const bob = createIdentity()
    const env = await sealMessage({ ...plain, from: alice.did, to: bob.did }, alice, bob.xPubHex)
    await putMessage(toStored(env, 'in'), bob.vaultKey)
    await putMessage(toStored(env, 'in'), bob.vaultKey)
    expect(await listMessages(bob.vaultKey)).toHaveLength(1)
  })
})

describe('本地密码锁', () => {
  it('设置本地密码后可用密码解锁，错误密码被拒', async () => {
    await clearPersistedIdentity()
    const identity = createIdentity()
    await persistIdentity(identity)
    await setLocalLock('wallet-pass', false)
    expect(await getLockStatus()).toMatchObject({ locked: true, biometric: false })
    expect(await loadPersistedIdentity()).toBeNull()
    expect((await unlockWithPassword('wallet-pass'))?.did).toBe(identity.did)
    expect(await unlockWithPassword('wrong-pass')).toBeNull()
    await clearPersistedIdentity()
  }, 30000)

  it('支持生物识别解锁，关闭后清除凭据', async () => {
    const biometricMem = new Map<string, string>()
    setBiometricStore({
      save: async (key, value) => { biometricMem.set(key, value) },
      load: async (key) => biometricMem.get(key) ?? null,
      clear: async (key) => { biometricMem.delete(key) },
    })
    await clearPersistedIdentity()
    const identity = createIdentity()
    await persistIdentity(identity)
    await setLocalLock('bio-pass', true)
    expect(await getLockStatus()).toMatchObject({ locked: true, biometric: true })
    expect((await unlockWithBiometric())?.did).toBe(identity.did)
    await setBiometricEnabled('bio-pass', false)
    expect(await getLockStatus()).toMatchObject({ locked: true, biometric: false })
    expect(await unlockWithBiometric()).toBeNull()
    await clearPersistedIdentity()
    setBiometricStore(null)
  }, 30000)

  it('修改密码与移除密码行为正确', async () => {
    await clearPersistedIdentity()
    const identity = createIdentity()
    await persistIdentity(identity)
    await setLocalLock('old-pass-1', false)
    await changeLockPassword('old-pass-1', 'new-pass-1')
    expect(await unlockWithPassword('old-pass-1')).toBeNull()
    expect((await unlockWithPassword('new-pass-1'))?.did).toBe(identity.did)
    await removeLocalLock('new-pass-1')
    expect(await getLockStatus()).toMatchObject({ locked: false })
    expect((await loadPersistedIdentity())?.did).toBe(identity.did)
    await clearPersistedIdentity()
  }, 30000)

  it('弱密码被拒：过短、单一字符类、常见弱密码、连续序列', async () => {
    expect(passwordStrengthError('Ab1')).toBe('本地密码至少 8 位')
    expect(passwordStrengthError('12345678')).toBe('需包含字母、数字、符号中的至少两类')
    expect(passwordStrengthError('aaaaaaaa')).toBe('需包含字母、数字、符号中的至少两类')
    expect(passwordStrengthError('password')).toBe('需包含字母、数字、符号中的至少两类')
    expect(passwordStrengthError('passw0rd')).toBe('这个密码太常见，容易被猜到，请换一个')
    expect(passwordStrengthError('89:;<=>?')).toBe('不能是连续或键盘顺序的字符')
    expect(passwordStrengthError('Tr0ub4dor&3x')).toBeNull()
    await clearPersistedIdentity()
    const identity = createIdentity()
    await persistIdentity(identity)
    await expect(setLocalLock('passw0rd', false)).rejects.toThrow('这个密码太常见，容易被猜到，请换一个')
    await expect(changeLockPassword('whatever-1', '12345678')).rejects.toThrow()
    expect(await getLockStatus()).toMatchObject({ locked: false })
    await clearPersistedIdentity()
  }, 30000)
})

describe('助记词留存', () => {
  it('创建/导入的身份重启后仍可读回助记词', async () => {
    await clearPersistedIdentity()
    const identity = createIdentity()
    await persistIdentity(identity)
    const loaded = await loadPersistedIdentity()
    expect(loaded?.did).toBe(identity.did)
    expect(loaded?.mnemonic).toBe(identity.mnemonic)
    await clearPersistedIdentity()
  })

  it('加锁/解锁不丢助记词；仅存种子的旧身份助记词为空', async () => {
    await clearPersistedIdentity()
    const identity = createIdentity()
    await persistIdentity(identity)
    await setLocalLock('mnemo-pass-1', false)
    const unlocked = await unlockWithPassword('mnemo-pass-1')
    expect(unlocked?.did).toBe(identity.did)
    expect(unlocked?.mnemonic).toBe(identity.mnemonic)
    // 旧身份：只有种子没有助记词，解封后助记词为空但不影响使用
    await clearPersistedIdentity()
    const legacy = identityFromSeed(identity.seed)
    await persistIdentity(legacy)
    expect((await loadPersistedIdentity())?.mnemonic).toBe('')
    await setLocalLock('mnemo-pass-2', false)
    expect((await unlockWithPassword('mnemo-pass-2'))?.mnemonic).toBe('')
    await clearPersistedIdentity()
  }, 30000)

  it('助记词与种子失配时自愈：清掉残留助记词，身份照常加载', async () => {
    await clearPersistedIdentity()
    const a = createIdentity()
    const b = createIdentity()
    await persistIdentity(a)
    await getSecureStore().setItem(MNEMONIC_KEY, b.mnemonic) // 人为制造失配残留
    const loaded = await loadPersistedIdentity()
    expect(loaded?.did).toBe(a.did)
    expect(loaded?.mnemonic).toBe('')
    expect(await getSecureStore().getItem(MNEMONIC_KEY)).toBeNull()
    await clearPersistedIdentity()
  })

  it('补录助记词：同源收录可读回，异源/非法拒绝', async () => {
    await clearPersistedIdentity()
    const legacy = identityFromSeed(createIdentity().seed) // 仅种子的存量身份
    await persistIdentity(legacy)
    expect((await loadPersistedIdentity())?.mnemonic).toBe('')
    await expect(attachMnemonic(createIdentity().mnemonic)).rejects.toThrow('助记词与当前身份不匹配')
    await expect(attachMnemonic('not a mnemonic')).rejects.toThrow()
    expect((await loadPersistedIdentity())?.mnemonic).toBe('')
    // 同源补录：需要能从种子找回助记词——用原身份助记词
    const full = createIdentity()
    await clearPersistedIdentity()
    await persistIdentity(identityFromSeed(full.seed))
    await attachMnemonic(full.mnemonic)
    expect((await loadPersistedIdentity())?.mnemonic).toBe(full.mnemonic)
    await clearPersistedIdentity()
  })

  it('补录助记词（已加锁）：验密码后重新封装，异源与错密码拒绝', async () => {
    await clearPersistedIdentity()
    const full = createIdentity()
    await persistIdentity(identityFromSeed(full.seed)) // 模拟存量身份：无助记词
    await setLocalLock('attach-pass-1', false)
    await expect(attachMnemonic(full.mnemonic, 'wrong-pass')).rejects.toThrow('本地密码错误')
    await expect(attachMnemonic(createIdentity().mnemonic, 'attach-pass-1')).rejects.toThrow('助记词与当前身份不匹配')
    await attachMnemonic(full.mnemonic, 'attach-pass-1')
    const unlocked = await unlockWithPassword('attach-pass-1')
    expect(unlocked?.did).toBe(full.did)
    expect(unlocked?.mnemonic).toBe(full.mnemonic)
    // 明文助记词不落地（随锁封装）
    expect(await getSecureStore().getItem(MNEMONIC_KEY)).toBeNull()
    await clearPersistedIdentity()
  }, 30000)
})

describe('个人资料（头像/昵称）', () => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

  it('资料只存本机，保存后可读回，脏值被收敛', async () => {
    await clearProfile()
    expect(await loadProfile()).toEqual(emptyProfile())
    const saved = await saveProfile({ nickname: '  阿 莫  ', avatar: tinyPng, avatarQr: tinyPng })
    expect(saved.nickname).toBe('阿 莫')
    expect((await loadProfile()).avatar).toBe(tinyPng)
    await expect(saveProfile({ nickname: 'x', avatar: 'data:text/html;base64,PGgxPg==' })).rejects.toThrow('头像格式不正确')
    await expect(saveProfile({ nickname: 'x', avatar: `data:image/png;base64,${'A'.repeat(130 * 1024)}` })).rejects.toThrow('头像过大')
    expect((await loadProfile()).nickname).toBe('阿 莫') // 上一条失败不覆盖旧值
    await clearProfile()
  })

  it('公钥二维码携带昵称/头像点对点交换，老二维码兼容', () => {
    const alice = createIdentity()
    const payload = identityQrPayload(alice, '小美', { nickname: '小美', avatar: tinyPng })
    const c = contactFromQr(payload)
    expect(c.did).toBe(alice.did)
    expect(c.nickname).toBe('小美')
    expect(c.avatar).toBe(tinyPng)
    // 超大头像不进二维码（保证可扫），昵称仍携带
    const lean = contactFromQr(identityQrPayload(alice, '小美', { nickname: '小美', avatar: `data:image/png;base64,${'A'.repeat(3000)}` }))
    expect(lean.nickname).toBe('小美')
    expect(lean.avatar).toBeUndefined()
    // 老载荷（无昵称/头像）不报错
    const legacy = contactFromQr(JSON.stringify({ app: 'nexuschat', v: 1, did: alice.did, edPub: alice.edPubHex, xPub: alice.xPubHex, alias: alice.shortDid }))
    expect(legacy.nickname).toBeUndefined()
    expect(qrAvatarOf(tinyPng, null)).toBe(tinyPng)
    expect(qrAvatarOf(null, `data:image/png;base64,${'A'.repeat(3000)}`)).toBeUndefined()
  })

  it('显示名：备注优先，其次昵称，最后短 DID', () => {
    const alice = createIdentity()
    expect(contactDisplayName({ did: alice.did, alias: '同事老王', nickname: '小美' })).toBe('同事老王')
    expect(contactDisplayName({ did: alice.did, alias: alice.shortDid, nickname: '小美' })).toBe('小美')
    expect(contactDisplayName({ did: alice.did, alias: alice.shortDid })).toBe(alice.shortDid)
    expect(contactDisplayName({ did: alice.did })).toBe(alice.shortDid)
  })
})

describe('设备迁移配对与同身份设备传输', () => {
  it('迁移配对码携带设备地址，坏码被拒，设备 id 本机稳定', async () => {
    const me = createIdentity()
    const parsed = parseTransferQr(transferQrPayload(me, '新设备-01', 'dev-1234'))
    expect(parsed).toMatchObject({ did: me.did, name: '新设备-01', addr: 'dev-1234' })
    expect(() => parseTransferQr('{"app":"other"}')).toThrow('配对码')
    expect(() => parseTransferQr('{"app":"nexuschat","kind":"xfer","did":"bad","addr":"x"}')).toThrow()
    const id1 = await getDeviceId()
    const id2 = await getDeviceId()
    expect(id1).toBe(id2)
    expect(id1).toHaveLength(16)
    // 动态码：nonce 轮换 → 码面变化，解析结果不变
    const p1 = transferQrPayload(me, '新设备-01', 'dev-1234', 'aaaa1111')
    const p2 = transferQrPayload(me, '新设备-01', 'dev-1234', 'bbbb2222')
    expect(p1).not.toBe(p2)
    expect(parseTransferQr(p1)).toEqual(parseTransferQr(p2))
    // 会话地址 = 安装标识 + 会话盐：同会话稳定、不等于裸安装标识
    const addr = await getDeviceAddr()
    expect(await getDeviceAddr()).toBe(addr)
    expect(addr.startsWith(`${id1}-`)).toBe(true)
  })

  it('同一身份两台设备按设备地址互相发现并传输（换设备迁移）', async () => {
    const factory = makeMockRelayFactory()
    const me = createIdentity()
    const oldDevice = new RelayTransport(me.did, '旧设备', ['ws://mock'], factory, 'dev-aaaa')
    const newDevice = new RelayTransport(me.did, '新设备', ['ws://mock'], factory, 'dev-bbbb')
    oldDevice.start()
    newDevice.start()
    await new Promise((r) => setTimeout(r, 30))
    const received: { name: string; bytes: Uint8Array }[] = []
    newDevice.onFile((f) => received.push({ name: f.name, bytes: f.bytes }))
    await oldDevice.sendFile('dev-bbbb', new Uint8Array([9, 8, 7]), 'nexuschat-backup.json.enc', 'lan', () => {})
    await new Promise((r) => setTimeout(r, 30))
    expect(received).toHaveLength(1)
    expect(Array.from(received[0].bytes)).toEqual([9, 8, 7])
    // 发现层互认彼此（同 DID 也能区分两台设备）
    await new Promise((r) => setTimeout(r, 1100))
    expect(oldDevice.peerList().map((p) => p.addr)).toContain('dev-bbbb')
    expect(newDevice.peerList().map((p) => p.addr)).toContain('dev-aaaa')
    oldDevice.stop()
    newDevice.stop()
  }, 15000)
})
