import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { NativeModules } from 'react-native'
import {
  ActivityIndicator, Alert, AppState, Clipboard, Image, Linking, Modal, PermissionsAndroid, Platform, SafeAreaView, ScrollView,
  StatusBar, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native'
import DocumentPicker from 'react-native-document-picker'
import RNFS from 'react-native-fs'
// @ts-ignore RN 内部模块无 TS 声明：裁剪/缩放头像用（displaySize 等比输出）
import NativeImageEditor from 'react-native/Libraries/Image/NativeImageEditor'
import { QrView } from './QrView'
import {
  attachMnemonic, bindOutbox, burnMessages, changeLockPassword, clearPersistedIdentity, contactDisplayName, contactFromDid, contactFromQr, createBackup,
  createIdentity, emptyProfile, enqueueOutbox, fromB64, getDeviceAddr, getLockStatus, identityFingerprint, identityFromMnemonic, identityQrPayload,
  importBackup, deleteContact, deleteMessage, listContacts, listMessages, loadPersistedIdentity, loadProfile, makeId, openMessage, parseTransferQr, passwordStrengthError,
  persistIdentity, putContact, putMessage, qrAvatarOf, randomBytes, recordToStored, RelayTransport, saveProfile, sealMessage,
  setBiometricEnabled, setLocalLock, shortDid, toB64, toHex, toStored, transferQrPayload, unlockWithBiometric, unlockWithPassword,
  type Contact, type IdentityMaterial, type LockStatus, type Peer, type PlainMessage, type Profile, type TransferPairing,
  type StoredMessage, type Transport, type TransferMode, type CallMedia, type CallResult, type CallSignal,
} from '@nexuschat/core'
import { CallSession, type CallAction } from '@nexuschat/core/call'
import { rtcCapable, WebRtcCall } from './call-rtc'
import { CallOverlay, type CallUi } from './CallOverlay'
import { APP_VERSION_CODE, APP_VERSION_NAME, configUrl, RELAY_URLS } from './config'
import { initPlatform, supportsBiometric } from './platform'

type Screen = 'chats' | 'contacts' | 'me' | 'backup' | 'transfer' | 'identity' | 'mnemonic' | 'password' | 'notify'
type OnboardStep = 'welcome' | 'create' | 'verify' | 'import' | 'lock'

const timeOf = (ts: number) => new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

// ---------- 消息通知 / 提示音：本机偏好 + 原生提示音（与 web 同口径） ----------
const ALERT_PREFS_FILE = 'nexuschat-alert-prefs.json'

type AlertPrefs = { notify: boolean; sound: boolean }
const alertPrefs: AlertPrefs = { notify: true, sound: true }

/** 提示音：原生模块不可用时静默降级，不打断收信 */
function playBeep(video = false) {
  try {
    const module = (NativeModules as Record<string, { playBeep?: (v: boolean) => void }>).NexusAlerts
    module?.playBeep?.(video)
  } catch { /* 原生能力不可用不影响主流程 */ }
}

async function loadAlertPrefs() {
  try {
    const path = `${RNFS.DocumentDirectoryPath}/${ALERT_PREFS_FILE}`
    if (await RNFS.exists(path)) {
      const raw = JSON.parse(await RNFS.readFile(path, 'utf8')) as Partial<AlertPrefs>
      if (typeof raw.notify === 'boolean') alertPrefs.notify = raw.notify
      if (typeof raw.sound === 'boolean') alertPrefs.sound = raw.sound
    }
  } catch { /* 偏好损坏/不可读时保留默认开启 */ }
}

async function saveAlertPrefs() {
  try {
    await RNFS.writeFile(`${RNFS.DocumentDirectoryPath}/${ALERT_PREFS_FILE}`, JSON.stringify(alertPrefs), 'utf8')
  } catch { /* 写入失败仅内存生效，不打断切换 */ }
}

/** 单个附件上限：附件随信封端到端内联传输（与 web 同口径） */
const MEDIA_MAX_BYTES = 10 * 1024 * 1024

const fmtBytes = (n: number) =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : n >= 1024 ? `${Math.round(n / 1024)}KB` : `${n}B`

const mediaKindOf = (mime?: string, name?: string): 'image' | 'video' | 'file' => {
  const m = (mime || '').toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  const ext = (name || '').split('.').pop()?.toLowerCase() ?? ''
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif'].includes(ext)) return 'image'
  if (['mp4', 'mov', 'webm', 'm4v'].includes(ext)) return 'video'
  return 'file'
}

/** 通话摘要展示：双方时间线共用发起方发来的同一条记录（语音/视频分开写，符合当前功能口径） */
const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

const describeCall = (result: CallResult, durationMs: number, media: CallMedia = 'audio') =>
  result === 'completed' ? `${media === 'video' ? '视频通话' : '语音通话'} · ${fmtDur(durationMs)}`
  : result === 'missed' ? '未接来电'
  : result === 'rejected' ? '已拒绝'
  : result === 'cancelled' ? '已取消'
  : result === 'busy' ? '对方忙线'
  : '呼叫失败'

const plainLabel = (body: PlainMessage) => {
  if (body.kind === 'hello') return body.text || '我把你添加为联系人了'
  if (body.kind === 'voice') return '[语音消息]'
  if (body.kind === 'call') return describeCall(body.call?.result ?? 'completed', body.call?.durationMs ?? 0, body.call?.media ?? 'audio')
  if (body.kind.startsWith('call-')) return '' // 通话信令不进时间线
  if (body.kind === 'media') {
    const m = body.media
    if (!m) return '[附件]'
    if (!m.dataB64) return `[媒体] ${m.name ?? '附件'}` // 旧版占位消息：只有文件名没有附件内容
    const k = mediaKindOf(m.mime, m.name)
    return k === 'image' ? '[图片]' : k === 'video' ? '[视频]' : `[文件] ${m.name}`
  }
  return body.text ?? ''
}

/** 微信式居中时间点：同一时间段只在开头显示一次（与上一条间隔 5 分钟即新段），与 Web 同口径 */
const TIME_SEGMENT_GAP_MS = 5 * 60 * 1000
function timeChipOf(ts: number) {
  const d = new Date(ts)
  const now = new Date()
  const same = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  const yest = new Date(now)
  yest.setDate(now.getDate() - 1)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (same(d, now)) return hm
  if (same(d, yest)) return `昨天 ${hm}`
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
}

/** 助记词展示区（防截屏）：切后台/失活立即遮挡，回前台需手动点开；RN Text 默认不可选中复制 */
function MnemonicWords({ mnemonic, revealed = true, numbered = false }: { mnemonic: string; revealed?: boolean; numbered?: boolean }) {
  const [masked, setMasked] = useState(false)
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => { if (s !== 'active') setMasked(true) })
    return () => sub.remove()
  }, [])
  if (!revealed) {
    return <View>{mnemonic.split(' ').map((_, i) => <Text key={i} style={styles.word}>••••</Text>)}</View>
  }
  if (masked) {
    return (
      <TouchableOpacity onPress={() => setMasked(false)}>
        <Text style={styles.mnemMask}>已自动遮挡防止截屏 · 点击重新显示</Text>
      </TouchableOpacity>
    )
  }
  return <View>{mnemonic.split(' ').map((w, i) => <Text key={i} style={styles.word}>{numbered ? `${i + 1}. ` : ''}{w}</Text>)}</View>
}

/** 图片附件 → dataURI（RN <Image> 直接渲染，零额外依赖） */
const imageRefOf = (body: PlainMessage): { uri: string; caption?: string } | undefined => {
  const m = body.media
  if (body.kind !== 'media' || !m?.dataB64) return undefined
  if (mediaKindOf(m.mime, m.name) !== 'image') return undefined
  return { uri: `data:${m.mime || 'image/jpeg'};base64,${m.dataB64}`, caption: body.text || undefined }
}

export default function App() {
  const [ready, setReady] = useState(false)
  const [identity, setIdentity] = useState<IdentityMaterial | null>(null)
  const [onboardStep, setOnboardStep] = useState<OnboardStep>('welcome')
  const [mnemonic, setMnemonic] = useState('')
  const [importText, setImportText] = useState('')
  /** 创建确认：抽 3 词回填，全对才放行（替代自认勾选） */
  const [quizPos, setQuizPos] = useState<number[]>([])
  const [quizAns, setQuizAns] = useState<string[]>(['', '', ''])
  const [screen, setScreen] = useState<Screen>('chats')
  const [contacts, setContacts] = useState<Contact[]>([])
  const [messages, setMessages] = useState<StoredMessage[]>([])
  const [plain, setPlain] = useState<Record<string, string>>({})
  /** 已解密图片附件：dataURI 直接渲染（与 web 同形态的图片气泡） */
  const [mediaImgs, setMediaImgs] = useState<Record<string, { uri: string; caption?: string }>>({})
  /** 媒体发送：两步流（选择 → 预览确认） */
  const [mediaOpen, setMediaOpen] = useState(false)
  const [mediaFile, setMediaFile] = useState<{ uri: string; name: string; size: number; mime: string } | null>(null)
  const [mediaCaption, setMediaCaption] = useState('')
  const [activeChat, setActiveChat] = useState<Contact | null>(null)
  const [draft, setDraft] = useState('')
  const [peers, setPeers] = useState<Peer[]>([])
  const [qrOpen, setQrOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  /** 备注编辑：目标联系人 + 草稿（添加时能填，之后随时可改） */
  const [aliasTarget, setAliasTarget] = useState<Contact | null>(null)
  const [aliasDraft, setAliasDraft] = useState('')
  const [didInput, setDidInput] = useState('')
  const [aliasInput, setAliasInput] = useState('')
  /** 设备迁移：本机会话地址 + 识别到的新设备配对 */
  const [devAddr, setDevAddr] = useState('')
  const [pair, setPair] = useState<TransferPairing | null>(null)
  const [pairInput, setPairInput] = useState('')
  const [identityOpen, setIdentityOpen] = useState(false)
  /** 项目说明（与网页落地页同内容）：只在「我的 → 关于」里，其余界面直接使用 */
  const [aboutOpen, setAboutOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<string[]>([])
  const [locked, setLocked] = useState(false)
  const [lockBio, setLockBio] = useState(false)
  const [lockStatus, setLockStatus] = useState<LockStatus>({ locked: false, biometric: false })
  const [lockSheet, setLockSheet] = useState<'set' | 'change' | 'bio' | null>(null)
  const [logoutOpen, setLogoutOpen] = useState(false)
  const [logoutAck, setLogoutAck] = useState('')
  const [bioSupported, setBioSupported] = useState(false)
  const [unlockPass, setUnlockPass] = useState('')
  const [unlockErr, setUnlockErr] = useState('')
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
  /** 登录后一次性补录助记词（存量身份未留存的补救通道）：弹层录入表单 */
  const [mnAttachOpen, setMnAttachOpen] = useState(false)
  const [mnAttachText, setMnAttachText] = useState('')
  const [mnAttachPass, setMnAttachPass] = useState('')
  const [mnAttachErr, setMnAttachErr] = useState('')
  const [mnAttachBusy, setMnAttachBusy] = useState(false)
  /** 个人资料（头像/昵称）：只存本机，随公钥二维码点对点交换 */
  const [profile, setProfile] = useState<Profile>(emptyProfile())
  const [profileDraft, setProfileDraft] = useState<Profile>(emptyProfile())
  const [profileOpen, setProfileOpen] = useState(false)
  const [progress, setProgress] = useState(0)
  /** 迁移页角色前置：进入内容前先选角色，不在同页并列两套流程 */
  const [xferRole, setXferRole] = useState<'choose' | 'recv' | 'send'>('choose')
  /** 配对码动态轮换 nonce：码面定时更新、截屏即过期，不参与解析端校验 */
  const [qrNonce, setQrNonce] = useState(() => toHex(randomBytes(4)))

  const transport = useRef<Transport | null>(null)
  const identityRef = useRef<IdentityMaterial | null>(null)
  const contactsRef = useRef<Contact[]>([])
  /** 已处理过的信封 id：补发/重复投递幂等，不重复入库与提示 */
  const seenIds = useRef<Set<string>>(new Set())
  /** 新消息自动滚到底部 */
  const chatScrollRef = useRef<ScrollView | null>(null)
  /** 引导流程中待进入的身份（建号后先设本地密码再进入） */
  const pendingIdentity = useRef<IdentityMaterial | null>(null)
  /** 通话：状态机（core/call，纯逻辑）+ 媒体适配器（WebRTC）+ 全屏通话 UI */
  const [callUi, setCallUi] = useState<CallUi | null>(null)
  const [toast, setToast] = useState<{ id: number; msg: string } | null>(null)
  const callRef = useRef<CallSession | null>(null)
  const rtcRef = useRef<WebRtcCall | null>(null)
  /** 适配器建立前先到的远端 ICE 候选：绝不静默丢弃 */
  const pendingIceRef = useRef<string[]>([])

  const notify = useCallback((title: string, message?: string) => Alert.alert(title, message), [])

  /** 来消息提醒：提示音与通知独立开关；操作结果/错误仍走 notify，不受影响 */
  const notifyIncoming = useCallback((title: string, message?: string) => {
    if (alertPrefs.sound) playBeep()
    if (alertPrefs.notify) Alert.alert(title, message)
  }, [])

  /** 通知偏好 tick：切换后触发子页重渲染（偏好本身是模块级镜像） */
  const [alertTick, setAlertTick] = useState(0)

  /** 轻提示（通话结束原因、呼叫失败等一次性反馈）：2.6s 自动消失 */
  const showToast = useCallback((msg: string) => {
    const id = Date.now()
    setToast({ id, msg })
    setTimeout(() => setToast((p) => (p && p.id === id ? null : p)), 2600)
  }, [])

  /** 检查更新：对比站点配置里的 Android versionCode，有新版弹窗引导下载 */
  const [updateBusy, setUpdateBusy] = useState(false)
  const checkUpdate = useCallback(() => {
    if (updateBusy) return
    setUpdateBusy(true)
    const timer = setTimeout(() => setUpdateBusy(false), 10000)
    void fetch(configUrl(), { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`配置服务返回 ${res.status}`)
        return res.json()
      })
      .then((cfg: { android?: { versionName?: string; versionCode?: number; apkUrl?: string; notes?: string } }) => {
        clearTimeout(timer)
        setUpdateBusy(false)
        const remote = cfg.android || {}
        const code = Number(remote.versionCode) || 0
        if (code > APP_VERSION_CODE && remote.apkUrl) {
          Alert.alert(
            `发现新版本 v${remote.versionName || code}`,
            remote.notes ? `更新内容：${remote.notes}` : '是否前往下载安装包？',
            [
              { text: '稍后', style: 'cancel' },
              {
                text: '前往下载',
                onPress: () => {
                  const abs = /^https?:/.test(remote.apkUrl || '')
                    ? remote.apkUrl!
                    : `${configUrl().replace(/\/relay\/config$/, '')}${remote.apkUrl}`
                  void Linking.openURL(abs).catch(() => notify('无法打开下载页', '请稍后重试'))
                },
              },
            ],
          )
        } else {
          notify('已是最新版本', `当前 v${APP_VERSION_NAME}（${APP_VERSION_CODE}）`)
        }
      })
      .catch((e: Error) => {
        clearTimeout(timer)
        setUpdateBusy(false)
        notify('检查更新失败', e.message || '网络不可达')
      })
  }, [notify, updateBusy])

  const refreshPlain = useCallback(async (ms: StoredMessage[], me: IdentityMaterial, cs: Contact[]) => {
    const map: Record<string, string> = {}
    const imgs: Record<string, { uri: string; caption?: string }> = {}
    for (const m of ms) {
      try {
        const contact = cs.find((c) => c.did === m.chatDid)
        // 收件人公钥：out 消息看对方（未加好友时从 DID 推导，否则自己的发送记录读不回来）；in 消息信封自带
        const peerX = m.direction === 'out'
          ? (contact?.xPub ?? (() => { try { return contactFromDid(m.chatDid).xPub } catch { return undefined } })())
          : m.envelope.fromX
        if (!peerX) throw new Error('no peer key')
        const body = await openMessage(m.envelope, me, peerX, contact?.edPub)
        map[m.id] = plainLabel(body)
        const img = imageRefOf(body)
        if (img) imgs[m.id] = img
      } catch {
        map[m.id] = '[无法解密 · 密钥不可用]'
      }
    }
    setPlain(map)
    setMediaImgs(imgs)
  }, [])

  const reload = useCallback(async (me: IdentityMaterial) => {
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

  const addLog = useCallback((line: string) => setLog((prev) => [`${timeOf(Date.now())} ${line}`, ...prev].slice(0, 8)), [])

  const bootstrap = useCallback(async (me: IdentityMaterial) => {
    identityRef.current = me
    setIdentity(me)
    // 登录后一次性补录：存量身份未留存助记词时提示录入（可跳过，下次登录再提示）
    if (!me.mnemonic) {
      setMnAttachText('')
      setMnAttachPass('')
      setMnAttachErr('')
      setMnAttachOpen(true)
    }
    setProfile(await loadProfile())
    const addr = await getDeviceAddr()
    setDevAddr(addr)
    callRef.current = new CallSession({ selfDid: me.did, onAction: (a) => handleCallAction(a) })
    await reload(me)
    if (!transport.current) {
      const t = new RelayTransport(me.did, `NexusChat-${addr.slice(-6)}`, RELAY_URLS, undefined, addr)
      transport.current = t
      bindOutbox(t, me.vaultKey) // ACK 出队 + 对端上线自动补发未确认信封
      t.onPeers((list) => setPeers(list))
      t.onEnvelope(async (env) => {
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
          setPlain((prev) => ({ ...prev, [stored.id]: plainLabel(body) }))
          const imgIn = imageRefOf(body)
          if (imgIn) setMediaImgs((prev) => ({ ...prev, [stored.id]: imgIn }))
          const label = contactDisplayName(from)
          if (body.kind === 'hello') notifyIncoming('新的联系人', `${label} 把你添加为联系人了`)
          else if (body.kind === 'call') {
            // 通话摘要：未接来电单独提醒；已接通/已挂断的记录不打扰（通话刚结束）
            if (body.call?.result === 'missed') notifyIncoming('未接来电', `${label} · ${body.call?.media === 'video' ? '视频通话' : '语音通话'}`)
          }
          else if (!known) notifyIncoming('新联系人来信', `${label}：${plainLabel(body)}`)
          else notifyIncoming('收到新消息', `${label}：${plainLabel(body)}`)
        } catch {
          notify('无法解密', '收到一条不属于当前身份的消息')
        }
      })
      t.onFile(async (file) => {
        const self = identityRef.current
        if (!self) return
        if (file.to !== self.did) {
          notify('安全警告', '身份不匹配，接收被拒绝')
          addLog('拒绝接收：身份不匹配')
          return
        }
        const result = await importBackup(file.bytes, self)
        if (!result.ok) {
          notify('导入失败', result.message)
          addLog(`导入失败：${result.code}`)
          return
        }
        for (const record of result.records) await putMessage(recordToStored(record, self.did), self.vaultKey)
        await reload(self)
        notify('导入完成', `${result.records.length} 条消息`)
      })
      t.start()
    }
    setReady(true)
  }, [addLog, notify, notifyIncoming, reload])

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        await initPlatform()
        if (!alive) return
        await loadAlertPrefs()
        if (!alive) return
        setBioSupported(await supportsBiometric())
        const status = await getLockStatus()
        if (!alive) return
        if (status.locked) {
          setLockBio(status.biometric)
          setLocked(true)
          setReady(true)
          if (status.biometric) {
            const id = await unlockWithBiometric()
            if (!alive || !id) return
            setReady(false)
            await bootstrap(id)
            setLocked(false)
          }
          return
        }
        const restored = await loadPersistedIdentity()
        if (!alive) return
        if (restored) await bootstrap(restored)
        else setReady(true)
      } catch (e) {
        if (!alive) return
        setReady(true)
        notify('启动失败', (e as Error).message || '请重试；若反复失败，可清除应用数据后用助记词恢复')
      }
    })()
    return () => {
      alive = false
      transport.current?.stop()
      transport.current = null
    }
  }, [bootstrap, notify])

  useEffect(() => {
    if (identity) void getLockStatus().then(setLockStatus).catch(() => notify('本地密码状态刷新失败'))
  }, [identity, notify])

  // 迁移配对码动态轮换：码面定时更新，截屏即过期
  useEffect(() => {
    if (screen !== 'transfer' || xferRole !== 'recv') return
    const timer = setInterval(() => setQrNonce(toHex(randomBytes(4))), 9000)
    return () => clearInterval(timer)
  }, [screen, xferRole])

  // 配对码内容按 nonce 轮换；ts 不进依赖，避免每次渲染都重排沙粒
  const pairPayload = useMemo(
    () => (devAddr && identity ? transferQrPayload(identity, `设备-${devAddr.slice(-6).toUpperCase()}`, devAddr, qrNonce) : 'nexuschat'),
    [identity, devAddr, qrNonce],
  )

  async function submitUnlock() {
    if (lockBusy || !unlockPass) return
    setLockBusy(true)
    setUnlockErr('')
    setReady(false)
    try {
      const id = await unlockWithPassword(unlockPass)
      if (!id) {
        setReady(true)
        setUnlockErr('密码错误，请重试')
        return
      }
      await bootstrap(id)
      setLocked(false)
      setUnlockPass('')
    } catch (e) {
      setReady(true)
      setUnlockErr((e as Error).message || '解锁失败，请重试')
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
        setMnPassErr('密码错误，请重试')
        return
      }
      setMnemonicUnlocked(true)
      setShowMnemonic(false) // 验证通过默认打码，点「显示」再露词
      setMnPass('')
    } catch (e) {
      setMnPassErr((e as Error).message || '验证失败，请重试')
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
      setMnAttachOpen(false)
      notify('助记词已保存到这台设备')
    } catch (e) {
      setMnAttachErr((e as Error).message || '验证失败，请重试')
    } finally {
      setMnAttachBusy(false)
    }
  }

  async function bioUnlock() {
    if (lockBusy) return
    setLockBusy(true)
    setUnlockErr('')
    setReady(false)
    try {
      const id = await unlockWithBiometric()
      if (!id) {
        setReady(true)
        setUnlockErr('生物识别未通过，请输入密码')
        return
      }
      await bootstrap(id)
      setLocked(false)
    } catch (e) {
      setReady(true)
      setUnlockErr((e as Error).message || '解锁失败，请重试')
    } finally {
      setLockBusy(false)
    }
  }

  function forgetLock() {
    Alert.alert(
      '忘记本地密码',
      '将清除本机的本地密码与生物识别凭据，需重新输入助记词进入。本机聊天记录不会被删除。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '继续',
          style: 'destructive',
          onPress: () => void (async () => {
            try {
              await clearPersistedIdentity()
            } catch (e) {
              notify('清除失败', (e as Error).message)
              return
            }
            setLocked(false)
            setLockBio(false)
            setLockStatus({ locked: false, biometric: false })
            setUnlockPass('')
            setUnlockErr('')
            setOnboardStep('welcome')
          })(),
        },
      ],
    )
  }

  function openLockSheet(mode: 'set' | 'change' | 'bio') {
    setLockSheet(mode)
    setPwOld('')
    setPw1('')
    setPw2('')
    setBioOn(false)
  }

  async function submitLockForm() {
    if (lockBusy || !lockSheet) return
    setLockBusy(true)
    try {
      if (lockSheet === 'set') {
        const strengthError = passwordStrengthError(pw1)
        if (strengthError) throw new Error(strengthError)
        if (pw1 !== pw2) throw new Error('两次输入的密码不一致')
        await setLocalLock(pw1, bioSupported && bioOn)
        notify('本地密码已设置', '下次启动需解锁')
      } else if (lockSheet === 'change') {
        const strengthError = passwordStrengthError(pw1)
        if (strengthError) throw new Error(strengthError)
        if (pw1 !== pw2) throw new Error('两次输入的密码不一致')
        await changeLockPassword(pwOld, pw1)
        notify('本地密码已修改')
      } else {
        await setBiometricEnabled(pwOld, !lockStatus.biometric)
        notify(lockStatus.biometric ? '已关闭生物识别解锁' : '已启用生物识别解锁')
      }
      setLockSheet(null)
      setLockStatus(await getLockStatus())
    } catch (e) {
      notify('操作失败', (e as Error).message)
    } finally {
      setLockBusy(false)
    }
  }

  async function enterWith(id: IdentityMaterial, lock: { password: string; biometric: boolean }) {
    await persistIdentity(id)
    // 建号即锁：封装种子后 SEED_KEY 移除，下次启动必须解锁
    await setLocalLock(lock.password, lock.biometric)
    await bootstrap(id)
  }

  /** 抽 3 个不重复位置（升序）做抄写回填硬校验——能填对才算真抄了 */
  function pickQuizPositions(wordCount: number): number[] {
    const idx = Array.from({ length: wordCount }, (_, i) => i)
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = idx[i]
      idx[i] = idx[j]
      idx[j] = tmp
    }
    return idx.slice(0, 3).sort((a, b) => a - b)
  }

  function generateIdentity() {
    const id = createIdentity(128)
    setMnemonic(id.mnemonic)
    setQuizPos([])
    setQuizAns(['', '', ''])
    setOnboardStep('create')
  }

  /** 进入校验页时现场抽题：返回重抄再进来会换一组位置 */
  function goVerify() {
    setQuizPos(pickQuizPositions(mnemonic.trim().split(/\s+/).length))
    setQuizAns(['', '', ''])
    setOnboardStep('verify')
  }

  function restoreIdentity() {
    try {
      pendingIdentity.current = identityFromMnemonic(importText)
      setPw1('')
      setPw2('')
      setBioOn(false)
      setOnboardStep('lock')
    } catch (e) {
      notify('助记词无效', (e as Error).message)
    }
  }

  /** 创建/导入完成后进入本地密码设置步（必设，不可跳过） */
  function startLockStep(id: IdentityMaterial) {
    pendingIdentity.current = id
    setPw1('')
    setPw2('')
    setBioOn(false)
    setOnboardStep('lock')
  }

  async function enterAfterOnboard() {
    const id = pendingIdentity.current
    if (!id || lockBusy) return
    const strengthError = passwordStrengthError(pw1)
    if (strengthError) { notify(strengthError); return }
    if (pw1 !== pw2) { notify('两次输入的密码不一致'); return }
    setLockBusy(true)
    try {
      await enterWith(id, { password: pw1, biometric: bioSupported && bioOn })
    } catch (e) {
      notify('设置失败', (e as Error).message)
    } finally {
      setLockBusy(false)
    }
  }

  async function sendText() {
    if (!identity || !activeChat || !draft.trim()) return
    setBusy(true)
    try {
      const body: PlainMessage = { kind: 'text', from: identity.did, to: activeChat.did, text: draft.trim(), ts: Date.now() }
      const env = await sealMessage(body, identity, activeChat.xPub)
      const stored = toStored(env, 'out')
      await putMessage(stored, identity.vaultKey)
      seenIds.current.add(stored.id) // 自己发出的 id 立即登记，回显/补发同 id 不再二次入库
      await enqueueOutbox(env, identity.vaultKey) // 先入队再发：对端不在线排队，ACK 后出队
      transport.current?.sendEnvelope(env)
      setMessages((prev) => [...prev, stored])
      setPlain((prev) => ({ ...prev, [stored.id]: body.text! }))
      setDraft('')
    } catch (e) {
      notify('发送失败', (e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function clearMediaPick() {
    setMediaFile(null)
    setMediaCaption('')
  }

  async function pickMedia(kind: 'image' | 'video' | 'file') {
    try {
      const type = kind === 'image' ? DocumentPicker.types.images : kind === 'video' ? DocumentPicker.types.video : DocumentPicker.types.allFiles
      const picked = await DocumentPicker.pickSingle({ type: [type] })
      if (!picked.uri) return
      let size = picked.size ?? 0
      if (!size) {
        try { size = Number((await RNFS.stat(picked.uri)).size) } catch { size = 0 }
      }
      if (size > MEDIA_MAX_BYTES) {
        notify('附件过大', `${fmtBytes(size)}，单个附件上限 ${fmtBytes(MEDIA_MAX_BYTES)}`)
        return
      }
      setMediaFile({ uri: picked.uri, name: picked.name || '附件', size, mime: picked.type || 'application/octet-stream' })
      setMediaCaption('')
    } catch (e) {
      if (!DocumentPicker.isCancel(e as Error)) notify('选择文件失败', (e as Error).message)
    }
  }

  async function sendMediaFile() {
    if (!identity || !activeChat || !mediaFile || busy) return
    setBusy(true)
    try {
      const dataB64 = await RNFS.readFile(mediaFile.uri, 'base64')
      const body: PlainMessage = {
        kind: 'media',
        from: identity.did,
        to: activeChat.did,
        media: { name: mediaFile.name, size: mediaFile.size, mime: mediaFile.mime, dataB64 },
        text: mediaCaption.trim() || undefined,
        ts: Date.now(),
      }
      const env = await sealMessage(body, identity, activeChat.xPub)
      const stored = toStored(env, 'out')
      await putMessage(stored, identity.vaultKey)
      seenIds.current.add(stored.id) // 自己发出的 id 立即登记，回显/补发同 id 不再二次入库
      await enqueueOutbox(env, identity.vaultKey) // 先入队再发：对端不在线排队，ACK 后出队
      transport.current?.sendEnvelope(env)
      setMessages((prev) => [...prev, stored])
      setPlain((prev) => ({ ...prev, [stored.id]: plainLabel(body) }))
      const imgOut = imageRefOf(body)
      if (imgOut) setMediaImgs((prev) => ({ ...prev, [stored.id]: imgOut }))
      setMediaOpen(false)
      clearMediaPick()
    } catch (e) {
      // 保留已选附件与说明，可直接重试
      notify('发送失败', (e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  /** 打开备注编辑（会话头点击 / 联系人列表「备注」都走这里） */
  // ---------- 语音/视频通话：信令走密文信封（不入补发队列），媒体走 WebRTC 直连 ----------

  const peerOf = (did: string) => contactsRef.current.find((c) => c.did === did)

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
      showToast('呼叫失败')
      addLog(`呼叫失败：${(e as Error).message}`)
    }
  }

  /** 通话摘要（仅发起方发）：普通消息落双方时间线，对端离线走补发队列 */
  async function sendCallSummary(to: string, result: CallResult, durationMs: number, media: CallMedia) {
    const self = identityRef.current
    const peer = peerOf(to)
    if (!self || !peer) return
    try {
      const body: PlainMessage = { kind: 'call', from: self.did, to, call: { result, durationMs, media }, ts: Date.now() }
      const env = await sealMessage(body, self, peer.xPub)
      const stored = toStored(env, 'out')
      await putMessage(stored, self.vaultKey)
      seenIds.current.add(stored.id) // 自己发出的 id 立即登记，回显/补发同 id 不再二次入库
      await enqueueOutbox(env, self.vaultKey) // 摘要可补发：对端离线也能收到通话记录
      transport.current?.sendEnvelope(env)
      setMessages((prev) => [...prev, stored])
      setPlain((prev) => ({ ...prev, [stored.id]: plainLabel(body) }))
    } catch {
      showToast('呼叫失败')
    }
  }

  function ensureRtc(): WebRtcCall {
    if (rtcRef.current) return rtcRef.current
    rtcRef.current = new WebRtcCall({
      onConnected: () => callRef.current?.notifyConnected(),
      onFailed: () => callRef.current?.notifyFailed(),
      onLocalCandidate: (c) => callRef.current?.notifyLocalCandidate(c),
      onCameraUnavailable: () => {
        showToast('摄像头不可用，已转为语音通话')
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
            showToast('无法访问麦克风，请检查系统权限')
            callRef.current?.notifyFailed()
          })
        break
      case 'need-answer':
        ensureRtc().acceptOffer(a.sdp, a.media)
          .then((sdp) => callRef.current?.provideAnswer(a.sessionId, sdp))
          .catch(() => {
            showToast('无法访问麦克风，请检查系统权限')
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
        showToast(describeCall(a.reason, a.durationMs, a.media))
        break
      case 'error':
        showToast(a.message)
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

  /** Android 运行时权限：录音（必须）+ 摄像头（视频通话）；iOS 由系统在首次取媒体时弹窗（Info.plist 已配用途说明） */
  async function requestCallPermissions(media: CallMedia): Promise<boolean> {
    if (Platform.OS !== 'android') return true
    const perms = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO]
    if (media === 'video') perms.push(PermissionsAndroid.PERMISSIONS.CAMERA)
    try {
      const res = await PermissionsAndroid.requestMultiple(perms)
      return perms.every((p) => res[p] === PermissionsAndroid.RESULTS.GRANTED)
    } catch {
      return false
    }
  }

  async function startCall(media: CallMedia) {
    const peer = activeChat
    if (!identity || !peer) return
    if (!rtcCapable()) {
      showToast('当前环境不支持通话，可发送语音消息')
      return
    }
    if (callRef.current?.busy) {
      showToast('已有通话进行中')
      return
    }
    if (!await requestCallPermissions(media)) {
      showToast(media === 'video' ? '需要麦克风与摄像头权限才能通话' : '需要麦克风权限才能通话')
      return
    }
    ensureRtc()
    callRef.current?.startCall(peer.did, media)
  }

  async function acceptCall() {
    const ok = await requestCallPermissions(callUi?.media ?? 'audio')
    if (!ok) {
      showToast('需要麦克风权限才能接听')
      callRef.current?.reject()
      return
    }
    callRef.current?.accept()
  }

  function toggleMute() {
    const rtc = rtcRef.current
    if (!rtc || !callUi) return
    const next = !callUi.muted
    rtc.setMicEnabled(!next)
    setCallUi((p) => (p ? { ...p, muted: next } : p))
  }

  function toggleVideo() {
    const rtc = rtcRef.current
    if (!rtc || !rtc.hasVideo) return
    const next = !rtc.isVideoEnabled
    rtc.setVideoEnabled(next)
    setCallUi((p) => (p ? { ...p, videoOn: next } : p))
  }

  async function switchCamera() {
    const ok = await rtcRef.current?.switchCamera()
    if (ok === false) showToast('设备不支持切换摄像头')
  }

  function openAlias(c: Contact) {
    setAliasTarget(c)
    setAliasDraft(c.alias && c.alias !== shortDid(c.did) ? c.alias : '')
  }

  async function saveAlias() {
    if (!identity || !aliasTarget) return
    const next: Contact = { ...aliasTarget, alias: aliasDraft.trim() }
    try {
      await putContact(next, identity.vaultKey)
      await reload(identity)
      setActiveChat((prev) => (prev && prev.did === next.did ? next : prev))
      setAliasTarget(null)
      notify('已保存', '备注已更新')
    } catch (e) {
      notify('备注保存失败', (e as Error).message)
    }
  }

  /** 握手：添加联系人后告知对方（对方未加你时也能在陌生人会话看到），离线由 outbox 补发 */
  async function sendHelloTo(contact: Contact) {
    const me = identityRef.current
    if (!me) return
    try {
      const body: PlainMessage = { kind: 'hello', from: me.did, to: contact.did, text: '我把你添加为联系人了，开始加密对话吧', ts: Date.now() }
      const env = await sealMessage(body, me, contact.xPub)
      const stored = toStored(env, 'out')
      await putMessage(stored, me.vaultKey)
      seenIds.current.add(stored.id) // 自己发出的 id 立即登记，回显/补发同 id 不再二次入库
      await enqueueOutbox(env, me.vaultKey)
      transport.current?.sendEnvelope(env)
      setMessages((prev) => [...prev, stored])
      setPlain((prev) => ({ ...prev, [stored.id]: body.text! }))
    } catch { /* 握手失败不影响添加本身，对方还能收到普通消息 */ }
  }

  async function addContact() {
    if (!identity) return
    try {
      const contact = didInput.trim().startsWith('{') ? contactFromQr(didInput.trim()) : contactFromDid(didInput.trim(), aliasInput || undefined)
      if (contact.did === identity.did) throw new Error('不能添加自己为联系人')
      const existed = contacts.some((c) => c.did === contact.did)
      await putContact(contact, identity.vaultKey)
      await reload(identity)
      if (!existed) void sendHelloTo(contact)
      setAddOpen(false)
      setDidInput('')
      setAliasInput('')
      notify('已添加联系人', contactDisplayName(contact))
    } catch (e) {
      notify('添加失败', (e as Error).message)
    }
  }

  /** 裁成居中方图并输出小 JPEG dataURL：160px 本机展示、64px 二维码交换 */
  function cropToSquareDataUrl(uri: string, outSize: number): Promise<string> {
    return new Promise((resolve, reject) => {
      Image.getSize(
        uri,
        (w, h) => {
          const side = Math.min(w, h)
          NativeImageEditor.cropImage(
            uri,
            {
              offset: { x: (w - side) / 2, y: (h - side) / 2 },
              size: { width: side, height: side },
              displaySize: { width: outSize, height: outSize },
              resizeMode: 'stretch',
            },
            (outUri: string) => {
              RNFS.readFile(outUri, 'base64')
                .then((b64: string) => resolve(`data:image/jpeg;base64,${b64}`))
                .catch(() => reject(new Error('头像处理失败')))
            },
            (err: string) => reject(new Error(err || '头像处理失败')),
          )
        },
        () => reject(new Error('图片读取失败')),
      )
    })
  }

  async function pickAvatarImage() {
    try {
      const res = await DocumentPicker.pick({ type: [DocumentPicker.types.images] })
      const asset = res[0]
      if (!asset?.uri) return
      if (asset.size && asset.size > 12 * 1024 * 1024) throw new Error('图片过大，请换一张')
      const [avatar, avatarQr] = await Promise.all([cropToSquareDataUrl(asset.uri, 160), cropToSquareDataUrl(asset.uri, 64)])
      setProfileDraft((p) => ({ ...p, avatar, avatarQr }))
    } catch (e) {
      if (!DocumentPicker.isCancel(e)) notify('头像设置失败', (e as Error).message)
    }
  }

  async function saveProfileForm() {
    if (lockBusy) return
    setLockBusy(true)
    try {
      const saved = await saveProfile(profileDraft)
      setProfile(saved)
      setProfileDraft(saved)
      setProfileOpen(false)
      notify('资料已保存在本机')
    } catch (e) {
      notify('保存失败', (e as Error).message)
    } finally {
      setLockBusy(false)
    }
  }

  async function exportBackup() {
    if (!identity) return
    try {
      const { bytes, filename } = await createBackup(messages, identity)
      const path = `${RNFS.DocumentDirectoryPath}/${filename}`
      await RNFS.writeFile(path, toB64(bytes), 'base64')
      notify('导出完成', `备份已保存到 ${path}`)
    } catch (e) {
      notify('导出失败', (e as Error).message)
    }
  }

  async function importBackupFile() {
    if (!identity) return
    try {
      const picked = await DocumentPicker.pickSingle({ type: [DocumentPicker.types.allFiles] })
      const base64 = await RNFS.readFile(picked.uri, 'base64')
      const result = await importBackup(fromB64(base64), identity)
      if (!result.ok) {
        notify('导入失败', result.message)
        return
      }
      for (const record of result.records) await putMessage(recordToStored(record, identity.did), identity.vaultKey)
      await reload(identity)
      notify('导入完成', `${result.records.length} 条消息`)
    } catch (e) {
      if (!DocumentPicker.isCancel(e as Error)) notify('导入失败', (e as Error).message)
    }
  }

  async function sendBackup() {
    if (!identity || !pair || busy) return
    setBusy(true)
    setProgress(0)
    const id = makeId()
    addLog(`开始传输到 ${pair.name}`)
    try {
      const { bytes } = await createBackup(messages, identity)
      await transport.current?.sendFile(pair.addr, bytes, 'nexuschat-backup.json.enc', 'lan', (r) => setProgress(r), id)
      addLog('传输完成，接收端已自动校验')
      notify('发送完成', '接收端正在执行导入校验')
    } catch (e) {
      notify('传输失败', (e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  /** 识别（粘贴）新设备的配对码 */
  function recognizePairing() {
    try {
      const parsed = parseTransferQr(pairInput)
      if (parsed.addr === devAddr) throw new Error('这是本设备的配对码')
      setPair(parsed)
      setPairInput('')
      notify('已识别', parsed.name)
    } catch (e) {
      notify('识别失败', (e as Error).message)
    }
  }

  function copyText(text: string, label: string) {
    try {
      Clipboard.setString(text)
      notify(`${label}已复制`)
    } catch {
      notify('复制失败', '请长按文本手动复制')
    }
  }

  function logout() {
    setLogoutAck('')
    setLogoutOpen(true)
  }

  function confirmLogout() {
    void (async () => {
      try {
        await burnMessages()
      } catch (e) {
        notify('聊天记录销毁失败', `${(e as Error).message}，已中止退出`)
        return
      }
      try {
        await clearPersistedIdentity()
      } catch (e) {
        notify('身份清除失败', `${(e as Error).message}，请再次点击重试`)
        return
      }
      transport.current?.stop()
      transport.current = null
      callRef.current?.hangup()
      callRef.current = null
      rtcRef.current?.close()
      rtcRef.current = null
      pendingIceRef.current = []
      setCallUi(null)
      identityRef.current = null
      contactsRef.current = []
      setIdentity(null)
      setMessages([])
      setPlain({})
      setActiveChat(null)
      setScreen('chats')
      setOnboardStep('welcome')
      setLocked(false)
      setLockBio(false)
      setLockStatus({ locked: false, biometric: false })
      setReady(true)
      setLogoutOpen(false)
    })()
  }

  if (!ready) {
    return <SafeAreaView style={styles.center}><ActivityIndicator size="large" color="#5eead4" /><Text style={styles.muted}>正在启动 NexusChat…</Text></SafeAreaView>
  }

  if (locked) {
    return (
      <SafeAreaView style={styles.safe}>
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={styles.h1}>NexusChat</Text>
          <Text style={styles.lead}>输入本地密码解锁。本地密码只保存在这台设备上，不能替代助记词身份。</Text>
          <TextInput
            style={styles.input}
            value={unlockPass}
            onChangeText={setUnlockPass}
            placeholder="本地密码"
            placeholderTextColor="#9e9587"
            secureTextEntry
          />
          {unlockErr ? <Text style={styles.err}>{unlockErr}</Text> : null}
          <TouchableOpacity style={styles.primary} disabled={lockBusy || !unlockPass} onPress={() => void submitUnlock()}>
            <Text style={styles.primaryText}>{lockBusy ? '解锁中…' : '解锁'}</Text>
          </TouchableOpacity>
          {lockBio && (
            <TouchableOpacity style={styles.btn} disabled={lockBusy} onPress={() => void bioUnlock()}>
              <Text style={styles.btnText}>面容 / 指纹解锁</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.btn} disabled={lockBusy} onPress={forgetLock}>
            <Text style={styles.btnText}>忘记密码？用助记词重新导入</Text>
          </TouchableOpacity>
          <Text style={styles.muted}>重新导入需要你的助记词；本机聊天记录不会被删除。</Text>
        </ScrollView>
      </SafeAreaView>
    )
  }

  if (!identity) {
    const quizWords = mnemonic.trim() ? mnemonic.trim().split(/\s+/) : []
    const quizOk = quizPos.length === 3 && quizPos.every((p, i) => (quizAns[i] ?? '').trim().toLowerCase() === (quizWords[p] ?? ''))
    return (
      <SafeAreaView style={styles.safe}>
        <ScrollView contentContainerStyle={styles.content}>
          {onboardStep === 'welcome' && (
            <>
              <Text style={styles.h1}>NexusChat</Text>
              <Text style={styles.lead}>没有账号，没有云端，没有历史同步。助记词就是身份，聊天记录只属于这台设备。</Text>
              <TouchableOpacity style={styles.primary} onPress={generateIdentity}><Text style={styles.primaryText}>创建全新身份</Text></TouchableOpacity>
              <TouchableOpacity style={styles.btn} onPress={() => setOnboardStep('import')}><Text style={styles.btnText}>导入助记词恢复身份</Text></TouchableOpacity>
            </>
          )}
          {onboardStep === 'create' && (
            <>
              <Text style={styles.h2}>你的身份助记词</Text>
              <Text style={styles.lead}>按顺序抄写全部 12 个单词。任何人拿到它都能冒充你。</Text>
              <View style={styles.card}>
                <MnemonicWords mnemonic={mnemonic} numbered />
              </View>
              <Text style={styles.muted}>退出登录后本机聊天记录会被永久销毁；若同时丢失助记词，联系人与身份将无法恢复。</Text>
              <TouchableOpacity style={styles.primary} onPress={goVerify}>
                <Text style={styles.primaryText}>我已抄写 · 下一步核对</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.btn} onPress={() => setOnboardStep('welcome')}>
                <Text style={styles.btnText}>返回</Text>
              </TouchableOpacity>
            </>
          )}
          {onboardStep === 'verify' && (
            <>
              <Text style={styles.h2}>确认已抄写</Text>
              <Text style={styles.lead}>随机抽取 3 个单词，填入下列单词确认你已安全保存；填不出可返回重新抄写。</Text>
              <Text style={styles.muted}>为确认你已抄写，请填入下列单词</Text>
              {quizPos.map((p, i) => {
                const val = quizAns[i] ?? ''
                const wrong = !!val.trim() && val.trim().toLowerCase() !== (quizWords[p] ?? '')
                return (
                  <View key={p}>
                    <TextInput
                      style={styles.input}
                      value={val}
                      onChangeText={(v) => setQuizAns((prev) => prev.map((x, j) => (j === i ? v : x)))}
                      placeholder={`第 ${p + 1} 个单词`}
                      placeholderTextColor="#9e9587"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                    {wrong ? <Text style={styles.err}>与抄写不一致，请对照再试</Text> : null}
                  </View>
                )
              })}
              {quizOk ? <Text style={styles.muted}>✓ 已核对通过</Text> : null}
              <TouchableOpacity style={styles.primary} disabled={!quizOk} onPress={() => startLockStep(identityFromMnemonic(mnemonic))}>
                <Text style={styles.primaryText}>下一步 · 设置本地密码</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.btn} onPress={() => { setQuizAns(['', '', '']); setOnboardStep('create') }}>
                <Text style={styles.btnText}>返回重新抄写</Text>
              </TouchableOpacity>
            </>
          )}
          {onboardStep === 'import' && (
            <>
              <Text style={styles.h2}>导入助记词</Text>
              <Text style={styles.lead}>恢复身份不会恢复任何聊天记录。</Text>
              <TextInput style={styles.input} multiline value={importText} onChangeText={setImportText} placeholder="输入 12 或 24 个单词" placeholderTextColor="#9e9587" />
              <TouchableOpacity style={styles.primary} onPress={() => restoreIdentity()}><Text style={styles.primaryText}>下一步 · 设置本地密码</Text></TouchableOpacity>
            </>
          )}
          {onboardStep === 'lock' && (
            <>
              <Text style={styles.h2}>设置本地密码</Text>
              <Text style={styles.lead}>用于打开 App 时快速解锁，只保存在这台设备上，不能替代助记词身份，换设备后需重新设置。</Text>
              <TextInput style={styles.input} value={pw1} onChangeText={setPw1} placeholder="本地密码（至少 8 位，含字母 / 数字 / 符号至少两类）" placeholderTextColor="#9e9587" secureTextEntry />
              {pw1 && passwordStrengthError(pw1) ? <Text style={styles.err}>{passwordStrengthError(pw1)}</Text> : null}
              <TextInput style={styles.input} value={pw2} onChangeText={setPw2} placeholder="确认密码" placeholderTextColor="#9e9587" secureTextEntry />
              {bioSupported && (
                <TouchableOpacity style={styles.btn} onPress={() => setBioOn(!bioOn)}>
                  <Text style={styles.btnText}>{bioOn ? '✓' : '○'} 同时启用面容 / 指纹解锁</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity style={styles.primary} disabled={lockBusy} onPress={() => void enterAfterOnboard()}>
                <Text style={styles.primaryText}>{lockBusy ? '处理中…' : '设置并进入 NexusChat'}</Text>
              </TouchableOpacity>
              <Text style={styles.muted}>忘记本地密码时可用助记词重新导入；本地密码可在「我的 → 本地密码锁」中修改。</Text>
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    )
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
  // 附近设备=可加为联系人的他方设备：自己的设备（同 DID，含本账号其他设备）绝不出现，防止把自己加成联系人
  const addablePeers = peers.filter((p) => p.did !== identity?.did)
  const isStranger = (did: string) => !contacts.some((c) => c.did === did)

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="light-content" backgroundColor="#070b18" />
      {/* 顶栏跟随场景切换（与 web 同口径）：会话内=对方身份，其余=应用入口 */}
      {activeChat ? (
        <>
          <View style={styles.header}>
            <TouchableOpacity onPress={() => setActiveChat(null)}><Text style={styles.link}>‹ 返回</Text></TouchableOpacity>
            <View style={styles.avatarSm}>
              {activeChat.avatar ? <Image source={{ uri: activeChat.avatar }} style={styles.avatarImg} /> : <Text style={styles.avatarText}>{contactDisplayName(activeChat).slice(0, 1).toUpperCase()}</Text>}
            </View>
            <TouchableOpacity
              style={{ flex: 1 }}
              disabled={isStranger(activeChat.did)}
              onPress={() => { if (!isStranger(activeChat.did)) openAlias(activeChat) }}
            >
              <Text style={styles.h2} numberOfLines={1}>{contactDisplayName(activeChat)}{isStranger(activeChat.did) ? '（未添加）' : ''}</Text>
              <Text style={styles.muted} numberOfLines={1}>{shortDid(activeChat.did)}{isStranger(activeChat.did) ? '' : ' · 点击改备注'}</Text>
            </TouchableOpacity>
            {isStranger(activeChat.did) && (
              <TouchableOpacity style={styles.primarySmall} onPress={() => { void (async () => {
                const c = contactFromDid(activeChat.did, contactDisplayName(activeChat))
                if (c.did === identity.did) { notify('添加失败', '不能添加自己为联系人'); return }
                const existed = contacts.some((x) => x.did === c.did)
                await putContact(c, identity.vaultKey)
                await reload(identity)
                if (!existed) void sendHelloTo(c)
                notify('已添加联系人', contactDisplayName(c))
              })() }}><Text style={styles.primaryText}>添加</Text></TouchableOpacity>
            )}
            <TouchableOpacity onPress={() => setQrOpen(true)}><Text style={styles.link}>二维码</Text></TouchableOpacity>
          </View>
          <ScrollView
            ref={chatScrollRef}
            style={styles.flex}
            contentContainerStyle={styles.chat}
            onContentSizeChange={() => chatScrollRef.current?.scrollToEnd({ animated: true })}
          >
            {messages.filter((m) => m.chatDid === activeChat.did).map((m, idx, arr) => {
              const img = mediaImgs[m.id]
              const prev = arr[idx - 1]
              const showTime = idx === 0
                || m.ts - prev.ts >= TIME_SEGMENT_GAP_MS
                || new Date(m.ts).toDateString() !== new Date(prev.ts).toDateString()
              return (
                <Fragment key={m.id}>
                  {showTime ? <Text style={styles.dayChip}>{timeChipOf(m.ts)}</Text> : null}
                  {m.envelope.kind === 'call' ? (
                    <Text style={styles.callLine}>{plain[m.id] ?? ''}</Text>
                  ) : (
                    <View style={[styles.bubble, m.direction === 'out' ? styles.bubbleOut : styles.bubbleIn]}>
                      {img ? (
                        <>
                          <Image source={{ uri: img.uri }} style={styles.mediaImg} resizeMode="contain" />
                          {img.caption ? <Text style={styles.msgText}>{img.caption}</Text> : null}
                        </>
                      ) : (
                        <Text style={styles.msgText}>{plain[m.id] ?? '…'}</Text>
                      )}
                    </View>
                  )}
                </Fragment>
              )
            })}
          </ScrollView>
          <View style={styles.composer}>
            <TextInput style={[styles.input, styles.composerInput]} value={draft} onChangeText={setDraft} placeholder="输入消息…" placeholderTextColor="#9e9587" multiline />
            {draft.trim() ? (
              <TouchableOpacity style={styles.primarySmall} disabled={busy} onPress={() => void sendText()}><Text style={styles.primaryText}>发送</Text></TouchableOpacity>
            ) : (
              <TouchableOpacity style={styles.primarySmall} onPress={() => { clearMediaPick(); setMediaOpen(true) }}><Text style={styles.primaryText}>＋</Text></TouchableOpacity>
            )}
          </View>
        </>
      ) : (
        <>
          <View style={styles.header}>
            <Text style={styles.brand}>
              {screen === 'chats' ? '最近会话' : screen === 'contacts' ? '联系人' : screen === 'backup' ? '备份文件' : screen === 'transfer' ? '聊天记录迁移' : screen === 'identity' ? '身份 · 密钥即账号' : screen === 'mnemonic' ? '助记词' : screen === 'password' ? '本地密码锁' : screen === 'notify' ? '消息通知与提示音' : '我的'}
            </Text>
            <View style={{ flex: 1 }} />
            <TouchableOpacity onPress={() => setQrOpen(true)}><Text style={styles.link}>我的二维码</Text></TouchableOpacity>
          </View>
        <ScrollView style={styles.flex} contentContainerStyle={styles.content}>
          {screen === 'chats' && (
            <>
              {chatPeers.length === 0 && <Text style={styles.muted}>还没有联系人，去「联系人」添加公钥。</Text>}
              {chatPeers.map((c) => {
                const last = lastByChat.get(c.did)
                return (
                  <TouchableOpacity key={c.did} style={styles.card} onPress={() => setActiveChat(c)}>
                    <View style={styles.rowCenter}>
                      <View style={styles.avatarSm}>
                        {c.avatar ? <Image source={{ uri: c.avatar }} style={styles.avatarImg} /> : <Text style={styles.avatarText}>{contactDisplayName(c).slice(0, 1).toUpperCase()}</Text>}
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.title}>{contactDisplayName(c)}{isStranger(c.did) ? '（未添加）' : ''}</Text>
                        <Text style={styles.muted}>{last ? plain[last.id] ?? '…' : '开始一段加密对话'}</Text>
                      </View>
                    </View>
                  </TouchableOpacity>
                )
              })}
            </>
          )}
          {screen === 'contacts' && (
            <>
              <Text style={styles.section}>附近设备 · {addablePeers.length}</Text>
              {addablePeers.map((p) => (
                <TouchableOpacity key={p.did} style={styles.card} onPress={() => { setDidInput(p.did); setAliasInput(p.name) }}>
                  <Text style={styles.title}>{p.name}</Text>
                  <Text style={styles.muted}>{p.did.slice(0, 26)}…</Text>
                </TouchableOpacity>
              ))}
              <Text style={styles.section}>联系人 · {contacts.length}</Text>
              {contacts.map((c) => (
                <View key={c.did} style={styles.card}>
                  <View style={styles.rowCenter}>
                    <View style={styles.avatarSm}>
                      {c.avatar ? <Image source={{ uri: c.avatar }} style={styles.avatarImg} /> : <Text style={styles.avatarText}>{contactDisplayName(c).slice(0, 1).toUpperCase()}</Text>}
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.title}>{contactDisplayName(c)}</Text>
                      <Text style={styles.muted}>{c.did.slice(0, 26)}…</Text>
                    </View>
                    <TouchableOpacity onPress={() => openAlias(c)}><Text style={styles.link}>备注</Text></TouchableOpacity>
                  </View>
                </View>
              ))}
              <TouchableOpacity style={styles.btn} onPress={() => setAddOpen(true)}><Text style={styles.btnText}>＋ 通过公钥 / 二维码添加</Text></TouchableOpacity>
            </>
          )}
          {screen === 'me' && (
            <>
              <Text style={styles.section}>我的资料</Text>
              <TouchableOpacity style={styles.card} onPress={() => { setProfileDraft(profile); setProfileOpen(true) }}>
                <View style={styles.rowCenter}>
                  <View style={styles.avatarLg}>
                    {profile.avatar ? <Image source={{ uri: profile.avatar }} style={styles.avatarImg} /> : <Text style={styles.avatarText}>{(profile.nickname || identity.shortDid).slice(0, 1).toUpperCase()}</Text>}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.profileName}>{profile.nickname || '设置昵称'}</Text>
                    <Text style={styles.muted}>{identity.shortDid}</Text>
                  </View>
                  <Text style={styles.link}>编辑</Text>
                </View>
                <Text style={styles.muted}>头像与昵称只保存在本机，添加联系人时随公钥二维码点对点交换，不经任何服务器。</Text>
              </TouchableOpacity>
              <Text style={styles.section}>外观与提醒</Text>
              <TouchableOpacity style={styles.card} onPress={() => setScreen('notify')} key={`entry-${alertTick}`}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>消息通知与提示音</Text>
                    <Text style={styles.muted}>系统通知 · 提示音 · 点开管理</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>
              <Text style={styles.section}>身份</Text>
              <TouchableOpacity style={styles.card} onPress={() => setScreen('identity')}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>身份 · 密钥即账号</Text>
                    <Text style={styles.muted}>DID、公钥指纹 · 点击查看与复制</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>
              <TouchableOpacity style={styles.card} onPress={() => { setShowMnemonic(false); setMnemonicUnlocked(false); setMnPass(''); setMnPassErr(''); setScreen('mnemonic') }}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>助记词</Text>
                    <Text style={styles.muted}>身份的唯一恢复凭证 · 任何人拿到它都能冒充你</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>
              <TouchableOpacity style={styles.card} onPress={() => setScreen('password')}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>本地密码锁</Text>
                    <Text style={styles.muted}>{lockStatus.locked ? '已启用 · 密码只存本机' : '未设置 · 请设置本地密码'}</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>

              <Text style={styles.section}>数据与传输</Text>
              <TouchableOpacity style={styles.card} onPress={() => { setXferRole('choose'); setPair(null); setProgress(0); setScreen('transfer') }}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>聊天记录迁移</Text>
                    <Text style={styles.muted}>先选角色 · 新设备展示配对码 · 旧设备识别后自动传</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>

              <Text style={styles.section}>关于</Text>
              <TouchableOpacity style={styles.card} onPress={() => setAboutOpen(true)}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>关于 NexusChat</Text>
                    <Text style={styles.muted}>项目精神 · 技术基础 · 恒久原则</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>
              <TouchableOpacity style={styles.card} onPress={checkUpdate} disabled={updateBusy}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>检查更新</Text>
                    <Text style={styles.muted}>{updateBusy ? '正在检查…' : `当前 v${APP_VERSION_NAME}（${APP_VERSION_CODE}）`}</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>

              <Text style={styles.section}>账号</Text>
              <TouchableOpacity style={styles.danger} onPress={logout}><Text style={styles.primaryText}>退出登录</Text></TouchableOpacity>
            </>
          )}
          {screen === 'backup' && (
            <>
              <TouchableOpacity onPress={() => { setXferRole('choose'); setScreen('transfer') }}><Text style={styles.link}>‹ 聊天记录迁移</Text></TouchableOpacity>
              <Text style={styles.h2}>备份文件</Text>
              <Text style={styles.section}>本机数据</Text>
              <View style={styles.card}>
                <Text style={styles.title}>{messages.length} 条密文消息 · {contacts.length} 位联系人</Text>
                <Text style={styles.muted}>指纹 {identityFingerprint(identity).slice(0, 12)}</Text>
              </View>
              <Text style={styles.muted}>备份仅含密文消息，使用你的备份密钥加密并签名；其他身份导入会被拒绝。</Text>
              <TouchableOpacity style={styles.primary} onPress={() => void exportBackup()}><Text style={styles.primaryText}>导出备份文件</Text></TouchableOpacity>
              <TouchableOpacity style={styles.btn} onPress={() => void importBackupFile()}><Text style={styles.btnText}>从文件导入备份</Text></TouchableOpacity>
            </>
          )}
          {screen === 'transfer' && (
            <>
              <TouchableOpacity onPress={() => { setXferRole('choose'); setPair(null); setScreen('me') }}><Text style={styles.link}>‹ 我的</Text></TouchableOpacity>
              <View style={styles.rowBetween}>
                <Text style={styles.h2}>聊天记录迁移</Text>
                {xferRole !== 'choose' && (
                  <TouchableOpacity onPress={() => { setXferRole('choose'); setPair(null) }}><Text style={styles.link}>换角色</Text></TouchableOpacity>
                )}
              </View>
              <Text style={styles.muted}>{xferRole === 'choose' ? '先选择这台设备的角色' : xferRole === 'recv' ? '新设备 · 接收聊天记录' : '旧设备 · 发送聊天记录'}</Text>
              {xferRole === 'choose' && (
                <>
                  <Text style={styles.section}>这台设备是——</Text>
                  <TouchableOpacity style={styles.card} onPress={() => setXferRole('recv')}>
                    <View style={styles.rowBetween}>
                      <Text style={styles.title}>这是新设备 · 接收</Text>
                      <Text style={styles.link}>展示配对码</Text>
                    </View>
                    <Text style={styles.muted}>把旧设备的聊天记录接收过来。下一步展示配对码，用旧设备识别。</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.card} onPress={() => setXferRole('send')}>
                    <View style={styles.rowBetween}>
                      <Text style={styles.title}>这是旧设备 · 发送</Text>
                      <Text style={styles.link}>识别配对码</Text>
                    </View>
                    <Text style={styles.muted}>把聊天记录传到新设备。下一步识别新设备上的配对码。</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.card} onPress={() => setScreen('backup')}>
                    <View style={styles.rowBetween}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.title}>备份文件</Text>
                        <Text style={styles.muted}>没有第二台设备时，用加密文件迁移</Text>
                      </View>
                      <Text style={styles.link}>›</Text>
                    </View>
                  </TouchableOpacity>
                </>
              )}
              {xferRole === 'recv' && (
                <View style={styles.card}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.title}>等待旧设备识别…</Text>
                    <Text style={styles.link}>动态曲线 · 实时</Text>
                  </View>
                  <Text style={styles.muted}>在旧设备上打开「聊天记录迁移 → 这是旧设备」，识别下面的码。</Text>
                  <View style={{ alignItems: 'center', marginVertical: 10 }}>
                    <QrView dynamic value={pairPayload} size={240} />
                  </View>
                  <View style={styles.rowBetween}>
                    <Text style={styles.tiny}>码面持续变化 · 仅本次运行有效 · 不含密钥</Text>
                    <TouchableOpacity onPress={() => copyText(pairPayload, '配对码')}>
                      <Text style={styles.link}>复制</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              )}
              {xferRole === 'send' && (
                <View style={styles.card}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.title}>识别新设备的配对码</Text>
                    <Text style={styles.link}>自动传输</Text>
                  </View>
                  <Text style={styles.muted}>在新设备上打开「聊天记录迁移 → 这是新设备」，识别它展示的配对码，确认后自动传输。</Text>
                  {pair ? (
                    <View style={{ marginTop: 10 }}>
                      <View style={styles.rowBetween}>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.title}>{pair.name}</Text>
                          <Text style={styles.muted}>{pair.did.slice(0, 26)}…</Text>
                        </View>
                        <Text style={styles.link}>{peers.some((p) => p.addr === pair.addr) ? '已上线' : '等待上线…'}</Text>
                      </View>
                      <TouchableOpacity
                        style={styles.primary}
                        disabled={!peers.some((p) => p.addr === pair.addr) || busy}
                        onPress={() => Alert.alert('发送到「' + pair.name + '」', `将把本机 ${messages.length} 条聊天记录加密直传到对方设备，对方收到后自动导入。`, [
                          { text: '取消', style: 'cancel' },
                          { text: '确认发送', onPress: () => void sendBackup() },
                        ])}
                      >
                        <Text style={styles.primaryText}>{busy ? '传输中…' : `发送 ${messages.length} 条聊天记录`}</Text>
                      </TouchableOpacity>
                      <TouchableOpacity style={styles.btn} onPress={() => setPair(null)}><Text style={styles.btnText}>重新识别</Text></TouchableOpacity>
                    </View>
                  ) : (
                    <>
                      <TextInput style={styles.input} value={pairInput} onChangeText={setPairInput} placeholder="粘贴新设备的配对码内容" placeholderTextColor="#9e9587" multiline />
                      <TouchableOpacity style={styles.primary} disabled={!pairInput.trim()} onPress={recognizePairing}>
                        <Text style={styles.primaryText}>识别配对码</Text>
                      </TouchableOpacity>
                    </>
                  )}
                  {busy || progress > 0 ? (
                    <View style={{ marginTop: 10 }}>
                      <Text style={styles.tiny}>传输进度 {Math.round(progress * 100)}%</Text>
                      <View style={styles.progress}><View style={[styles.progressFill, { width: `${progress * 100}%` }]} /></View>
                    </View>
                  ) : null}
                  {log.map((line, i) => <Text key={i} style={styles.tiny}>{line}</Text>)}
                </View>
              )}
            </>
          )}
          {screen === 'identity' && (
            <>
              <TouchableOpacity onPress={() => setScreen('me')}><Text style={styles.link}>‹ 我的</Text></TouchableOpacity>
              <Text style={styles.h2}>身份 · 密钥即账号</Text>
              <Text style={styles.muted}>没有账号体系，这串公钥就是你的身份。助记词可恢复它，DID 可公开。</Text>
              <Text style={styles.section}>DID</Text>
              <Text style={styles.mono}>{identity.did}</Text>
              <TouchableOpacity style={styles.btn} onPress={() => copyText(identity.did, 'DID')}>
                <Text style={styles.btnText}>复制 DID</Text>
              </TouchableOpacity>
              <Text style={styles.section}>公钥指纹</Text>
              <Text style={styles.mono}>{identityFingerprint(identity)}</Text>
              <TouchableOpacity style={styles.btn} onPress={() => copyText(identityFingerprint(identity), '公钥指纹')}>
                <Text style={styles.btnText}>复制指纹</Text>
              </TouchableOpacity>
              <Text style={styles.muted}>在线设备 {peers.length} 台</Text>
            </>
          )}
          {screen === 'mnemonic' && (
            <>
              <TouchableOpacity onPress={() => setScreen('me')}><Text style={styles.link}>‹ 我的</Text></TouchableOpacity>
              <View style={styles.rowBetween}>
                <Text style={styles.h2}>助记词</Text>
                {identity.mnemonic && mnemonicUnlocked ? (
                  <TouchableOpacity onPress={() => setShowMnemonic((v) => !v)}>
                    <Text style={styles.link}>{showMnemonic ? '隐藏' : '显示'}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              {!mnemonicUnlocked ? (
                <View style={styles.card}>
                  {lockStatus.locked ? (
                    <>
                      <Text style={styles.muted}>查看助记词需验证本地密码</Text>
                      <TextInput
                        style={styles.input}
                        value={mnPass}
                        onChangeText={setMnPass}
                        placeholder="本地密码"
                        placeholderTextColor="#9e9587"
                        secureTextEntry
                      />
                      {mnPassErr ? <Text style={styles.err}>{mnPassErr}</Text> : null}
                      <TouchableOpacity style={styles.primary} disabled={mnBusy || !mnPass} onPress={() => void submitMnemonicVerify()}>
                        <Text style={styles.primaryText}>{mnBusy ? '验证中…' : '验证'}</Text>
                      </TouchableOpacity>
                    </>
                  ) : (
                    <>
                      <Text style={styles.muted}>你还没有设置本地密码，请先设置后再查看。</Text>
                      <TouchableOpacity style={styles.primary} onPress={() => openLockSheet('set')}>
                        <Text style={styles.primaryText}>设置本地密码</Text>
                      </TouchableOpacity>
                    </>
                  )}
                </View>
              ) : identity.mnemonic ? (
                <>
                  <Text style={styles.muted}>请离线抄写保存，不要截图或发送给他人。任何人拿到它都能冒充你。</Text>
                  <MnemonicWords mnemonic={identity.mnemonic} revealed={showMnemonic} />
                </>
              ) : (
                <View style={styles.card}>
                  <Text style={styles.muted}>这台设备未留存助记词，无法在此查看。助记词在创建身份时展示过，是唯一恢复凭证——请确认你已妥善备份。未留存时，登录后可按提示录入保存。</Text>
                </View>
              )}
            </>
          )}
          {screen === 'notify' && (
            <>
              <TouchableOpacity onPress={() => setScreen('me')}><Text style={styles.link}>‹ 我的</Text></TouchableOpacity>
              <Text style={styles.h2}>消息通知与提示音</Text>
              <View style={styles.card}>
                <TouchableOpacity
                  style={styles.rowBetween}
                  onPress={() => {
                    alertPrefs.notify = !alertPrefs.notify
                    void saveAlertPrefs()
                    setAlertTick((n) => n + 1)
                    showToast(alertPrefs.notify ? '消息通知已开启' : '消息通知已关闭')
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>消息通知</Text>
                    <Text style={styles.muted}>来消息时弹提醒；关闭后消息仍入库，只是不打扰</Text>
                  </View>
                  <Text style={styles.link}>{alertPrefs.notify ? '已开启' : '已关闭'}</Text>
                </TouchableOpacity>
                <View style={{ height: 14 }} />
                <TouchableOpacity
                  style={styles.rowBetween}
                  onPress={() => {
                    alertPrefs.sound = !alertPrefs.sound
                    void saveAlertPrefs()
                    setAlertTick((n) => n + 1)
                    if (alertPrefs.sound) playBeep()
                    showToast(alertPrefs.sound ? '消息提示音已开启' : '消息提示音已关闭')
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>消息提示音</Text>
                    <Text style={styles.muted}>来消息时播放提示音</Text>
                  </View>
                  <Text style={styles.link}>{alertPrefs.sound ? '已开启' : '已关闭'}</Text>
                </TouchableOpacity>
                <View style={{ height: 14 }} />
                <TouchableOpacity style={styles.btn} onPress={() => playBeep()}>
                  <Text style={styles.btnText}>试听提示音</Text>
                </TouchableOpacity>
                <Text style={styles.muted}>提示音由本机生成，不依赖音频文件。</Text>
              </View>
            </>
          )}
          {screen === 'password' && (
            <>
              <TouchableOpacity onPress={() => setScreen('me')}><Text style={styles.link}>‹ 我的</Text></TouchableOpacity>
              <Text style={styles.h2}>本地密码锁</Text>
              <View style={styles.card}>
                <Text style={styles.title}>{lockStatus.locked ? '已启用本地密码' : '未设置本地密码'}</Text>
                <Text style={styles.muted}>密码与面容/指纹只保存在这台设备上，不上传、不可恢复，用于快速解锁，不能替代助记词身份。</Text>
              </View>
              {!lockStatus.locked && (
                <TouchableOpacity style={styles.primary} onPress={() => openLockSheet('set')}>
                  <Text style={styles.primaryText}>设置本地密码</Text>
                </TouchableOpacity>
              )}
              {lockStatus.locked && (
                <>
                  <TouchableOpacity style={styles.btn} onPress={() => openLockSheet('change')}>
                    <Text style={styles.btnText}>修改本地密码</Text>
                  </TouchableOpacity>
                  {bioSupported && (
                    <TouchableOpacity style={styles.btn} onPress={() => openLockSheet('bio')}>
                      <Text style={styles.btnText}>{lockStatus.biometric ? '关闭面容 / 指纹解锁' : '启用面容 / 指纹解锁'}</Text>
                    </TouchableOpacity>
                  )}
                </>
              )}
            </>
          )}
        </ScrollView>
        </>
      )}

      <View style={styles.tabs}>
        {([['chats', '会话'], ['contacts', '联系人'], ['me', '我的']] as [Screen, string][]).map(([id, label]) => (
          <TouchableOpacity key={id} style={styles.tab} onPress={() => { setActiveChat(null); setScreen(id) }}>
            <Text style={[styles.tabText, (screen === id || (id === 'me' && (screen === 'backup' || screen === 'transfer' || screen === 'identity' || screen === 'mnemonic' || screen === 'password' || screen === 'notify'))) && !activeChat ? styles.tabActive : null]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Modal visible={qrOpen} transparent animationType="slide" onRequestClose={() => setQrOpen(false)}>
        <View style={styles.modalMask}>
          <View style={[styles.modal, { maxHeight: '90%' }]}>
            <ScrollView style={{ width: '100%' }} contentContainerStyle={{ alignItems: 'center' }}>
              <Text style={styles.h2}>我的公钥名片</Text>
              <View style={styles.rowCenter}>
                <View style={styles.avatarSm}>
                  {profile.avatar ? <Image source={{ uri: profile.avatar }} style={styles.avatarImg} /> : <Text style={styles.avatarText}>{(profile.nickname || identity.shortDid).slice(0, 1).toUpperCase()}</Text>}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.profileName}>{profile.nickname || '未设置昵称'}</Text>
                  <Text style={[styles.mono, { marginVertical: 0 }]} numberOfLines={1}>{identity.shortDid}</Text>
                </View>
              </View>
              <QrView value={identityQrPayload(identity, profile.nickname || identity.shortDid, { nickname: profile.nickname || undefined, avatar: qrAvatarOf(profile.avatarQr, profile.avatar) })} size={200} />
              <Text style={[styles.mono, { textAlign: 'center' }]}>{identity.did}</Text>
              <Text style={[styles.muted, { textAlign: 'center' }]}>只包含公钥{profile.nickname ? '、昵称与头像' : ''}，不含助记词或私钥</Text>
              <View style={{ height: 1, backgroundColor: 'rgba(244,237,225,0.1)', width: '100%', marginVertical: 14 }} />
              <View style={styles.quickGrid}>
                <TouchableOpacity style={styles.quickTile} onPress={() => { setQrOpen(false); setAddOpen(true) }}>
                  <Text style={{ fontSize: 20 }}>👤</Text>
                  <Text style={styles.quickTileText}>添加联系人</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.quickTile} onPress={() => { setQrOpen(false); setIdentityOpen(true) }}>
                  <Text style={{ fontSize: 20 }}>🔑</Text>
                  <Text style={styles.quickTileText}>身份密钥</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.quickTile} onPress={() => { setQrOpen(false); setActiveChat(null); setXferRole('choose'); setPair(null); setProgress(0); setScreen('transfer') }}>
                  <Text style={{ fontSize: 20 }}>📲</Text>
                  <Text style={styles.quickTileText}>聊天记录迁移</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.quickTile, styles.quickTileDanger]} onPress={logout}>
                  <Text style={{ fontSize: 20 }}>🚪</Text>
                  <Text style={styles.quickTileDangerText}>退出登录</Text>
                </TouchableOpacity>
              </View>
              <TouchableOpacity style={styles.btn} onPress={() => setQrOpen(false)}><Text style={styles.btnText}>关闭</Text></TouchableOpacity>
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal visible={addOpen} transparent animationType="slide" onRequestClose={() => setAddOpen(false)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>添加联系人</Text>
            <TextInput style={styles.input} value={didInput} onChangeText={setDidInput} placeholder="完整 DID 或二维码文本" placeholderTextColor="#9e9587" multiline />
            <TextInput style={styles.input} value={aliasInput} onChangeText={setAliasInput} placeholder="备注名称" placeholderTextColor="#9e9587" />
            <TouchableOpacity style={styles.primary} onPress={() => void addContact()}><Text style={styles.primaryText}>添加</Text></TouchableOpacity>
            <TouchableOpacity style={styles.btn} onPress={() => setAddOpen(false)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={logoutOpen} transparent animationType="slide" onRequestClose={() => setLogoutOpen(false)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>退出登录</Text>
            <View style={{ width: '100%', borderWidth: 1, borderColor: 'rgba(217,122,104,0.4)', backgroundColor: 'rgba(217,122,104,0.12)', borderRadius: 14, padding: 12, marginBottom: 10 }}>
              <Text style={[styles.muted, { color: '#d97a68' }]}>警告：退出将永久销毁本机所有聊天记录，且无法恢复！</Text>
              <Text style={[styles.muted, { color: '#d97a68', fontWeight: '700', marginTop: 6 }]}>退出后需用助记词重新登录。若你遗忘或丢失助记词，身份与联系人将永远无法找回！</Text>
            </View>
            <Text style={[styles.muted, { textAlign: 'center' }]}>身份和联系人会保留。下次用助记词登录后，聊天界面为空白。</Text>
            <Text style={[styles.muted, { alignSelf: 'flex-start', marginTop: 12, marginBottom: 6 }]}>请输入「我已知晓」以确认</Text>
            <TextInput
              style={[styles.input, { width: '100%' }]}
              value={logoutAck}
              onChangeText={setLogoutAck}
              placeholder="我已知晓"
              placeholderTextColor="#9e9587"
              contextMenuHidden
              autoCapitalize="none"
              autoCorrect={false}
            />
            <TouchableOpacity
              style={[styles.danger, { width: '100%', marginTop: 0, opacity: logoutAck.trim() === '我已知晓' ? 1 : 0.4 }]}
              disabled={logoutAck.trim() !== '我已知晓'}
              onPress={confirmLogout}
            >
              <Text style={styles.primaryText}>确认退出并销毁</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.btn, { width: '100%' }]} onPress={() => setLogoutOpen(false)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={aliasTarget !== null} transparent animationType="slide" onRequestClose={() => setAliasTarget(null)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>编辑备注</Text>
            <Text style={styles.muted}>{aliasTarget ? contactDisplayName(aliasTarget) : ''} · {aliasTarget ? shortDid(aliasTarget.did) : ''}</Text>
            <TextInput
              style={styles.input}
              value={aliasDraft}
              onChangeText={setAliasDraft}
              placeholder="备注名称（留空恢复默认显示）"
              placeholderTextColor="#9e9587"
            />
            <Text style={styles.muted}>备注只保存在本机，方便识别对方；不影响对方自己设置的昵称。</Text>
            <TouchableOpacity style={styles.primary} onPress={() => void saveAlias()}><Text style={styles.primaryText}>保存</Text></TouchableOpacity>
            <TouchableOpacity style={styles.btn} onPress={() => setAliasTarget(null)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={mediaOpen} transparent animationType="slide" onRequestClose={() => setMediaOpen(false)}>
        <View style={styles.modalMask}>
          <View style={[styles.modal, { maxHeight: '90%' }]}>
            <ScrollView style={{ width: '100%' }} contentContainerStyle={{ alignItems: 'center' }}>
              {!mediaFile ? (
                <>
                  <Text style={styles.h2}>更多功能</Text>
                  <Text style={[styles.muted, { textAlign: 'center' }]}>附件端到端加密传输，单个上限 10MB；通话为点对点直连，不经服务器中转。</Text>
                  <View style={styles.attachGrid}>
                    <TouchableOpacity style={styles.attachTile} onPress={() => { setMediaOpen(false); void startCall('audio') }}>
                      <Text style={{ fontSize: 22 }}>📞</Text>
                      <Text style={styles.btnText}>语音通话</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.attachTile} onPress={() => { setMediaOpen(false); void startCall('video') }}>
                      <Text style={{ fontSize: 22 }}>📹</Text>
                      <Text style={styles.btnText}>视频通话</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.attachTile} onPress={() => void pickMedia('image')}>
                      <Text style={{ fontSize: 22 }}>🖼️</Text>
                      <Text style={styles.btnText}>照片</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.attachTile} onPress={() => void pickMedia('video')}>
                      <Text style={{ fontSize: 22 }}>🎬</Text>
                      <Text style={styles.btnText}>视频</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.attachTile} onPress={() => void pickMedia('file')}>
                      <Text style={{ fontSize: 22 }}>📄</Text>
                      <Text style={styles.btnText}>文件</Text>
                    </TouchableOpacity>
                  </View>
                  <TouchableOpacity style={styles.btn} onPress={() => setMediaOpen(false)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
                </>
              ) : (
                <>
                  <Text style={styles.h2}>发送前确认</Text>
                  {mediaKindOf(mediaFile.mime, mediaFile.name) === 'image' ? (
                    <Image source={{ uri: mediaFile.uri }} style={styles.mediaPreview} resizeMode="contain" />
                  ) : (
                    <View style={styles.attachFileCard}>
                      <Text style={{ fontSize: 22 }}>📄</Text>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.title} numberOfLines={1}>{mediaFile.name}</Text>
                        <Text style={styles.muted}>{fmtBytes(mediaFile.size)}</Text>
                      </View>
                    </View>
                  )}
                  <Text style={[styles.muted, { textAlign: 'center' }]}>{mediaFile.name} · {fmtBytes(mediaFile.size)} · 加密后端到端发送</Text>
                  <TextInput style={styles.input} value={mediaCaption} onChangeText={setMediaCaption} placeholder="添加说明（可选）…" placeholderTextColor="#9e9587" />
                  <TouchableOpacity style={styles.primary} disabled={busy} onPress={() => void sendMediaFile()}>
                    <Text style={styles.primaryText}>{busy ? '发送中…' : '发送'}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.btn} onPress={clearMediaPick}><Text style={styles.btnText}>重新选择</Text></TouchableOpacity>
                </>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal visible={identityOpen} transparent animationType="slide" onRequestClose={() => setIdentityOpen(false)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>身份 · 密钥即账号</Text>
            <Text style={styles.muted}>没有账号体系，这串公钥就是你的身份。助记词可恢复它，DID 可公开。</Text>
            <Text style={styles.section}>DID</Text>
            <Text style={styles.mono}>{identity.did}</Text>
            <TouchableOpacity style={styles.btn} onPress={() => copyText(identity.did, 'DID')}>
              <Text style={styles.btnText}>复制 DID</Text>
            </TouchableOpacity>
            <Text style={styles.section}>公钥指纹</Text>
            <Text style={styles.mono}>{identityFingerprint(identity)}</Text>
            <TouchableOpacity style={styles.btn} onPress={() => copyText(identityFingerprint(identity), '公钥指纹')}>
              <Text style={styles.btnText}>复制指纹</Text>
            </TouchableOpacity>
            <Text style={styles.muted}>在线设备 {peers.length} 台</Text>
            <TouchableOpacity style={styles.primary} onPress={() => setIdentityOpen(false)}><Text style={styles.primaryText}>完成</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={profileOpen} transparent animationType="slide" onRequestClose={() => setProfileOpen(false)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>编辑资料</Text>
            <View style={styles.rowCenter}>
              <TouchableOpacity style={styles.avatarLg} onPress={() => void pickAvatarImage()}>
                {profileDraft.avatar ? <Image source={{ uri: profileDraft.avatar }} style={styles.avatarImg} /> : <Text style={styles.avatarText}>{(profileDraft.nickname || identity.shortDid).slice(0, 1).toUpperCase()}</Text>}
              </TouchableOpacity>
              <View style={{ flex: 1 }}>
                <TouchableOpacity style={styles.btn} onPress={() => void pickAvatarImage()}>
                  <Text style={styles.btnText}>更换头像</Text>
                </TouchableOpacity>
                {profileDraft.avatar ? (
                  <TouchableOpacity style={styles.btn} onPress={() => setProfileDraft((p) => ({ ...p, avatar: null, avatarQr: null }))}>
                    <Text style={styles.btnText}>移除头像</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>
            <TextInput style={styles.input} value={profileDraft.nickname} onChangeText={(v) => setProfileDraft((p) => ({ ...p, nickname: v }))} placeholder="昵称（对方看到的名字）" placeholderTextColor="#9e9587" maxLength={24} />
            <Text style={styles.muted}>头像与昵称只保存在本机，添加联系人时随公钥二维码点对点交换，不经任何服务器。</Text>
            <TouchableOpacity style={styles.primary} disabled={lockBusy} onPress={() => void saveProfileForm()}>
              <Text style={styles.primaryText}>{lockBusy ? '保存中…' : '保存'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btn} onPress={() => setProfileOpen(false)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={aboutOpen} transparent animationType="slide" onRequestClose={() => setAboutOpen(false)}>
        <View style={styles.modalMask}>
          <View style={[styles.modal, { maxHeight: '88%' }]}>
            <ScrollView style={{ width: '100%' }} contentContainerStyle={{ alignItems: 'stretch' }}>
              <Text style={styles.h2}>关于 NexusChat</Text>
              <Text style={styles.muted}>NexusChat 是一个去中心化的加密通讯项目：助记词就是身份，消息端到端加密并附带防篡改签名，聊天记录只存在于你自己的设备上。数字隐私是人的尊严在数字时代的延伸，通讯自由由密码学守护，数据主权归还每一个人。</Text>

              <Text style={styles.section}>项目精神</Text>
              <Text style={styles.muted}>精神力驱动，数字隐私为纲。通讯自由是人类文明的古老理想，数字时代守护它的不是承诺，而是密码学。NexusChat 不为商业、不为流量，只为让每一段对话只属于对话双方——数字隐私不是一项功能，而是人的尊严在数字世界的延伸。</Text>

              <Text style={styles.section}>技术基础</Text>
              <View style={styles.card}>
                <Text style={styles.title}>端到端加密</Text>
                <Text style={styles.muted}>消息在发送方设备加密、接收方设备解密，内容只对通信双方可见。</Text>
              </View>
              <View style={styles.card}>
                <Text style={styles.title}>密钥即身份</Text>
                <Text style={styles.muted}>助记词是唯一身份凭证，身份完全由你自己掌控，谁也拿不走、谁也封不掉。</Text>
              </View>
              <View style={styles.card}>
                <Text style={styles.title}>本地优先</Text>
                <Text style={styles.muted}>聊天记录只存本机，随开随读、离线可用；退出即焚可随时销毁，联系人完整保留。</Text>
              </View>
              <View style={styles.card}>
                <Text style={styles.title}>防篡改签名</Text>
                <Text style={styles.muted}>每条消息附带 Ed25519 签名，接收方可以确信内容真实完整。</Text>
              </View>

              <Text style={styles.section}>技术路线</Text>
              <Text style={styles.muted}>项目以去中心化架构持续演进：中继节点仅转发密文、全程零存储，网络中的任何单点都无法窥探或控制通讯；全部源代码开放在 GitHub，以可审计、可自行构建的方式赢得信任。「助记词即身份」的密钥体系为将来的主流扩展留好了位置——包括数字货币在内的新场景，都可以在坚持隐私与安全的前提下接入。一切扩展遵循同一把标尺：以隐私与安全为先，以人的尊严为本。</Text>

              <Text style={styles.section}>恒久原则</Text>
              <View style={styles.card}>
                <Text style={styles.title}>永久免费</Text>
                <Text style={styles.muted}>全部功能免费开放，完整体验人人平等、始终如一。</Text>
              </View>
              <View style={styles.card}>
                <Text style={styles.title}>纯净专注</Text>
                <Text style={styles.muted}>干净专注的通讯空间，注意力完全属于对话本身。</Text>
              </View>
              <View style={styles.card}>
                <Text style={styles.title}>精神力驱动</Text>
                <Text style={styles.muted}>非商业运营，不为流量所动，由社区共识与人类共同利益守护。</Text>
              </View>
              <View style={styles.card}>
                <Text style={styles.title}>面向长久</Text>
                <Text style={styles.muted}>架构持续精简，只保留经得起时间检验的设计，向漫长的时间负责。</Text>
              </View>

              <Text style={styles.section}>社区 · 属于全人类的项目</Text>
              <Text style={styles.muted}>数字隐私属于全人类，这项工程也属于全人类。开发者、设计师、译者、每一位使用者，都可以留下意见、提交代码、翻译文档。项目在 GitHub 上完全开放，以共识与时间浇灌，为人类文明的数字未来留存一片私密空间。</Text>
              <TouchableOpacity style={styles.btn} onPress={() => void Linking.openURL('https://github.com/Best-Mark/MChat').catch(() => notify('无法打开链接', '请稍后重试'))}>
                <Text style={styles.btnText}>查看源代码 · GitHub</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.primary} onPress={() => setAboutOpen(false)}><Text style={styles.primaryText}>完成</Text></TouchableOpacity>
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal visible={mnAttachOpen} transparent animationType="slide" onRequestClose={() => setMnAttachOpen(false)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>录入助记词</Text>
            <Text style={styles.muted}>这台设备未留存助记词。若你建号时抄写了备份，可在此录入保存，之后在「我的 → 助记词」随时可查看。</Text>
            <TextInput
              style={[styles.input, { minHeight: 76 }]}
              multiline
              value={mnAttachText}
              onChangeText={setMnAttachText}
              placeholder="例如：orbit witness cobalt …"
              placeholderTextColor="#9e9587"
              autoCapitalize="none"
              autoCorrect={false}
            />
            {lockStatus.locked && (
              <TextInput
                style={styles.input}
                value={mnAttachPass}
                onChangeText={setMnAttachPass}
                placeholder="本地密码（加密保存需要）"
                placeholderTextColor="#9e9587"
                secureTextEntry
              />
            )}
            {mnAttachErr ? <Text style={styles.err}>{mnAttachErr}</Text> : null}
            <TouchableOpacity
              style={styles.primary}
              disabled={mnAttachBusy || !mnAttachText.trim() || (lockStatus.locked && !mnAttachPass)}
              onPress={() => void submitMnemonicAttach()}
            >
              <Text style={styles.primaryText}>{mnAttachBusy ? '验证中…' : '验证并保存'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btn} disabled={mnAttachBusy} onPress={() => { setMnAttachOpen(false); setMnAttachErr('') }}>
              <Text style={styles.btnText}>暂不录入</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={lockSheet !== null} transparent animationType="slide" onRequestClose={() => setLockSheet(null)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>
              {lockSheet === 'set' ? '设置本地密码'
                : lockSheet === 'change' ? '修改本地密码'
                : (lockStatus.biometric ? '关闭面容 / 指纹解锁' : '启用面容 / 指纹解锁')}
            </Text>
            <Text style={styles.muted}>本地密码只保存在这台设备上，不上传、不可恢复。</Text>
            {lockSheet !== 'set' && (
              <TextInput style={styles.input} value={pwOld} onChangeText={setPwOld} placeholder="当前本地密码" placeholderTextColor="#9e9587" secureTextEntry />
            )}
            {(lockSheet === 'set' || lockSheet === 'change') && (
              <>
                <TextInput style={styles.input} value={pw1} onChangeText={setPw1} placeholder="新密码（至少 8 位，含字母 / 数字 / 符号至少两类）" placeholderTextColor="#9e9587" secureTextEntry />
                {pw1 && passwordStrengthError(pw1) ? <Text style={styles.err}>{passwordStrengthError(pw1)}</Text> : null}
                <TextInput style={styles.input} value={pw2} onChangeText={setPw2} placeholder="确认新密码" placeholderTextColor="#9e9587" secureTextEntry />
              </>
            )}
            {lockSheet === 'set' && bioSupported && (
              <TouchableOpacity style={styles.btn} onPress={() => setBioOn(!bioOn)}>
                <Text style={styles.btnText}>{bioOn ? '✓' : '○'} 同时启用面容 / 指纹解锁</Text>
              </TouchableOpacity>
            )}
            {lockSheet === 'bio' && <Text style={styles.muted}>开启后可用面容 / 指纹代替输入密码；关闭会清除本机生物凭据。</Text>}
            <TouchableOpacity style={styles.primary} disabled={lockBusy} onPress={() => void submitLockForm()}>
              <Text style={styles.primaryText}>{lockBusy ? '处理中…' : '确认'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btn} onPress={() => setLockSheet(null)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      {callUi && (
        <CallOverlay
          ui={callUi}
          localStream={rtcRef.current?.localStream ?? null}
          remoteStream={rtcRef.current?.remoteStream ?? null}
          onAccept={acceptCall}
          onReject={() => callRef.current?.reject()}
          onHangup={() => callRef.current?.hangup()}
          onToggleMute={toggleMute}
          onToggleVideo={toggleVideo}
          onSwitchCamera={() => void switchCamera()}
        />
      )}
      {toast && (
        <View style={styles.toast} pointerEvents="none">
          <Text style={styles.toastText}>{toast.msg}</Text>
        </View>
      )}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#14110d' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#14110d' },
  flex: { flex: 1 },
  content: { padding: 18, paddingBottom: 40 },
  h1: { fontSize: 34, fontWeight: '800', color: '#f2ede3', marginTop: 28, marginBottom: 12 },
  h2: { fontSize: 20, fontWeight: '700', color: '#f2ede3', marginBottom: 12 },
  lead: { color: '#9e9587', lineHeight: 22, marginBottom: 24 },
  section: { color: '#9e9587', fontSize: 11, letterSpacing: 2, marginTop: 18, marginBottom: 10 },
  title: { color: '#f2ede3', fontWeight: '700', marginBottom: 6 },
  muted: { color: '#9e9587', fontSize: 13, lineHeight: 20 },
  err: { color: '#d97a68', marginBottom: 12 },
  tiny: { color: '#9e9587', fontSize: 11, marginTop: 4 },
  link: { color: '#c9a468', fontSize: 13 },
  mono: { color: '#9e9587', fontFamily: 'monospace', fontSize: 11, lineHeight: 18, marginVertical: 8 },
  card: { backgroundColor: 'rgba(255,255,255,0.05)', borderColor: 'rgba(244,237,225,0.1)', borderWidth: 1, borderRadius: 16, padding: 14, marginBottom: 10 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 },
  rowCenter: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 6 },
  stepsRow: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  stepPill: { color: '#9e9587', fontSize: 12, borderWidth: 1, borderColor: 'rgba(244,237,225,0.12)', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 },
  stepPillActive: { color: '#c9a468', borderColor: '#c9a468', backgroundColor: 'rgba(201,164,104,0.12)' },
  cardSelected: { borderColor: '#c9a468' },
  word: { color: '#f2ede3', backgroundColor: 'rgba(0,0,0,0.3)', padding: 8, marginBottom: 4, borderRadius: 8, overflow: 'hidden' },
  input: { borderColor: 'rgba(244,237,225,0.12)', borderWidth: 1, backgroundColor: 'rgba(0,0,0,0.3)', borderRadius: 12, padding: 12, color: '#f2ede3', minHeight: 44, marginBottom: 12 },
  primary: { backgroundColor: '#c9a468', borderRadius: 12, padding: 14, alignItems: 'center', marginBottom: 10 },
  primarySmall: { backgroundColor: '#c9a468', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10 },
  primaryText: { color: '#241a0c', fontWeight: '700' },
  btn: { borderColor: 'rgba(244,237,225,0.15)', borderWidth: 1, borderRadius: 12, padding: 14, alignItems: 'center', marginBottom: 10 },
  btnText: { color: '#f2ede3', fontWeight: '600' },
  danger: { backgroundColor: 'rgba(217,122,104,0.12)', borderColor: 'rgba(217,122,104,0.4)', borderWidth: 1, borderRadius: 12, padding: 14, alignItems: 'center', marginTop: 16 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12, borderBottomColor: 'rgba(244,237,225,0.08)', borderBottomWidth: 1 },
  brand: { color: '#f2ede3', fontWeight: '800', fontSize: 17 },
  chat: { padding: 16, paddingBottom: 30 },
  bubble: { maxWidth: '86%', borderRadius: 14, padding: 11, marginBottom: 10 },
  bubbleIn: { backgroundColor: 'rgba(255,255,255,0.08)', alignSelf: 'flex-start' },
  bubbleOut: { backgroundColor: 'rgba(201,164,104,0.16)', alignSelf: 'flex-end' },
  msgText: { color: '#f2ede3', fontSize: 14 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 12, borderTopColor: 'rgba(244,237,225,0.08)', borderTopWidth: 1 },
  composerInput: { flex: 1, marginBottom: 0 },
  dayChip: {
    alignSelf: 'center', fontSize: 11, color: '#9e9587', backgroundColor: 'rgba(255,255,255,0.06)',
    borderWidth: 1, borderColor: 'rgba(244,237,225,0.1)', paddingHorizontal: 12, paddingVertical: 3,
    borderRadius: 999, marginTop: 8, marginBottom: 2,
  },
  mnemMask: {
    color: '#9e9587', fontSize: 12, textAlign: 'center', backgroundColor: 'rgba(0,0,0,0.3)',
    borderWidth: 1, borderColor: 'rgba(244,237,225,0.12)', borderRadius: 10, padding: 18, marginVertical: 8,
  },
  tabs: { flexDirection: 'row', justifyContent: 'space-around', borderTopColor: 'rgba(244,237,225,0.08)', borderTopWidth: 1, paddingVertical: 8 },
  tab: { paddingHorizontal: 10, paddingVertical: 6 },
  tabText: { color: '#9e9587', fontSize: 12 },
  tabActive: { color: '#c9a468', fontWeight: '700' },
  modalMask: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(20,17,13,0.66)' },
  modal: { backgroundColor: '#1e1a15', borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 20, alignItems: 'center' },
  progress: { height: 8, borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.08)', overflow: 'hidden', marginVertical: 8 },
  progressFill: { height: 8, backgroundColor: '#c9a468' },
  /* 个人资料（头像/昵称） */
  avatarLg: { width: 60, height: 60, borderRadius: 30, backgroundColor: '#b08d57', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatarSm: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#b08d57', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatarImg: { width: '100%', height: '100%' },
  avatarText: { color: '#2c2114', fontWeight: '700', fontSize: 18 },
  profileName: { color: '#f2ede3', fontWeight: '700', fontSize: 17, marginBottom: 2 },
  /* 公钥名片快捷面板 */
  quickGrid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', width: '100%', marginTop: 4 },
  quickTile: { width: '48%', borderWidth: 1, borderColor: 'rgba(244,237,225,0.15)', borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginBottom: 10 },
  quickTileText: { color: '#f2ede3', fontWeight: '600', fontSize: 13, marginTop: 4 },
  quickTileDanger: { borderColor: 'rgba(217,122,104,0.4)', backgroundColor: 'rgba(217,122,104,0.12)' },
  quickTileDangerText: { color: '#d97a68', fontWeight: '600', fontSize: 13, marginTop: 4 },
  /* 媒体消息与发送弹层 */
  mediaImg: { width: 220, height: 160, borderRadius: 10, marginBottom: 6, backgroundColor: 'rgba(0,0,0,0.25)' },
  mediaPreview: { width: '100%', height: 200, borderRadius: 12, marginBottom: 8, backgroundColor: 'rgba(0,0,0,0.25)' },
  attachGrid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', width: '100%', marginVertical: 12 },
  attachTile: { width: '31.5%', borderWidth: 1, borderColor: 'rgba(244,237,225,0.15)', borderRadius: 14, paddingVertical: 18, alignItems: 'center', gap: 6 },
  attachFileCard: { flexDirection: 'row', alignItems: 'center', gap: 12, width: '100%', backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: 1, borderColor: 'rgba(244,237,225,0.1)', borderRadius: 14, padding: 14, marginBottom: 8 },
  /* 通话时间线条目（与 web .call-line 同口径：居中、弱化、无方向感） */
  callLine: {
    alignSelf: 'center', fontSize: 12, color: '#9e9587', textAlign: 'center',
    marginTop: 6, marginBottom: 10, paddingHorizontal: 12,
  },
  /* 一次性轻提示（通话结束原因 / 呼叫失败等） */
  toast: {
    position: 'absolute', bottom: 96, alignSelf: 'center', maxWidth: '86%',
    backgroundColor: 'rgba(0,0,0,0.82)', borderRadius: 12, paddingHorizontal: 16, paddingVertical: 10,
  },
  toastText: { color: '#f2ede3', fontSize: 13, textAlign: 'center' },
})
