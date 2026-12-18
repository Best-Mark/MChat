/**
 * Web 端 WebRTC 通话适配器（语音 P1 / 视频 P2）。
 *
 * 与 CallSession 的边界：
 * - 本类只管「媒体流 + RTCPeerConnection」：产生/应用 SDP、trickle ICE、连通与失败上报；
 * - 信令怎么加密转发、何时振铃/超时/挂断，全部在 core/call.ts 状态机里。
 *
 * 设计要点：
 * - 视频能力按 CallMedia 请求；摄像头/权限失败自动降级为纯语音，绝不拖垮整通呼叫（失败必有提示：onCameraUnavailable 上报宿主）；
 * - 本地视频开关只切 track.enabled（不重协商，零停顿）；前后摄切换走 replaceTrack，老 WebView 不支持时明确返回 false；
 * - 远端视频流由 UI 层 <video srcObject> 绑定，本类只负责产出流。
 *
 * ICE 服务器不写死域名：由宿主传入（VITE_ICE_URLS 或站点配置），缺省仅公共 STUN 兜底；
 * 直连失败的 TURN 兜底需自托管 coturn 配置化接入（见 docs/01-技术设计.md 3.2）。
 */
import type { CallMedia } from '@nexuschat/core/types'

export type RtcHandlers = {
  /** ICE 连通（进通话计时） */
  onConnected: () => void
  /** 连接失败（含断线宽限后仍未恢复） */
  onFailed: () => void
  /** 本地 ICE 候选就绪（trickle，JSON 序列化） */
  onLocalCandidate: (candidateJson: string) => void
  /** 摄像头不可用（已自动降级为语音），宿主提示用户 */
  onCameraUnavailable?: () => void
  /** 远端媒体轨道到达（UI 需要重绑 <video>） */
  onRemoteTrack?: () => void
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
  /** 本地流（含音频轨；视频通话成功时含视频轨）——UI 画中画用 */
  localStream: MediaStream | null = null
  /** 远端流（音频 + 可能的视频）——UI 全屏画面用 */
  readonly remoteStream = new MediaStream()
  private videoEnabled = true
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
      let added = false
      for (const track of e.streams[0]?.getTracks() ?? [e.track]) {
        if (!this.remoteStream.getTracks().includes(track)) {
          this.remoteStream.addTrack(track)
          added = true
        }
      }
      if (added) this.handlers.onRemoteTrack?.()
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

  /** 呼叫方：取媒体 + 生成 offer */
  async startAsCaller(media: CallMedia = 'audio'): Promise<string> {
    await this.ensureMedia(media)
    const offer = await this.pc.createOffer()
    await this.pc.setLocalDescription(offer)
    return JSON.stringify(this.pc.localDescription)
  }

  /** 被叫方：取媒体 + 应用远端 offer + 生成 answer */
  async acceptOffer(offerSdp: string, media: CallMedia = 'audio'): Promise<string> {
    await this.ensureMedia(media)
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

  /** 本地麦克风开关（只切 track.enabled，不重协商） */
  setMicEnabled(on: boolean): void {
    for (const t of this.localStream?.getAudioTracks() ?? []) t.enabled = on
  }

  /** 本地摄像头开关（只切 track.enabled；关视频后仍保留音频，通话不中断） */
  setVideoEnabled(on: boolean): void {
    this.videoEnabled = on
    for (const t of this.localStream?.getVideoTracks() ?? []) t.enabled = on
  }

  get isVideoEnabled(): boolean { return this.videoEnabled }
  /** 媒体是否已就绪（未就绪时不能用 hasVideo=false 判定摄像头不可用） */
  get mediaReady(): boolean { return this.localStream !== null }
  /** 本机是否真的有视频轨（摄像头失败降级后为 false） */
  get hasVideo(): boolean { return (this.localStream?.getVideoTracks().length ?? 0) > 0 }
  /** 对端是否开启了视频 */
  get remoteHasVideo(): boolean { return this.remoteStream.getVideoTracks().length > 0 }

  /**
   * 前后摄切换：优先 replaceTrack（不重协商）；老 WebView 无 replaceTrack 时明确返回 false，
   * 宿主提示「设备不支持切换摄像头」，绝不静默失败。
   */
  async switchCamera(): Promise<boolean> {
    const vt = this.localStream?.getVideoTracks()[0]
    if (!vt || !navigator.mediaDevices?.getUserMedia) return false
    const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video')
    if (!sender || typeof sender.replaceTrack !== 'function') return false
    const next = vt.getSettings().facingMode === 'user' ? 'environment' : 'user'
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: next } })
      const nextTrack = stream.getVideoTracks()[0]
      if (!nextTrack) return false
      await sender.replaceTrack(nextTrack)
      vt.stop()
      this.localStream!.removeTrack(vt)
      this.localStream!.addTrack(nextTrack)
      return true
    } catch {
      return false
    }
  }

  close(): void {
    this.closed = true
    this.clearGrace()
    for (const t of this.localStream?.getTracks() ?? []) t.stop()
    for (const t of this.remoteStream.getTracks()) this.remoteStream.removeTrack(t)
    this.localStream = null
    try { this.pc.close() } catch { /* 已关闭忽略 */ }
  }

  /** 取媒体：视频请求失败自动降级为语音（不中断呼叫，上报宿主提示） */
  private async ensureMedia(media: CallMedia): Promise<void> {
    if (this.localStream) return
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持通话（无麦克风接口），可发送语音消息')
    }
    if (media === 'video') {
      try {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        })
      } catch {
        // 摄像头拒绝/无摄像头：降级纯语音，呼叫继续
        this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true })
        this.videoEnabled = false
        this.handlers.onCameraUnavailable?.()
      }
    } else {
      this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true })
      this.videoEnabled = false
    }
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
