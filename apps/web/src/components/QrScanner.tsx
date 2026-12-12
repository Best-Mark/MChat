import { useEffect, useRef, useState } from 'react'
import jsQR from 'jsqr'
import { t } from '../i18n'

/**
 * 二维码扫描：摄像头 + jsQR 本地解码；无摄像头/拒绝授权时用「粘贴码内容」兜底。
 * 只读取摄像头画面本地解码，绝不上传任何帧。
 * context：'xfer' = 设备迁移配对码；'contact' = 联系人公钥名片。
 */
const COPY = {
  xfer: {
    title: t('扫描新设备的配对码'),
    camErr: t('无法打开摄像头。请改用下方粘贴配对码内容。'),
    pasteLabel: t('或粘贴对方的配对码内容'),
    pastePlaceholder: '{"app":"nexuschat",…}',
    pasteBtn: t('识别配对码'),
  },
  contact: {
    title: t('扫描对方的公钥名片'),
    camErr: t('无法打开摄像头。请改用下方粘贴二维码内容。'),
    pasteLabel: t('或粘贴对方二维码的内容'),
    pastePlaceholder: t('did:key:0x… 或 {…}'),
    pasteBtn: t('识别二维码'),
  },
} as const

export function QrScanner({ context = 'xfer', onResult, onClose }: {
  context?: 'xfer' | 'contact'
  onResult: (text: string) => void
  onClose: () => void
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const onResultRef = useRef(onResult)
  onResultRef.current = onResult
  const [err, setErr] = useState('')
  const [manual, setManual] = useState('')
  const copy = COPY[context]

  useEffect(() => {
    let stream: MediaStream | null = null
    let timer = 0
    let stopped = false
    const tick = () => {
      if (stopped) return
      try {
        const video = videoRef.current
        const canvas = canvasRef.current
        if (video && canvas && video.readyState >= 2) {
          const w = video.videoWidth
          const h = video.videoHeight
          if (w && h) {
            canvas.width = w
            canvas.height = h
            const ctx = canvas.getContext('2d')
            if (ctx) {
              ctx.drawImage(video, 0, 0, w, h)
              const img = ctx.getImageData(0, 0, w, h)
              const code = jsQR(img.data, w, h)
              if (code?.data) {
                onResultRef.current(code.data)
                return
              }
            }
          }
        }
      } catch { /* 单帧解码异常跳过，继续扫描 */ }
      timer = window.setTimeout(tick, 250)
    }
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
        if (stopped) {
          stream.getTracks().forEach((trk) => trk.stop())
          return
        }
        const video = videoRef.current
        if (video) {
          video.srcObject = stream
          await video.play()
          tick()
        }
      } catch {
        setErr(copy.camErr)
      }
    })()
    return () => {
      stopped = true
      if (timer) window.clearTimeout(timer)
      stream?.getTracks().forEach((trk) => trk.stop())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="sheet-mask" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="grabber" />
        <h3>{copy.title}</h3>
        {!err && (
          <div className="scan-frame">
            <video ref={videoRef} playsInline muted />
          </div>
        )}
        {err && <p className="small" style={{ color: 'var(--danger)', lineHeight: 1.7 }}>{err}</p>}
        <canvas ref={canvasRef} style={{ display: 'none' }} />
        <label>{copy.pasteLabel}</label>
        <textarea className="field mono" value={manual} onChange={(e) => setManual(e.target.value)} placeholder={copy.pastePlaceholder} />
        <div style={{ height: 12 }} />
        <button className="btn primary" disabled={!manual.trim()} onClick={() => onResultRef.current(manual.trim())}>{copy.pasteBtn}</button>
        <div style={{ height: 8 }} />
        <button className="btn" onClick={onClose}>{t('取消')}</button>
      </div>
    </div>
  )
}
