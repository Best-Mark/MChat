import { useEffect, useRef, useState } from 'react'
import type { CallMedia } from '@nexuschat/core/types'
import { t } from '../i18n'

export type CallUi = {
  state: 'ringing-out' | 'ringing-in' | 'connecting' | 'in-call'
  peerDid: string
  peerName: string
  avatar?: string
  role: 'out' | 'in'
  media: CallMedia
  muted: boolean
  /** 本地摄像头是否开启（用户主动关/摄像头不可用均为 false） */
  videoOn: boolean
  /** 本机是否真的有视频能力（降级为语音后 false，隐藏视频开关） */
  hasVideo: boolean
  /** 进入通话（in-call）的时刻，用于时长计时 */
  startedAt: number
}

const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

// —— 图标：内联 SVG，避免 emoji 在不同系统渲染不一致（里程碑级质感） ——
const Icon = {
  phone: (size = 28) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25c1.1.37 2.3.57 3.6.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.6 21 3 13.4 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.3.2 2.5.57 3.6a1 1 0 0 1-.25 1L6.6 10.8Z" />
    </svg>
  ),
  phoneDown: (size = 28) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 9c-3.9 0-7.5-1-10.4-2.7A1 1 0 0 1 1 6.3V4.4c0-.5.4-1 1-1 2.3 0 4.5-.4 6.5-1.1a1 1 0 0 1 1 .2l1.6 1.6a1 1 0 0 1 .3.8C11.3 6.4 11.6 7.7 12 9Zm0 0c3.9 0 7.5-1 10.4-2.7a1 1 0 0 0 .6-.9V4.4c0-.5-.4-1-1-1-2.3 0-4.5-.4-6.5-1.1a1 1 0 0 0-1 .2l-1.6 1.6a1 1 0 0 0-.3.8C12.7 6.4 12.4 7.7 12 9Zm-1 1.2v2.6c0 .5-.4 1-1 1-.8 0-1.6-.1-2.4-.2a1 1 0 0 1-.8-.8 13.6 13.6 0 0 1 0-4.6 1 1 0 0 1 .8-.8c.8-.1 1.6-.2 2.4-.2.6 0 1 .4 1 1v1Zm2 0v2.6c0 .5.4 1 1 1 .8 0 1.6-.1 2.4-.2a1 1 0 0 0 .8-.8 13.6 13.6 0 0 0 0-4.6 1 1 0 0 0-.8-.8c-.8-.1-1.6-.2-2.4-.2-.6 0-1 .4-1 1v1Z" />
    </svg>
  ),
  mic: (size = 22) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 15a3.5 3.5 0 0 0 3.5-3.5v-5a3.5 3.5 0 0 0-7 0v5A3.5 3.5 0 0 0 12 15Zm6-3.5a6 6 0 0 1-12 0H4a8 8 0 0 0 7 7.9V22h2v-2.6a8 8 0 0 0 7-7.9h-2Z" />
    </svg>
  ),
  micOff: (size = 22) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3.3 2 2 3.3l6 6v2.2a4 4 0 0 0 6.1 3.4l1.5 1.5A5.9 5.9 0 0 1 12 15.5a6 6 0 0 1-6-6H4a8 8 0 0 0 7 7.9V22h2v-4.6a8 8 0 0 0 3.2-1.3l2.5 2.5 1.3-1.3L3.3 2Zm11.2 6.5v-2a2.5 2.5 0 0 0-4.9-.7l4.9 4.9v-2.2ZM15.5 11a3.5 3.5 0 0 1-5.6 2.8l5.6-5.6V11Z" />
    </svg>
  ),
  video: (size = 22) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M4 5h10a2 2 0 0 1 2 2v3.5l4-2.3a1 1 0 0 1 1.5.9v6.8a1 1 0 0 1-1.5.9L16 14.5V18a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" />
    </svg>
  ),
  videoOff: (size = 22) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3.3 2 2 3.3 4 5H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h12c.4 0 .8-.1 1.1-.3l3.6 3.6 1.3-1.3L3.3 2Zm0 16V7c0-.2 0-.4.1-.6L14 16H6l-2.7 2h-.3Zm12-6.8 4-2.3a1 1 0 0 1 1.5.9v6.8a1 1 0 0 1-.4.8L15 13.2V11.2Z" />
    </svg>
  ),
  flip: (size = 22) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 6V3L8 7l4 4V8a4 4 0 0 1 3.9 3h2.1A6 6 0 0 0 12 6Zm0 12v3l4-4-4-4v3a4 4 0 0 1-3.9-3H6a6 6 0 0 0 6 6Z" />
    </svg>
  ),
  lock: (size = 13) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 5a3 3 0 0 1 6 0v3H9V7Z" />
    </svg>
  ),
}

/** 视频元素：自动把 MediaStream 绑到 srcObject（stream 变化/元素挂载时） */
function VideoSurface({ stream, muted, className }: { stream: MediaStream | null; muted: boolean; className: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.srcObject = stream
    if (stream) void el.play().catch(() => { /* 自动播放被拦截：用户点任意控制钮后可恢复 */ })
  }, [stream])
  return <video ref={ref} className={className} autoPlay playsInline muted={muted} />
}

/** 通话全屏层：来电 / 呼出 / 接通中 / 通话中（语音 + 视频），iPhone 原生电话质感 */
export function CallOverlay({ ui, localStream, remoteStream, onAccept, onReject, onHangup, onToggleMute, onToggleVideo, onSwitchCamera }: {
  ui: CallUi
  localStream: MediaStream | null
  remoteStream: MediaStream | null
  onAccept: () => void
  onReject: () => void
  onHangup: () => void
  onToggleMute: () => void
  onToggleVideo: () => void
  onSwitchCamera: () => void
}) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (ui.state !== 'in-call') return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [ui.state])

  const isVideo = ui.media === 'video'
  const inCall = ui.state === 'in-call'
  const showRemoteVideo = inCall && isVideo && (remoteStream?.getVideoTracks().length ?? 0) > 0
  const headline =
    ui.state === 'ringing-in' ? (isVideo ? t('视频通话来电') : t('语音通话来电'))
    : ui.state === 'ringing-out' ? t('正在呼叫…')
    : ui.state === 'connecting' ? t('正在接通…')
    : fmtDur(now - ui.startedAt)

  return (
    <div className={`call-overlay${showRemoteVideo ? ' is-video' : ''}`}>
      {/* 视频通话接通：远端画面铺满，本机画中画 */}
      {showRemoteVideo && (
        <>
          <VideoSurface stream={remoteStream} muted={false} className="call-remote-video" />
          <div className="call-video-veil" />
          {ui.videoOn && localStream?.getVideoTracks().length ? (
            <VideoSurface stream={localStream} muted className="call-local-pip" />
          ) : (
            <div className="call-local-pip call-local-off">{t('摄像头已关闭')}</div>
          )}
        </>
      )}

      <div className="call-stage">
        {/* 顶部：状态 + 端到端加密标识 */}
        <div className="call-top">
          <div className="call-brand">{isVideo ? t('视频通话') : t('语音通话')}</div>
          <div className="call-secure">{Icon.lock()} {t('端到端加密 · 密钥即身份')}</div>
        </div>

        {/* 中部：头像（振铃带呼吸光环）或视频占位 */}
        {!showRemoteVideo && (
          <div className={`call-identity${(ui.state === 'ringing-in' || ui.state === 'ringing-out' || ui.state === 'connecting') ? ' is-ringing' : ''}`}>
            <div className="call-halo call-halo-1" />
            <div className="call-halo call-halo-2" />
            <div className="call-avatar">
              {ui.avatar ? <img src={ui.avatar} alt="" /> : ui.peerName.slice(0, 1).toUpperCase()}
            </div>
          </div>
        )}
        <div className="call-name">{ui.peerName}</div>
        <div className={`call-sub${inCall ? ' is-timer' : ''}`}>{headline}</div>
        {!inCall && isVideo && (
          <div className="call-hint">
            {ui.state === 'ringing-in'
              ? t('对方邀请你视频通话')
              : ui.role === 'in'
                ? t('正在接通视频通话')
                : t('正在发起视频通话')}
          </div>
        )}

        {/* 底部：iPhone 风格圆形控制区 */}
        <div className="call-controls">
          {ui.state === 'ringing-in' ? (
            <div className="call-btn-row">
              <button className="call-ctrl decline" onClick={onReject} aria-label={t('拒接')}>
                {Icon.phoneDown(30)}<span>{t('拒接')}</span>
              </button>
              <button className="call-ctrl answer" onClick={onAccept} aria-label={t('接听')}>
                {Icon.phone(30)}<span>{t('接听')}</span>
              </button>
            </div>
          ) : inCall ? (
            <div className="call-btn-row four">
              <button className={`call-ctrl ${ui.muted ? 'active' : ''}`} onClick={onToggleMute} aria-label={ui.muted ? t('取消静音') : t('静音')}>
                {ui.muted ? Icon.micOff() : Icon.mic()}<span>{ui.muted ? t('取消静音') : t('静音')}</span>
              </button>
              {isVideo && ui.hasVideo && (
                <button className={`call-ctrl ${ui.videoOn ? '' : 'active'}`} onClick={onToggleVideo} aria-label={ui.videoOn ? t('关闭视频') : t('开启视频')}>
                  {ui.videoOn ? Icon.video() : Icon.videoOff()}<span>{ui.videoOn ? t('关闭视频') : t('开启视频')}</span>
                </button>
              )}
              {isVideo && ui.hasVideo && ui.videoOn && (
                <button className="call-ctrl" onClick={onSwitchCamera} aria-label={t('切换摄像头')}>
                  {Icon.flip()}<span>{t('切换摄像头')}</span>
                </button>
              )}
              <button className="call-ctrl decline" onClick={onHangup} aria-label={t('结束')}>
                {Icon.phoneDown()}<span>{t('结束')}</span>
              </button>
            </div>
          ) : (
            <div className="call-btn-row">
              <button className="call-ctrl decline" onClick={onHangup} aria-label={t('取消')}>
                {Icon.phoneDown(30)}<span>{t('取消')}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
