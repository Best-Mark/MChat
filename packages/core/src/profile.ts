import { getSecureStore } from './platform'

/**
 * 个人资料（头像 / 昵称）：只存本机安全存储，不经任何服务器；
 * 添加联系人时随公钥二维码点对点交换。退出即焚不销毁（属身份资料层）。
 */
export const PROFILE_KEY = 'nexuschat.profile.v1'

export type Profile = {
  nickname: string
  /** data:image/... 小图，null = 用首字母占位 */
  avatar: string | null
  /** 二维码交换用的小图（比 avatar 更小），null = 二维码只带昵称 */
  avatarQr: string | null
}

export const NICKNAME_MAX = 24
/** 本机安全存储的头像 dataURL 上限 */
export const AVATAR_MAX_CHARS = 128 * 1024
/** 二维码载荷里的头像上限：超出只带昵称，保证二维码可扫 */
export const QR_AVATAR_MAX_CHARS = 2400

export function emptyProfile(): Profile {
  return { nickname: '', avatar: null, avatarQr: null }
}

function sanitizeNickname(nickname: string): string {
  return nickname.trim().replace(/\s+/g, ' ').slice(0, NICKNAME_MAX)
}

function sanitizeAvatar(avatar: string | null | undefined, max: number): string | null {
  if (!avatar) return null
  const v = avatar.trim()
  if (!v) return null
  if (!/^data:image\/(png|jpe?g|webp|gif);base64,/.test(v)) throw new Error('头像格式不正确')
  if (v.length > max) throw new Error('头像过大，请换一张更小的图片')
  return v
}

export function normalizeProfile(input: { nickname?: string; avatar?: string | null; avatarQr?: string | null }): Profile {
  return {
    nickname: sanitizeNickname(input.nickname ?? ''),
    avatar: sanitizeAvatar(input.avatar, AVATAR_MAX_CHARS),
    avatarQr: sanitizeAvatar(input.avatarQr, QR_AVATAR_MAX_CHARS),
  }
}

export async function loadProfile(): Promise<Profile> {
  const raw = await getSecureStore().getItem(PROFILE_KEY)
  if (!raw) return emptyProfile()
  try {
    return normalizeProfile(JSON.parse(raw) as { nickname?: string; avatar?: string | null; avatarQr?: string | null })
  } catch {
    return emptyProfile()
  }
}

export async function saveProfile(input: { nickname?: string; avatar?: string | null; avatarQr?: string | null }): Promise<Profile> {
  const p = normalizeProfile(input)
  await getSecureStore().setItem(PROFILE_KEY, JSON.stringify(p))
  return p
}

export async function clearProfile(): Promise<void> {
  await getSecureStore().removeItem(PROFILE_KEY)
}

/** 二维码里携带的头像：仅小图，超出返回 undefined（只带昵称） */
export function qrAvatarOf(avatarQr: string | null, avatar: string | null): string | undefined {
  const pick = avatarQr && avatarQr.length <= QR_AVATAR_MAX_CHARS ? avatarQr : avatar && avatar.length <= QR_AVATAR_MAX_CHARS ? avatar : null
  return pick ?? undefined
}
