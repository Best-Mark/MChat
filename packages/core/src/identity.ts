import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from 'bip39'
import { ed25519, x25519 } from '@noble/curves/ed25519'
import { derive, fingerprint, fromHex, toHex } from './crypto'
import { getBiometricStore, getSecureStore } from './platform'
import { NICKNAME_MAX, QR_AVATAR_MAX_CHARS } from './profile'
import type { Contact } from './types'

export type IdentityMaterial = {
  mnemonic: string
  seed: Uint8Array
  did: string
  shortDid: string
  edPriv: Uint8Array
  edPub: Uint8Array
  edPubHex: string
  xPriv: Uint8Array
  xPub: Uint8Array
  xPubHex: string
  vaultKey: Uint8Array
  backupKey: Uint8Array
}

export const SEED_KEY = 'nexuschat.identity.seed.v1'
export const MNEMONIC_KEY = 'nexuschat.identity.mnemonic.v1'
export const LOCK_KEY = 'nexuschat.lock.v1'
export const BIOMETRIC_KEY = 'nexuschat.lockkey'

export function didFromPubs(edPub: Uint8Array, xPub: Uint8Array): string {
  return `did:key:0x${toHex(edPub)}.${toHex(xPub)}`
}

export function shortDid(did: string): string {
  const hex = did.replace(/^did:key:0x/, '').split('.')[0] ?? did
  if (hex.length <= 14) return did
  return `did:key:0x${hex.slice(0, 6)}…${hex.slice(-4)}`
}

export function parseDid(did: string): { edPub: Uint8Array; xPub: Uint8Array } {
  const m = /^did:key:0x([0-9a-fA-F]{64})\.([0-9a-fA-F]{64})$/.exec(did.trim())
  if (!m) throw new Error('DID 格式不正确')
  return { edPub: fromHex(m[1]), xPub: fromHex(m[2]) }
}

export function identityFromMnemonic(mnemonic: string): IdentityMaterial {
  const words = mnemonic.trim().replace(/\s+/g, ' ')
  if (!validateMnemonic(words)) throw new Error('助记词无效，请检查顺序与拼写')
  const seed = mnemonicToSeedSync(words)
  const edPriv = derive(seed, 'NEXUS/ed25519/v1')
  const xPriv = derive(seed, 'NEXUS/x25519/v1')
  const edPub = ed25519.getPublicKey(edPriv)
  const xPub = x25519.getPublicKey(xPriv)
  const did = didFromPubs(edPub, xPub)
  return {
    mnemonic: words,
    seed,
    did,
    shortDid: shortDid(did),
    edPriv,
    edPub,
    edPubHex: toHex(edPub),
    xPriv,
    xPub,
    xPubHex: toHex(xPub),
    vaultKey: derive(seed, 'NEXUS/vault/v1'),
    backupKey: derive(seed, 'NEXUS/backup/v1'),
  }
}

export function createIdentity(strength: 128 | 256 = 128): IdentityMaterial {
  return identityFromMnemonic(generateMnemonic(strength))
}

/** 二维码只包含公钥与公开资料（昵称/头像小图），绝不包含助记词或私钥 */
export function identityQrPayload(
  identity: IdentityMaterial,
  alias: string,
  profile?: { nickname?: string; avatar?: string },
): string {
  const payload: Record<string, unknown> = {
    app: 'nexuschat',
    v: 1,
    did: identity.did,
    edPub: toHex(identity.edPub),
    xPub: toHex(identity.xPub),
    alias,
  }
  if (profile?.nickname) payload.nickname = profile.nickname.slice(0, NICKNAME_MAX)
  if (profile?.avatar && profile.avatar.length <= QR_AVATAR_MAX_CHARS) payload.avatar = profile.avatar
  return JSON.stringify(payload)
}

export function contactFromQr(payload: string): Contact {
  const data = JSON.parse(payload) as Record<string, unknown>
  if (data.app !== 'nexuschat' || typeof data.did !== 'string') throw new Error('这不是 NexusChat 联系人二维码')
  const { edPub, xPub } = parseDid(data.did)
  if (toHex(edPub) !== data.edPub || toHex(xPub) !== data.xPub) throw new Error('二维码中的公钥与 DID 不一致')
  return {
    did: data.did,
    alias: typeof data.alias === 'string' && data.alias ? data.alias : shortDid(data.did),
    edPub: toHex(edPub),
    xPub: toHex(xPub),
    createdAt: Date.now(),
    nickname: typeof data.nickname === 'string' && data.nickname ? data.nickname.slice(0, NICKNAME_MAX) : undefined,
    avatar: typeof data.avatar === 'string' && /^data:image\//.test(data.avatar) && data.avatar.length <= QR_AVATAR_MAX_CHARS ? data.avatar : undefined,
  }
}

export function contactFromDid(did: string, alias?: string): Contact {
  const { edPub, xPub } = parseDid(did)
  return { did, alias: alias || shortDid(did), edPub: toHex(edPub), xPub: toHex(xPub), createdAt: Date.now() }
}

/** 显示名：备注优先（用户改过），其次对方自称昵称，最后短 DID */
export function contactDisplayName(c: { did: string; alias?: string; nickname?: string }): string {
  const short = shortDid(c.did)
  if (c.alias && c.alias !== short) return c.alias
  if (c.nickname) return c.nickname
  return c.alias || short
}

/**
 * 设备迁移配对码：新设备展示、旧设备识别，确定对端后直传聊天记录。
 * 只含 DID、设备名与设备地址（公开信息），不含任何密钥。
 * nonce 让码面定时轮换（动态码，截屏即过期）；解析端不依赖 nonce。
 */
export function transferQrPayload(identity: IdentityMaterial, deviceName: string, devId: string, nonce?: string): string {
  return JSON.stringify({
    app: 'nexuschat',
    v: 1,
    kind: 'xfer',
    did: identity.did,
    name: deviceName.slice(0, 32),
    addr: devId,
    n: nonce ? nonce.slice(0, 16) : undefined,
    ts: Date.now(),
  })
}

export type TransferPairing = { did: string; name: string; addr: string }

export function parseTransferQr(payload: string): TransferPairing {
  const data = JSON.parse(payload.trim()) as Record<string, unknown>
  if (data.app !== 'nexuschat' || data.kind !== 'xfer' || typeof data.did !== 'string' || typeof data.addr !== 'string' || !data.addr) {
    throw new Error('这不是 NexusChat 设备迁移配对码')
  }
  parseDid(data.did) // 校验 DID 合法
  return {
    did: data.did,
    name: typeof data.name === 'string' && data.name ? data.name.slice(0, 32) : shortDid(data.did),
    addr: data.addr.slice(0, 64),
  }
}

export function identityFingerprint(identity: IdentityMaterial): string {
  return fingerprint(identity.edPub)
}

/** 默认使用 Web localStorage 演示；移动端由 setSecureStore 注入 Keychain/Keystore */
export async function persistIdentity(identity: IdentityMaterial): Promise<void> {
  const store = getSecureStore()
  await store.setItem(SEED_KEY, toHex(identity.seed))
  // 助记词与种子同级留存（种子本身就是根秘密，多存助记词不扩大暴露面）：随时可在「我的→助记词」复查
  if (identity.mnemonic) await store.setItem(MNEMONIC_KEY, identity.mnemonic)
}

export async function clearPersistedIdentity(): Promise<void> {
  const store = getSecureStore()
  await store.removeItem(SEED_KEY)
  await store.removeItem(MNEMONIC_KEY)
  await store.removeItem(LOCK_KEY)
  const biometric = getBiometricStore()
  if (biometric) await biometric.clear(BIOMETRIC_KEY)
}

export async function loadPersistedIdentity(): Promise<IdentityMaterial | null> {
  const store = getSecureStore()
  const raw = await store.getItem(SEED_KEY)
  if (!raw) return null
  try {
    const seed = fromHex(raw)
    const mnemonic = (await store.getItem(MNEMONIC_KEY))?.trim() ?? ''
    if (mnemonic) {
      // 自愈：助记词与种子必须同源（mnemonicToSeedSync 派生一致），失配的残留助记词直接清掉
      if (toHex(mnemonicToSeedSync(mnemonic)) === raw.toLowerCase()) return identityFromSeed(seed, mnemonic)
      await store.removeItem(MNEMONIC_KEY)
    }
    return identityFromSeed(seed)
  } catch {
    return null
  }
}

export function identityFromSeed(seed: Uint8Array, mnemonic = ''): IdentityMaterial {
  const edPriv = derive(seed, 'NEXUS/ed25519/v1')
  const xPriv = derive(seed, 'NEXUS/x25519/v1')
  const edPub = ed25519.getPublicKey(edPriv)
  const xPub = x25519.getPublicKey(xPriv)
  const did = didFromPubs(edPub, xPub)
  return {
    mnemonic,
    seed,
    did,
    shortDid: shortDid(did),
    edPriv,
    edPub,
    edPubHex: toHex(edPub),
    xPriv,
    xPub,
    xPubHex: toHex(xPub),
    vaultKey: derive(seed, 'NEXUS/vault/v1'),
    backupKey: derive(seed, 'NEXUS/backup/v1'),
  }
}
