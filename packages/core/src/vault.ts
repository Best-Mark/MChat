import { aesDecrypt, aesEncrypt, fromB64, toB64, utf8, fromUtf8 } from './crypto'
import type { Contact, StoredMessage } from './types'

type StoreName = 'messages' | 'contacts' | 'meta'
type Sealed = { iv: string; ct: string }

export interface Driver {
  put(store: StoreName, key: string, value: unknown): Promise<void>
  get(store: StoreName, key: string): Promise<unknown>
  all(store: StoreName): Promise<unknown[]>
  del(store: StoreName, key: string): Promise<void>
  clear(store: StoreName): Promise<void>
}

const memory = new Map<StoreName, Map<string, unknown>>()
const memoryDriver: Driver = {
  async put(store, key, value) {
    if (!memory.has(store)) memory.set(store, new Map())
    memory.get(store)!.set(key, structuredClone(value))
  },
  async get(store, key) {
    return memory.get(store)?.get(key)
  },
  async all(store) {
    return Array.from(memory.get(store)?.values() ?? []).map((x) => structuredClone(x))
  },
  async del(store, key) {
    memory.get(store)?.delete(key)
  },
  async clear(store) {
    memory.get(store)?.clear()
  },
}

function idbDriver(): Promise<Driver> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('nexuschat', 1)
    req.onupgradeneeded = () => {
      const db = req.result
      for (const s of ['messages', 'contacts', 'meta'] as StoreName[]) {
        if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'key' })
      }
    }
    req.onsuccess = () => {
      const db = req.result
      const run = <T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) =>
        new Promise<T>((ok, fail) => {
          const tx = db.transaction(store, mode)
          const r = fn(tx.objectStore(store))
          r.onsuccess = () => ok(r.result)
          r.onerror = () => fail(r.error)
        })
      resolve({
        async put(store, key, value) {
          await run(store, 'readwrite', (s) => s.put({ key, value }))
        },
        async get(store, key) {
          const row = await run<{ key: string; value: unknown } | undefined>(store, 'readonly', (s) => s.get(key))
          return row?.value
        },
        async all(store) {
          const rows = await run<{ key: string; value: unknown }[]>(store, 'readonly', (s) => s.getAll())
          return rows.map((r) => r.value)
        },
        async del(store, key) {
          await run(store, 'readwrite', (s) => s.delete(key))
        },
        async clear(store) {
          await run(store, 'readwrite', (s) => s.clear())
        },
      })
    }
    req.onerror = () => reject(req.error)
  })
}

let driverPromise: Promise<Driver> | null = null
let injectedDriver: Driver | null = null

/** 移动端在启动时注入 SQLCipher 驱动的适配器 */
export function setVaultDriver(next: Driver) {
  injectedDriver = next
  driverPromise = Promise.resolve(next)
}

function driver(): Promise<Driver> {
  if (!driverPromise) {
    driverPromise = injectedDriver
      ? Promise.resolve(injectedDriver)
      : typeof indexedDB === 'undefined'
        ? Promise.resolve(memoryDriver)
        : idbDriver()
  }
  return driverPromise
}

async function seal(value: unknown, key: Uint8Array): Promise<Sealed> {
  const { iv, ciphertext } = await aesEncrypt(key, utf8(JSON.stringify(value)))
  return { iv: toB64(iv), ct: toB64(ciphertext) }
}

async function unseal<T>(blob: Sealed, key: Uint8Array): Promise<T> {
  return JSON.parse(fromUtf8(await aesDecrypt(key, fromB64(blob.iv), fromB64(blob.ct)))) as T
}

export async function putMessage(message: StoredMessage, key: Uint8Array): Promise<void> {
  ;(await driver()).put('messages', message.id, await seal(message, key))
}

export async function listMessages(key: Uint8Array): Promise<StoredMessage[]> {
  const rows = await (await driver()).all('messages')
  const out = await Promise.all(
    rows.map(async (r) => {
      try {
        return await unseal<StoredMessage>(r as Sealed, key)
      } catch {
        return null // 其他身份的记录：跳过，绝不尝试用当前密钥破解
      }
    }),
  )
  return out.filter((m): m is StoredMessage => m !== null).sort((a, b) => a.ts - b.ts)
}

export async function deleteMessage(id: string): Promise<void> {
  await (await driver()).del('messages', id)
}

/** 退出即焚：物理清空消息表与媒体缓存，联系人表保留 */
export async function burnMessages(): Promise<void> {
  const d = await driver()
  await d.clear('messages')
  await d.clear('meta')
}

export async function putContact(contact: Contact, key: Uint8Array, alias?: string): Promise<void> {
  const value = alias === undefined ? contact : { ...contact, alias }
  await (await driver()).put('contacts', contact.did, await seal(value, key))
}

export async function listContacts(key: Uint8Array): Promise<Contact[]> {
  const rows = await (await driver()).all('contacts')
  const out = await Promise.all(
    rows.map(async (r) => {
      try {
        return await unseal<Contact>(r as Sealed, key)
      } catch {
        return null
      }
    }),
  )
  return out.filter((c): c is Contact => c !== null).sort((a, b) => b.createdAt - a.createdAt)
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await (await driver()).put('meta', key, { value })
}

export async function getMeta<T>(key: string): Promise<T | undefined> {
  const row = (await (await driver()).get('meta', key)) as { value: T } | undefined
  return row?.value
}

/** 测试与退出登录时重置内存驱动 */
export async function resetVaultForTest(): Promise<void> {
  if (typeof indexedDB === 'undefined') memory.clear()
}
