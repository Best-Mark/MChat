import { useEffect, useState } from 'react'
import { t } from '../i18n'

export type CallUi = {
  state: 'ringing-out' | 'ringing-in' | 'connecting' | 'in-call'
  peerDid: string
  peerName: string
  avatar?: string
  role: 'out' | 'in'
  muted: boolean
  /** 进入通话（in-call）的时刻，用于时长计时 */
  startedAt: number
}

const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** 通话全屏层：来电 / 呼出 / 接通中 / 通话中（语音） */
export function CallOverlay({ ui, onAccept, onReject, onHangup, onToggleMute }: {
  ui: CallUi
  onAccept: () => void
  onReject: () => void
  onHangup: () => void
  onToggleMute: () => void
}) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (ui.state !== 'in-call') return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [ui.state])

  const headline =
    ui.state === 'ringing-in' ? t('语音通话来电')
    : ui.state === 'ringing-out' ? t('正在呼叫…')
    : ui.state === 'connecting' ? t('正在接通…')
    : fmtDur(now - ui.startedAt)

  return (
    <div className="call-overlay">
      <div className="call-card">
        <div className="call-avatar">{ui.avatar ? <img src={ui.avatar} alt="" /> : ui.peerName.slice(0, 1).toUpperCase()}</div>
        <div className="call-name">{ui.peerName}</div>
        <div className="call-sub">{headline}</div>
        <div className="call-actions">
          {ui.state === 'ringing-in' ? (
            <>
              <button className="call-btn danger" onClick={onReject}>{t('拒接')}</button>
              <button className="call-btn ok" onClick={onAccept}>{t('接听')}</button>
            </>
          ) : ui.state === 'in-call' ? (
            <>
              <button className={`call-btn ${ui.muted ? 'danger' : 'ghost'}`} onClick={onToggleMute}>
                {ui.muted ? t('取消静音') : t('静音')}
              </button>
              <button className="call-btn danger" onClick={onHangup}>{t('结束')}</button>
            </>
          ) : (
            <button className="call-btn danger" onClick={onHangup}>{t('结束')}</button>
          )}
        </div>
      </div>
    </div>
  )
}
