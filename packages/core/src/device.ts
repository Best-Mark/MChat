import { randomBytes, toHex } from './crypto'
import { getSecureStore } from './platform'

/**
 * 设备级标识：区分「同一身份的多台设备」（换设备迁移场景）。
 * 聊天寻址用 DID，传输/发现用设备地址（addr），同 DID 的两台设备互不混淆。
 */
export const DEVICE_KEY = 'nexuschat.device.v1'

/** 每次运行随机：同浏览器多标签页也各不相同，配对码只在本次会话内有效 */
const sessionSalt = toHex(randomBytes(4))

/** 本机安装标识：只存本机，换设备/重装会变 */
export async function getDeviceId(): Promise<string> {
  const store = getSecureStore()
  const existing = await store.getItem(DEVICE_KEY)
  if (existing) return existing
  const id = toHex(randomBytes(8))
  await store.setItem(DEVICE_KEY, id)
  return id
}

/** 设备会话地址 = 安装标识 + 会话盐：发现与传输帧的唯一收发标识 */
export async function getDeviceAddr(): Promise<string> {
  return `${await getDeviceId()}-${sessionSalt}`
}
