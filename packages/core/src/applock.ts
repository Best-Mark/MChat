import { pbkdf2 } from '@noble/hashes/pbkdf2'
import { sha256 } from '@noble/hashes/sha256'
import { aesDecrypt, aesEncrypt, fromB64, fromHex, fromUtf8, randomBytes, toB64, toHex, utf8 } from './crypto'
import { BIOMETRIC_KEY, identityFromSeed, LOCK_KEY, SEED_KEY, type IdentityMaterial } from './identity'
import { getBiometricStore, getSecureStore } from './platform'

type LockConfig = {
  v: 1
  salt: string
  iv: string
  wrappedSeed: string
  biometric: boolean
  createdAt: number
}

const PBKDF2_ITERATIONS = 310000

function deriveLockKey(password: string, salt: Uint8Array): Uint8Array {
  return pbkdf2(sha256, utf8(password), salt, { c: PBKDF2_ITERATIONS, dkLen: 32 })
}

async function readLockConfig(): Promise<LockConfig | null> {
  const raw = await getSecureStore().getItem(LOCK_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as LockConfig
  } catch {
    return null
  }
}

async function writeLockConfig(config: LockConfig): Promise<void> {
  await getSecureStore().setItem(LOCK_KEY, JSON.stringify(config))
}

export type LockStatus = {
  locked: boolean
  biometric: boolean
}

/** locked=true 表示种子已被本地密码封装，必须解锁才能进入 */
export async function getLockStatus(): Promise<LockStatus> {
  const store = getSecureStore()
  const rawSeed = await store.getItem(SEED_KEY)
  const config = await readLockConfig()
  if (rawSeed) return { locked: false, biometric: config?.biometric ?? false }
  if (config) return { locked: true, biometric: config.biometric }
  return { locked: false, biometric: false }
}

/** 用当前已登录身份设置本地密码；密码只存本机，换设备可重新设置 */
export async function setLocalLock(password: string, enableBiometric: boolean): Promise<void> {
  if (password.length < 6) throw new Error('本地密码至少 6 位')
  const store = getSecureStore()
  const rawSeed = await store.getItem(SEED_KEY)
  if (!rawSeed) throw new Error('当前没有可封装的身份')
  const salt = randomBytes(16)
  const lockKey = deriveLockKey(password, salt)
  const { iv, ciphertext } = await aesEncrypt(lockKey, utf8(rawSeed))
  const config: LockConfig = {
    v: 1,
    salt: toB64(salt),
    iv: toB64(iv),
    wrappedSeed: toB64(ciphertext),
    biometric: enableBiometric,
    createdAt: Date.now(),
  }
  await writeLockConfig(config)
  if (enableBiometric) {
    const biometric = getBiometricStore()
    if (biometric) await biometric.save(BIOMETRIC_KEY, toHex(lockKey))
  }
  await store.removeItem(SEED_KEY)
}

export async function unlockWithPassword(password: string): Promise<IdentityMaterial | null> {
  const config = await readLockConfig()
  if (!config) return null
  try {
    const lockKey = deriveLockKey(password, fromB64(config.salt))
    const seedHex = fromUtf8(await aesDecrypt(lockKey, fromB64(config.iv), fromB64(config.wrappedSeed)))
    return identityFromSeed(fromHex(seedHex))
  } catch {
    return null
  }
}

export async function unlockWithBiometric(): Promise<IdentityMaterial | null> {
  const config = await readLockConfig()
  if (!config?.biometric) return null
  const biometric = getBiometricStore()
  if (!biometric) return null
  try {
    const keyHex = await biometric.load(BIOMETRIC_KEY)
    if (!keyHex) return null
    const lockKey = fromHex(keyHex)
    const seedHex = fromUtf8(await aesDecrypt(lockKey, fromB64(config.iv), fromB64(config.wrappedSeed)))
    return identityFromSeed(fromHex(seedHex))
  } catch {
    return null
  }
}

export async function setBiometricEnabled(password: string, enabled: boolean): Promise<void> {
  const config = await readLockConfig()
  if (!config) throw new Error('请先设置本地密码')
  const identity = await unlockWithPassword(password)
  if (!identity) throw new Error('本地密码错误')
  const biometric = getBiometricStore()
  if (enabled) {
    if (!biometric) throw new Error('当前设备不支持生物识别')
    const lockKey = deriveLockKey(password, fromB64(config.salt))
    await biometric.save(BIOMETRIC_KEY, toHex(lockKey))
    await writeLockConfig({ ...config, biometric: true })
  } else {
    if (biometric) await biometric.clear(BIOMETRIC_KEY)
    await writeLockConfig({ ...config, biometric: false })
  }
  void identity
}

export async function changeLockPassword(oldPassword: string, newPassword: string): Promise<void> {
  if (newPassword.length < 6) throw new Error('本地密码至少 6 位')
  const config = await readLockConfig()
  if (!config) throw new Error('当前没有本地密码')
  const identity = await unlockWithPassword(oldPassword)
  if (!identity) throw new Error('原密码错误')
  const store = getSecureStore()
  await store.setItem(SEED_KEY, toHex(identity.seed))
  await setLocalLock(newPassword, config.biometric)
}

export async function removeLocalLock(password: string): Promise<void> {
  const identity = await unlockWithPassword(password)
  if (!identity) throw new Error('本地密码错误')
  const store = getSecureStore()
  await store.setItem(SEED_KEY, toHex(identity.seed))
  await store.removeItem(LOCK_KEY)
  const biometric = getBiometricStore()
  if (biometric) await biometric.clear(BIOMETRIC_KEY)
}
