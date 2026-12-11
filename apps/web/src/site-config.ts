/** 站点配置（管理后台 /relay/admin 维护）：公告、自定义参数、各端版本与安装包地址。域名一律动态推导，不写死。 */
export type SiteConfig = {
  announcement?: string
  params?: Record<string, string>
  android?: { versionName?: string; versionCode?: number; apkUrl?: string; notes?: string; minVersionCode?: number }
  ios?: { url?: string }
  web?: { version?: string; notes?: string }
}

/** 当前 Web 端版本号（与 apps/web/package.json 的 version 保持同步） */
export const APP_VERSION = '0.1.0'

/** 由 VITE_RELAY_URLS 推导配置接口地址；未配置时走当前站点相对路径（同域反代 /relay） */
export function siteConfigUrl(): string {
  const raw = String(import.meta.env.VITE_RELAY_URLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)[0]
  if (raw) {
    try {
      return `${new URL(raw.replace(/^ws/i, 'http')).origin}/relay/config`
    } catch { /* 回落相对路径 */ }
  }
  return '/relay/config'
}

export async function fetchSiteConfig(): Promise<SiteConfig> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10000)
  try {
    const res = await fetch(siteConfigUrl(), { signal: ctrl.signal, cache: 'no-store' })
    if (!res.ok) throw new Error(`配置服务返回 ${res.status}`)
    return (await res.json()) as SiteConfig
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new Error('连接超时，请重试')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** 版本比较：a > b 返回 1，相等 0，a < b 返回 -1（点分数字，缺位补 0） */
export function compareVersions(a: string, b: string): number {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0)
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d > 0) return 1
    if (d < 0) return -1
  }
  return 0
}

export function fmtBytes(n: number): string {
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${n} B`
}

/**
 * 带进度条下载安装包并保存。
 * 逐块读取响应流上报进度；老 WebView 不支持 ReadableStream 时整包下载，进度条仅显示总量。
 */
export async function downloadWithProgress(
  url: string,
  onProgress: (received: number, total: number | null) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(url, { signal })
  if (!res.ok) throw new Error(`下载失败（${res.status}）`)
  const total = Number(res.headers.get('content-length') || 0) || null

  let blob: Blob
  if (!res.body || typeof res.body.getReader !== 'function') {
    onProgress(0, total)
    blob = await res.blob()
    onProgress(blob.size, blob.size)
  } else {
    const reader = res.body.getReader()
    const chunks: BlobPart[] = []
    let received = 0
    for (; ;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value as unknown as BlobPart)
      received += value.length
      onProgress(received, total)
    }
    blob = new Blob(chunks)
  }

  const name = decodeURIComponent(url.split('?')[0].split('/').pop() || 'NexusChat.apk')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}
