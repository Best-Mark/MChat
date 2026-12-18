/**
 * 通话会话状态机（纯逻辑，零 WebRTC / 零 IO 依赖，可单测）。
 *
 * 职责边界：
 * - 本机只决定「何时发什么信令、何时进哪个状态」；SDP/ICE 的产生与应用由媒体适配器（web=call-rtc）完成；
 * - 信令发送（call-offer/answer/ice/bye/busy）以 action 形式抛给宿主：端到端加密封发，绝不进出站补发队列（信令过期无效）；
 * - 但信令不能「发后即忘」：offer 振铃期间定时重传（对端丢一帧就永远不振铃）；对端收到重复 offer 时补发 answer（防 answer 丢失），
 *   重复 offer 绝不回 busy（否则自己把自己搞成忙线）；
 * - ICE 时序自愈：本地候选在 SDP 信令发出前排队（保证对端先收 SDP 后收 ICE）；远端候选在会话建立前到达也暂存回放；
 * - 通话摘要（kind:'call'）只由发起方（role 'out'）在结束时抛出，宿主按普通消息发给双方时间线。
 *
 * 状态流转：
 *   idle → ringing-out（呼叫方）/ ringing-in（被叫方）
 *   ringing-* → connecting（接听 / 收到 answer）→ in-call（ICE 连通）
 *   任意 → idle（ended 之后）；被叫忙线直接回 call-busy 不改状态。
 */
import { makeId } from './messaging'
import type { CallMedia, CallResult, CallSignal } from './types'

export type CallState = 'idle' | 'ringing-out' | 'ringing-in' | 'connecting' | 'in-call'
export type CallRole = 'out' | 'in'

export type CallAction =
  /** 发一条通话信令（宿主加密后 sendEnvelope，不入 outbox） */
  | { type: 'signal'; kind: 'call-offer' | 'call-answer' | 'call-ice' | 'call-bye' | 'call-busy'; to: string; signal: CallSignal }
  /** 通话摘要（仅发起方）：宿主按普通消息发送并落双方时间线 */
  | { type: 'summary'; to: string; sessionId: string; result: CallResult; durationMs: number; media: CallMedia }
  /** 媒体适配器动作 */
  | { type: 'need-offer'; sessionId: string; media: CallMedia }
  | { type: 'need-answer'; sessionId: string; sdp: string; media: CallMedia }
  | { type: 'apply-answer'; sessionId: string; sdp: string }
  | { type: 'apply-candidate'; sessionId: string; candidate: string }
  /** UI 同步 */
  | { type: 'state'; state: CallState; sessionId: string; peer: string; role: CallRole; media: CallMedia }
  | { type: 'ended'; sessionId: string; reason: CallResult; durationMs: number; role: CallRole; media: CallMedia }
  | { type: 'error'; message: string }

export type CallTimers = {
  set(fn: () => void, ms: number): unknown
  clear(id: unknown): void
}

export type CallSessionOpts = {
  selfDid: string
  onAction: (a: CallAction) => void
  /** 振铃超时（无人接听自动结束），默认 30s */
  ringTimeoutMs?: number
  /** 注入计时器（测试用假时钟） */
  timers?: CallTimers
}

const defaultTimers: CallTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

/** offer 重传间隔：信令是发后即忘（不入补发队列），丢一帧就永远不振铃，必须重传兜底 */
const RETRANSMIT_MS = 2_500
/** 本地/远端 ICE 候选暂存上限（防恶意灌爆内存） */
const ICE_BUFFER_MAX = 32

export class CallSession {
  private state: CallState = 'idle'
  private sessionId = ''
  private peer = ''
  private role: CallRole = 'out'
  private media: CallMedia = 'audio'
  private remoteOfferSdp = ''
  /** 本机生成的 SDP（发起方=offer / 被叫=answer）：重传用 */
  private localSdp = ''
  /** SDP 信令是否已发出：未发出前本地 ICE 候选排队，保证对端先收 SDP 后收 ICE */
  private sdpSignaled = false
  private pendingLocalIce: string[] = []
  /** 会话建立前（offer 尚未到达）到达的远端 ICE：建会话后回放 */
  private pendingRemoteIce: CallSignal[] = []
  private connectedAt = 0
  private ringTimer: unknown = null
  private retransmitTimer: unknown = null
  private readonly timers: CallTimers
  private readonly ringTimeoutMs: number

  constructor(private readonly opts: CallSessionOpts) {
    this.timers = opts.timers ?? defaultTimers
    this.ringTimeoutMs = opts.ringTimeoutMs ?? 30_000
  }

  get current(): { state: CallState; sessionId: string; peer: string; role: CallRole; media: CallMedia } {
    return { state: this.state, sessionId: this.sessionId, peer: this.peer, role: this.role, media: this.media }
  }

  get busy(): boolean {
    return this.state !== 'idle'
  }

  // ---------- 用户动作 ----------

  /** 发起呼叫；返回会话 id */
  startCall(peer: string, media: CallMedia = 'audio'): string {
    if (this.busy) {
      this.emit({ type: 'error', message: '已有通话进行中' })
      return ''
    }
    this.sessionId = makeId()
    this.peer = peer
    this.role = 'out'
    this.media = media
    this.remoteOfferSdp = ''
    this.resetSdpBuffers()
    this.connectedAt = 0
    this.setState('ringing-out')
    this.startRingTimer()
    this.emit({ type: 'need-offer', sessionId: this.sessionId, media })
    return this.sessionId
  }

  /** 被叫接听 */
  accept(): void {
    if (this.state !== 'ringing-in') return
    this.clearRingTimer()
    this.setState('connecting')
    this.emit({ type: 'need-answer', sessionId: this.sessionId, sdp: this.remoteOfferSdp, media: this.media })
  }

  /** 被叫拒接 */
  reject(): void {
    if (this.state !== 'ringing-in') return
    this.sendBye('rejected')
    this.end('rejected')
  }

  /** 挂断 / 取消呼叫 */
  hangup(): void {
    if (this.state === 'ringing-out') {
      this.sendBye('cancelled')
      this.end('cancelled')
      return
    }
    if (this.state === 'connecting' || this.state === 'in-call') {
      this.sendBye('completed')
      this.end('completed')
      return
    }
    if (this.state === 'ringing-in') this.reject()
  }

  // ---------- 媒体适配器回调 ----------

  /** 适配器生成本地 offer 后回传 */
  provideOffer(sessionId: string, sdp: string): void {
    if (sessionId !== this.sessionId || this.state !== 'ringing-out') return
    this.localSdp = sdp
    this.emit({
      type: 'signal',
      kind: 'call-offer',
      to: this.peer,
      signal: { sessionId, media: this.media, sdp },
    })
    this.sdpSignaled = true
    this.flushPendingLocalIce()
    this.scheduleOfferRetransmit() // SDP 就绪才开始重传链
  }

  /** 适配器生成本地 answer 后回传 */
  provideAnswer(sessionId: string, sdp: string): void {
    if (sessionId !== this.sessionId || this.state !== 'connecting') return
    this.localSdp = sdp
    this.emit({
      type: 'signal',
      kind: 'call-answer',
      to: this.peer,
      signal: { sessionId, media: this.media, sdp },
    })
    this.sdpSignaled = true
    this.flushPendingLocalIce()
  }

  /** 本地 ICE 候选就绪（trickle）；SDP 尚未发出时先排队，避免对端先收到 ICE 再收到 offer 而丢弃 */
  notifyLocalCandidate(candidate: string): void {
    if (!this.sessionId || this.state === 'idle') return
    if (!this.sdpSignaled) {
      this.pendingLocalIce.push(candidate)
      if (this.pendingLocalIce.length > ICE_BUFFER_MAX) this.pendingLocalIce.shift()
      return
    }
    this.emit({
      type: 'signal',
      kind: 'call-ice',
      to: this.peer,
      signal: { sessionId: this.sessionId, media: this.media, candidate },
    })
  }

  /** ICE 连通 → 进入通话、开始计费时长 */
  notifyConnected(): void {
    if (this.state !== 'connecting') return
    this.connectedAt = Date.now()
    this.setState('in-call')
  }

  /** 媒体连接失败（含断线超时后的 ICE restart 仍失败） */
  notifyFailed(): void {
    if (this.state === 'idle') return
    this.sendBye('failed')
    this.end('failed')
  }

  // ---------- 对端信令入口 ----------

  onOffer(from: string, signal: CallSignal): void {
    // 同一通呼叫的 offer 重传：已生成 answer 就补发 answer（防 answer 丢失），绝不回 busy——否则自己把自己搞成忙线
    if (this.busy && signal.sessionId === this.sessionId && from === this.peer) {
      if (this.role === 'in' && this.sdpSignaled && this.localSdp) {
        this.emit({
          type: 'signal',
          kind: 'call-answer',
          to: this.peer,
          signal: { sessionId: this.sessionId, media: this.media, sdp: this.localSdp },
        })
      }
      return
    }
    if (this.busy) {
      this.emit({
        type: 'signal',
        kind: 'call-busy',
        to: from,
        signal: { sessionId: signal.sessionId, media: signal.media },
      })
      return
    }
    this.sessionId = signal.sessionId
    this.peer = from
    this.role = 'in'
    this.media = signal.media
    this.remoteOfferSdp = signal.sdp ?? ''
    // 只重置本机 SDP 状态；远端 ICE 暂存必须保留（马上要回放）
    this.localSdp = ''
    this.sdpSignaled = false
    this.pendingLocalIce = []
    this.connectedAt = 0
    this.setState('ringing-in')
    this.startRingTimer()
    // offer 到达前先到的 ICE 候选（trickle 快于 SDP）现在可以回放了
    this.flushPendingRemoteIce()
  }

  onAnswer(from: string, signal: CallSignal): void {
    if (signal.sessionId !== this.sessionId || this.state !== 'ringing-out' || from !== this.peer) return
    this.clearRingTimer()
    this.clearRetransmit() // 已收到 answer，offer 重传链收摊
    this.setState('connecting')
    this.emit({ type: 'apply-answer', sessionId: this.sessionId, sdp: signal.sdp ?? '' })
  }

  onIce(from: string, signal: CallSignal): void {
    if (signal.sessionId && signal.sessionId === this.sessionId && from === this.peer && this.state !== 'idle') {
      this.emit({ type: 'apply-candidate', sessionId: this.sessionId, candidate: signal.candidate ?? '' })
      return
    }
    // 会话尚未建立（offer 还在路上，trickle 候选反而先到）：暂存，等 onOffer 建会话后回放
    if (this.state === 'idle' && signal.sessionId && signal.candidate) {
      this.pendingRemoteIce.push(signal)
      if (this.pendingRemoteIce.length > ICE_BUFFER_MAX) this.pendingRemoteIce.shift()
    }
  }

  onBye(from: string, signal: CallSignal): void {
    if (signal.sessionId !== this.sessionId || from !== this.peer || this.state === 'idle') return
    // 对端已挂断：直接结束，不再回 bye（避免乒乓）
    this.end(signal.reason ?? 'completed')
  }

  onBusy(from: string, signal: CallSignal): void {
    if (signal.sessionId !== this.sessionId || from !== this.peer || this.state === 'idle') return
    this.end('busy')
  }

  /** 释放计时器（登出/销毁时调用） */
  dispose(): void {
    this.clearRingTimer()
    this.clearRetransmit()
    this.resetSdpBuffers()
    this.state = 'idle'
  }

  // ---------- 内部 ----------

  private setState(state: CallState): void {
    this.state = state
    this.emit({
      type: 'state',
      state,
      sessionId: this.sessionId,
      peer: this.peer,
      role: this.role,
      media: this.media,
    })
  }

  private startRingTimer(): void {
    this.clearRingTimer()
    this.ringTimer = this.timers.set(() => {
      this.ringTimer = null
      if (this.state === 'ringing-out') {
        this.sendBye('missed') // 让对方停止振铃
        this.end('missed')
      } else if (this.state === 'ringing-in') {
        // 无人接听：本机先停铃；时间线条目以发起方随后到达的摘要为准
        this.end('missed')
      }
    }, this.ringTimeoutMs)
    // 发起方：振铃期间重传 offer（信令发后即忘，一帧丢失就永远不振铃）
    if (this.role === 'out') this.scheduleOfferRetransmit()
  }

  private scheduleOfferRetransmit(): void {
    this.clearRetransmit()
    if (this.state !== 'ringing-out' || !this.sdpSignaled) return
    this.retransmitTimer = this.timers.set(() => {
      this.retransmitTimer = null
      if (this.state !== 'ringing-out' || !this.sdpSignaled) return
      this.emit({
        type: 'signal',
        kind: 'call-offer',
        to: this.peer,
        signal: { sessionId: this.sessionId, media: this.media, sdp: this.localSdp },
      })
      this.scheduleOfferRetransmit()
    }, RETRANSMIT_MS)
  }

  private clearRingTimer(): void {
    if (this.ringTimer !== null) {
      this.timers.clear(this.ringTimer)
      this.ringTimer = null
    }
  }

  private clearRetransmit(): void {
    if (this.retransmitTimer !== null) {
      this.timers.clear(this.retransmitTimer)
      this.retransmitTimer = null
    }
  }

  private resetSdpBuffers(): void {
    this.localSdp = ''
    this.sdpSignaled = false
    this.pendingLocalIce = []
    this.pendingRemoteIce = []
  }

  private flushPendingLocalIce(): void {
    const queued = this.pendingLocalIce.splice(0)
    for (const candidate of queued) {
      this.emit({
        type: 'signal',
        kind: 'call-ice',
        to: this.peer,
        signal: { sessionId: this.sessionId, media: this.media, candidate },
      })
    }
  }

  private flushPendingRemoteIce(): void {
    const queued = this.pendingRemoteIce.splice(0)
    for (const s of queued) {
      if (s.sessionId === this.sessionId && s.candidate) {
        this.emit({ type: 'apply-candidate', sessionId: this.sessionId, candidate: s.candidate })
      }
    }
  }

  private sendBye(reason: CallResult): void {
    if (!this.peer || !this.sessionId) return
    this.emit({
      type: 'signal',
      kind: 'call-bye',
      to: this.peer,
      signal: { sessionId: this.sessionId, media: this.media, reason },
    })
  }

  private end(reason: CallResult): void {
    const durationMs = this.connectedAt > 0 ? Date.now() - this.connectedAt : 0
    const { sessionId, peer, role, media } = this
    this.clearRingTimer()
    this.clearRetransmit()
    this.state = 'idle'
    // 只有发起方发摘要：双方时间线共用同一条记录，避免重复条目
    if (role === 'out' && sessionId) {
      this.emit({ type: 'summary', to: peer, sessionId, result: reason, durationMs, media })
    }
    this.emit({ type: 'ended', sessionId, reason, durationMs, role, media })
    this.sessionId = ''
    this.peer = ''
    this.remoteOfferSdp = ''
    this.resetSdpBuffers()
    this.connectedAt = 0
  }

  private emit(a: CallAction): void {
    this.opts.onAction(a)
  }
}
