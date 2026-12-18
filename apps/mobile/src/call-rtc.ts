/**
 * React Native 端 WebRTC 通话适配器（与 web apps/web/src/call-rtc.ts 同边界、同 API）。
 *
 * 与 CallSession 的边界：
 * - 本类只管「媒体流 + RTCPeerConnection」：产生/应用 SDP、trickle ICE、连通与失败上报；
 * - 信令怎么加密转发、何时振铃/超时/挂断，全部在 core/call.ts 状态机里。
 *
 * 设计要点：
 * - 视频能力按 CallMedia 请求；摄像头/权限失败自动降级为纯语音，绝不拖垮整通呼叫（失败必有提示：onCameraUnavailable 上报宿主）；
 * - 本地视频/麦克风开关只切 track.enabled（不重协商，零停顿）；
 * - 前后摄切换优先原生 _switchCamera（同一轨道预览与发送一起翻转，RTCView 无需重绑），无该能力时退回 replaceTrack，失败明确返回 false；
 * - 远端视频流由 UI 层 RTCView 绑定，本类只负责产出流。
 *
 * ICE 服务器不写死域名：取 config.ICE_URLS（可配自托管 coturn），缺省公共 STUN 兜底。
 */
import {
  MediaStream,
  RTCIceCandidate,
  RTCPeerConnection,
  mediaDevices,
  type MediaStreamTrack,
} from 'react-native-webrtc'
import type { CallMedia } from '@nexuschat/core/types'
import { ICE_URLS } from './config'

export type RtcHandlers = {
  /** ICE 连通（进通话计时） */
  onConnected: () => void
  /** 连接失败（含断线宽限后仍未恢复） */
  onFailed: () => void
  /** 本地 ICE 候选就绪（trickle，JSON 序列化） */
  onLocalCandidate: (candidateJson: string) => void
  /** 摄像头不可用（已自动降级为语音），宿主提示用户 */
  onCameraUnavailable?: () => void
  /** 远端媒体轨道到达（UI 需要重渲染绑定 RTCView） */
  onRemoteTrack?: () => void
}

const DISCONNECT_GRACE_MS = 5_000

function defaultIceServers(): { urls: string[] }[] {
  const urls = ICE_URLS.filter(Boolean)
  return [{ urls: urls.length ? urls : ['stun:stun.l.google.com:19302'] }]
}

/** 通话能力自检：无 getUserMedia（原生模块未链上）时入口直接给出可操作提示 */
export function rtcCapable(): boolean {
  return typeof mediaDevices?.getUserMedia === 'function'
}

/** 前后摄切换轨道（RN 特有 _switchCamera 挂在 track 上） */
type SwitchableTrack = MediaStreamTrack & { _switchCamera?: () => void }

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
    iceServers: { urls: string[] }[] = defaultIceServers(),
  ) {
    this.pc = new RTCPeerConnection({ iceServers })
    this.pc.onicecandidate = (e) => {
      const c = (e as unknown as { candidate: RTCIceCandidate | null }).candidate
      if (!c) return
      try {
        // 只序列化公开字段：直接 stringify 类实例可能丢 getter 属性
        this.handlers.onLocalCandidate(JSON.stringify({
          candidate: c.candidate,
          sdpMid: c.sdpMid,
          sdpMLineIndex: c.sdpMLineIndex,
        }))
      } catch { /* 候选序列化失败：忽略单个候选 */ }
    }
    this.pc.ontrack = (e) => {
      const ev = e as unknown as { streams?: MediaStream[]; track?: MediaStreamTrack | null }
      let added = false
      const tracks = ev.streams?.[0]?.getTracks() ?? (ev.track ? [ev.track] : [])
      for (const track of tracks) {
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
    await this.pc.setRemoteDescription(JSON.parse(offerSdp))
    await this.flushCandidates()
    const answer = await this.pc.createAnswer()
    await this.pc.setLocalDescription(answer)
    return JSON.stringify(this.pc.localDescription)
  }

  /** 呼叫方：应用远端 answer */
  async applyAnswer(answerSdp: string): Promise<void> {
    await this.pc.setRemoteDescription(JSON.parse(answerSdp))
    await this.flushCandidates()
  }

  /** 应用对端 trickle ICE 候选（远端描述未就绪时先入队） */
  async addCandidate(candidateJson: string): Promise<void> {
    if (!this.remoteDescSet && this.pc.remoteDescription === null) {
      this.pendingCandidates.push(candidateJson)
      return
    }
    try {
      await this.pc.addIceCandidate(JSON.parse(candidateJson))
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
   * 前后摄切换：优先 RN 原生 _switchCamera（预览/发送同一轨，RTCView 零重绑）；
   * 退回 replaceTrack（换新摄像头流）；都不可用明确返回 false，宿主提示「设备不支持切换摄像头」，绝不静默失败。
   */
  async switchCamera(): Promise<boolean> {
    const vt = this.localStream?.getVideoTracks()[0] as SwitchableTrack | undefined
    if (!vt) return false
    if (typeof vt._switchCamera === 'function') {
      try { vt._switchCamera(); return true } catch { return false }
    }
    const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video')
    if (!sender) return false
    const next = (vt.getSettings() as { facingMode?: string }).facingMode === 'user' ? 'environment' : 'user'
    try {
      const stream = await mediaDevices.getUserMedia({ video: { facingMode: next } })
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
    if (!rtcCapable()) {
      throw new Error('当前环境不支持通话（无麦克风接口），可发送语音消息')
    }
    if (media === 'video') {
      try {
        this.localStream = await mediaDevices.getUserMedia({
          audio: true,
          video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        })
      } catch {
        // 摄像头拒绝/无摄像头：降级纯语音，呼叫继续
        this.localStream = await mediaDevices.getUserMedia({ audio: true })
        this.videoEnabled = false
        this.handlers.onCameraUnavailable?.()
      }
    } else {
      this.localStream = await mediaDevices.getUserMedia({ audio: true })
      this.videoEnabled = false
    }
    for (const track of this.localStream.getTracks()) this.pc.addTrack(track, this.localStream)
  }

  private async flushCandidates(): Promise<void> {
    this.remoteDescSet = true
    const queued = this.pendingCandidates.splice(0)
    for (const c of queued) {
      try {
        await this.pc.addIceCandidate(JSON.parse(c))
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
