import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Landing } from './components/Landing'
import { ProjectAbout } from './components/ProjectAbout'
import { Onboarding } from './components/Onboarding'
import { ParticleQr } from './components/ParticleQr'
import { QrScanner } from './components/QrScanner'
import { CallOverlay, type CallUi } from './components/CallOverlay'
import { MnemonicWords } from './components/MnemonicWords'
import { CallSession, type CallAction } from '@nexuschat/core/call'
import { WebRtcCall } from './call-rtc'
import { createBackup, importBackup, recordToStored } from '@nexuschat/core/backup'
import { getDeviceAddr } from '@nexuschat/core/device'
import {
  attachMnemonic, changeLockPassword, getLockStatus, passwordStrengthError, setBiometricEnabled, setLocalLock,
  unlockWithBiometric, unlockWithPassword, type LockStatus,
} from '@nexuschat/core/applock'
import { fromB64, randomBytes, toB64, toHex } from '@nexuschat/core/crypto'
import {
  clearPersistedIdentity,
  contactDisplayName,
  contactFromDid,
  contactFromQr,
  identityFingerprint,
  identityQrPayload,
  loadPersistedIdentity,
  parseTransferQr,
  persistIdentity,
  shortDid,
  transferQrPayload,
  type IdentityMaterial,
  type TransferPairing,
} from '@nexuschat/core/identity'
import { emptyProfile, loadProfile, qrAvatarOf, saveProfile, type Profile } from '@nexuschat/core/profile'
import { makeId, openMessage, sealMessage, toStored } from '@nexuschat/core/messaging'
import { bindOutbox, enqueueOutbox } from '@nexuschat/core/outbox'
import { getBiometricStore } from '@nexuschat/core/platform'
import { RelayTransport } from '@nexuschat/core/relay-transport'
import { P2PTransport, type ReceivedFile, type Transport } from '@nexuschat/core/transport'
import type { CallMedia, CallResult, CallSignal, Contact, PlainMessage, StoredMessage } from '@nexuschat/core/types'
import { burnMessages, deleteContact, deleteMessage, listContacts, listMessages, putContact, putMessage, setMessageStatus } from '@nexuschat/core/vault'
import { t, getLang, setLang as setLangMod, onLangChange } from './i18n'
import { APP_VERSION, compareVersions, downloadWithProgress, fetchSiteConfig, fmtBytes, siteConfigUrl, type SiteConfig } from './site-config'
import { isLocalMode, relayUrls } from './relay-urls'

type Tab = 'chats' | 'contacts' | 'me'
type PeerView = { did: string; name: string; addr: string; lastSeen: number }
type Toast = { text: string; kind?: 'ok' | 'error' }

/**
 * 桌面端（Electron 壳）：打开即用，项目主页（落地页）永不出现——
 * 项目说明只在网页主页与原生端「我的 → 关于」里，应用其余界面一律直接使用。
 * Electron UA 含 "Electron/x.y.z"；打包壳与 --dev 直连 vite 均命中。
 */
const isDesktopShell = typeof navigator !== 'undefined' && /Electron\//i.test(navigator.userAgent)

const TABS: { id: Tab; icon: string; label: string }[] = [
  { id: 'chats', icon: '◉', label: t('会话') },
  { id: 'contacts', icon: '♙', label: t('联系人') },
  { id: 'me', icon: '◍', label: t('我的') },
]

const timeOf = (ts: number) => new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

/** 识别扫码/粘贴内容，自动分流：联系人名片 → 迁移配对码 → 裸 DID */
function parseScanText(text: string): { kind: 'contact'; contact: Contact } | { kind: 'xfer'; pair: TransferPairing } {
  const raw = text.trim()
  if (raw.startsWith('{')) {
    try {
      return { kind: 'contact', contact: contactFromQr(raw) }
    } catch { /* 按迁移配对码继续试 */ }
  }
  try {
    return { kind: 'xfer', pair: parseTransferQr(raw) }
  } catch { /* 按裸 DID 继续试 */ }
  try {
    return { kind: 'contact', contact: contactFromDid(raw) }
  } catch {
    throw new Error(t('无法识别：不是 NexusChat 联系人名片或设备迁移配对码'))
  }
}

const fmtVoice = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** 微信式居中时间点：同一时间段只在开头显示一次（与上一条间隔 5 分钟即新段） */
const TIME_SEGMENT_GAP_MS = 5 * 60 * 1000
function timeChipOf(ts: number) {
  const d = new Date(ts)
  const now = new Date()
  const same = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  const yest = new Date(now)
  yest.setDate(now.getDate() - 1)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (same(d, now)) return hm
  if (same(d, yest)) return t('昨天 {hm}', { hm })
  if (d.getFullYear() === now.getFullYear()) return t('{month}月{day}日 {hm}', { month: d.getMonth() + 1, day: d.getDate(), hm })
  return t('{year}年{month}月{day}日 {hm}', { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hm })
}

/** 单个附件上限：附件随信封端到端内联传输（与语音同通道），太大顶不住传输与本机存储 */
const MEDIA_MAX_BYTES = 10 * 1024 * 1024

type MediaView = { url: string; kind: 'image' | 'video' | 'file'; name: string; size: number; caption?: string }

const mediaKindOf = (mime?: string, name?: string): MediaView['kind'] => {
  const m = (mime || '').toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  const ext = (name || '').split('.').pop()?.toLowerCase() ?? ''
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif'].includes(ext)) return 'image'
  if (['mp4', 'mov', 'webm', 'm4v'].includes(ext)) return 'video'
  return 'file'
}

const describeBody = (p: PlainMessage) => {
  if (p.kind === 'hello') return p.text || t('我把你添加为联系人了，开始加密对话吧')
  if (p.kind === 'voice') return t('[语音 {dur}]', { dur: fmtVoice(p.voice?.durationMs ?? 0) })
  if (p.kind === 'call') return describeCall(p.call?.result ?? 'completed', p.call?.durationMs ?? 0, p.call?.media ?? 'audio')
  if (p.kind.startsWith('call-')) return '' // 通话信令不进时间线
  if (p.kind === 'media') {
    const m = p.media
    if (!m) return t('[附件]')
    if (!m.dataB64) return t('[媒体] {name}', { name: m.name ?? t('附件') }) // 旧版占位消息：只有文件名没有附件内容
    const k = mediaKindOf(m.mime, m.name)
    return k === 'image' ? t('[图片]') : k === 'video' ? t('[视频]') : t('[文件] {name}', { name: m.name })
  }
  return p.text ?? ''
}

/** 通话摘要展示：双方时间线共用发起方发来的同一条记录（语音/视频分开写，符合当前功能口径） */
const describeCall = (result: CallResult, durationMs: number, media: CallMedia = 'audio') =>
  result === 'completed' ? t(media === 'video' ? '视频通话 · {dur}' : '语音通话 · {dur}', { dur: fmtVoice(durationMs) })
    : result === 'missed' ? t('未接来电')
    : result === 'rejected' ? t('已拒绝')
    : result === 'cancelled' ? t('已取消')
    : result === 'busy' ? t('对方忙线')
    : t('呼叫失败')

const voiceUrlOf = (p: PlainMessage) =>
  p.kind === 'voice' && p.voice
    ? URL.createObjectURL(new Blob([fromB64(p.voice.dataB64) as unknown as BlobPart], { type: p.voice.mime }))
    : undefined

const mediaViewOf = (p: PlainMessage): MediaView | undefined => {
  const m = p.media
  const data = m?.dataB64
  if (p.kind !== 'media' || !m || !data) return undefined
  return {
    url: URL.createObjectURL(new Blob([fromB64(data) as unknown as BlobPart], { type: m.mime || 'application/octet-stream' })),
    kind: mediaKindOf(m.mime, m.name),
    name: m.name,
    size: m.size,
    caption: p.text || undefined,
  }
}

const EMOJIS = ['😀', '😁', '😂', '🤣', '😊', '😍', '😘', '🤔', '😅', '😭', '😎', '👍', '🙏', '💪', '🔥', '✨', '🎉', '❤️', '💙', '🌙', '⭐', '🚀', '☕', '✅']

// ---------- 来消息提醒：系统通知 + 提示音 + 未读角标（细节决定「对方无从知道」） ----------
const notifyPref = {
  get enabled() { return localStorage.getItem('nexuschat.notify') !== 'off' },
  set enabled(v: boolean) { localStorage.setItem('nexuschat.notify', v ? 'on' : 'off') },
}
/** 提示音独立开关（与系统通知分开：关通知仍可只响铃，关响铃仍可弹通知） */
const soundPref = {
  get enabled() { return localStorage.getItem('nexuschat.sound') !== 'off' },
  set enabled(v: boolean) { localStorage.setItem('nexuschat.sound', v ? 'on' : 'off') },
}

let beepCtx: AudioContext | null = null
/** 提示音；video=true 时升调双响区分视频来电（不依赖任何音频文件，零资源） */
function playBeep(video = false) {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    beepCtx = beepCtx || new Ctx()
    const ctx = beepCtx
    if (ctx.state === 'suspended') void ctx.resume()
    const tones = video ? [880, 1100] : [660]
    tones.forEach((freq, i) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      const at = ctx.currentTime + i * 0.22
      gain.gain.setValueAtTime(0.0001, at)
      gain.gain.exponentialRampToValueAtTime(0.12, at + 0.01)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18)
      osc.connect(gain).connect(ctx.destination)
      osc.start(at)
      osc.stop(at + 0.2)
    })
  } catch { /* 无声环境/被浏览器拒绝：不打断收信 */ }
}

/** 系统通知（需用户授权，拒绝/不支持时不打断收信）；提示音走独立开关 */
function notifySystem(title: string, body: string) {
  if (soundPref.enabled) playBeep()
  if (!notifyPref.enabled) return
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, { body, tag: 'nexuschat-msg' })
    } else if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => { /* 用户拒绝也不打断 */ })
    }
  } catch { /* 老 WebView 无 Notification：未读角标与提示音兜底 */ }
}

export default function App() {
  const [booting, setBooting] = useState(true)
  const [bootErr, setBootErr] = useState('')
  const [bootNonce, setBootNonce] = useState(0)
  const [identity, setIdentity] = useState<IdentityMaterial | null>(null)
  const [tab, setTab] = useState<Tab>('chats')
  const [contacts, setContacts] = useState<Contact[]>([])
  const [messages, setMessages] = useState<StoredMessage[]>([])
  const [plain, setPlain] = useState<Record<string, string>>({})
  const [activeChat, setActiveChat] = useState<Contact | null>(null)
  const [draft, setDraft] = useState('')
  const [peers, setPeers] = useState<PeerView[]>([])
  const [toast, setToast] = useState<Toast | null>(null)
  const [sheet, setSheet] = useState<'add' | 'qr' | 'logout' | 'media' | 'lock' | 'profile' | 'identity' | 'xfer' | 'update' | 'alias' | 'mnAttach' | null>(null)
  const [didInput, setDidInput] = useState('')
  const [aliasInput, setAliasInput] = useState('')
  /** 备注编辑：目标联系人 + 草稿（添加时能填，之后随时可改） */
  const [aliasTarget, setAliasTarget] = useState<Contact | null>(null)
  const [aliasDraft, setAliasDraft] = useState('')
  /** 设备迁移：本机会话地址 + 扫到的新设备配对；进入前先选角色 */
  const [devAddr, setDevAddr] = useState('')
  const [pair, setPair] = useState<TransferPairing | null>(null)
  const [scanOpen, setScanOpen] = useState<'add' | 'xfer' | null>(null)
  const [xferRole, setXferRole] = useState<'choose' | 'recv' | 'send'>('choose')
  const [qrNonce, setQrNonce] = useState(() => toHex(randomBytes(4)))
  const [progress, setProgress] = useState(0)
  const [transferId, setTransferId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  /** 媒体发送：两步流（选择 → 预览确认）；已解密附件的展示地址按消息 id 缓存 */
  const [mediaFile, setMediaFile] = useState<File | null>(null)
  const [mediaPreview, setMediaPreview] = useState<{ url: string; kind: MediaView['kind'] } | null>(null)
  const [mediaCaption, setMediaCaption] = useState('')
  const [mediaViews, setMediaViews] = useState<Record<string, MediaView>>({})
  /** 图片全屏查看 */
  const [viewer, setViewer] = useState<string | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [locked, setLocked] = useState(false)
  const [lockBio, setLockBio] = useState(false)
  const [lockStatus, setLockStatus] = useState<LockStatus>({ locked: false, biometric: false })
  const [lockMode, setLockMode] = useState<'set' | 'change' | 'bio'>('set')
  const [unlockPass, setUnlockPass] = useState('')
  const [unlockErr, setUnlockErr] = useState('')
  /** 「忘记密码」两步确认：先展开确认框再执行，防误触清号 */
  const [forgetAsk, setForgetAsk] = useState(false)
  const [pwOld, setPwOld] = useState('')
  const [pw1, setPw1] = useState('')
  const [pw2, setPw2] = useState('')
  const [bioOn, setBioOn] = useState(false)
  const [lockBusy, setLockBusy] = useState(false)
  const [showMnemonic, setShowMnemonic] = useState(false)
  /** 查看助记词二次验证：进入页面须再验一遍本地密码，离开页面即失效 */
  const [mnemonicUnlocked, setMnemonicUnlocked] = useState(false)
  const [mnPass, setMnPass] = useState('')
  const [mnPassErr, setMnPassErr] = useState('')
  const [mnBusy, setMnBusy] = useState(false)
  /** 登录后一次性补录助记词（存量身份未留存的补救通道）：sheet 录入表单 */
  const [mnAttachText, setMnAttachText] = useState('')
  const [mnAttachPass, setMnAttachPass] = useState('')
  const [mnAttachErr, setMnAttachErr] = useState('')
  const [mnAttachBusy, setMnAttachBusy] = useState(false)
  /** 退出登录确认：必须手动输入指定短语（不接受粘贴）才能点确认 */
  const [logoutAck, setLogoutAck] = useState('')
  /** 个人资料（头像/昵称）：只存本机，随公钥二维码点对点交换 */
  const [profile, setProfile] = useState<Profile>(emptyProfile())
  const [profileDraft, setProfileDraft] = useState<Profile>(emptyProfile())
  const avatarFileRef = useRef<HTMLInputElement | null>(null)
  const mediaInputRef = useRef<HTMLInputElement | null>(null)
  /** 桌面端（Electron）以 ?app=1 启动直达应用本体，不经过落地页 */
  const [entered, setEntered] = useState(() => {
    if (isDesktopShell) return true
    try { return new URLSearchParams(window.location.search).has('app') } catch { return false }
  })
  /** 「检查更新」弹层：站点配置（公告/版本）+ 安装包下载进度 */
  const [siteCfg, setSiteCfg] = useState<SiteConfig | null>(null)
  const [siteCfgErr, setSiteCfgErr] = useState('')
  const [dl, setDl] = useState<{ done: number; total: number | null } | null>(null)
  const dlAbort = useRef<AbortController | null>(null)
  /** 「我的」二级页：菜单层级，点进去再操作 */
  const [subView, setSubView] = useState<'backup' | 'transfer' | 'about' | 'identity' | 'mnemonic' | 'password' | 'notify' | null>(null)
  const [inputMode, setInputMode] = useState<'text' | 'voice'>('text')
  const [emojiOpen, setEmojiOpen] = useState(false)
  const [recording, setRecording] = useState(false)
  const [recMs, setRecMs] = useState(0)
  const [recCancel, setRecCancel] = useState(false)
  const [voiceUrls, setVoiceUrls] = useState<Record<string, string>>({})
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('nexuschat.theme')
      if (saved === 'light' || saved === 'dark') return saved
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    } catch {
      return 'dark'
    }
  })

  /** 生物识别存储由移动端注入；Web 端默认没有，界面自动隐藏相关选项 */
  const bioCapable = getBiometricStore() !== null
  /** 按住说话需要浏览器录音能力 */
  const voiceCapable = typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia
  const callCapable = typeof RTCPeerConnection !== 'undefined' && !!navigator.mediaDevices?.getUserMedia

  const transport = useRef<Transport | null>(null)
  const identityRef = useRef<IdentityMaterial | null>(null)
  const contactsRef = useRef<Contact[]>([])
  /** 已处理过的信封 id：补发/重复投递幂等，不重复入库与提示 */
  const seenIds = useRef<Set<string>>(new Set())
  /** 会话已读水位（localStorage 持久化）：未读角标与标题提醒的依据 */
  const [lastRead, setLastRead] = useState<Record<string, number>>(() => {
    try { return JSON.parse(localStorage.getItem('nexuschat.lastRead') || '{}') as Record<string, number> } catch { return {} }
  })
  const lastReadRef = useRef(lastRead)
  const activeChatRef = useRef<Contact | null>(null)
  /** 通知开关（notifyPref 落 localStorage）；tick 仅用于触发重渲染 */
  const [notifyTick, setNotifyTick] = useState(0)
  /** 语言切换后强制重渲染（t() 非响应式，靠订阅 onLangChange 触发）；挂载时补一刷防英文字典晚到 */
  const [, setLangTick] = useState(0)
  useEffect(() => {
    setLangTick((n) => n + 1)
    return onLangChange(() => setLangTick((n) => n + 1))
  }, [])
  /** 通话：纯逻辑状态机 + WebRTC 媒体适配器（信令走消息信封，媒体走 P2P） */
  const callRef = useRef<CallSession | null>(null)
  const rtcRef = useRef<WebRtcCall | null>(null)
  /** RTC 适配器尚未建立时先到的远端 ICE 候选（接听前/重建前），ensureRtc 时移交 */
  const pendingIceRef = useRef<string[]>([])
  const [callUi, setCallUi] = useState<CallUi | null>(null)
  /** 来电振铃：每 2 秒一响，跟随「消息提示音」开关；视频来电升调双响；接听/挂断即停 */
  useEffect(() => {
    if (callUi?.state !== 'ringing-in') return
    const video = callUi?.media === 'video'
    const beep = () => { if (soundPref.enabled) playBeep(video) }
    beep()
    const id = setInterval(beep, 2000)
    return () => clearInterval(id)
  }, [callUi?.state, callUi?.media])
  useEffect(() => { lastReadRef.current = lastRead; localStorage.setItem('nexuschat.lastRead', JSON.stringify(lastRead)) }, [lastRead])
  useEffect(() => { activeChatRef.current = activeChat }, [activeChat])
  /** 未读总数 = 对端发来且超过已读水位的消息 */
  const totalUnread = useMemo(
    () => messages.reduce((n, m) => n + (m.direction === 'in' && m.ts > (lastRead[m.chatDid] || 0) ? 1 : 0), 0),
    [messages, lastRead],
  )
  useEffect(() => {
    document.title = totalUnread ? `(${totalUnread}) NexusChat` : 'NexusChat'
  }, [totalUnread])
  const chatScroll = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const recRef = useRef<{ recorder: MediaRecorder; stream: MediaStream; startedAt: number; cancelled: boolean; to: string } | null>(null)
  const recTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const talkStartY = useRef(0)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const showToast = useCallback((text: string, kind?: Toast['kind']) => {
    setToast({ text, kind })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 3600)
  }, [])

  const addLog = useCallback((line: string) => setLog((prev) => [`${timeOf(Date.now())} ${line}`, ...prev].slice(0, 8)), [])

  /** 图片全屏查看：Esc 关闭 */
  useEffect(() => {
    if (!viewer) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setViewer(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewer])

  const refreshPlain = useCallback(async (ms: StoredMessage[], me: IdentityMaterial, cs: Contact[]) => {
    const map: Record<string, string> = {}
    const urls: Record<string, string> = {}
    const medias: Record<string, MediaView> = {}
    for (const m of ms) {
      try {
        const contact = cs.find((c) => c.did === m.chatDid)
        // 收件人公钥：out 消息看对方（未加好友时从 DID 推导，否则自己的发送记录读不回来）；in 消息信封自带
        const peerX = m.direction === 'out'
          ? (contact?.xPub ?? (() => { try { return contactFromDid(m.chatDid).xPub } catch { return undefined } })())
          : m.envelope.fromX
        if (!peerX) throw new Error('no peer key')
        const p = await openMessage(m.envelope, me, peerX, contact?.edPub)
        map[m.id] = describeBody(p)
        const url = voiceUrlOf(p)
        if (url) urls[m.id] = url
        const mv = mediaViewOf(p)
        if (mv) medias[m.id] = mv
      } catch {
        map[m.id] = t('[无法解密 · 密钥不可用]')
      }
    }
    setPlain(map)
    setVoiceUrls(urls)
    setMediaViews(medias)
  }, [])

  const reload = useCallback(async (me: IdentityMaterial) => {
    // 用新身份读取旧库时解密会失败，按空库处理，避免启动卡死
    let cs: Contact[] = []
    let ms: StoredMessage[] = []
    try {
      cs = await listContacts(me.vaultKey)
      ms = await listMessages(me.vaultKey)
    } catch {
      cs = []
      ms = []
    }
    // 自愈：清掉「把自己误加成联系人」产生的自发自收脏数据（幂等，含历史存量）
    for (const c of cs) if (c.did === me.did) await deleteContact(c.did)
    for (const m of ms) if (m.chatDid === me.did) await deleteMessage(m.id)
    cs = cs.filter((c) => c.did !== me.did)
    ms = ms.filter((m) => m.chatDid !== me.did)
    contactsRef.current = cs
    seenIds.current = new Set(ms.map((m) => m.id))
    setContacts(cs)
    setMessages(ms)
    await refreshPlain(ms, me, cs)
  }, [refreshPlain])

  const bootstrap = useCallback(async (me: IdentityMaterial) => {
    identityRef.current = me
    setIdentity(me)
    // 登录后一次性补录：存量身份未留存助记词时提示录入（可跳过，下次登录再提示）
    if (!me.mnemonic) {
      setMnAttachText('')
      setMnAttachPass('')
      setMnAttachErr('')
      setSheet('mnAttach')
    }
    setProfile(await loadProfile())
    const addr = await getDeviceAddr()
    setDevAddr(addr)
    await reload(me)
    if (!transport.current) {
      const deviceName = t('设备-{id}', { id: addr.slice(-6).toUpperCase() })
      const urls = relayUrls()
      const tp: Transport = urls.length
        ? new RelayTransport(me.did, deviceName, urls, undefined, addr)
        : new P2PTransport(me.did, deviceName, addr)
      transport.current = tp
      bindOutbox(tp, me.vaultKey) // ACK 出队 + 对端上线自动补发未确认信封
      if (!callRef.current) {
        // 通话状态机：信令经消息密文信道收发，媒体由 WebRTC 适配器接管
        callRef.current = new CallSession({ selfDid: me.did, onAction: (a) => handleCallAction(a) })
      }
      tp.onAck((id) => { void setMessageStatus(id, 'delivered', me.vaultKey) }) // 回执 → 已送达
      tp.onPeers((list) => setPeers(list))
      tp.onEnvelope(async (env) => {
        const self = identityRef.current
        if (!self || env.to !== self.did) return
        if (env.from === self.did) return // 自发自收回显：发出的一份已在时间线，绝不当「收到」再存
        if (env.id) {
          if (seenIds.current.has(env.id)) return // 补发/重复投递幂等
          seenIds.current.add(env.id)
        }
        // 陌生人消息不再静默丢弃：从 did 解析对方公钥验签解密，进「陌生人会话」
        const known = contactsRef.current.find((c) => c.did === env.from)
        let from = known
        if (!from) {
          try { from = contactFromDid(env.from) } catch { return }
        }
        try {
          const body = await openMessage(env, self, from.xPub, from.edPub)
          if (body.kind === 'call-offer' || body.kind === 'call-answer' || body.kind === 'call-ice' || body.kind === 'call-bye' || body.kind === 'call-busy') {
            handleCallSignal(body) // 通话信令：进状态机，不入库、不进时间线
            return
          }
          const stored = toStored(env, 'in', body.media?.cid)
          await putMessage(stored, self.vaultKey)
          setMessages((prev) => [...prev, stored])
          setPlain((prev) => ({ ...prev, [stored.id]: describeBody(body) }))
          const url = voiceUrlOf(body)
          if (url) setVoiceUrls((prev) => ({ ...prev, [stored.id]: url }))
          const mvIn = mediaViewOf(body)
          if (mvIn) setMediaViews((prev) => ({ ...prev, [stored.id]: mvIn }))
          const label = contactDisplayName(from)
          const inActive = activeChatRef.current?.did === env.from
          if (inActive) {
            // 正在本会话：即时算已读，不弹打扰
            setLastRead((prev) => ({ ...prev, [env.from]: Date.now() }))
          } else if (body.kind === 'call') {
            // 通话摘要：未接来电单独提醒；已接通/已挂断的记录不打扰（通话刚结束）
            if (body.call?.result === 'missed') {
              showToast(`${label} · ${t('未接来电')}`, 'ok')
              notifySystem(t('未接来电'), `${label} · ${t('语音通话')}`)
            }
          } else if (body.kind === 'hello') {
            showToast(t('{name} 把你添加为联系人', { name: label }), 'ok')
            notifySystem(t('新的联系人'), t('{name} 把你添加为联系人了', { name: label }))
          } else if (!known) {
            showToast(t('{name} 发来消息 · 未添加为联系人', { name: label }), 'ok')
            notifySystem(t('新联系人来信'), `${label}：${describeBody(body)}`)
          } else {
            showToast(t('收到 {name} 的消息', { name: label }), 'ok')
            notifySystem(t('收到 {name} 的消息', { name: label }), describeBody(body))
          }
        } catch {
          showToast(t('收到一条无法解密的消息'), 'error')
        }
      })
      tp.onFile(async (file: ReceivedFile) => {
        const self = identityRef.current
        if (!self) return
        if (file.to !== self.did) {
          showToast(t('安全警告：身份不匹配，接收被拒绝'), 'error')
          addLog(t('拒绝接收：身份不匹配'))
          return
        }
        const result = await importBackup(file.bytes, self)
        if (!result.ok) {
          showToast(result.message, 'error')
          addLog(t('导入失败：{code}', { code: result.code }))
          return
        }
        for (const record of result.records) await putMessage(recordToStored(record, self.did), self.vaultKey)
        await reload(self)
        showToast(t('已通过{mode}导入 {n} 条消息', { mode: file.mode === 'lan' ? t('局域网') : t('蓝牙'), n: result.records.length }), 'ok')
        addLog(t('接收完成：{n} 条消息', { n: result.records.length }))
      })
      tp.start()
    }
    setBooting(false)
  }, [addLog, reload, showToast])

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const status = await getLockStatus()
        if (!alive) return
        if (status.locked) {
          setLockBio(status.biometric)
          setLocked(true)
          setBooting(false)
          if (status.biometric) {
            const id = await unlockWithBiometric()
            if (!alive || !id) return
            setBooting(true)
            await bootstrap(id)
            setLocked(false)
          }
          return
        }
        const restored = await loadPersistedIdentity()
        if (!alive) return
        if (restored) await bootstrap(restored)
        else setBooting(false)
      } catch (e) {
        if (!alive) return
        setBooting(false)
        setBootErr((e as Error).message || t('启动失败，请重试'))
      }
    })()
    return () => {
      alive = false
      transport.current?.stop()
      transport.current = null
    }
  }, [bootstrap, bootNonce])

  useEffect(() => {
    if (identity) void getLockStatus().then(setLockStatus).catch(() => showToast(t('本地密码状态刷新失败'), 'error'))
  }, [identity, showToast])

  // 深浅色主题：默认跟随系统，手动切换后记住选择
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('nexuschat.theme', theme)
    } catch { /* 隐私模式等存储不可用时，仅本次会话生效 */ }
  }, [theme])

  // 迁移配对码动态轮换：码面定时更新，截屏即过期
  useEffect(() => {
    if (subView !== 'transfer' || xferRole !== 'recv') return
    const timer = window.setInterval(() => setQrNonce(toHex(randomBytes(4))), 9000)
    return () => window.clearInterval(timer)
  }, [subView, xferRole])

  // 配对码内容按 nonce 轮换；ts 不进依赖，避免每次渲染都重排沙粒
  const pairPayload = useMemo(
    () => (devAddr && identity ? transferQrPayload(identity, t('设备-{id}', { id: devAddr.slice(-6).toUpperCase() }), devAddr, qrNonce) : 'nexuschat'),
    [identity, devAddr, qrNonce],
  )

  // 新消息自动滚到底部
  useEffect(() => {
    const el = chatScroll.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, plain, voiceUrls, activeChat])

  // 输入框清空后恢复单行高度
  useEffect(() => {
    if (!draft && composerRef.current) composerRef.current.style.height = 'auto'
  }, [draft])

  async function submitUnlock() {
    if (lockBusy || !unlockPass) return
    setLockBusy(true)
    setUnlockErr('')
    setBooting(true)
    try {
      const id = await unlockWithPassword(unlockPass)
      if (!id) {
        setBooting(false)
        setUnlockErr(t('密码错误，请重试'))
        return
      }
      await bootstrap(id)
      setLocked(false)
      setUnlockPass('')
    } catch (e) {
      setBooting(false)
      setUnlockErr((e as Error).message || t('解锁失败，请重试'))
    } finally {
      setLockBusy(false)
    }
  }

  /** 查看助记词前的本地密码验证（与解锁同一校验源）；通过后本次停留期间有效 */
  async function submitMnemonicVerify() {
    if (mnBusy || !mnPass) return
    setMnBusy(true)
    setMnPassErr('')
    try {
      const id = await unlockWithPassword(mnPass)
      if (!id) {
        setMnPassErr(t('密码错误，请重试'))
        return
      }
      setMnemonicUnlocked(true)
      setShowMnemonic(false) // 验证通过默认打码，点「显示」再露词
      setMnPass('')
    } catch (e) {
      setMnPassErr((e as Error).message || t('验证失败，请重试'))
    } finally {
      setMnBusy(false)
    }
  }

  /** 补录助记词：必须与当前身份同源才收录；已启用本地密码时随锁封装，绝不留明文 */
  async function submitMnemonicAttach() {
    if (mnAttachBusy || !mnAttachText.trim()) return
    setMnAttachBusy(true)
    setMnAttachErr('')
    try {
      await attachMnemonic(mnAttachText, lockStatus.locked ? mnAttachPass : undefined)
      const words = mnAttachText.trim().replace(/\s+/g, ' ')
      if (identity) setIdentity({ ...identity, mnemonic: words })
      setMnAttachText('')
      setMnAttachPass('')
      setSheet(null)
      showToast(t('助记词已保存到这台设备'), 'ok')
    } catch (e) {
      setMnAttachErr((e as Error).message || t('验证失败，请重试'))
    } finally {
      setMnAttachBusy(false)
    }
  }

  /** 通知/提示音开关：子页与「我的」入口共用同一处理，避免两处口径漂移 */
  function toggleNotifyPref() {
    const next = !notifyPref.enabled
    notifyPref.enabled = next
    if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => { /* 拒绝则只留提示音 */ })
    }
    showToast(next ? t('消息通知已开启') : t('消息通知已关闭'), 'ok')
    setNotifyTick((n) => n + 1)
  }

  function toggleSoundPref() {
    const next = !soundPref.enabled
    soundPref.enabled = next
    if (next) playBeep() // 开启即时试听，确认音量环境
    showToast(next ? t('消息提示音已开启') : t('消息提示音已关闭'), 'ok')
    setNotifyTick((n) => n + 1)
  }

  async function bioUnlock() {
    if (lockBusy) return
    setLockBusy(true)
    setUnlockErr('')
    setBooting(true)
    try {
      const id = await unlockWithBiometric()
      if (!id) {
        setBooting(false)
        setUnlockErr(t('生物识别未通过，请输入密码'))
        return
      }
      await bootstrap(id)
      setLocked(false)
    } catch (e) {
      setBooting(false)
      setUnlockErr((e as Error).message || t('解锁失败，请重试'))
    } finally {
      setLockBusy(false)
    }
  }

  async function forgetLock() {
    try {
      await clearPersistedIdentity()
    } catch (e) {
      showToast(t('清除失败：{msg}', { msg: (e as Error).message }), 'error')
      return
    }
    setLocked(false)
    setLockBio(false)
    setLockStatus({ locked: false, biometric: false })
    setUnlockPass('')
    setUnlockErr('')
    setForgetAsk(false)
    showToast(t('本地密码与身份已清除，请用助记词重新导入'), 'ok')
  }

  function openLockSheet(mode: 'set' | 'change' | 'bio') {
    setLockMode(mode)
    setPwOld('')
    setPw1('')
    setPw2('')
    setBioOn(false)
    setSheet('lock')
  }

  /** 头像压成正方形小图：160px 本机展示、64px 二维码交换 */
  async function compressAvatar(file: File, size: number, quality: number): Promise<string> {
    const url = URL.createObjectURL(file)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error(t('图片读取失败')))
        el.src = url
      })
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error(t('当前环境不支持图片处理'))
      const side = Math.min(img.width, img.height)
      ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size)
      return canvas.toDataURL('image/jpeg', quality)
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  async function pickAvatarFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const [avatar, avatarQr] = await Promise.all([compressAvatar(file, 160, 0.82), compressAvatar(file, 64, 0.7)])
      setProfileDraft((p) => ({ ...p, avatar, avatarQr }))
    } catch (err) {
      showToast((err as Error).message, 'error')
    }
  }

  async function saveProfileForm() {
    if (lockBusy) return
    setLockBusy(true)
    try {
      const saved = await saveProfile(profileDraft)
      setProfile(saved)
      setProfileDraft(saved)
      setSheet(null)
      showToast(t('资料已保存在本机'), 'ok')
    } catch (e) {
      showToast((e as Error).message, 'error')
    } finally {
      setLockBusy(false)
    }
  }

  async function submitLockForm() {
    if (lockBusy) return
    setLockBusy(true)
    try {
      if (lockMode === 'set') {
        const strengthError = passwordStrengthError(pw1)
        if (strengthError) throw new Error(strengthError)
        if (pw1 !== pw2) throw new Error(t('两次输入的密码不一致'))
        await setLocalLock(pw1, bioCapable && bioOn)
        showToast(t('本地密码已设置，下次启动需解锁'), 'ok')
      } else if (lockMode === 'change') {
        const strengthError = passwordStrengthError(pw1)
        if (strengthError) throw new Error(strengthError)
        if (pw1 !== pw2) throw new Error(t('两次输入的密码不一致'))
        await changeLockPassword(pwOld, pw1)
        showToast(t('本地密码已修改'), 'ok')
      } else {
        await setBiometricEnabled(pwOld, !lockStatus.biometric)
        showToast(lockStatus.biometric ? t('已关闭生物识别解锁') : t('已启用生物识别解锁'), 'ok')
      }
      setSheet(null)
      setLockStatus(await getLockStatus())
    } catch (e) {
      showToast((e as Error).message, 'error')
    } finally {
      setLockBusy(false)
    }
  }

  /** 按住说话：录音随信封端到端发送；上滑 60px 取消 */
  async function startTalk(e: ReactPointerEvent<HTMLButtonElement>) {
    if (busy || recording || !activeChat || !voiceCapable) return
    e.preventDefault()
    talkStartY.current = e.clientY
    setRecCancel(false)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const recorder = new MediaRecorder(stream)
      const chunks: Blob[] = []
      recorder.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data) }
      recorder.onstop = () => {
        void (async () => {
          stream.getTracks().forEach((trk) => trk.stop())
          if (recTimer.current) { clearInterval(recTimer.current); recTimer.current = null }
          const state = recRef.current
          recRef.current = null
          setRecording(false)
          if (!state || state.cancelled) return
          try {
            const durationMs = Date.now() - state.startedAt
            if (durationMs < 500) { showToast(t('说话时间太短，未发送'), 'error'); return }
            const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
            const dataB64 = toB64(new Uint8Array(await blob.arrayBuffer()))
            const me = identityRef.current
            const peer = contactsRef.current.find((c) => c.did === state.to)
            if (!me || !peer) { showToast(t('联系人已不存在，语音未发送'), 'error'); return }
            await sendMessage({
              kind: 'voice',
              from: me.did,
              to: state.to,
              voice: { dataB64, mime: blob.type || 'audio/webm', durationMs },
              ts: Date.now(),
            }, peer)
          } catch (e) {
            showToast(t('语音发送失败：{msg}', { msg: (e as Error).message }), 'error')
          }
        })()
      }
      recRef.current = { recorder, stream, startedAt: Date.now(), cancelled: false, to: activeChat.did }
      recorder.start()
      setRecording(true)
      setRecMs(0)
      recTimer.current = setInterval(() => {
        if (recRef.current) setRecMs(Date.now() - recRef.current.startedAt)
      }, 200)
    } catch {
      showToast(t('无法访问麦克风，请检查浏览器权限'), 'error')
    }
  }

  function moveTalk(e: ReactPointerEvent<HTMLButtonElement>) {
    const state = recRef.current
    if (!state) return
    const cancel = e.clientY < talkStartY.current - 60
    if (cancel !== state.cancelled) {
      state.cancelled = cancel
      setRecCancel(cancel)
    }
  }

  function stopTalk() {
    const state = recRef.current
    if (!state) return
    try {
      state.recorder.stop()
    } catch {
      // 录音器未就绪时忽略，onstop 不会触发
    }
  }

  async function sendMessage(body: PlainMessage, target?: Contact): Promise<boolean> {
    const peer = target ?? activeChat
    if (!identity || !peer) return false
    setBusy(true)
    try {
      const env = await sealMessage(body, identity, peer.xPub)
      const stored = toStored(env, 'out', body.media?.cid)
      await putMessage(stored, identity.vaultKey)
      seenIds.current.add(stored.id) // 自己发出的 id 立即登记，回显/补发同 id 不再二次入库
      await enqueueOutbox(env, identity.vaultKey) // 先入队再发：对端不在线排队，ACK 后出队
      transport.current?.sendEnvelope(env)
      setMessages((prev) => [...prev, stored])
      setPlain((prev) => ({ ...prev, [stored.id]: describeBody(body) }))
      const url = voiceUrlOf(body)
      if (url) setVoiceUrls((prev) => ({ ...prev, [stored.id]: url }))
      const mvOut = mediaViewOf(body)
      if (mvOut) setMediaViews((prev) => ({ ...prev, [stored.id]: mvOut }))
      setSheet(null)
      return true
    } catch (e) {
      showToast((e as Error).message, 'error')
      return false
    } finally {
      setBusy(false)
    }
  }

  function sendText() {
    if (!identity || !activeChat || !draft.trim()) return
    const text = draft.trim()
    setDraft('')
    void sendMessage({ kind: 'text', from: identity.did, to: activeChat.did, text, ts: Date.now() }).then((ok) => {
      if (!ok) setDraft((d) => d || text) // 发送失败把原文放回输入框，不丢内容
    })
  }

  // ---------- 语音通话：信令走密文信封（不入补发队列），媒体走 WebRTC 直连 ----------

  function peerOf(did: string): Contact | null {
    return contactsRef.current.find((c) => c.did === did) ?? (() => { try { return contactFromDid(did) } catch { return null } })()
  }

  /** 通话信令：加密发送、不过出站队列——过期的呼叫补发只会打扰 */
  async function sendCallSignal(to: string, kind: 'call-offer' | 'call-answer' | 'call-ice' | 'call-bye' | 'call-busy', signal: CallSignal) {
    const self = identityRef.current
    const peer = peerOf(to)
    if (!self || !peer) return
    try {
      const body: PlainMessage = { kind, from: self.did, to, callSignal: signal, ts: Date.now() }
      const env = await sealMessage(body, self, peer.xPub)
      transport.current?.sendEnvelope(env)
    } catch (e) {
      showToast(t('呼叫失败'), 'error')
      addLog(t('呼叫失败：{msg}', { msg: (e as Error).message }))
    }
  }

  /** 通话摘要（仅发起方发）：普通消息落双方时间线，对端离线走补发队列 */
  async function sendCallSummary(to: string, result: CallResult, durationMs: number, media: CallSignal['media']) {
    const self = identityRef.current
    const peer = peerOf(to)
    if (!self || !peer) return
    try {
      const body: PlainMessage = { kind: 'call', from: self.did, to, call: { result, durationMs, media }, ts: Date.now() }
      const env = await sealMessage(body, self, peer.xPub)
      const stored = toStored(env, 'out')
      await putMessage(stored, self.vaultKey)
      await enqueueOutbox(env, self.vaultKey) // 摘要可补发：对端离线也能收到通话记录
      transport.current?.sendEnvelope(env)
      setMessages((prev) => [...prev, stored])
      setPlain((prev) => ({ ...prev, [stored.id]: describeBody(body) }))
    } catch (e) {
      showToast(t('呼叫失败'), 'error')
    }
  }

  function ensureRtc(): WebRtcCall {
    if (rtcRef.current) return rtcRef.current
    rtcRef.current = new WebRtcCall({
      onConnected: () => callRef.current?.notifyConnected(),
      onFailed: () => callRef.current?.notifyFailed(),
      onLocalCandidate: (c) => callRef.current?.notifyLocalCandidate(c),
      onCameraUnavailable: () => {
        showToast(t('摄像头不可用，已转为语音通话'), 'error')
        setCallUi((p) => (p ? { ...p, videoOn: false, hasVideo: false } : p))
      },
      onRemoteTrack: () => setCallUi((p) => (p ? { ...p } : p)), // 触发重渲染以绑定远端视频
    })
    // 适配器建立前先到的远端候选：交给 WebRtcCall 的远端描述缓冲
    const early = pendingIceRef.current.splice(0)
    for (const c of early) void rtcRef.current.addCandidate(c)
    return rtcRef.current
  }

  /** CallSession 的全部宿主动作：信令发送 / 摘要 / 媒体适配 / UI 同步 */
  function handleCallAction(a: CallAction) {
    switch (a.type) {
      case 'signal':
        void sendCallSignal(a.to, a.kind, a.signal)
        break
      case 'summary':
        void sendCallSummary(a.to, a.result, a.durationMs, a.media)
        break
      case 'need-offer':
        ensureRtc().startAsCaller(a.media)
          .then((sdp) => callRef.current?.provideOffer(a.sessionId, sdp))
          .catch(() => {
            showToast(t('无法访问麦克风，请检查浏览器权限'), 'error')
            callRef.current?.notifyFailed()
          })
        break
      case 'need-answer':
        ensureRtc().acceptOffer(a.sdp, a.media)
          .then((sdp) => callRef.current?.provideAnswer(a.sessionId, sdp))
          .catch(() => {
            showToast(t('无法访问麦克风，请检查浏览器权限'), 'error')
            callRef.current?.notifyFailed()
          })
        break
      case 'apply-answer':
        void rtcRef.current?.applyAnswer(a.sdp).catch(() => callRef.current?.notifyFailed())
        break
      case 'apply-candidate':
        // 适配器可能尚未建立（被叫接听前）：先缓存，ensureRtc 时移交，绝不静默丢弃
        if (rtcRef.current) void rtcRef.current.addCandidate(a.candidate)
        else pendingIceRef.current.push(a.candidate)
        break
      case 'state': {
        if (a.state === 'idle') break
        const peer = peerOf(a.peer)
        setCallUi((prev) => {
          const samePeer = prev?.peerDid === a.peer
          // 视频能力取适配器真实状态：摄像头不可用降级后，后续 state 动作不得把视频按钮复活
          const rtc = rtcRef.current
          // 媒体尚未取到时不能把 hasVideo=false 当成摄像头不可用（startCall 会先建 RTC 再 emit state）
          const capable = a.media !== 'video'
            ? false
            : rtc && rtc.mediaReady ? rtc.hasVideo : (samePeer ? (prev?.hasVideo ?? true) : true)
          return {
            state: a.state as CallUi['state'],
            peerDid: a.peer,
            peerName: peer ? contactDisplayName(peer) : shortDid(a.peer),
            avatar: peer?.avatar,
            role: a.role,
            media: a.media,
            muted: samePeer ? (prev?.muted ?? false) : false,
            videoOn: capable && (samePeer ? (prev?.videoOn ?? true) : true),
            hasVideo: capable,
            startedAt: a.state === 'in-call' ? Date.now() : (samePeer ? (prev?.startedAt ?? 0) : 0),
          }
        })
        break
      }
      case 'ended':
        rtcRef.current?.close()
        rtcRef.current = null
        pendingIceRef.current = []
        setCallUi(null)
        showToast(describeCall(a.reason, a.durationMs, a.media), a.reason === 'completed' ? 'ok' : undefined)
        break
      case 'error':
        showToast(a.message, 'error')
        break
    }
  }

  /** 收到通话信令：交状态机，不落时间线 */
  function handleCallSignal(body: PlainMessage) {
    const s = body.callSignal
    const call = callRef.current
    if (!s || !call) return
    if (body.kind === 'call-offer') {
      // 来电先建媒体适配器：振铃期间 trickling 的远端候选才能进 WebRtcCall 的缓冲，接听后直接用
      ensureRtc()
      call.onOffer(body.from, s)
    } else if (body.kind === 'call-answer') call.onAnswer(body.from, s)
    else if (body.kind === 'call-ice') call.onIce(body.from, s)
    else if (body.kind === 'call-bye') call.onBye(body.from, s)
    else if (body.kind === 'call-busy') call.onBusy(body.from, s)
  }

  function startCall(media: CallMedia) {
    const peer = activeChat
    if (!identity || !peer) return
    if (!callCapable) {
      showToast(t('当前环境不支持通话，可发送语音消息'), 'error')
      return
    }
    if (callRef.current?.busy) {
      showToast(t('已有通话进行中'), 'error')
      return
    }
    ensureRtc()
    callRef.current?.startCall(peer.did, media)
  }
  const startVoiceCall = () => startCall('audio')
  const startVideoCall = () => startCall('video')

  function toggleVideo() {
    const rtc = rtcRef.current
    if (!rtc || !rtc.hasVideo) return
    const next = !rtc.isVideoEnabled
    rtc.setVideoEnabled(next)
    setCallUi((p) => (p ? { ...p, videoOn: next } : p))
  }
  async function switchCamera() {
    const ok = await rtcRef.current?.switchCamera()
    if (ok === false) showToast(t('设备不支持切换摄像头'), 'error')
  }

  function clearMediaPick() {
    if (mediaPreview) URL.revokeObjectURL(mediaPreview.url)
    setMediaFile(null)
    setMediaPreview(null)
    setMediaCaption('')
  }

  function pickMedia(kind: 'image' | 'video' | 'file') {
    const el = mediaInputRef.current
    if (!el) return
    el.accept = kind === 'image' ? 'image/*' : kind === 'video' ? 'video/*' : ''
    el.value = ''
    el.click()
  }

  function onMediaPicked(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    if (f.size > MEDIA_MAX_BYTES) {
      showToast(t('附件过大（{size}），单个附件上限 {max}', { size: fmtBytes(f.size), max: fmtBytes(MEDIA_MAX_BYTES) }), 'error')
      return
    }
    setMediaFile(f)
    setMediaCaption('')
    setMediaPreview({ url: URL.createObjectURL(f), kind: mediaKindOf(f.type, f.name) })
  }

  function sendMedia() {
    if (!identity || !activeChat || !mediaFile) return
    const file = mediaFile
    const caption = mediaCaption.trim()
    void (async () => {
      let dataB64: string
      try {
        dataB64 = toB64(new Uint8Array(await file.arrayBuffer()))
      } catch (e) {
        showToast(t('读取附件失败：{msg}', { msg: (e as Error).message }), 'error')
        return
      }
      const ok = await sendMessage({
        kind: 'media',
        from: identity.did,
        to: activeChat.did,
        media: { name: file.name || t('附件'), size: file.size, mime: file.type || 'application/octet-stream', dataB64 },
        text: caption || undefined,
        ts: Date.now(),
      })
      if (ok) clearMediaPick()
    })()
  }

  async function addContact() {
    if (!identity) return
    let contact: Contact
    try {
      const parsed = didInput.trim().startsWith('{') ? contactFromQr(didInput.trim()) : contactFromDid(didInput.trim())
      contact = aliasInput.trim() ? { ...parsed, alias: aliasInput.trim() } : parsed
      if (contact.did === identity.did) throw new Error(t('不能添加自己为联系人'))
    } catch (e) {
      showToast((e as Error).message, 'error')
      return
    }
    try {
      const existed = contacts.some((c) => c.did === contact.did)
      await putContact(contact, identity.vaultKey)
      await reload(identity)
      // 握手：添加即告知对方（对方未加你时也能在陌生人会话看到），离线由 outbox 补发
      if (!existed) {
        void sendMessage({ kind: 'hello', from: identity.did, to: contact.did, text: t('我把你添加为联系人了，开始加密对话吧'), ts: Date.now() }, contact)
      }
    } catch (e) {
      showToast(t('添加失败：{msg}', { msg: (e as Error).message }), 'error')
      return // 弹层保持打开，输入不丢
    }
    showToast(t('已添加联系人 {name}', { name: contactDisplayName(contact) }), 'ok')
    setSheet(null)
    setDidInput('')
    setAliasInput('')
  }

  async function downloadBackup() {
    if (!identity || exportBusy) return
    setExportBusy(true)
    try {
      const { bytes, filename } = await createBackup(messages, identity)
      const blob = new Blob([bytes as BlobPart], { type: 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
      showToast(t('已导出 {n} 条消息（不含任何密钥）', { n: messages.length }), 'ok')
    } catch (e) {
      showToast(t('导出失败：{msg}', { msg: (e as Error).message }), 'error')
    } finally {
      setExportBusy(false)
    }
  }

  async function importFile(file: File | undefined) {
    if (!file || !identity) return
    try {
      const result = await importBackup(new Uint8Array(await file.arrayBuffer()), identity)
      if (!result.ok) {
        showToast(result.message, 'error')
        return
      }
      for (const record of result.records) await putMessage(recordToStored(record, identity.did), identity.vaultKey)
      await reload(identity)
      showToast(t('已导入 {n} 条消息', { n: result.records.length }), 'ok')
    } catch (e) {
      showToast((e as Error).message, 'error')
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      showToast(t('{name}已复制', { name: label }), 'ok')
    } catch {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      try {
        document.execCommand('copy')
        showToast(t('{name}已复制', { name: label }), 'ok')
      } catch {
        showToast(t('复制失败，请长按手动复制'), 'error')
      }
      document.body.removeChild(ta)
    }
  }

  /** 扫描/粘贴新设备的配对码：确定对端后自动等待上线 */
  function onScanResult(text: string) {
    try {
      const hit = parseScanText(text)
      if (hit.kind !== 'xfer') {
        showToast(t('这是联系人名片，请在联系人页「通过公钥 / 二维码添加」里使用'), 'error')
        return
      }
      if (hit.pair.addr === devAddr) throw new Error(t('这是本设备的配对码'))
      setPair(hit.pair)
      setScanOpen(null)
      showToast(t('已识别 {name}', { name: hit.pair.name }), 'ok')
    } catch (e) {
      showToast((e as Error).message, 'error')
    }
  }

  /** 扫码/粘贴结果：名片回填「添加联系人」表单（从快捷面板扫码也落到同一表单），迁移码引导去迁移 */
  function onAddScanResult(text: string) {
    try {
      const hit = parseScanText(text)
      if (hit.kind === 'xfer') {
        showToast(t('这是设备迁移配对码，请在「聊天记录迁移」里使用'), 'error')
        return
      }
      setDidInput(text.trim())
      setSheet('add')
      setScanOpen(null)
      showToast(t('已识别 {name}', { name: contactDisplayName(hit.contact) }), 'ok')
    } catch (e) {
      showToast((e as Error).message, 'error')
    }
  }

  async function startTransfer() {
    if (!identity || !pair || busy) return
    setBusy(true)
    setProgress(0)
    const id = makeId()
    setTransferId(id)
    setSheet(null)
    addLog(t('开始传输到 {name}', { name: pair.name }))
    try {
      const { bytes } = await createBackup(messages, identity)
      await transport.current?.sendFile(pair.addr, bytes, 'nexuschat-backup.json.enc', 'lan', (ratio) => setProgress(ratio), id)
      addLog(t('传输完成，接收端已自动进入导入校验'))
      showToast(t('备份已发送，接收端正在校验'), 'ok')
    } catch (e) {
      showToast((e as Error).message, 'error')
    } finally {
      setBusy(false)
      setTransferId(null)
    }
  }

  async function logout() {
    if (busy) return
    setBusy(true)
    try {
      try {
        await burnMessages()
      } catch (e) {
        showToast(t('聊天记录销毁失败（{msg}），已中止退出', { msg: (e as Error).message }), 'error')
        return
      }
      try {
        await clearPersistedIdentity()
      } catch (e) {
        showToast(t('身份清除失败（{msg}），请再次点击重试', { msg: (e as Error).message }), 'error')
        return
      }
      setMessages([])
      setPlain({})
      setVoiceUrls({})
      identityRef.current = null
      callRef.current?.dispose()
      callRef.current = null
      rtcRef.current?.close()
      rtcRef.current = null
      pendingIceRef.current = []
      setCallUi(null)
      transport.current?.stop()
      transport.current = null
      contactsRef.current = []
      setIdentity(null)
      setActiveChat(null)
      setSheet(null)
      setTab('chats')
      setEntered(false)
      setLog([])
      showToast(t('已退出，本机聊天记录已永久销毁'), 'ok')
    } finally {
      setBusy(false)
    }
  }

  const lastByChat = new Map<string, StoredMessage>()
  for (const m of messages) {
    const prev = lastByChat.get(m.chatDid)
    if (!prev || prev.ts <= m.ts) lastByChat.set(m.chatDid, m)
  }
  // 会话线程 = 联系人 + 陌生人（有消息往来但尚未添加，消息不再无从得知）
  const chatPeers: Contact[] = (() => {
    const map = new Map<string, Contact>()
    for (const c of contacts) map.set(c.did, c)
    for (const m of messages) {
      if (!map.has(m.chatDid)) {
        try { map.set(m.chatDid, contactFromDid(m.chatDid)) } catch { /* 坏 did 忽略 */ }
      }
    }
    return [...map.values()].sort((a, b) => (lastByChat.get(b.did)?.ts ?? 0) - (lastByChat.get(a.did)?.ts ?? 0))
  })()
  const unreadOf = (did: string) =>
    messages.reduce((n, m) => (m.chatDid === did && m.direction === 'in' && m.ts > (lastRead[did] || 0) ? n + 1 : n), 0)
  // 附近设备=可加为联系人的他方设备：自己的设备（同 DID，含本账号其他设备）绝不出现，防止把自己加成联系人
  const addablePeers = peers.filter((p) => p.did !== identity?.did)
  const isStranger = (did: string) => !contacts.some((c) => c.did === did)
  function openChat(c: Contact) {
    setActiveChat(c)
    setLastRead((prev) => ({ ...prev, [c.did]: Date.now() }))
  }

  if (bootErr) {
    return (
      <div className="app-shell">
        <div className="content">
          <div className="hero">
            <span className="chip warn">{t('启动遇到问题')}</span>
            <h1 style={{ fontSize: 24 }}>{t('没能进入 NexusChat')}</h1>
            <p>{bootErr}</p>
          </div>
          <button className="btn primary" onClick={() => { setBootErr(''); setBooting(true); setBootNonce((n) => n + 1) }}>{t('重试')}</button>
          <div style={{ height: 12 }} />
          <p className="muted small" style={{ lineHeight: 1.7 }}>
            {t('若多次重试仍失败，可清除本机数据后用助记词重新导入身份；聊天记录只存在本机，助记词才是身份。')}
          </p>
        </div>
      </div>
    )
  }

  if (booting) {
    return (
      <div className="app-shell">
        <div className="content" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ textAlign: 'center' }}>
            <div className="spinner" />
            <p className="muted" style={{ letterSpacing: '.08em' }}>{t('正在启动 NexusChat…')}</p>
          </div>
        </div>
      </div>
    )
  }

  if (locked) {
    return (
      <div className="app-shell">
        <div className="content">
          <div className="hero"><span className="chip">◆ NexusChat</span><h1>{t('输入本地密码解锁')}</h1></div>
          <div className="card">
            <p className="muted small" style={{ lineHeight: 1.7 }}>{t('本地密码只保存在这台设备上，用于快速解锁，不能替代助记词身份；换设备后需重新设置。')}</p>
            <label>{t('本地密码')}</label>
            <input
              className="field"
              type="password"
              value={unlockPass}
              onChange={(e) => setUnlockPass(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void submitUnlock()}
              placeholder={t('输入本地密码')}
              autoComplete="current-password"
            />
            {unlockErr && <p className="small" style={{ color: 'var(--danger)', marginTop: 10 }}>{unlockErr}</p>}
            <div style={{ height: 16 }} />
            <button className="btn primary" disabled={lockBusy || !unlockPass} onClick={() => void submitUnlock()}>{lockBusy ? t('解锁中…') : t('解锁')}</button>
            {lockBio && (
              <>
                <div style={{ height: 12 }} />
                <button className="btn" disabled={lockBusy} onClick={() => void bioUnlock()}>{t('使用面容 / 指纹解锁')}</button>
              </>
            )}
            <div style={{ height: 20 }} />
            {forgetAsk ? (
              <div className="card tight" style={{ borderColor: 'rgba(212,174,107,.35)' }}>
                <p className="small" style={{ color: 'var(--warn)', lineHeight: 1.7, marginTop: 0 }}>
                  {t('确认清除这台设备上的本地密码与身份吗？清除后将回到项目主页，需用助记词重新导入；本机聊天记录不会被删除。')}
                </p>
                <div className="row">
                  <button className="btn" disabled={lockBusy} onClick={() => setForgetAsk(false)}>{t('取消')}</button>
                  <button className="btn danger" disabled={lockBusy} onClick={() => void forgetLock()}>{t('确认清除')}</button>
                </div>
              </div>
            ) : (
              <button className="btn slim" disabled={lockBusy} onClick={() => setForgetAsk(true)}>{t('忘记密码？清除并用助记词恢复身份')}</button>
            )}
            <p className="muted small" style={{ lineHeight: 1.7, marginTop: 10 }}>{t('这不会删除本机聊天记录；重新输入同一助记词后即可再次读取。')}</p>
          </div>
        </div>
      </div>
    )
  }

  if (!identity) {
    if (!entered && !isDesktopShell) return <Landing onEnter={() => setEntered(true)} />
    return (
      <div className="app-shell">
        <Onboarding
          onBack={isDesktopShell ? undefined : () => setEntered(false)}
          onReady={async (id, lock) => {
            await persistIdentity(id)
            // 建号即锁：封装种子后 SEED_KEY 移除，下次启动必须解锁
            await setLocalLock(lock.password, false)
            await bootstrap(id)
          }}
        />
      </div>
    )
  }

  // 顶栏跟随场景切换（主流聊天应用同款）：会话=对方身份，子页=功能标题，三个主页面各是各的标题与动作
  // 标题即「最近会话」：会话页不再叠「会话/最近会话」双标签，正文整块就是会话列表
  const pageTitle = tab === 'chats' ? t('最近会话') : tab === 'contacts' ? t('联系人') : t('我的')
  return (
    <div className="app-shell">
      <header className={`topbar${activeChat ? ' topbar-chat' : ''}`}>
        {activeChat ? (
          <>
            <button className="icon-btn" title={t('返回会话')} onClick={() => setActiveChat(null)}>‹</button>
            <div
              className="topbar-peer"
              title={isStranger(activeChat.did) ? t('未添加为联系人') : t('点击编辑备注')}
              onClick={() => { if (!isStranger(activeChat.did)) openAlias(activeChat) }}
              style={{ cursor: isStranger(activeChat.did) ? 'default' : 'pointer' }}
            >
              <div className="avatar sm">{activeChat.avatar ? <img src={activeChat.avatar} alt="" /> : contactDisplayName(activeChat).slice(0, 1).toUpperCase()}</div>
              <div className="grow">
                <div className="title-line ellipsis">
                  {contactDisplayName(activeChat)}
                  {isStranger(activeChat.did) && <span className="chip warn" style={{ marginLeft: 8 }}>{t('未添加')}</span>}
                </div>
                <div className="sub-line mono ellipsis">{shortDid(activeChat.did)}</div>
              </div>
            </div>
            {!isStranger(activeChat.did) && (
              <button className="icon-btn" title={t('编辑备注')} onClick={() => openAlias(activeChat)}>✎</button>
            )}
            {isStranger(activeChat.did) && (
              <button className="btn slim primary" onClick={() => void addContactFor(activeChat.did, contactDisplayName(activeChat))}>{t('添加')}</button>
            )}
          </>
        ) : subView === 'backup' ? (
          <>
            <button className="icon-btn" title={t('返回')} onClick={() => setSubView('transfer')}>‹</button>
            <div className="grow">
              <div className="title-line">{t('备份文件')}</div>
              <div className="sub-line">{t('聊天记录迁移 · 文件方式')}</div>
            </div>
          </>
        ) : subView === 'transfer' ? (
          <>
            <button className="icon-btn" title={t('返回')} onClick={() => { setSubView(null); setPair(null); setXferRole('choose') }}>‹</button>
            <div className="grow">
              <div className="title-line">{t('聊天记录迁移')}</div>
              <div className="sub-line">{xferRole === 'choose' ? t('先选择这台设备的角色') : xferRole === 'recv' ? t('新设备 · 接收聊天记录') : t('旧设备 · 发送聊天记录')}</div>
            </div>
            {xferRole !== 'choose' && (
              <button className="btn slim" onClick={() => { setXferRole('choose'); setPair(null) }}>{t('换角色')}</button>
            )}
          </>
        ) : subView === 'about' ? (
          <>
            <button className="icon-btn" title={t('返回')} onClick={() => setSubView(null)}>‹</button>
            <div className="grow">
              <div className="title-line">{t('关于 NexusChat')}</div>
              <div className="sub-line">{t('项目说明')}</div>
            </div>
          </>
        ) : subView === 'identity' || subView === 'mnemonic' || subView === 'password' || subView === 'notify' ? (
          <>
            <button className="icon-btn" title={t('返回')} onClick={() => setSubView(null)}>‹</button>
            <div className="grow">
              <div className="title-line">{subView === 'identity' ? t('身份 · 密钥即账号') : subView === 'mnemonic' ? t('助记词') : subView === 'password' ? t('本地密码锁') : t('消息通知与提示音')}</div>
              <div className="sub-line">{subView === 'identity' ? t('DID · 公钥指纹') : subView === 'mnemonic' ? t('请离线备份 · 请勿泄露') : subView === 'password' ? (lockStatus.locked ? t('已启用 · 密码只存本机') : t('未设置 · 请设置本地密码')) : t('提醒方式 · 本机设置')}</div>
            </div>
          </>
        ) : (
          <>
            <div className="brand">{pageTitle}</div>
            <div className="spacer" />
          </>
        )}
        <span className={`status-dot${peers.length ? ' on' : ''}`} title={t('{n} 台设备在线', { n: peers.length })} />
        {!activeChat && !subView && tab === 'chats' && (
          <button className="icon-btn" title={t('我的名片与快捷操作')} onClick={() => setSheet('qr')}>◫</button>
        )}
        {!activeChat && !subView && tab === 'contacts' && (
          <button className="icon-btn" title={t('添加联系人')} onClick={() => setSheet('add')}>＋</button>
        )}
      </header>

      {activeChat ? (
        <>
        <div className="content chat-content" ref={chatScroll}>
          <div className="messages">
            {messages.filter((m) => m.chatDid === activeChat.did).map((m, idx, arr) => {
              const prev = arr[idx - 1]
              const showTime = idx === 0
                || m.ts - prev.ts >= TIME_SEGMENT_GAP_MS
                || new Date(m.ts).toDateString() !== new Date(prev.ts).toDateString()
              const mv = mediaViews[m.id]
              return (
                <Fragment key={m.id}>
                  {showTime && <div className="day-divider">{timeChipOf(m.ts)}</div>}
                  {m.envelope.kind === 'call' ? (
                    <div className="call-line">{plain[m.id] ?? ''}</div>
                  ) : (
                  <div className={`msg ${m.direction === 'out' ? 'out' : 'in'}`}>
                    <div className="bubble">
                      {voiceUrls[m.id] ? (
                        <audio className="voice-audio" controls src={voiceUrls[m.id]} />
                      ) : mv ? (
                        <div className="msg-media">
                          {mv.kind === 'image' ? (
                            <img className="media-img" src={mv.url} alt={mv.name} onClick={() => setViewer(mv.url)} />
                          ) : mv.kind === 'video' ? (
                            <video className="media-video" src={mv.url} controls preload="metadata" />
                          ) : (
                            <a className="media-file" href={mv.url} download={mv.name}>
                              <span className="ic">📄</span>
                              <span className="grow">
                                <div className="title-line ellipsis">{mv.name}</div>
                                <div className="sub-line">{fmtBytes(mv.size)}</div>
                              </span>
                              <span className="link">{t('下载')}</span>
                            </a>
                          )}
                          {mv.caption && <div className="media-caption">{mv.caption}</div>}
                        </div>
                      ) : (
                        <div>{plain[m.id] ?? '…'}</div>
                      )}
                      {m.mediaCid && <div className="small mono muted" style={{ marginTop: 6 }}>CID {m.mediaCid.slice(0, 20)}…</div>}
                    </div>
                  </div>
                  )}
                </Fragment>
              )
            })}
            {messages.filter((m) => m.chatDid === activeChat.did).length === 0 && (
              <div className="card"><p className="muted small">{t('还没有消息。所有内容都只存在这台设备上，退出登录即永久销毁。')}</p></div>
            )}
          </div>
        </div>
          {recording && (
            <div className="recording-bar">
              <span className="rec-dot" />
              <span className="small">{recCancel ? t('松开取消') : t('正在录音 {dur}', { dur: fmtVoice(recMs) })}</span>
            </div>
          )}
          <div className="input-zone">
          {emojiOpen && inputMode === 'text' && (
            <div className="emoji-panel">
              {EMOJIS.map((e) => (
                <button key={e} onClick={() => { setDraft((d) => d + e); setEmojiOpen(false) }}>{e}</button>
              ))}
            </div>
          )}
          <div className="composer">
            {voiceCapable && (
              <button
                className="icon-btn"
                title={inputMode === 'text' ? t('切换到语音') : t('切换到文字输入')}
                onClick={() => { setInputMode(inputMode === 'text' ? 'voice' : 'text'); setEmojiOpen(false) }}
              >
                {inputMode === 'text' ? '🎤' : '⌨'}
              </button>
            )}
            {inputMode === 'text' ? (
              <>
                <textarea
                  ref={composerRef}
                  className="composer-input"
                  rows={1}
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value)
                    e.target.style.height = 'auto'
                    e.target.style.height = `${Math.min(e.target.scrollHeight, 128)}px`
                  }}
                  placeholder={t('输入消息…')}
                />
                <button className="icon-btn" title={t('表情')} onClick={() => setEmojiOpen((v) => !v)}>☺</button>
                {draft.trim()
                  ? <button className="btn primary slim" style={{ width: 'auto' }} disabled={busy} onClick={sendText}>{t('发送')}</button>
                  : <button className="icon-btn" title={t('更多功能')} onClick={() => { clearMediaPick(); setSheet('media') }}>＋</button>}
              </>
            ) : (
              <button
                className={`talk-btn ${recording ? 'recording' : ''}`}
                onPointerDown={(e) => void startTalk(e)}
                onPointerMove={moveTalk}
                onPointerUp={stopTalk}
                onPointerCancel={stopTalk}
                onContextMenu={(e) => e.preventDefault()}
              >
                {recording ? (recCancel ? t('松开取消') : t('松开发送 · 上滑取消')) : t('按住 说话')}
              </button>
            )}
          </div>
          </div>
        </>
      ) : subView === 'backup' ? (
        <div className="content">
          <div className="card">
            <div className="stat-grid">
              <div className="stat"><b>{messages.length}</b><span>{t('条密文消息')}</span></div>
              <div className="stat"><b>{contacts.length}</b><span>{t('位联系人')}</span></div>
              <div className="stat"><b>{identityFingerprint(identity).slice(0, 6)}</b><span>{t('身份指纹')}</span></div>
            </div>
          </div>
          <div className="card accent">
            <div className="title-line">{t('身份封印 · 导出纯净度')}</div>
            <p className="muted small" style={{ lineHeight: 1.7 }}>
              {t('备份仅包含密文消息与附件（均为密文）、时间戳与发送方公钥；使用你的备份密钥加密，并用 Ed25519 对文件头签名。助记词、私钥与会话密钥不会进入文件。其他身份导入会被直接拒绝。')}
            </p>
          </div>
          <button className="btn primary" disabled={exportBusy} onClick={() => void downloadBackup()}>
            {exportBusy ? t('正在导出…') : t('导出为 .json.enc 文件')}
          </button>
          <div style={{ height: 12 }} />
          <button className="btn" onClick={() => fileInput.current?.click()}>{t('从文件导入备份')}</button>
          <input ref={fileInput} type="file" accept=".enc,.json" hidden onChange={(e) => { void importFile(e.target.files?.[0]); e.target.value = '' }} />
        </div>
      ) : subView === 'transfer' ? (
        <div className="content">
          {xferRole === 'choose' && (
            <>
              <div className="section-title">{t('这台设备是——')}</div>
              <button className="card role-card" onClick={() => setXferRole('recv')}>
                <div className="row between">
                  <div className="title-line">{t('这是新设备 · 接收')}</div>
                  <span className="chip">{t('展示配对码')}</span>
                </div>
                <p className="muted small" style={{ lineHeight: 1.7, marginBottom: 0 }}>{t('把旧设备的聊天记录接收过来。下一步展示配对码，用旧设备扫描。')}</p>
              </button>
              <button className="card role-card" onClick={() => setXferRole('send')}>
                <div className="row between">
                  <div className="title-line">{t('这是旧设备 · 发送')}</div>
                  <span className="chip">{t('扫描配对码')}</span>
                </div>
                <p className="muted small" style={{ lineHeight: 1.7, marginBottom: 0 }}>{t('把聊天记录传到新设备。下一步扫描新设备上的配对码。')}</p>
              </button>
              <div className="card">
                <div className="row between">
                  <div className="grow">
                    <div className="title-line">{t('备份文件')}</div>
                    <div className="sub-line">{t('没有第二台设备时，用加密文件迁移')}</div>
                  </div>
                  <button className="btn slim" onClick={() => setSubView('backup')}>{t('使用备份文件')}</button>
                </div>
              </div>
            </>
          )}
          {xferRole === 'recv' && (
            <div className="card">
              <div className="row between">
                <div className="title-line">{t('等待旧设备扫描…')}</div>
                <span className="chip">{t('动态曲线 · 实时')}</span>
              </div>
              <p className="muted small" style={{ lineHeight: 1.7 }}>{t('在旧设备上打开「聊天记录迁移 → 这是旧设备」，扫描下面的码。')}</p>
              <div className="qr-wrap" style={{ margin: '12px auto 10px', display: 'table' }}>
                <ParticleQr value={pairPayload} size={240} />
              </div>
              <div className="row between">
                <span className="small muted ellipsis">{t('码面持续变化 · 仅本次运行有效 · 不含密钥')}</span>
                <button className="btn slim" onClick={() => copyText(pairPayload, t('配对码'))}>{t('复制')}</button>
              </div>
            </div>
          )}
          {xferRole === 'send' && (
            <div className="card">
              <div className="row between">
                <div className="title-line">{t('扫描新设备的配对码')}</div>
                <span className="chip">{t('自动传输')}</span>
              </div>
              <p className="muted small" style={{ lineHeight: 1.7 }}>{t('在新设备上打开「聊天记录迁移 → 这是新设备」，扫描它展示的配对码，确认后自动传输。')}</p>
              {pair ? (
                <div style={{ marginTop: 10 }}>
                  <div className="row between">
                    <div className="grow">
                      <div className="title-line">{pair.name}</div>
                      <div className="sub-line mono ellipsis">{pair.did.slice(0, 30)}…</div>
                    </div>
                    {peers.some((p) => p.addr === pair.addr)
                      ? <span className="chip">{t('已上线')}</span>
                      : <span className="chip warn">{t('等待上线…')}</span>}
                  </div>
                  <button
                    className="btn primary"
                    style={{ marginTop: 12 }}
                    disabled={!peers.some((p) => p.addr === pair.addr) || busy}
                    onClick={() => setSheet('xfer')}
                  >{busy ? t('传输中…') : t('发送 {n} 条聊天记录', { n: messages.length })}</button>
                  <div style={{ height: 8 }} />
                  <button className="btn" onClick={() => setPair(null)}>{t('重新识别')}</button>
                </div>
              ) : (
                <button className="btn primary" style={{ marginTop: 10 }} onClick={() => setScanOpen('xfer')}>{t('扫描 / 粘贴配对码')}</button>
              )}
              {transferId && (
                <div style={{ marginTop: 12 }}>
                  <div className="row between small"><span>{t('传输进度 {p}%', { p: Math.round(progress * 100) })}</span><span className="muted">{t('直传')}</span></div>
                  <div className="progress"><i style={{ width: `${progress * 100}%` }} /></div>
                  <div className="row">
                    <button className="btn slim" onClick={() => transport.current?.pause(transferId)}>{t('暂停')}</button>
                    <button className="btn slim primary" onClick={() => transport.current?.resume(transferId)}>{t('继续')}</button>
                    <button className="btn slim danger" onClick={() => { transport.current?.cancel(transferId, pair?.addr ?? ''); setTransferId(null); setBusy(false) }}>{t('取消')}</button>
                  </div>
                </div>
              )}
              {log.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  {log.map((l, i) => <div className="small muted" key={i}>{l}</div>)}
                </div>
              )}
            </div>
          )}
        </div>
      ) : subView === 'about' ? (
        <div className="content about-content">
          <div className="card accent">
            <div className="title-line">NexusChat</div>
            <p className="muted small" style={{ lineHeight: 1.7, marginBottom: 0 }}>
              {t('NexusChat 是一个去中心化的加密通讯项目：助记词就是身份，消息端到端加密并附带防篡改签名，聊天记录只存在于你自己的设备上。数字隐私是人的尊严在数字时代的延伸，通讯自由由密码学守护，数据主权归还每一个人。')}
            </p>
          </div>
          <ProjectAbout />
          <p className="muted small" style={{ textAlign: 'center', marginTop: 18 }}>
            <a href="https://github.com/Best-Mark/MChat" target="_blank" rel="noreferrer">{t('查看源代码')}</a>
            {' · '}
            <button className="btn slim" style={{ width: 'auto', padding: '2px 10px' }} onClick={() => void openUpdateSheet()}>{t('检查更新')} v{APP_VERSION}</button>
          </p>
        </div>
      ) : subView === 'identity' ? (
        <div className="content">
          <div className="card">
            <p className="muted small">{t('没有账号体系，这串公钥就是你的身份。助记词可恢复它，DID 可公开。')}</p>
            <label>DID</label>
            <div className="mono small" style={{ wordBreak: 'break-all', lineHeight: 1.7 }}>{identity.did}</div>
            <button className="btn slim" style={{ marginTop: 10 }} onClick={() => void copyText(identity.did, 'DID')}>{t('复制 DID')}</button>
            <div className="divider" />
            <label>{t('公钥指纹')}</label>
            <div className="mono small">{identityFingerprint(identity)}</div>
            <button className="btn slim" style={{ marginTop: 10 }} onClick={() => void copyText(identityFingerprint(identity), t('公钥指纹'))}>{t('复制指纹')}</button>
            <div className="divider" />
            <div className="row between"><span className="small muted">{t('在线设备')}</span><span className="chip">{t('{n} 台', { n: peers.length })}</span></div>
          </div>
        </div>
      ) : subView === 'mnemonic' ? (
        <div className="content">
          {!mnemonicUnlocked ? (
            <div className="card">
              <div className="title-line">{t('助记词')}</div>
              {lockStatus.locked ? (
                <>
                  <p className="muted small" style={{ lineHeight: 1.8 }}>{t('查看助记词需验证本地密码')}</p>
                  <label>{t('本地密码')}</label>
                  <input
                    className="field"
                    type="password"
                    value={mnPass}
                    onChange={(e) => setMnPass(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void submitMnemonicVerify()}
                    placeholder={t('输入本地密码')}
                    autoComplete="current-password"
                  />
                  {mnPassErr && <p className="small" style={{ color: 'var(--danger)', marginTop: 10 }}>{mnPassErr}</p>}
                  <div style={{ height: 16 }} />
                  <button className="btn primary" disabled={mnBusy || !mnPass} onClick={() => void submitMnemonicVerify()}>{mnBusy ? t('验证中…') : t('验证')}</button>
                </>
              ) : (
                <>
                  <p className="muted small" style={{ lineHeight: 1.8 }}>{t('你还没有设置本地密码，请先设置后再查看。')}</p>
                  <button className="btn primary" onClick={() => openLockSheet('set')}>{t('设置本地密码')}</button>
                </>
              )}
            </div>
          ) : identity.mnemonic ? (
            <div className="card">
              <div className="row between">
                <div className="title-line">{t('助记词')}</div>
                <button className="btn slim" onClick={() => setShowMnemonic((v) => !v)}>{showMnemonic ? t('隐藏') : t('显示')}</button>
              </div>
              <p className="muted small">{t('请离线抄写保存，不要截图或发送给他人。任何人拿到它都能冒充你。')}</p>
              <MnemonicWords mnemonic={identity.mnemonic} revealed={showMnemonic} />
            </div>
          ) : (
            <div className="card">
              <div className="title-line">{t('助记词')}</div>
              <p className="muted small" style={{ lineHeight: 1.8 }}>{t('这台设备未留存助记词，无法在此查看。助记词在创建身份时展示过，是唯一恢复凭证——请确认你已妥善备份。未留存时，登录后可按提示录入保存。')}</p>
            </div>
          )}
        </div>
      ) : subView === 'notify' ? (
        <div className="content">
          <div className="card">
            <div className="section-title" style={{ marginTop: 0 }}>{t('提醒方式')}</div>
            <button
              key={notifyTick}
              className="list-item"
              onClick={toggleNotifyPref}
            >
              <div className="grow">
                <div className="title-line">{t('消息通知')}</div>
                <div className="sub-line">{t('来消息时弹系统通知；关闭后仍保留未读角标')}</div>
              </div>
              <span className={`chip ${notifyPref.enabled ? 'cur' : ''}`}>{notifyPref.enabled ? t('已开启') : t('已关闭')}</span>
            </button>
            <button
              key={`sound-${notifyTick}`}
              className="list-item"
              onClick={toggleSoundPref}
            >
              <div className="grow">
                <div className="title-line">{t('消息提示音')}</div>
                <div className="sub-line">{t('来消息时播放提示音')}</div>
              </div>
              <span className={`chip ${soundPref.enabled ? 'cur' : ''}`}>{soundPref.enabled ? t('已开启') : t('已关闭')}</span>
            </button>
            <div className="divider" />
            <button className="btn slim" onClick={() => playBeep()}>{t('试听提示音')}</button>
            <p className="muted small" style={{ lineHeight: 1.7, marginBottom: 0 }}>
              {typeof Notification !== 'undefined' && Notification.permission === 'denied'
                ? t('系统通知权限已被拒绝，可在浏览器地址栏的站点设置中重新允许。')
                : t('提示音由本机生成，不依赖音频文件；来电振铃也跟随此开关。')}
            </p>
          </div>
        </div>
      ) : subView === 'password' ? (
        <div className="content">
          <div className="card">
            <div className="row between">
              <div>
                <div className="title-line">{t('本地密码锁')}</div>
                <div className="sub-line">{lockStatus.locked ? t('已启用 · 密码只存本机') : t('未设置 · 请设置本地密码')}</div>
              </div>
              <span className={`chip ${lockStatus.locked ? '' : 'warn'}`}>{lockStatus.locked ? t('已启用') : t('未设置')}</span>
            </div>
            <div className="divider" />
            <div className="row">
              {!lockStatus.locked && <button className="btn slim primary" onClick={() => openLockSheet('set')}>{t('设置本地密码')}</button>}
              {lockStatus.locked && <button className="btn slim" onClick={() => openLockSheet('change')}>{t('修改密码')}</button>}
              {lockStatus.locked && bioCapable && (
                <button className="btn slim" onClick={() => openLockSheet('bio')}>{lockStatus.biometric ? t('关闭生物识别') : t('启用生物识别')}</button>
              )}
            </div>
            <p className="muted small" style={{ lineHeight: 1.7, marginTop: 12 }}>
              {t('本地密码与面容/指纹只保存在这台设备上，不上传、不可恢复，用于快速解锁，不能替代助记词身份。忘记密码可在解锁页用助记词重新导入。')}
            </p>
          </div>
        </div>
      ) : (
        <div className="content">
          {tab === 'chats' && (
            <>
              {isLocalMode && (
                <div className="warn-box" style={{ marginBottom: 12 }}>
                  {t('本机模式 · 消息仅在当前浏览器内互通，无法跨设备送达')}
                </div>
              )}
              {chatPeers.length === 0 && (
                <div className="card accent">
                  <p className="muted small">{t('还没有联系人。添加公钥后即可开始端到端加密聊天。')}</p>
                  <button className="btn primary" onClick={() => setTab('contacts')}>{t('去添加联系人')}</button>
                </div>
              )}
              {chatPeers.map((c) => {
                const last = lastByChat.get(c.did)
                const unread = unreadOf(c.did)
                return (
                  <button className="list-item" key={c.did} onClick={() => openChat(c)}>
                    <div className="avatar">{c.avatar ? <img src={c.avatar} alt="" /> : contactDisplayName(c).slice(0, 1).toUpperCase()}</div>
                    <div className="grow">
                      <div className="title-line">
                        {contactDisplayName(c)}
                        {isStranger(c.did) && <span className="chip warn" style={{ marginLeft: 8 }}>{t('未添加')}</span>}
                      </div>
                      <div className="sub-line ellipsis">{last ? plain[last.id] ?? '…' : t('开始一段加密对话')}</div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div className="muted small">{last ? timeOf(last.ts) : ''}</div>
                      {unread > 0 && <div className="unread-badge">{unread > 99 ? '99+' : unread}</div>}
                    </div>
                  </button>
                )
              })}
            </>
          )}

          {tab === 'contacts' && (
            <>
              <div className="card accent">
                <div className="row between">
                  <div><div className="title-line">{t('我的公钥名片')}</div><div className="sub-line">{t('扫码添加，不含任何私钥信息')}</div></div>
                  <button className="btn slim" onClick={() => setSheet('qr')}>{t('查看二维码')}</button>
                </div>
              </div>
              <div className="section-title">{t('附近设备 · {n}', { n: addablePeers.length })}</div>
              {addablePeers.map((p) => (
                <div className="card tight" key={p.did}>
                  <div className="row between">
                    <div className="grow"><div className="title-line">{p.name}</div><div className="sub-line mono ellipsis">{p.did.slice(0, 32)}…</div></div>
                    {contacts.some((c) => c.did === p.did)
                      ? <span className="chip">{t('已添加')}</span>
                      : <button className="btn slim primary" onClick={() => { setDidInput(p.did); setAliasInput(p.name); void addContactFor(p.did, p.name) }}>{t('添加')}</button>}
                  </div>
                </div>
              ))}
              {addablePeers.length === 0 && <div className="card"><p className="muted small">{t('打开另一个标签页/设备，3 秒内会在这里发现对方。')}</p></div>}
              <div className="section-title">{t('联系人 · {n}', { n: contacts.length })}</div>
              {contacts.map((c) => (
                <div className="list-item" key={c.did} onClick={() => { openChat(c) }}>
                  <div className="avatar">{c.avatar ? <img src={c.avatar} alt="" /> : contactDisplayName(c).slice(0, 1).toUpperCase()}</div>
                  <div className="grow"><div className="title-line">{contactDisplayName(c)}</div><div className="sub-line mono ellipsis">{c.did.slice(0, 34)}…</div></div>
                  <button
                    className="icon-btn"
                    title={t('编辑备注')}
                    onClick={(e) => { e.stopPropagation(); openAlias(c) }}
                  >✎</button>
                </div>
              ))}
              <button className="btn" onClick={() => setSheet('add')}>{t('＋ 通过公钥 / 二维码添加')}</button>
            </>
          )}

          {tab === 'me' && (
            <>
              <div className="card profile-head">
                <button className="profile-avatar" onClick={() => { setProfileDraft(profile); setSheet('profile') }}>
                  {profile.avatar ? <img src={profile.avatar} alt="" /> : (profile.nickname || identity.shortDid).slice(0, 1).toUpperCase()}
                </button>
                <div className="grow">
                  <div className="profile-name">{profile.nickname || t('设置昵称')}</div>
                  <div className="sub-line mono ellipsis">{identity.shortDid}</div>
                </div>
                <button className="btn slim" onClick={() => { setProfileDraft(profile); setSheet('profile') }}>{t('编辑')}</button>
              </div>
              <p className="muted small" style={{ lineHeight: 1.7, margin: '-4px 4px 18px' }}>
                {t('头像与昵称只保存在本机，添加联系人时随公钥二维码点对点交换，不经任何服务器。')}
              </p>
              <div className="section-title">{t('外观与提醒')}</div>
              <button className="list-item" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
                <div className="grow">
                  <div className="title-line">{t('深色模式')}</div>
                  <div className="sub-line">{theme === 'dark' ? t('已开启 · 点击切换浅色') : t('已关闭 · 点击切换深色')}</div>
                </div>
                <span className="muted">{theme === 'dark' ? t('☀ 切浅色') : t('🌙 切深色')}</span>
              </button>
              <button className="list-item" onClick={() => setLangMod(getLang() === 'zh' ? 'en' : 'zh')}>
                <div className="grow">
                  <div className="title-line">{t('语言')}</div>
                  <div className="sub-line">{t('界面显示语言')}</div>
                </div>
                <span className="chip cur">{getLang() === 'zh' ? '中文' : 'English'}</span>
              </button>
              <button key={notifyTick} className="list-item" onClick={() => setSubView('notify')}>
                <div className="grow">
                  <div className="title-line">{t('消息通知与提示音')}</div>
                  <div className="sub-line">{t('系统通知 · 提示音 · 来电振铃')}</div>
                </div>
                <span className="muted">›</span>
              </button>

              <div className="section-title">{t('身份')}</div>
              <button className="list-item" onClick={() => setSubView('identity')}>
                <div className="grow">
                  <div className="title-line">{t('身份 · 密钥即账号')}</div>
                  <div className="sub-line">{t('DID、公钥指纹 · 点击查看与复制')}</div>
                </div>
                <span className="muted">›</span>
              </button>
              <button className="list-item" onClick={() => { setShowMnemonic(false); setMnemonicUnlocked(false); setMnPass(''); setMnPassErr(''); setSubView('mnemonic') }}>
                <div className="grow">
                  <div className="title-line">{t('助记词')}</div>
                  <div className="sub-line">{t('身份的唯一恢复凭证 · 任何人拿到它都能冒充你')}</div>
                </div>
                <span className="muted">›</span>
              </button>
              <button className="list-item" onClick={() => setSubView('password')}>
                <div className="grow">
                  <div className="title-line">{t('本地密码锁')}</div>
                  <div className="sub-line">{lockStatus.locked ? t('已启用 · 密码只存本机') : t('未设置 · 请设置本地密码')}</div>
                </div>
                <span className="muted">›</span>
              </button>

              <div className="section-title">{t('数据与传输')}</div>
              <button className="list-item" onClick={() => { setSubView('transfer'); setXferRole('choose'); setPair(null); setProgress(0) }}>
                <div className="grow">
                  <div className="title-line">{t('聊天记录迁移')}</div>
                  <div className="sub-line">{t('新设备展示配对码 · 旧设备扫码自动传')}</div>
                </div>
                <span className="muted">›</span>
              </button>

              <div className="section-title">{t('关于')}</div>
              <button className="list-item" onClick={() => setSubView('about')}>
                <div className="grow">
                  <div className="title-line">{t('关于 NexusChat')}</div>
                  <div className="sub-line">{t('项目精神 · 技术基础 · 恒久原则')}</div>
                </div>
                <span className="muted">›</span>
              </button>
              <button className="list-item" onClick={() => void openUpdateSheet()}>
                <div className="grow">
                  <div className="title-line">{t('检查更新')}</div>
                  <div className="sub-line">{t('当前 Web v{ver} · 公告与安装包', { ver: APP_VERSION })}</div>
                </div>
                <span className="muted">›</span>
              </button>

              <div className="section-title">{t('账号')}</div>
              <button className="btn danger" onClick={() => { setLogoutAck(''); setSheet('logout') }}>{t('退出登录')}</button>
            </>
          )}
        </div>
      )}

      {/* 会话窗口全屏沉浸：隐藏底部导航（返回 ‹ 回列表） */}
      {!activeChat && (
        <nav className="tabbar">
          {TABS.map((tb) => (
            <button key={tb.id} className={`tab ${tab === tb.id && !activeChat && !subView ? 'active' : ''}`} onClick={() => { setActiveChat(null); setSubView(null); setTab(tb.id) }}>
              <span className="ic">{tb.icon}</span><span>{tb.label}</span>
              {tb.id === 'chats' && totalUnread > 0 && <span className="tab-badge">{totalUnread > 99 ? '99+' : totalUnread}</span>}
            </button>
          ))}
        </nav>
      )}

      {sheet === 'profile' && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            <h3>{t('编辑资料')}</h3>
            <div className="profile-edit-avatar">
              <button className="profile-avatar lg" onClick={() => avatarFileRef.current?.click()}>
                {profileDraft.avatar ? <img src={profileDraft.avatar} alt="" /> : (profileDraft.nickname || identity.shortDid).slice(0, 1).toUpperCase()}
              </button>
              <div className="row">
                <button className="btn slim" onClick={() => avatarFileRef.current?.click()}>{t('更换头像')}</button>
                {profileDraft.avatar && (
                  <button className="btn slim" onClick={() => setProfileDraft((p) => ({ ...p, avatar: null, avatarQr: null }))}>{t('移除')}</button>
                )}
              </div>
            </div>
            <input ref={avatarFileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => void pickAvatarFile(e)} />
            <label>{t('昵称')}</label>
            <input className="field" value={profileDraft.nickname} maxLength={24} onChange={(e) => setProfileDraft((p) => ({ ...p, nickname: e.target.value }))} placeholder={t('对方看到的名字')} autoComplete="off" />
            <p className="muted small" style={{ lineHeight: 1.7, marginTop: 10 }}>
              {t('头像与昵称只保存在本机，添加联系人时随公钥二维码点对点交换，不经任何服务器。')}
            </p>
            <div style={{ height: 16 }} />
            <button className="btn primary" disabled={lockBusy} onClick={() => void saveProfileForm()}>{lockBusy ? t('保存中…') : t('保存')}</button>
          </div>
        </div>
      )}

      {sheet === 'identity' && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            <h3>{t('身份 · 密钥即账号')}</h3>
            <p className="muted small">{t('没有账号体系，这串公钥就是你的身份。助记词可恢复它，DID 可公开。')}</p>
            <label>DID</label>
            <div className="row" style={{ alignItems: 'flex-start' }}>
              <div className="mono small grow" style={{ wordBreak: 'break-all', lineHeight: 1.7 }}>{identity.did}</div>
            </div>
            <button className="btn slim" style={{ marginTop: 10 }} onClick={() => void copyText(identity.did, 'DID')}>{t('复制 DID')}</button>
            <div className="divider" />
            <label>{t('公钥指纹')}</label>
            <div className="mono small">{identityFingerprint(identity)}</div>
            <button className="btn slim" style={{ marginTop: 10 }} onClick={() => void copyText(identityFingerprint(identity), t('公钥指纹'))}>{t('复制指纹')}</button>
            <div className="divider" />
            <div className="row between"><span className="small muted">{t('在线设备')}</span><span className="chip">{t('{n} 台', { n: peers.length })}</span></div>
          </div>
        </div>
      )}

      {sheet === 'xfer' && pair && (
        <div className="modal-mask" onClick={() => setSheet(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="row"><span className="chip">{t('设备迁移')}</span></div>
            <h3 style={{ marginTop: 14 }}>{t('发送到「{name}」', { name: pair.name })}</h3>
            <p className="muted small" style={{ lineHeight: 1.7 }}>
              {t('将把本机 {n} 条聊天记录加密直传到对方设备，对方收到后自动导入。文件经身份封印，其他身份无法解密。', { n: messages.length })}
            </p>
            <div className="row" style={{ marginTop: 16 }}>
              <button className="btn" onClick={() => setSheet(null)}>{t('取消')}</button>
              <button className="btn primary" disabled={busy} onClick={() => void startTransfer()}>{busy ? t('传输中…') : t('确认发送')}</button>
            </div>
          </div>
        </div>
      )}

      {sheet === 'add' && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            <h3>{t('添加联系人')}</h3>
            <p className="muted small">{t('扫描或粘贴对方的公钥名片二维码，也可以直接粘贴完整 DID。不会读取手机通讯录。')}</p>
            <button className="btn" onClick={() => setScanOpen('add')}>{t('扫描对方的二维码')}</button>
            <div style={{ height: 12 }} />
            <label>{t('公钥 / 二维码内容')}</label>
            <textarea className="field mono" value={didInput} onChange={(e) => setDidInput(e.target.value)} placeholder={t('did:key:0x… 或 {…}')} />
            <label>{t('备注名称（可选）')}</label>
            <input className="field" value={aliasInput} onChange={(e) => setAliasInput(e.target.value)} placeholder={t('例如：张三')} />
            <div style={{ height: 16 }} />
            <button className="btn primary" onClick={() => void addContact()}>{t('添加')}</button>
          </div>
        </div>
      )}

      {sheet === 'alias' && aliasTarget && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            <h3>{t('编辑备注')}</h3>
            <div className="profile-mini" style={{ justifyContent: 'center', marginBottom: 8 }}>
              <div className="avatar">{aliasTarget.avatar ? <img src={aliasTarget.avatar} alt="" /> : contactDisplayName(aliasTarget).slice(0, 1).toUpperCase()}</div>
              <div style={{ textAlign: 'left' }}>
                <div className="title-line">{contactDisplayName(aliasTarget)}</div>
                <div className="sub-line mono ellipsis">{shortDid(aliasTarget.did)}</div>
              </div>
            </div>
            <label>{t('备注名称')}</label>
            <input
              className="field"
              value={aliasDraft}
              onChange={(e) => setAliasDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void saveAlias() }}
              placeholder={t('例如：张三（留空恢复默认显示）')}
              autoFocus
            />
            <p className="muted small">{t('备注只保存在本机，方便识别对方；不影响对方自己设置的昵称。')}</p>
            <div style={{ height: 12 }} />
            <button className="btn primary" onClick={() => void saveAlias()}>{t('保存')}</button>
          </div>
        </div>
      )}

      {sheet === 'qr' && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()} style={{ textAlign: 'center' }}>
            <div className="grabber" />
            <h3>{t('我的公钥名片')}</h3>
            <div className="profile-mini" style={{ justifyContent: 'center' }}>
              <div className="avatar">{profile.avatar ? <img src={profile.avatar} alt="" /> : (profile.nickname || identity.shortDid).slice(0, 1).toUpperCase()}</div>
              <div style={{ textAlign: 'left' }}>
                <div className="title-line">{profile.nickname || t('未设置昵称')}</div>
                <div className="sub-line mono ellipsis">{identity.shortDid}</div>
              </div>
            </div>
            <div className="qr-wrap"><QRCodeSVG value={identityQrPayload(identity, profile.nickname || identity.shortDid, { nickname: profile.nickname || undefined, avatar: qrAvatarOf(profile.avatarQr, profile.avatar) })} size={208} level="M" /></div>
            <p className="muted small mono" style={{ wordBreak: 'break-all', marginTop: 14 }}>{identity.did}</p>
            <p className="muted small">{t('只包含公钥{extra}，不含助记词或私钥', { extra: profile.nickname ? t('、昵称与头像') : '' })}</p>
            <div className="divider" />
            <div className="quick-grid">
              <button className="quick-tile" onClick={() => setScanOpen('add')}>
                <span className="ic">📷</span>{t('扫一扫添加联系人')}
              </button>
              <button className="quick-tile" onClick={() => setSheet('identity')}>
                <span className="ic">🔑</span>{t('身份密钥')}
              </button>
              <button className="quick-tile" onClick={() => { setSheet(null); setActiveChat(null); setSubView('transfer'); setXferRole('choose'); setPair(null); setProgress(0) }}>
                <span className="ic">📲</span>{t('聊天记录迁移')}
              </button>
              <button className="quick-tile danger" onClick={() => setSheet('logout')}>
                <span className="ic">🚪</span>{t('退出登录')}
              </button>
            </div>
          </div>
        </div>
      )}

      {sheet === 'media' && (
        <div className="sheet-mask" onClick={() => { setSheet(null); clearMediaPick() }}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            {!mediaFile ? (
              <>
                <h3>{t('更多功能')}</h3>
                <div className="attach-grid">
                  <button className="attach-tile" onClick={() => { setSheet(null); clearMediaPick(); startVoiceCall() }}>
                    <span className="ic">📞</span>{t('语音通话')}
                  </button>
                  <button className="attach-tile" onClick={() => { setSheet(null); clearMediaPick(); startVideoCall() }}>
                    <span className="ic">📹</span>{t('视频通话')}
                  </button>
                  <button className="attach-tile" onClick={() => pickMedia('image')}>
                    <span className="ic">🖼️</span>{t('照片')}
                  </button>
                  <button className="attach-tile" onClick={() => pickMedia('video')}>
                    <span className="ic">🎬</span>{t('视频')}
                  </button>
                  <button className="attach-tile" onClick={() => pickMedia('file')}>
                    <span className="ic">📄</span>{t('文件')}
                  </button>
                </div>
                <p className="muted small">{t('附件加密后随消息端到端传输，仅收发双方能解开，不经任何服务器存储；单个附件上限 10MB。')}</p>
                <button className="btn" onClick={() => { setSheet(null); clearMediaPick() }}>{t('取消')}</button>
              </>
            ) : (
              <>
                <h3>{t('发送前确认')}</h3>
                <div className="attach-preview">
                  {mediaPreview && mediaPreview.kind === 'image' ? (
                    <img
                      src={mediaPreview.url}
                      alt=""
                      onClick={() => setViewer(mediaPreview.url)}
                      onError={() => setMediaPreview((p) => (p ? { ...p, kind: 'file' } : p))}
                    />
                  ) : mediaPreview && mediaPreview.kind === 'video' ? (
                    <video src={mediaPreview.url} controls preload="metadata" />
                  ) : (
                    <div className="attach-file-card">
                      <span className="ic">📄</span>
                      <div className="grow">
                        <div className="title-line ellipsis">{mediaFile.name || t('附件')}</div>
                        <div className="sub-line">{fmtBytes(mediaFile.size)}</div>
                      </div>
                    </div>
                  )}
                </div>
                <div className="small muted">{mediaFile.name || t('附件')} · {fmtBytes(mediaFile.size)}{t(' · 加密后端到端发送')}</div>
                <div style={{ height: 10 }} />
                <input className="field" placeholder={t('添加说明（可选）…')} value={mediaCaption} onChange={(e) => setMediaCaption(e.target.value)} />
                <button className="btn primary" disabled={busy} onClick={sendMedia}>{busy ? t('发送中…') : t('发送')}</button>
                <button className="btn" onClick={clearMediaPick}>{t('重新选择')}</button>
              </>
            )}
          </div>
        </div>
      )}
      <input ref={mediaInputRef} data-input="media" type="file" style={{ display: 'none' }} onChange={onMediaPicked} />

      {sheet === 'mnAttach' && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            <h3>{t('录入助记词')}</h3>
            <p className="muted small">{t('这台设备未留存助记词。若你建号时抄写了备份，可在此录入保存，之后在「我的 → 助记词」随时可查看。')}</p>
            <label>{t('助记词')}</label>
            <textarea className="field" rows={3} value={mnAttachText} onChange={(e) => setMnAttachText(e.target.value)} placeholder={t('例如：orbit witness cobalt …')} />
            {lockStatus.locked && (
              <>
                <label>{t('本地密码')}</label>
                <input
                  className="field"
                  type="password"
                  value={mnAttachPass}
                  onChange={(e) => setMnAttachPass(e.target.value)}
                  placeholder={t('输入本地密码')}
                  autoComplete="current-password"
                />
              </>
            )}
            {mnAttachErr && <p className="small" style={{ color: 'var(--danger)', marginTop: 10 }}>{mnAttachErr}</p>}
            <div style={{ height: 16 }} />
            <button className="btn primary" disabled={mnAttachBusy || !mnAttachText.trim() || (lockStatus.locked && !mnAttachPass)} onClick={() => void submitMnemonicAttach()}>{mnAttachBusy ? t('验证中…') : t('验证并保存')}</button>
            <button className="btn" disabled={mnAttachBusy} onClick={() => setSheet(null)}>{t('暂不录入')}</button>
          </div>
        </div>
      )}

      {sheet === 'lock' && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            <h3>
              {lockMode === 'set' ? t('设置本地密码')
                : lockMode === 'change' ? t('修改本地密码')
                : (lockStatus.biometric ? t('关闭生物识别解锁') : t('启用生物识别解锁'))}
            </h3>
            <p className="muted small">{t('本地密码只保存在这台设备上，不上传、不可恢复。')}</p>
            {lockMode !== 'set' && (
              <>
                <label>{t('当前密码')}</label>
                <input className="field" type="password" value={pwOld} onChange={(e) => setPwOld(e.target.value)} placeholder={t('当前本地密码')} autoComplete="current-password" />
              </>
            )}
            {(lockMode === 'set' || lockMode === 'change') && (
              <>
                <label>{lockMode === 'change' ? t('新密码（至少 8 位，含字母 / 数字 / 符号至少两类）') : t('密码（至少 8 位，含字母 / 数字 / 符号至少两类）')}</label>
                <input className="field" type="password" value={pw1} onChange={(e) => setPw1(e.target.value)} placeholder={t('至少 8 位，含两类字符')} autoComplete="new-password" />
                {(lockMode === 'set' || lockMode === 'change') && pw1 && passwordStrengthError(pw1) && (
                  <p className="small" style={{ color: 'var(--danger)', marginTop: 8 }}>{passwordStrengthError(pw1)}</p>
                )}
                <label>{t('确认密码')}</label>
                <input className="field" type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} placeholder={t('再输入一次')} autoComplete="new-password" />
              </>
            )}
            {lockMode === 'set' && bioCapable && (
              <button className="btn slim" style={{ marginTop: 12 }} onClick={() => setBioOn(!bioOn)}>
                {bioOn ? '✓' : '○'} {t('同时启用面容 / 指纹解锁')}
              </button>
            )}
            {lockMode === 'bio' && <p className="muted small">{t('开启后可用面容 / 指纹代替输入密码；关闭会清除本机生物凭据。')}</p>}
            <div style={{ height: 16 }} />
            <button className="btn primary" disabled={lockBusy} onClick={() => void submitLockForm()}>
              {lockBusy ? t('处理中…') : lockMode === 'bio' ? (lockStatus.biometric ? t('确认关闭') : t('确认启用')) : t('保存')}
            </button>
          </div>
        </div>
      )}

      {sheet === 'update' && (
        <div className="sheet-mask" onClick={() => setSheet(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="grabber" />
            <h3>{t('检查更新')}</h3>
            {siteCfgErr && <p className="small" style={{ color: 'var(--danger)' }}>{siteCfgErr}</p>}
            {!siteCfg && !siteCfgErr && <p className="muted small">{t('正在获取版本信息…')}</p>}
            {siteCfg && (
              <>
                {siteCfg.announcement && (
                  <div className="card" style={{ marginBottom: 12 }}>
                    <div className="title-line">{t('公告')}</div>
                    <p className="muted small" style={{ lineHeight: 1.7 }}>{siteCfg.announcement}</p>
                  </div>
                )}
                <div className="row between">
                  <div>
                    <div className="title-line">{t('Web 端')}</div>
                    <div className="sub-line">{t('当前 v{ver}', { ver: APP_VERSION })}{siteCfg.web?.version && compareVersions(siteCfg.web.version, APP_VERSION) > 0 ? t(' · 可更新到 v{ver}', { ver: siteCfg.web.version }) : t(' · 已是最新')}</div>
                  </div>
                  {siteCfg.web?.version && compareVersions(siteCfg.web.version, APP_VERSION) > 0 && (
                    <button className="btn slim primary" onClick={() => location.reload()}>{t('刷新页面更新')}</button>
                  )}
                </div>
                <div className="divider" />
                <div className="row between">
                  <div>
                    <div className="title-line">{t('Android 端')}</div>
                    <div className="sub-line">
                      {siteCfg.android?.apkUrl ? t('最新 v{ver}', { ver: siteCfg.android.versionName ?? '' }) + (siteCfg.android.notes ? ` · ${siteCfg.android.notes}` : '') : t('暂未开放下载')}
                    </div>
                  </div>
                  {siteCfg.android?.apkUrl && (
                    <button className="btn slim primary" disabled={!!dl} onClick={() => void downloadApk()}>
                      {dl ? t('下载中…') : t('下载 APK')}
                    </button>
                  )}
                </div>
                {dl && (
                  <>
                    <div className="progress"><i style={{ width: `${dl.total ? Math.round(dl.done / dl.total * 100) : 100}%` }} /></div>
                    <p className="muted small">
                      {dl.total
                        ? `${fmtBytes(dl.done)} / ${fmtBytes(dl.total)}（${Math.round(dl.done / dl.total * 100)}%）`
                        : t('{done} 已下载…', { done: fmtBytes(dl.done) })}
                    </p>
                    <button className="btn slim" onClick={() => dlAbort.current?.abort()}>{t('取消下载')}</button>
                  </>
                )}
                {siteCfg.ios?.url && (
                  <>
                    <div className="divider" />
                    <div className="row between">
                      <div>
                        <div className="title-line">{t('iOS 端')}</div>
                        <div className="sub-line">TestFlight / App Store</div>
                      </div>
                      <a className="btn slim primary" href={siteCfg.ios.url} target="_blank" rel="noreferrer">{t('前往下载')}</a>
                    </div>
                  </>
                )}
                {siteCfg.web?.notes && <p className="muted small" style={{ lineHeight: 1.7, marginTop: 12 }}>{siteCfg.web.notes}</p>}
              </>
            )}
            {!siteCfg && !siteCfgErr && null}
            {siteCfgErr && <button className="btn slim" style={{ marginTop: 10 }} onClick={() => void openUpdateSheet()}>{t('重试')}</button>}
          </div>
        </div>
      )}

      {sheet === 'logout' && (
        <div className="modal-mask" onClick={() => setSheet(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="row"><span className="chip danger">{t('不可逆操作')}</span></div>
            <h3 style={{ marginTop: 14 }}>{t('退出登录')}</h3>
            <div className="warn-box">
              {t('警告：退出将永久销毁本机所有聊天记录，且无法恢复！')}
              <div style={{ marginTop: 8, fontWeight: 700 }}>{t('退出后需用助记词重新登录。若你遗忘或丢失助记词，身份与联系人将永远无法找回！')}</div>
            </div>
            <p className="muted small" style={{ lineHeight: 1.7 }}>{t('身份和联系人会保留。下次用助记词登录后，聊天界面为空白。')}</p>
            <p className="small" style={{ marginTop: 12 }}>{t('请输入「我已知晓」以确认')}</p>
            <input
              className="field"
              value={logoutAck}
              onChange={(e) => setLogoutAck(e.target.value)}
              onPaste={(e) => e.preventDefault()}
              onDrop={(e) => e.preventDefault()}
              placeholder={t('我已知晓')}
              autoComplete="off"
            />
            <div className="row" style={{ marginTop: 16 }}>
              <button className="btn" disabled={busy} onClick={() => setSheet(null)}>{t('取消')}</button>
              <button className="btn danger" disabled={busy || logoutAck.trim() !== t('我已知晓')} onClick={() => void logout()}>{busy ? t('正在退出…') : t('确认退出并销毁')}</button>
            </div>
          </div>
        </div>
      )}

      {/* 扫码器放最后：叠在「添加联系人」等弹层之上 */}
      {scanOpen && (
        <QrScanner
          context={scanOpen === 'add' ? 'contact' : 'xfer'}
          onResult={scanOpen === 'add' ? onAddScanResult : onScanResult}
          onClose={() => setScanOpen(null)}
        />
      )}

      {viewer && (
        <div className="media-viewer" onClick={() => setViewer(null)}>
          <button className="viewer-close" title={t('关闭')} onClick={() => setViewer(null)}>✕</button>
          <img src={viewer} alt="" />
        </div>
      )}
      {/* 通话层：来电/呼出/通话中（叠在一切弹层之上） */}
      {callUi && (
        <CallOverlay
          ui={callUi}
          localStream={rtcRef.current?.localStream ?? null}
          remoteStream={rtcRef.current?.remoteStream ?? null}
          onAccept={() => callRef.current?.accept()}
          onReject={() => callRef.current?.reject()}
          onHangup={() => callRef.current?.hangup()}
          onToggleMute={() => {
            const next = !callUi.muted
            rtcRef.current?.setMicEnabled(!next)
            setCallUi((p) => (p ? { ...p, muted: next } : p))
          }}
          onToggleVideo={toggleVideo}
          onSwitchCamera={() => void switchCamera()}
        />
      )}
      {toast && <div className={`toast ${toast.kind ?? ''}`}>{toast.text}</div>}
    </div>
  )

  /** 打开「检查更新」弹层：拉站点配置（超时/失败显示错误态，可重试） */
  async function openUpdateSheet() {
    setSheet('update')
    setSiteCfg(null)
    setSiteCfgErr('')
    try {
      setSiteCfg(await fetchSiteConfig())
    } catch (e) {
      setSiteCfgErr((e as Error).message || t('获取版本信息失败'))
    }
  }

  /** 下载 APK（流式上报进度；老 WebView 不支持流时整包下载后保存） */
  async function downloadApk() {
    const url = siteCfg?.android?.apkUrl
    if (!url || dl) return
    const abs = url.startsWith('http') ? url : `${siteConfigUrl().replace(/\/relay\/config$/, '')}${url}`
    const ctrl = new AbortController()
    dlAbort.current = ctrl
    setDl({ done: 0, total: null })
    try {
      await downloadWithProgress(abs, (done, total) => setDl({ done, total }), ctrl.signal)
      showToast(t('安装包已保存，请打开文件安装'), 'ok')
    } catch (e) {
      if ((e as Error).name === 'AbortError') showToast(t('已取消下载'), undefined)
      else showToast((e as Error).message || t('下载失败'), 'error')
    } finally {
      dlAbort.current = null
      setDl(null)
    }
  }

  /** 打开备注编辑（会话头点击 / 联系人列表 ✎ 都走这里） */
  function openAlias(c: Contact) {
    setAliasTarget(c)
    setAliasDraft(c.alias && c.alias !== shortDid(c.did) ? c.alias : '')
    setSheet('alias')
  }

  async function saveAlias() {
    if (!identity || !aliasTarget) return
    const next: Contact = { ...aliasTarget, alias: aliasDraft.trim() }
    try {
      await putContact(next, identity.vaultKey)
      await reload(identity)
      // 会话头同步显示新备注（渲染链上的派生对象要手动同步）
      setActiveChat((prev) => (prev && prev.did === next.did ? next : prev))
      setSheet(null)
      showToast(t('备注已保存'), 'ok')
    } catch (e) {
      showToast(t('备注保存失败：{msg}', { msg: (e as Error).message }), 'error')
    }
  }

  async function addContactFor(did: string, name: string) {
    if (!identity) return
    if (did === identity.did) {
      showToast(t('不能添加自己为联系人'), 'error')
      return
    }
    let contact: Contact
    try {
      contact = contactFromDid(did, name)
    } catch (e) {
      showToast((e as Error).message, 'error')
      return
    }
    try {
      const existed = contacts.some((c) => c.did === contact.did)
      await putContact(contact, identity.vaultKey)
      await reload(identity)
      // 握手：添加即告知对方，对方在陌生人会话/联系人里都能看到
      if (!existed) {
        void sendMessage({ kind: 'hello', from: identity.did, to: contact.did, text: t('我把你添加为联系人了，开始加密对话吧'), ts: Date.now() }, contact)
      }
      showToast(t('已添加联系人 {name}', { name: contactDisplayName(contact) }), 'ok')
    } catch (e) {
      showToast(t('添加失败：{msg}', { msg: (e as Error).message }), 'error')
    }
  }
}
