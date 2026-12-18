import { useEffect, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, DragEvent as ReactDragEvent } from 'react'
import { t } from '../i18n'

/**
 * 助记词展示区（防截屏）。
 * 网页侧能做的尽最大努力防护：
 * - 禁右键 / 选中 / 拖拽，避免随手另存图片、复制转发；
 * - 窗口失焦或切到后台立即遮挡，回到页面需手动点开，截屏工具切窗口后截不到内容。
 * 纯浏览器无法拦截操作系统级全屏截屏；桌面/移动壳（Electron / Capacitor）需再叠原生 FLAG_SECURE 类能力。
 */
export function MnemonicWords({ mnemonic, revealed = true, numbered = false }: {
  mnemonic: string
  /** 由外部「显示/隐藏」开关控制；隐藏时只显示掩码，不存在被截到的明文 */
  revealed?: boolean
  numbered?: boolean
}) {
  const [masked, setMasked] = useState(false)

  useEffect(() => {
    const cover = () => setMasked(true)
    const onVis = () => { if (document.hidden) cover() }
    window.addEventListener('blur', cover)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('blur', cover)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  const guardProps = {
    className: 'mnemonic-guard',
    onContextMenu: (e: ReactMouseEvent) => e.preventDefault(),
    onDragStart: (e: ReactDragEvent) => e.preventDefault(),
  }

  if (!revealed) {
    return (
      <div {...guardProps}>
        <div className="word-grid">
          {mnemonic.split(' ').map((_, i) => <div className="word" key={i}>••••</div>)}
        </div>
      </div>
    )
  }
  return (
    <div {...guardProps}>
      {masked ? (
        <button className="mnemonic-mask" onClick={() => setMasked(false)}>
          {t('已自动遮挡防止截屏 · 点击重新显示')}
        </button>
      ) : (
        <div className="word-grid">
          {mnemonic.split(' ').map((w, i) => (
            <div className="word" key={i}>{numbered && <><span className="muted">{i + 1}.</span>{' '}</>}{w}</div>
          ))}
        </div>
      )}
    </div>
  )
}
