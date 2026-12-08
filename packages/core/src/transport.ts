import { fromB64, toB64 } from './crypto'
import { makeId } from './messaging'
import type { Envelope, TransferMode } from './types'

type Wire =
  | { t: 'hello'; did: string; name: string; ts: number; devId?: string }
  | { t: 'bye'; did: string; devId?: string }
  | { t: 'msg'; env: Envelope }
  | { t: 'msgack'; id: string; from: string; to: string }
  | { t: 'chunk'; id: string; from: string; to: string; index: number; total: number; data: string; mode: TransferMode; name: string }
  | { t: 'ack'; id: string; from: string; to: string; index: number }
  | { t: 'cancel'; id: string; from: string; to: string }

/** addr = 设备级地址：同一身份多台设备（换设备迁移）靠它彼此区分；旧客户端无 devId 时回落 did */
export type Peer = { did: string; name: string; addr: string; lastSeen: number }
type Outgoing = {
  to: string
  name: string
  mode: TransferMode
  chunks: string[]
  acked: Set<number>
  next: number
  paused: boolean
  cancelled: boolean
  onProgress: (ratio: number) => void
  resolve: () => void
  reject: (e: Error) => void
}
type Incoming = { from: string; to: string; name: string; mode: TransferMode; chunks: (string | undefined)[] }

export type ReceivedFile = { id: string; from: string; to: string; name: string; mode: TransferMode; bytes: Uint8Array }

/** 应用层只依赖此接口，Web 用 BroadcastChannel，移动端用 relay/Waku 实现 */
export interface Transport {
  peerList(): Peer[]
  onEnvelope(handler: (env: Envelope) => void): void
  /** 消息级 ACK：对端确认收到信封（按信封 id） */
  onAck(handler: (envelopeId: string, from: string) => void): void
  onPeers(handler: (peers: Peer[]) => void): void
  onFile(handler: (file: ReceivedFile) => void): void
  sendEnvelope(env: Envelope): void
  sendFile(
    to: string,
    bytes: Uint8Array,
    name: string,
    mode: TransferMode,
    onProgress: (ratio: number) => void,
    id?: string,
  ): Promise<void>
  pause(id: string): void
  resume(id: string): void
  cancel(id: string, to: string): void
  start(): void
  stop(): void
}

const CHUNK_SIZE = 48 * 1024

/**
 * 原型传输层：BroadcastChannel 模拟 Waku 密文转发、LAN 与蓝牙通道。
 * 生产替换见 docs/01-技术设计.md 第 3.6 节。
 */
export class P2PTransport implements Transport {
  private chat = new BroadcastChannel('nexuschat-chat-v1')
  private transfer = new BroadcastChannel('nexuschat-transfer-v1')
  private timer: ReturnType<typeof setInterval> | null = null
  private knownPeers = new Map<string, Peer>()
  private outgoing = new Map<string, Outgoing>()
  private incoming = new Map<string, Incoming>()
  private envelopeHandlers: ((env: Envelope) => void)[] = []
  private ackHandlers: ((id: string, from: string) => void)[] = []
  private peerHandlers: ((peers: Peer[]) => void)[] = []
  private fileHandlers: ((file: ReceivedFile) => void)[] = []

  constructor(
    readonly did: string,
    private deviceName: string,
    /** 设备级标识：同身份多台设备互相区分；缺省回落 did（旧调用方行为不变） */
    readonly devId?: string,
  ) {
    this.chat.onmessage = (e: MessageEvent<Wire>) => {
      const msg = e.data
      if (msg.t === 'msg') {
        this.envelopeHandlers.forEach((h) => h(msg.env))
        // 收到即回 ACK；带 id 的信封补发/重复投递都依赖它出队
        if (msg.env.id && msg.env.to === this.did) {
          this.chat.postMessage({ t: 'msgack', id: msg.env.id, from: this.did, to: msg.env.from } satisfies Wire)
        }
        return
      }
      if (msg.t === 'msgack') {
        if (msg.to !== this.did) return
        this.ackHandlers.forEach((h) => h(msg.id, msg.from))
      }
    }
    this.transfer.onmessage = (e: MessageEvent<Wire>) => this.onWire(e.data)
  }

  /** 设备级地址：发现与传输帧的收发标识 */
  get addr(): string {
    return this.devId ?? this.did
  }

  start() {
    this.chat.postMessage({ t: 'hello', did: this.did, name: this.deviceName, ts: Date.now(), devId: this.devId } satisfies Wire)
    this.timer = setInterval(() => {
      const now = Date.now()
      for (const [addr, peer] of this.knownPeers) if (now - peer.lastSeen > 6000) this.knownPeers.delete(addr)
      this.transfer.postMessage({ t: 'hello', did: this.did, name: this.deviceName, ts: now, devId: this.devId } satisfies Wire)
      this.peerHandlers.forEach((h) => h(this.peerList()))
    }, 1000)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.transfer.postMessage({ t: 'bye', did: this.did, devId: this.devId } satisfies Wire)
    this.chat.close()
    this.transfer.close()
  }

  peerList(): Peer[] {
    return Array.from(this.knownPeers.values()).filter((p) => p.addr !== this.addr)
  }

  onEnvelope(handler: (env: Envelope) => void) {
    this.envelopeHandlers.push(handler)
  }

  onAck(handler: (id: string, from: string) => void) {
    this.ackHandlers.push(handler)
  }

  onPeers(handler: (peers: Peer[]) => void) {
    this.peerHandlers.push(handler)
  }

  onFile(handler: (file: ReceivedFile) => void) {
    this.fileHandlers.push(handler)
  }

  sendEnvelope(env: Envelope) {
    this.chat.postMessage({ t: 'msg', env } satisfies Wire)
  }

  private onWire(msg: Wire) {
    if (msg.t === 'hello') {
      const addr = msg.devId ?? msg.did
      if (addr !== this.addr) {
        this.knownPeers.set(addr, { did: msg.did, name: msg.name, addr, lastSeen: Date.now() })
        this.transfer.postMessage({ t: 'hello', did: this.did, name: this.deviceName, ts: Date.now(), devId: this.devId } satisfies Wire)
      }
      return
    }
    if (msg.t === 'bye') {
      this.knownPeers.delete(msg.devId ?? msg.did)
      return
    }
    if (msg.t === 'chunk') {
      if (msg.to !== this.addr) return // 设备级寻址：同身份的另一台设备不收
      let incoming = this.incoming.get(msg.id)
      if (!incoming) {
        incoming = { from: msg.from, to: msg.to, name: msg.name, mode: msg.mode, chunks: new Array<string | undefined>(msg.total) }
        this.incoming.set(msg.id, incoming)
      }
      if (msg.index >= 0 && msg.index < incoming.chunks.length) incoming.chunks[msg.index] = msg.data
      this.transfer.postMessage({ t: 'ack', id: msg.id, from: this.addr, to: msg.from, index: msg.index } satisfies Wire)
      if (incoming.chunks.every((c) => c !== undefined)) {
        const joined = incoming.chunks.join('')
        this.fileHandlers.forEach((h) =>
          h({ id: msg.id, from: msg.from, to: msg.to, name: msg.name, mode: msg.mode, bytes: fromB64(joined) }),
        )
        this.incoming.delete(msg.id)
      }
      return
    }
    if (msg.t === 'ack') {
      if (msg.to !== this.addr) return
      const state = this.outgoing.get(msg.id)
      if (!state || state.cancelled) return
      if (!state.acked.has(msg.index)) {
        state.acked.add(msg.index)
        while (state.acked.has(state.next)) state.next++
        state.onProgress(state.acked.size / state.chunks.length)
        if (state.acked.size === state.chunks.length) {
          this.outgoing.delete(msg.id)
          state.resolve()
        } else if (!state.paused) {
          const delay = state.mode === 'bt' ? 24 : 8
          setTimeout(() => this.sendNext(msg.id), delay)
        }
      }
      return
    }
    if (msg.t === 'cancel') {
      if (msg.to !== this.addr) return
      const state = this.outgoing.get(msg.id)
      if (state) {
        state.cancelled = true
        this.outgoing.delete(msg.id)
        state.reject(new Error('传输已取消'))
      }
      this.incoming.delete(msg.id)
    }
  }

  private sendNext(id: string) {
    const state = this.outgoing.get(id)
    if (!state || state.paused || state.cancelled) return
    const index = state.next
    if (index >= state.chunks.length) return
    this.transfer.postMessage({
      t: 'chunk',
      id,
      from: this.addr,
      to: state.to,
      index,
      total: state.chunks.length,
      data: state.chunks[index],
      mode: state.mode,
      name: state.name,
    } satisfies Wire)
  }

  sendFile(to: string, bytes: Uint8Array, name: string, mode: TransferMode, onProgress: (ratio: number) => void, id = makeId()) {
    const b64 = toB64(bytes)
    const chunks: string[] = []
    for (let i = 0; i < b64.length; i += CHUNK_SIZE) chunks.push(b64.slice(i, i + CHUNK_SIZE))
    if (chunks.length === 0) chunks.push('')
    return new Promise<void>((resolve, reject) => {
      this.outgoing.set(id, { to, name, mode, chunks, acked: new Set(), next: 0, paused: false, cancelled: false, onProgress, resolve, reject })
      onProgress(0)
      this.sendNext(id)
    })
  }

  pause(id: string) {
    const state = this.outgoing.get(id)
    if (state) state.paused = true
  }

  resume(id: string) {
    const state = this.outgoing.get(id)
    if (state) {
      state.paused = false
      this.sendNext(id)
    }
  }

  cancel(id: string, to: string) {
    this.transfer.postMessage({ t: 'cancel', id, from: this.addr, to } satisfies Wire)
    const state = this.outgoing.get(id)
    if (state) {
      state.cancelled = true
      this.outgoing.delete(id)
      state.reject(new Error('传输已取消'))
    }
    this.incoming.delete(id)
  }
}
