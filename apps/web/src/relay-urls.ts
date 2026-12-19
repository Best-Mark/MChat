/**
 * Relay 地址唯一真相源（与 apps/mobile/src/config.ts 同口径）：
 * - VITE_RELAY_URLS 逗号分隔可覆盖（开发可指 ws://localhost:8787）；
 * - 未配置时缺省 wss://mapp.7zan.com/relay——桌面包/生产构建开箱即跨设备互通
 *   （此前空值回落 BroadcastChannel 只在同浏览器进程内互通，PC 与网页互相看不见）；
 * - 显式填 local 回落 BroadcastChannel（仅同浏览器多标签联调用，界面上有可见提示）。
 */
const DEFAULT_RELAY_URLS = ['wss://mapp.7zan.com/relay']

function parseEnv(): string[] {
  return String(import.meta.env.VITE_RELAY_URLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 有效 relay 地址；空数组 = 本机模式（BroadcastChannel，仅同浏览器互通） */
export function relayUrls(): string[] {
  const raw = parseEnv()
  if (!raw.length) return DEFAULT_RELAY_URLS
  if (raw.length === 1 && raw[0].toLowerCase() === 'local') return []
  return raw
}

/** 本机模式：消息只在同一浏览器进程内互通，跨设备不可达（UI 必须有可见提示） */
export const isLocalMode: boolean = relayUrls().length === 0
