/** M1 使用可配置 relay；本地调试时可临时改为 ws://10.0.2.2:8787（模拟器）或 ws://<局域网 IP>:8787（真机） */
/** ws:// 仅供开发；生产必须使用 wss://（TLS），iOS 会对非 TLS 域名强制 ATS 拦截 */
export const RELAY_URLS = ['wss://mapp.7zan.com/relay']

/** WebRTC 通话 ICE 服务器：可配置、不写死；缺省公共 STUN 兜底。自托管 coturn 后填自家 stun/turn（逗号分隔多项） */
export const ICE_URLS = ['stun:stun.l.google.com:19302']

/** 本机 App 版本：与 android/app/build.gradle 的 versionName / versionCode 保持同步（发版时两处一起改） */
export const APP_VERSION_NAME = '1.0.0'
export const APP_VERSION_CODE = 1

/** 站点配置接口（管理后台维护的公告/版本/安装包地址）：由 relay 地址推导，域名不写死 */
export function configUrl(): string {
  const raw = RELAY_URLS[0] || ''
  try {
    return `${new URL(raw.replace(/^ws/i, 'http')).origin}/relay/config`
  } catch {
    return '/relay/config'
  }
}
