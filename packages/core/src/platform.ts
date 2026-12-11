/**
 * 平台适配层：核心包不直接依赖浏览器全局对象。
 * Web 端使用默认 Web Crypto 实现；React Native 端在启动时注入对应实现。
 */

export type PlatformSubtle = {
  importKey(
    format: 'raw',
    key: Uint8Array,
    algorithm: { name: string },
    extractable: boolean,
    usages: string[],
  ): Promise<unknown>
  encrypt(
    algorithm: { name: string; iv: Uint8Array; additionalData?: Uint8Array },
    key: unknown,
    data: Uint8Array,
  ): Promise<ArrayBuffer>
  decrypt(
    algorithm: { name: string; iv: Uint8Array; additionalData?: Uint8Array },
    key: unknown,
    data: Uint8Array,
  ): Promise<ArrayBuffer>
}

export type PlatformCrypto = {
  subtle: PlatformSubtle
  getRandomValues<T extends ArrayBufferView>(array: T): T
  btoa(data: string): string
  atob(data: string): string
}

export type KeyValueStore = {
  getItem(key: string): string | null | Promise<string | null>
  setItem(key: string, value: string): void | Promise<void>
  removeItem(key: string): void | Promise<void>
}

/** 生物识别安全存储：由移动端注入，Web 端不提供 */
export type BiometricStore = {
  save(key: string, value: string): Promise<void>
  load(key: string): Promise<string | null>
  clear(key: string): Promise<void>
}

let cryptoProvider: PlatformCrypto | null = null
let secureStore: KeyValueStore | null = null
let biometricStore: BiometricStore | null = null

const fallbackMemory = new Map<string, string>()
const memoryStore: KeyValueStore = {
  getItem: (k) => fallbackMemory.get(k) ?? null,
  setItem: (k, v) => void fallbackMemory.set(k, v),
  removeItem: (k) => void fallbackMemory.delete(k),
}

const webCrypto: PlatformCrypto = {
  subtle: {
    importKey: (format, key, algorithm, extractable, usages) =>
      globalThis.crypto.subtle.importKey(format, key as BufferSource, algorithm, extractable, usages as KeyUsage[]),
    encrypt: (algorithm, key, data) =>
      globalThis.crypto.subtle.encrypt(
        // additionalData 必须整键省略：显式传 undefined 会被 Chromium 判为非法 BufferSource
        {
          name: algorithm.name,
          iv: algorithm.iv as BufferSource,
          ...(algorithm.additionalData !== undefined ? { additionalData: algorithm.additionalData as BufferSource } : {}),
        },
        key as CryptoKey,
        data as BufferSource,
      ),
    decrypt: (algorithm, key, data) =>
      globalThis.crypto.subtle.decrypt(
        {
          name: algorithm.name,
          iv: algorithm.iv as BufferSource,
          ...(algorithm.additionalData !== undefined ? { additionalData: algorithm.additionalData as BufferSource } : {}),
        },
        key as CryptoKey,
        data as BufferSource,
      ),
  },
  getRandomValues: (array) => globalThis.crypto.getRandomValues(array),
  btoa: (s) => globalThis.btoa(s),
  atob: (s) => globalThis.atob(s),
}

export function setCryptoProvider(provider: PlatformCrypto) {
  cryptoProvider = provider
}

export function getCryptoProvider(): PlatformCrypto {
  if (cryptoProvider) return cryptoProvider
  if (typeof globalThis.crypto?.subtle !== 'undefined' && typeof globalThis.btoa === 'function') return webCrypto
  throw new Error('当前环境不支持加密（WebCrypto 不可用）：请通过 HTTPS 使用较新浏览器打开')
}

export function setSecureStore(store: KeyValueStore) {
  secureStore = store
}

export function getSecureStore(): KeyValueStore {
  if (secureStore) return secureStore
  if (typeof localStorage !== 'undefined') return localStorage
  return memoryStore
}

export function setBiometricStore(store: BiometricStore | null) {
  biometricStore = store
}

export function getBiometricStore(): BiometricStore | null {
  return biometricStore
}
