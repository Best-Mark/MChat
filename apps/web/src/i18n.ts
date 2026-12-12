/**
 * 轻量 i18n（零依赖）：中文为键、英文为表，缺键回落中文。
 * 语言存 localStorage（nexuschat.lang），设置页「语言」即时切换全站文案。
 */
export type Lang = 'zh' | 'en'

const LANG_KEY = 'nexuschat.lang'

let current: Lang = 'zh'
let table: Record<string, string> = {}

const listeners = new Set<() => void>()

function detect(): Lang {
  try {
    const saved = localStorage.getItem(LANG_KEY)
    if (saved === 'en' || saved === 'zh') return saved
    // 跟随浏览器语言：非中文一律英文
    return String(navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
  } catch {
    return 'zh'
  }
}

export function getLang(): Lang {
  return current
}

export function setLang(next: Lang) {
  current = next
  try { localStorage.setItem(LANG_KEY, next) } catch { /* 隐私模式忽略 */ }
  void import('./i18n-en').then((m) => {
    table = next === 'en' ? (m.EN as Record<string, string>) : {}
    listeners.forEach((fn) => fn())
  })
}

/** 订阅语言变化（组件重渲染用） */
export function onLangChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** 翻译：键即中文原文；{name} 占位符由 vars 填充 */
export function t(zh: string, vars?: Record<string, string | number>): string {
  let s = table[zh] ?? zh
  if (vars) {
    for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v))
  }
  return s
}

// 启动即按已存偏好装载英文字典（懒加载首帧英文）
if (typeof navigator !== 'undefined') {
  current = detect()
  if (current === 'en') {
    void import('./i18n-en').then((m) => {
      table = m.EN as Record<string, string>
      listeners.forEach((fn) => fn())
    })
  }
}
