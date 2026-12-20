import { pbkdf2 } from '@noble/hashes/pbkdf2'
import { sha256 } from '@noble/hashes/sha256'
import { aesDecrypt, aesEncrypt, fromB64, fromHex, fromUtf8, randomBytes, toB64, toHex, utf8 } from './crypto'
import { BIOMETRIC_KEY, identityFromMnemonic, identityFromSeed, LOCK_KEY, MNEMONIC_KEY, SEED_KEY, type IdentityMaterial } from './identity'
import { getBiometricStore, getSecureStore } from './platform'

type LockConfig = {
  v: 1
  salt: string
  iv: string
  wrappedSeed: string
  /** 助记词同种子一起封装（可选，旧配置无此字段时解锁照常，助记词回落空） */
  wrappedMnemonic?: string
  mnIv?: string
  biometric: boolean
  createdAt: number
}

const PBKDF2_ITERATIONS = 310000

const WEAK_PASSWORDS = [
  'password', 'passw0rd', '12345678', '123456789', '1234567890', 'qwerty', 'qwertyuiop',
  'abc123', 'admin', 'letmein', 'iloveyou', 'monkey', 'dragon', '111111', '000000',
  '888888', '666666', '5201314', 'a1234567', 'abcd1234', '1qaz2wsx',
]

/** 连续升/降序字符（如 12345678 / hgfedcba）整体判定 */
function isSequential(value: string): boolean {
  if (value.length < 4) return false
  let asc = true
  let desc = true
  for (let i = 1; i < value.length; i++) {
    const diff = value.charCodeAt(i) - value.charCodeAt(i - 1)
    if (diff !== 1) asc = false
    if (diff !== -1) desc = false
  }
  return asc || desc
}

/**
 * 本地密码强度校验（唯一真相源）：至少 8 位、字母/数字/符号至少两类，
 * 拒绝常见弱密码、纯重复字符与连续/键盘顺序。返回 null 表示合格。
 */
export function passwordStrengthError(password: string): string | null {
  if (password.length < 8) return '本地密码至少 8 位'
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) => re.test(password)).length
  if (classes < 2) return '需包含字母、数字、符号中的至少两类'
  const lower = password.toLowerCase()
  if (WEAK_PASSWORDS.includes(lower)) return '这个密码太常见，容易被猜到，请换一个'
  if (/^(.)\1+$/.test(password)) return '不能是同一个字符的重复'
  if (isSequential(lower)) return '不能是连续或键盘顺序的字符'
  return null
}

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
  const strengthError = passwordStrengthError(password)
  if (strengthError) throw new Error(strengthError)
  const store = getSecureStore()
  const rawSeed = await store.getItem(SEED_KEY)
  if (!rawSeed) throw new Error('当前没有可封装的身份')
  const salt = randomBytes(16)
  const lockKey = deriveLockKey(password, salt)
  const { iv, ciphertext } = await aesEncrypt(lockKey, utf8(rawSeed))
  // 助记词（若有）与种子一起封装，明文助记词同时下架
  const rawMnemonic = (await store.getItem(MNEMONIC_KEY))?.trim() ?? ''
  const config: LockConfig = {
    v: 1,
    salt: toB64(salt),
    iv: toB64(iv),
    wrappedSeed: toB64(ciphertext),
    biometric: enableBiometric,
    createdAt: Date.now(),
  }
  if (rawMnemonic) {
    const enc = await aesEncrypt(lockKey, utf8(rawMnemonic))
    config.wrappedMnemonic = toB64(enc.ciphertext)
    config.mnIv = toB64(enc.iv)
  }
  await writeLockConfig(config)
  if (enableBiometric) {
    const biometric = getBiometricStore()
    if (biometric) await biometric.save(BIOMETRIC_KEY, toHex(lockKey))
  }
  await store.removeItem(SEED_KEY)
  await store.removeItem(MNEMONIC_KEY)
}

/** 解封种子并尽量还原助记词（旧配置无 wrappedMnemonic 时助记词为空，不影响解锁） */
async function unwrapIdentity(lockKey: Uint8Array, config: LockConfig): Promise<IdentityMaterial> {
  const seedHex = fromUtf8(await aesDecrypt(lockKey, fromB64(config.iv), fromB64(config.wrappedSeed)))
  let mnemonic = ''
  if (config.wrappedMnemonic && config.mnIv) {
    try {
      mnemonic = fromUtf8(await aesDecrypt(lockKey, fromB64(config.mnIv), fromB64(config.wrappedMnemonic)))
    } catch {
      mnemonic = '' // 助记词解不开不阻断解锁
    }
  }
  return identityFromSeed(fromHex(seedHex), mnemonic)
}

export async function unlockWithPassword(password: string): Promise<IdentityMaterial | null> {
  const config = await readLockConfig()
  if (!config) return null
  try {
    const lockKey = deriveLockKey(password, fromB64(config.salt))
    return await unwrapIdentity(lockKey, config)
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
    return await unwrapIdentity(fromHex(keyHex), config)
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
  const strengthError = passwordStrengthError(newPassword)
  if (strengthError) throw new Error(strengthError)
  const config = await readLockConfig()
  if (!config) throw new Error('当前没有本地密码')
  const identity = await unlockWithPassword(oldPassword)
  if (!identity) throw new Error('原密码错误')
  const store = getSecureStore()
  await store.setItem(SEED_KEY, toHex(identity.seed))
  if (identity.mnemonic) await store.setItem(MNEMONIC_KEY, identity.mnemonic)
  await setLocalLock(newPassword, config.biometric)
}

export async function removeLocalLock(password: string): Promise<void> {
  const identity = await unlockWithPassword(password)
  if (!identity) throw new Error('本地密码错误')
  const store = getSecureStore()
  await store.setItem(SEED_KEY, toHex(identity.seed))
  if (identity.mnemonic) await store.setItem(MNEMONIC_KEY, identity.mnemonic)
  await store.removeItem(LOCK_KEY)
  const biometric = getBiometricStore()
  if (biometric) await biometric.clear(BIOMETRIC_KEY)
}

/**
 * 为当前身份补录助记词：录入的助记词必须与本机身份同源（种子一致）才收录。
 * 存量身份建号时未留存助记词的补救通道——收录后与正常身份一样随时可查。
 * 已启用本地密码时需提供密码：助记词与种子一样随锁封装，绝不留明文。
 */
export async function attachMnemonic(mnemonic: string, password?: string): Promise<void> {
  const words = mnemonic.trim().replace(/\s+/g, ' ')
  const id = identityFromMnemonic(words) // 非法助记词在此抛错
  const config = await readLockConfig()
  const store = getSecureStore()
  if (config) {
    const verified = await unlockWithPassword(password ?? '')
    if (!verified) throw new Error('本地密码错误')
    if (toHex(verified.seed) !== toHex(id.seed)) throw new Error('助记词与当前身份不匹配')
    // 重新封装：助记词并入锁配置后明文下架（setLocalLock 尾部统一清除）
    await store.setItem(SEED_KEY, toHex(id.seed))
    await store.setItem(MNEMONIC_KEY, words)
    await setLocalLock(password as string, config.biometric)
  } else {
    const raw = await store.getItem(SEED_KEY)
    if (!raw) throw new Error('当前没有可补录的身份')
    if (toHex(id.seed) !== raw.toLowerCase()) throw new Error('助记词与当前身份不匹配')
    await store.setItem(MNEMONIC_KEY, words)
  }
}
