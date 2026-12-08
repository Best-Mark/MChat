import { describe, expect, it } from 'vitest'
import { fromUtf8, toHex } from './crypto'
import { createIdentity, identityFromMnemonic } from './identity'
import { openMessage, sealMessage, toStored } from './messaging'
import { createBackup, importBackup } from './backup'
import { burnMessages, listContacts, listMessages, putContact, putMessage, resetVaultForTest } from './vault'
import type { Envelope, PlainMessage } from './types'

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
    expect((await openMessage(env, bob, alice.xPubHex)).text).toBe(body.text)
    expect((await openMessage(env, alice, bob.xPubHex)).text).toBe(body.text)
    await expect(openMessage(env, carol, alice.xPubHex)).rejects.toThrow('不属于当前身份')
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
