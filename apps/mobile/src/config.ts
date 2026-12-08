/** M1 使用可配置 relay；Android 模拟器请把 localhost 改为 10.0.2.2，真机改为局域网可达地址 */
/** ws:// 仅供开发；生产必须使用 wss://（TLS），iOS 会对非 TLS 域名强制 ATS 拦截 */
export const RELAY_URLS = ['ws://localhost:8787']
