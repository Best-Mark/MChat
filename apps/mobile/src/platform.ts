import { fromByteArray, toByteArray } from 'base64-js'
import { open } from '@op-engineering/op-sqlite'
import * as Keychain from 'react-native-keychain'
import * as QuickCryptoModule from 'react-native-quick-crypto'
import { setCryptoProvider, setSecureStore, setVaultDriver, type Driver, type PlatformCrypto } from '@nexuschat/core'

const quickCrypto = QuickCryptoModule as unknown as Record<string, any>
const nativeSubtle = quickCrypto.subtle ?? quickCrypto.QuickCrypto?.subtle ?? (globalThis as any).crypto?.subtle

if (!nativeSubtle) throw new Error('react-native-quick-crypto 未提供 subtle 实现')

const provider: PlatformCrypto = {
  subtle: {
    importKey: (format, key, algorithm, extractable, usages) =>
      nativeSubtle.importKey(format, key, algorithm, extractable, usages),
    encrypt: (algorithm, key, data) => nativeSubtle.encrypt(algorithm, key, data),
    decrypt: (algorithm, key, data) => nativeSubtle.decrypt(algorithm, key, data),
  },
  getRandomValues: (array) => (globalThis as any).crypto.getRandomValues(array),
  btoa: (s) => fromByteArray(Uint8Array.from(s, (c) => c.charCodeAt(0))),
  atob: (s) => Array.from(toByteArray(s), (b) => String.fromCharCode(b)).join(''),
}

const serviceFor = (key: string) => `nexuschat.${key}`

async function getDbKey(): Promise<string> {
  const saved = await Keychain.getGenericPassword({ service: 'nexuschat.dbkey' })
  if (saved && typeof saved === 'object') return saved.password
  const bytes = (globalThis as any).crypto.getRandomValues(new Uint8Array(32)) as Uint8Array
  const key = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  await Keychain.setGenericPassword('db', key, { service: 'nexuschat.dbkey', accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED })
  return key
}

let initialized: Promise<void> | null = null

/** 在 App 启动、任何核心调用之前执行 */
export function initPlatform(): Promise<void> {
  if (initialized) return initialized
  initialized = (async () => {
    setCryptoProvider(provider)
    setSecureStore({
      getItem: async (key) => {
        const result = await Keychain.getGenericPassword({ service: serviceFor(key) })
        return result && typeof result === 'object' ? result.password : null
      },
      setItem: async (key, value) => {
        await Keychain.setGenericPassword(key, value, {
          service: serviceFor(key),
          accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED,
        })
      },
      removeItem: async (key) => {
        await Keychain.resetGenericPassword({ service: serviceFor(key) })
      },
    })

    const db = open({ name: 'nexuschat.sqlite', encryptionKey: await getDbKey() }) as any
    db.execute('CREATE TABLE IF NOT EXISTS kv (store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (store, key))')
    const driver: Driver = {
      async put(store, key, value) {
        db.execute('INSERT OR REPLACE INTO kv (store, key, value) VALUES (?, ?, ?)', [store, key, JSON.stringify(value)])
      },
      async get(store, key) {
        const rows = db.select('SELECT value FROM kv WHERE store = ? AND key = ? LIMIT 1', [store, key])
        return rows.length ? JSON.parse(rows[0].value) : undefined
      },
      async all(store) {
        const rows = db.select('SELECT value FROM kv WHERE store = ?', [store])
        return rows.map((r: { value: string }) => JSON.parse(r.value))
      },
      async del(store, key) {
        db.execute('DELETE FROM kv WHERE store = ? AND key = ?', [store, key])
      },
      async clear(store) {
        db.execute('DELETE FROM kv WHERE store = ?', [store])
      },
    }
    setVaultDriver(driver)
  })()
  return initialized
}
