import { x25519 } from '@noble/curves/ed25519'
import { aesDecrypt, aesEncrypt, derive, fromB64, fromHex, fromUtf8, randomBytes, toB64, toHex, utf8 } from './crypto'
import type { IdentityMaterial } from './identity'
import type { Envelope, PlainMessage, StoredMessage } from './types'

function messageKey(shared: Uint8Array, pubA: string, pubB: string): Uint8Array {
  const [a, b] = [pubA.toLowerCase(), pubB.toLowerCase()].sort()
  return derive(shared, `NEXUS/msg/v1/${a}/${b}`)
}

export function makeId(): string {
  return toHex(randomBytes(16))
}

export async function sealMessage(
  plain: PlainMessage,
  identity: IdentityMaterial,
  peerXPubHex: string,
): Promise<Envelope> {
  const shared = x25519.getSharedSecret(identity.xPriv, fromHex(peerXPubHex))
  const key = messageKey(shared, toHex(identity.xPub), peerXPubHex)
  const { iv, ciphertext } = await aesEncrypt(key, utf8(JSON.stringify(plain)))
  return {
    v: 1,
    to: plain.to,
    from: plain.from,
    fromX: toHex(identity.xPub),
    nonce: toB64(iv),
    ciphertext: toB64(ciphertext),
    ts: plain.ts,
    kind: plain.kind,
  }
}

export async function openMessage(
  envelope: Envelope,
  identity: IdentityMaterial,
  peerXPubHex?: string,
): Promise<PlainMessage> {
  const isSenderCopy = envelope.from === identity.did
  if (envelope.to !== identity.did && !isSenderCopy) throw new Error('此消息不属于当前身份')
  if (!isSenderCopy && peerXPubHex && peerXPubHex.toLowerCase() !== envelope.fromX.toLowerCase()) {
    throw new Error('消息发送方公钥与联系人不一致')
  }
  const dhPeerX = isSenderCopy ? peerXPubHex : envelope.fromX
  const keyPeerX = isSenderCopy ? peerXPubHex : toHex(identity.xPub)
  if (!dhPeerX || !keyPeerX) throw new Error('缺少对方公钥，无法解开消息')
  const shared = x25519.getSharedSecret(identity.xPriv, fromHex(dhPeerX))
  const key = messageKey(shared, envelope.fromX, keyPeerX)
  const plain = JSON.parse(
    fromUtf8(await aesDecrypt(key, fromB64(envelope.nonce), fromB64(envelope.ciphertext))),
  ) as PlainMessage
  if (plain.from !== envelope.from || plain.to !== envelope.to) throw new Error('消息信封校验失败')
  return plain
}

export function toStored(
  envelope: Envelope,
  direction: StoredMessage['direction'],
  mediaCid?: string,
): StoredMessage {
  return {
    id: makeId(),
    chatDid: direction === 'out' ? envelope.to : envelope.from,
    direction,
    senderDid: envelope.from,
    envelope,
    ts: envelope.ts,
    status: direction === 'out' ? 'sent' : 'delivered',
    mediaCid,
  }
}
