/**
 * Web 端 WebRTC 音频通话适配器（P1 语音；视频通话扩轨即可）。
 *
 * 与 CallSession 的边界：
 * - 本类只管「媒体流 + RTCPeerConnection」：产生/应用 SDP、trickle ICE、连通与失败上报；
 * - 信令怎么加密转发、何时振铃/超时/挂断，全部在 core/call.ts 状态机里。
 *
 * ICE 服务器不写死域名：由宿主传入（VITE_ICE_URLS 或站点配置），缺省仅公共 STUN 兜底；
 * 直连失败的 TURN 兜底需自托管 coturn 配置化接入（见 docs/01-技术设计.md 3.2）。
 */

export type RtcHandlers = {
  /** ICE 连通（进通话计时） */
  onConnected: () => void
  /** 连接失败（含断线宽限后仍未恢复） */
  onFailed: () => void
  /** 本地 ICE 候选就绪（trickle，JSON 序列化） */
  onLocalCandidate: (candidateJson: string) => void
}

const DISCONNECT_GRACE_MS = 5_000

function defaultIceServers(): RTCIceServer[] {
  const raw = String(import.meta.env.VITE_ICE_URLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const urls = raw.length ? raw : ['stun:stun.l.google.com:19302']
  return [{ urls }]
}

export class WebRtcCall {
  private pc: RTCPeerConnection
  private localStream: MediaStream | null = null
  readonly remoteStream = new MediaStream()
  private pendingCandidates: string[] = []
  private remoteDescSet = false
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(
    private readonly handlers: RtcHandlers,
    iceServers: RTCIceServer[] = defaultIceServers(),
  ) {
    this.pc = new RTCPeerConnection({ iceServers })
    this.pc.onicecandidate = (e) => {
      if (!e.candidate) return
      try {
        this.handlers.onLocalCandidate(JSON.stringify(e.candidate.toJSON()))
      } catch { /* 候选序列化失败：忽略单个候选 */ }
    }
    this.pc.ontrack = (e) => {
      for (const track of e.streams[0]?.getTracks() ?? [e.track]) {
        if (!this.remoteStream.getTracks().includes(track)) this.remoteStream.addTrack(track)
      }
    }
    this.pc.onconnectionstatechange = () => {
      if (this.closed) return
      const s = this.pc.connectionState
      if (s === 'connected') {
        this.clearGrace()
        this.handlers.onConnected()
      } else if (s === 'failed') {
        this.handlers.onFailed()
      } else if (s === 'disconnected') {
        // 断线先宽限，短暂网络抖动不挂断
        this.clearGrace()
        this.graceTimer = setTimeout(() => {
          this.graceTimer = null
          if (!this.closed && this.pc.connectionState !== 'connected') this.handlers.onFailed()
        }, DISCONNECT_GRACE_MS)
      }
    }
  }

  /** 呼叫方：取麦克风 + 生成 offer */
  async startAsCaller(): Promise<string> {
    await this.ensureMic()
    const offer = await this.pc.createOffer()
    await this.pc.setLocalDescription(offer)
    return JSON.stringify(this.pc.localDescription)
  }

  /** 被叫方：取麦克风 + 应用远端 offer + 生成 answer */
  async acceptOffer(offerSdp: string): Promise<string> {
    await this.ensureMic()
    await this.pc.setRemoteDescription(new RTCSessionDescription(JSON.parse(offerSdp)))
    await this.flushCandidates()
    const answer = await this.pc.createAnswer()
    await this.pc.setLocalDescription(answer)
    return JSON.stringify(this.pc.localDescription)
  }

  /** 呼叫方：应用远端 answer */
  async applyAnswer(answerSdp: string): Promise<void> {
    await this.pc.setRemoteDescription(new RTCSessionDescription(JSON.parse(answerSdp)))
    await this.flushCandidates()
  }

  /** 应用对端 trickle ICE 候选（远端描述未就绪时先入队） */
  async addCandidate(candidateJson: string): Promise<void> {
    if (!this.remoteDescSet && this.pc.remoteDescription === null) {
      this.pendingCandidates.push(candidateJson)
      return
    }
    try {
      await this.pc.addIceCandidate(new RTCIceCandidate(JSON.parse(candidateJson)))
    } catch { /* 单个候选失败不挂断整通通话 */ }
  }

  setMicEnabled(on: boolean): void {
    for (const t of this.localStream?.getAudioTracks() ?? []) t.enabled = on
  }

  close(): void {
    this.closed = true
    this.clearGrace()
    for (const t of this.localStream?.getTracks() ?? []) t.stop()
    this.localStream = null
    try { this.pc.close() } catch { /* 已关闭忽略 */ }
  }

  private async ensureMic(): Promise<void> {
    if (this.localStream) return
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持通话（无麦克风接口），可发送语音消息')
    }
    this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true })
    for (const track of this.localStream.getTracks()) this.pc.addTrack(track, this.localStream)
  }

  private async flushCandidates(): Promise<void> {
    this.remoteDescSet = true
    const queued = this.pendingCandidates.splice(0)
    for (const c of queued) {
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(JSON.parse(c)))
      } catch { /* 逐条容错 */ }
    }
  }

  private clearGrace(): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
  }
}
