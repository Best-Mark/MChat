import type { Transport } from './transport'
import { dequeueOutbox, listOutbox } from './vault'

export { dequeueOutbox, enqueueOutbox, listOutbox, type OutboxItem } from './vault'

export type OutboxBinding = {
  /** 立即向指定对端（缺省为全部在线对端）补发未确认信封 */
  flush(did?: string): Promise<void>
}

/**
 * 把离线队列绑到一条传输通道：
 * - 对端 ACK 信封 id 即出队；
 * - 对端上线（新出现）立即补发，之后每 5 次对端心跳兜底补发一次；
 * - 至少一次投递，接收端按信封 id 幂等落库，不怕重复。
 */
export function bindOutbox(transport: Transport, vaultKey: Uint8Array): OutboxBinding {
  let prevOnline = new Set<string>()
  let ticks = 0

  const flushPeer = async (did: string) => {
    const items = await listOutbox(vaultKey)
    for (const it of items) if (it.chatDid === did) transport.sendEnvelope(it.env)
  }

  transport.onAck((id) => {
    void dequeueOutbox(id)
  })
  transport.onPeers((peers) => {
    const online = new Set(peers.map((p) => p.did))
    ticks += 1
    for (const did of online) {
      if (!prevOnline.has(did) || ticks % 5 === 0) void flushPeer(did)
    }
    prevOnline = online
  })

  return {
    async flush(did) {
      if (did) {
        await flushPeer(did)
        return
      }
      for (const p of transport.peerList()) await flushPeer(p.did)
    },
  }
}
