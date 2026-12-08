import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import { ed25519 } from '@noble/curves/ed25519'
import type { BackupHeader } from './types'

const enc = new TextEncoder()
const dec = new TextDecoder()

export const utf8 = (s: string) => enc.encode(s)
export const fromUtf8 = (b: Uint8Array) => dec.decode(b)

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

export function fromHex(s: string): Uint8Array {
  const clean = s.startsWith('0x') ? s.slice(2) : s
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) throw new Error('无效的十六进制数据')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function toB64(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n))
}

export function derive(secret: Uint8Array, info: string, length = 32): Uint8Array {
  return hkdf(sha256, secret, new Uint8Array(0), utf8(info), length)
}

export function digest(b: Uint8Array): Uint8Array {
  return sha256(b)
}

export function fingerprint(pub: Uint8Array): string {
  return toHex(digest(pub).subarray(0, 16))
}

export function sign(privateKey: Uint8Array, data: Uint8Array): Uint8Array {
  return ed25519.sign(data, privateKey)
}

export function verify(publicKey: Uint8Array, signature: Uint8Array, data: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, data, publicKey)
  } catch {
    return false
  }
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

export async function aesEncrypt(key: Uint8Array, data: Uint8Array, aad?: Uint8Array, fixedIv?: Uint8Array) {
  const iv = fixedIv ?? randomBytes(12)
  const params: AesGcmParams = { name: 'AES-GCM', iv: iv as BufferSource }
  if (aad) params.additionalData = aad as BufferSource
  const ct = await crypto.subtle.encrypt(params, await importAesKey(key), data as BufferSource)
  return { iv, ciphertext: new Uint8Array(ct) }
}

export async function aesDecrypt(key: Uint8Array, iv: Uint8Array, ct: Uint8Array, aad?: Uint8Array) {
  const params: AesGcmParams = { name: 'AES-GCM', iv: iv as BufferSource }
  if (aad) params.additionalData = aad as BufferSource
  return new Uint8Array(await crypto.subtle.decrypt(params, await importAesKey(key), ct as BufferSource))
}

/** 备份头规范化序列化：签名与 GCM AAD 必须逐字节一致 */
export function canonicalHeader(h: BackupHeader): Uint8Array {
  return utf8(
    JSON.stringify([
      h.v,
      h.owner_did,
      h.key_fingerprint,
      h.nonce,
      h.ts,
      h.count,
      h.algorithm,
    ]),
  )
}
