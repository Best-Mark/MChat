import { digest, fromB64, toB64, toHex } from './crypto'
import { makeId } from './messaging'
import type { Envelope, TransferMode } from './types'
import type { Peer, ReceivedFile, Transport } from './transport'

export type RelaySocket = {
  readyState: number
  send(data: string): void
  close(): void
  onopen: ((event?: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: ((event?: unknown) => void) | null
}

export type RelaySocketFactory = (url: string) => RelaySocket

type Wire =
  | { t: 'msg'; env: Envelope }
  | { t: 'msgack'; id: string; from: string; to: string }
  | { t: 'hello'; did: string; name: string; devId?: string }
  | { t: 'bye'; did: string; devId?: string }
  | { t: 'chunk'; id: string; from: string; to: string; index: number; total: number; data: string; mode: TransferMode; name: string }
  | { t: 'ack'; id: string; from: string; to: string; index: number }
  | { t: 'cancel'; id: string; from: string; to: string }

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

const CHUNK_SIZE = 48 * 1024
const PEER_TOPIC = 'nexuschat-peers'

function topicOf(did: string) {
  return `nx-${toHex(digest(new TextEncoder().encode(did))).slice(0, 24)}`
}

const defaultFactory: RelaySocketFactory = (url) => new WebSocket(url) as unknown as RelaySocket

/**
 * 去中心化 relay 传输：relay 只见密文与哈希主题，不保存账号与历史。
 * 生产可把 relayUrls 换成自托管 Waku/Nostr 网关；开发用 scripts/dev-relay.mjs。
 */
export class RelayTransport implements Transport {
  private sockets: RelaySocket[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false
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
    private relayUrls: string[],
    private factory: RelaySocketFactory = defaultFactory,
    /** 设备级标识：同身份多台设备互相区分；缺省回落 did（旧调用方行为不变） */
    readonly devId?: string,
  ) {}

  /** 设备级地址：发现与传输帧的收发标识 */
  get addr(): string {
    return this.devId ?? this.did
  }

  start() {
    this.stopped = false
    for (const url of this.relayUrls) this.connect(url)
    this.timer = setInterval(() => {
      if (this.stopped) return
      const now = Date.now()
      for (const [addr, peer] of this.knownPeers) if (now - peer.lastSeen > 8000) this.knownPeers.delete(addr)
      this.publish(PEER_TOPIC, { t: 'hello', did: this.did, name: this.deviceName, devId: this.devId })
      this.peerHandlers.forEach((h) => h(this.peerList()))
    }, 1000)
  }

  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.publish(PEER_TOPIC, { t: 'bye', did: this.did, devId: this.devId })
    for (const s of this.sockets) s.close()
    this.sockets = []
  }

  private connect(url: string) {
    const socket = this.factory(url)
    this.sockets.push(socket)
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'subscribe', topic: topicOf(this.did) }))
      socket.send(JSON.stringify({ type: 'subscribe', topic: topicOf(this.addr) })) // 传输帧走设备级地址
      socket.send(JSON.stringify({ type: 'subscribe', topic: PEER_TOPIC }))
      socket.send(JSON.stringify({ type: 'publish', topic: PEER_TOPIC, payload: { t: 'hello', did: this.did, name: this.deviceName, devId: this.devId } }))
    }
    socket.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as { topic?: string; payload?: Wire }
        if (frame.payload) this.onWire(frame.payload)
      } catch {
        // 忽略非法帧，relay 不可信
      }
    }
    socket.onclose = () => {
      this.sockets = this.sockets.filter((s) => s !== socket)
      if (!this.stopped) setTimeout(() => this.connect(url), 1000)
    }
    socket.onerror = () => socket.close()
  }

  private publish(topic: string, payload: Wire) {
    const frame = JSON.stringify({ type: 'publish', topic, payload })
    for (const s of this.sockets) if (s.readyState === 1) s.send(frame)
  }

  peerList(): Peer[] {
    return Array.from(this.knownPeers.values()).filter((p) => p.addr !== this.addr)
  }

  onEnvelope(handler: (env: Envelope) => void) { this.envelopeHandlers.push(handler) }
  onAck(handler: (id: string, from: string) => void) { this.ackHandlers.push(handler) }
  onPeers(handler: (peers: Peer[]) => void) { this.peerHandlers.push(handler) }
  onFile(handler: (file: ReceivedFile) => void) { this.fileHandlers.push(handler) }

  sendEnvelope(env: Envelope) {
    this.publish(topicOf(env.to), { t: 'msg', env })
  }

  private onWire(msg: Wire) {
    if (msg.t === 'hello') {
      const addr = msg.devId ?? msg.did
      if (addr !== this.addr) this.knownPeers.set(addr, { did: msg.did, name: msg.name, addr, lastSeen: Date.now() })
      return
    }
    if (msg.t === 'bye') {
      this.knownPeers.delete(msg.devId ?? msg.did)
      return
    }
    if (msg.t === 'msg') {
      this.envelopeHandlers.forEach((h) => h(msg.env))
      // 收到即回 ACK；带 id 的信封补发/重复投递都依赖它出队
      if (msg.env.id && msg.env.to === this.did) {
        this.publish(topicOf(msg.env.from), { t: 'msgack', id: msg.env.id, from: this.did, to: msg.env.from })
      }
      return
    }
    if (msg.t === 'msgack') {
      if (msg.to !== this.did) return
      this.ackHandlers.forEach((h) => h(msg.id, msg.from))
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
      this.publish(topicOf(msg.from), { t: 'ack', id: msg.id, from: this.addr, to: msg.from, index: msg.index })
      if (incoming.chunks.every((c) => c !== undefined)) {
        this.fileHandlers.forEach((h) => h({
          id: msg.id,
          from: msg.from,
          to: msg.to,
          name: msg.name,
          mode: msg.mode,
          bytes: fromB64(incoming!.chunks.join('')),
        }))
        this.incoming.delete(msg.id)
      }
      return
    }
    if (msg.t === 'ack') {
      const state = this.outgoing.get(msg.id)
      if (!state || state.cancelled || msg.to !== this.addr) return
      if (!state.acked.has(msg.index)) {
        state.acked.add(msg.index)
        while (state.acked.has(state.next)) state.next++
        state.onProgress(state.acked.size / state.chunks.length)
        if (state.acked.size === state.chunks.length) {
          this.outgoing.delete(msg.id)
          state.resolve()
        } else if (!state.paused) {
          setTimeout(() => this.sendNext(msg.id), state.mode === 'bt' ? 24 : 8)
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
    this.publish(topicOf(state.to), {
      t: 'chunk', id, from: this.addr, to: state.to, index, total: state.chunks.length,
      data: state.chunks[index], mode: state.mode, name: state.name,
    })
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

  pause(id: string) { const state = this.outgoing.get(id); if (state) state.paused = true }
  resume(id: string) { const state = this.outgoing.get(id); if (state) { state.paused = false; this.sendNext(id) } }
  cancel(id: string, to: string) {
    this.publish(topicOf(to), { t: 'cancel', id, from: this.addr, to })
    const state = this.outgoing.get(id)
    if (state) { state.cancelled = true; this.outgoing.delete(id); state.reject(new Error('传输已取消')) }
    this.incoming.delete(id)
  }
}
