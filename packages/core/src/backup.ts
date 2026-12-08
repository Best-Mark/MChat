import { aesDecrypt, aesEncrypt, canonicalHeader, fingerprint, fromB64, fromUtf8, randomBytes, sign, toB64, toHex, utf8, verify } from './crypto'
import type { IdentityMaterial } from './identity'
import type { BackupFile, BackupHeader, BackupRecord, StoredMessage } from './types'

export const FOREIGN_IDENTITY_MESSAGE = '安全警告：此备份文件属于其他用户，无法解密导入！'

export type ImportResult =
  | { ok: true; records: BackupRecord[] }
  | { ok: false; code: 'FOREIGN_IDENTITY' | 'BAD_SIGNATURE' | 'BAD_FORMAT' | 'DECRYPT_FAILED'; message: string }

function backupFilename(): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
  return `nexuschat-backup-${stamp}.json.enc`
}

/** 白名单：仅允许这些字段进入导出文件，杜绝身份数据泄露 */
export function toBackupRecord(m: StoredMessage): BackupRecord {
  return {
    id: m.id,
    chat_did: m.chatDid,
    sender_did: m.senderDid,
    envelope: JSON.stringify(m.envelope),
    ts: m.ts,
    media_cid: m.mediaCid ?? null,
  }
}

function sanitizeRecord(value: unknown): BackupRecord | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (typeof v.id !== 'string' || typeof v.chat_did !== 'string' || typeof v.envelope !== 'string') return null
  if (typeof v.ts !== 'number' || typeof v.sender_did !== 'string') return null
  return {
    id: v.id,
    chat_did: v.chat_did,
    sender_did: v.sender_did,
    envelope: v.envelope,
    ts: v.ts,
    media_cid: typeof v.media_cid === 'string' ? v.media_cid : null,
  }
}

export async function createBackup(messages: StoredMessage[], identity: IdentityMaterial) {
  const header: BackupHeader = {
    v: 1,
    owner_did: identity.did,
    key_fingerprint: fingerprint(identity.edPub),
    nonce: toB64(randomBytes(12)),
    ts: Date.now(),
    count: messages.length,
    algorithm: 'AES-256-GCM / Ed25519',
  }
  const aad = canonicalHeader(header)
  const payload = utf8(JSON.stringify(messages.map(toBackupRecord)))
  // header.nonce 即 AES-GCM 的 IV，已纳入签名与 AAD，篡改即解密失败
  const { ciphertext } = await aesEncrypt(identity.backupKey, payload, aad, fromB64(header.nonce))
  const file: BackupFile = {
    header,
    ciphertext: toB64(ciphertext),
    signature: toB64(sign(identity.edPriv, aad)),
    payload: 'nexuschat-backup',
  }
  return { bytes: utf8(JSON.stringify(file)), filename: backupFilename(), header }
}

export async function importBackup(bytes: Uint8Array, identity: IdentityMaterial): Promise<ImportResult> {
  let file: BackupFile
  try {
    file = JSON.parse(fromUtf8(bytes)) as BackupFile
    if (file.payload !== 'nexuschat-backup' || !file.header || typeof file.ciphertext !== 'string') {
      throw new Error('bad format')
    }
  } catch {
    return { ok: false, code: 'BAD_FORMAT', message: '备份文件格式不正确' }
  }

  if (file.header.key_fingerprint !== fingerprint(identity.edPub)) {
    return { ok: false, code: 'FOREIGN_IDENTITY', message: FOREIGN_IDENTITY_MESSAGE }
  }

  const aad = canonicalHeader(file.header)
  if (!verify(identity.edPub, fromB64(file.signature), aad)) {
    return { ok: false, code: 'BAD_SIGNATURE', message: '安全警告：备份文件签名校验失败，可能被篡改！' }
  }

  let records: BackupRecord[]
  try {
    const plaintext = await aesDecrypt(identity.backupKey, fromB64(file.header.nonce), fromB64(file.ciphertext), aad)
    const parsed = JSON.parse(fromUtf8(plaintext)) as unknown
    if (!Array.isArray(parsed)) throw new Error('bad records')
    records = parsed.map(sanitizeRecord).filter((r): r is BackupRecord => r !== null)
  } catch {
    return { ok: false, code: 'DECRYPT_FAILED', message: '备份文件解密失败' }
  }
  return { ok: true, records }
}

export function recordToStored(record: BackupRecord, myDid: string) {
  const envelope = JSON.parse(record.envelope) as StoredMessage['envelope']
  return {
    id: record.id,
    chatDid: myDid === envelope.from ? envelope.to : envelope.from,
    direction: (myDid === envelope.from ? 'out' : 'in') as StoredMessage['direction'],
    senderDid: record.sender_did,
    envelope,
    ts: record.ts,
    status: 'delivered' as const,
    mediaCid: record.media_cid ?? undefined,
  }
}

export function backupHex(bytes: Uint8Array): string {
  return toHex(bytes)
}
