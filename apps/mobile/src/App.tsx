import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator, Alert, Modal, SafeAreaView, ScrollView, StatusBar, StyleSheet,
  Text, TextInput, TouchableOpacity, View,
} from 'react-native'
import DocumentPicker from 'react-native-document-picker'
import RNFS from 'react-native-fs'
import { QrView } from './QrView'
import {
  bindOutbox, burnMessages, changeLockPassword, clearPersistedIdentity, contactFromDid, contactFromQr, createBackup,
  createIdentity, enqueueOutbox, fromB64, getLockStatus, identityFingerprint, identityFromMnemonic, identityQrPayload,
  importBackup, listContacts, listMessages, loadPersistedIdentity, makeId, openMessage,
  persistIdentity, putContact, putMessage, recordToStored, RelayTransport, removeLocalLock, sealMessage,
  setBiometricEnabled, setLocalLock, toB64, toStored, unlockWithBiometric, unlockWithPassword,
  type Contact, type IdentityMaterial, type LockStatus, type Peer, type PlainMessage,
  type StoredMessage, type Transport, type TransferMode,
} from '@nexuschat/core'
import { RELAY_URLS } from './config'
import { initPlatform, supportsBiometric } from './platform'

type Screen = 'chats' | 'contacts' | 'me' | 'backup' | 'transfer'
type OnboardStep = 'welcome' | 'create' | 'import' | 'lock'

const timeOf = (ts: number) => new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

export default function App() {
  const [ready, setReady] = useState(false)
  const [identity, setIdentity] = useState<IdentityMaterial | null>(null)
  const [onboardStep, setOnboardStep] = useState<OnboardStep>('welcome')
  const [mnemonic, setMnemonic] = useState('')
  const [importText, setImportText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [screen, setScreen] = useState<Screen>('chats')
  const [contacts, setContacts] = useState<Contact[]>([])
  const [messages, setMessages] = useState<StoredMessage[]>([])
  const [plain, setPlain] = useState<Record<string, string>>({})
  const [activeChat, setActiveChat] = useState<Contact | null>(null)
  const [draft, setDraft] = useState('')
  const [peers, setPeers] = useState<Peer[]>([])
  const [qrOpen, setQrOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [didInput, setDidInput] = useState('')
  const [aliasInput, setAliasInput] = useState('')
  const [target, setTarget] = useState('')
  const [progress, setProgress] = useState(0)
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<string[]>([])
  const [locked, setLocked] = useState(false)
  const [lockBio, setLockBio] = useState(false)
  const [lockStatus, setLockStatus] = useState<LockStatus>({ locked: false, biometric: false })
  const [lockSheet, setLockSheet] = useState<'set' | 'change' | 'bio' | 'off' | null>(null)
  const [bioSupported, setBioSupported] = useState(false)
  const [unlockPass, setUnlockPass] = useState('')
  const [unlockErr, setUnlockErr] = useState('')
  const [pwOld, setPwOld] = useState('')
  const [pw1, setPw1] = useState('')
  const [pw2, setPw2] = useState('')
  const [bioOn, setBioOn] = useState(false)
  const [lockBusy, setLockBusy] = useState(false)
  const [showMnemonic, setShowMnemonic] = useState(false)
  /** 设备传输分步向导：1 通道 → 2 设备 → 3 发送 */
  const [transferStep, setTransferStep] = useState(1)
  const [mode, setMode] = useState<TransferMode>('lan')

  const transport = useRef<Transport | null>(null)
  const identityRef = useRef<IdentityMaterial | null>(null)
  const contactsRef = useRef<Contact[]>([])
  /** 已处理过的信封 id：补发/重复投递幂等，不重复入库与提示 */
  const seenIds = useRef<Set<string>>(new Set())
  /** 新消息自动滚到底部 */
  const chatScrollRef = useRef<ScrollView | null>(null)
  /** 引导流程中待进入的身份（建号后先设本地密码再进入） */
  const pendingIdentity = useRef<IdentityMaterial | null>(null)

  const notify = useCallback((title: string, message?: string) => Alert.alert(title, message), [])

  const refreshPlain = useCallback(async (ms: StoredMessage[], me: IdentityMaterial, cs: Contact[]) => {
    const map: Record<string, string> = {}
    for (const m of ms) {
      try {
        const contact = cs.find((c) => c.did === m.chatDid)
        const peerX = m.direction === 'out' ? contact?.xPub : m.envelope.fromX
        if (!peerX) throw new Error('no peer key')
        const body = await openMessage(m.envelope, me, peerX, contact?.edPub)
        map[m.id] = body.kind === 'voice' ? '[语音消息]'
          : body.kind === 'media' ? `[媒体] ${body.media?.name ?? '附件'}`
            : (body.text ?? '')
      } catch {
        map[m.id] = '[无法解密 · 密钥不可用]'
      }
    }
    setPlain(map)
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
    await reload(me)
    if (!transport.current) {
      const t = new RelayTransport(me.did, `NexusChat-${me.shortDid.slice(-6)}`, RELAY_URLS)
      transport.current = t
      bindOutbox(t, me.vaultKey) // ACK 出队 + 对端上线自动补发未确认信封
      t.onPeers((list) => setPeers(list))
      t.onEnvelope(async (env) => {
        const self = identityRef.current
        if (!self || env.to !== self.did) return
        if (env.id) {
          if (seenIds.current.has(env.id)) return // 补发/重复投递幂等
          seenIds.current.add(env.id)
        }
        const from = contactsRef.current.find((c) => c.did === env.from)
        if (!from) return
        try {
          const body = await openMessage(env, self, from.xPub, from.edPub)
          const stored = toStored(env, 'in', body.media?.cid)
          await putMessage(stored, self.vaultKey)
          setMessages((prev) => [...prev, stored])
          setPlain((prev) => ({
            ...prev,
            [stored.id]: body.kind === 'voice' ? '[语音消息]'
              : body.kind === 'media' ? `[媒体] ${body.media?.name ?? '附件'}`
                : (body.text ?? ''),
          }))
          notify('收到新消息', `${from.alias}：${body.kind === 'voice' ? '[语音消息]' : body.kind === 'media' ? '[媒体]' : body.text ?? ''}`)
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
  }, [addLog, notify, reload])

  useEffect(() => {
    let alive = true
    void (async () => {
      await initPlatform()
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
    })()
    return () => {
      alive = false
      transport.current?.stop()
      transport.current = null
    }
  }, [bootstrap])

  useEffect(() => {
    if (identity) void getLockStatus().then(setLockStatus)
  }, [identity])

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
    } finally {
      setLockBusy(false)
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
            await clearPersistedIdentity()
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

  function openLockSheet(mode: 'set' | 'change' | 'bio' | 'off') {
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
        if (pw1.length < 6) throw new Error('本地密码至少 6 位')
        if (pw1 !== pw2) throw new Error('两次输入的密码不一致')
        await setLocalLock(pw1, bioSupported && bioOn)
        notify('本地密码已设置', '下次启动需解锁')
      } else if (lockSheet === 'change') {
        if (pw1.length < 6) throw new Error('新密码至少 6 位')
        if (pw1 !== pw2) throw new Error('两次输入的密码不一致')
        await changeLockPassword(pwOld, pw1)
        notify('本地密码已修改')
      } else if (lockSheet === 'bio') {
        await setBiometricEnabled(pwOld, !lockStatus.biometric)
        notify(lockStatus.biometric ? '已关闭生物识别解锁' : '已启用生物识别解锁')
      } else {
        await removeLocalLock(pwOld)
        notify('本地密码已移除')
      }
      setLockSheet(null)
      setLockStatus(await getLockStatus())
    } catch (e) {
      notify('操作失败', (e as Error).message)
    } finally {
      setLockBusy(false)
    }
  }

  async function enterWith(id: IdentityMaterial, lock?: { password: string; biometric: boolean }) {
    await persistIdentity(id)
    // 建号即锁：封装种子后 SEED_KEY 移除，下次启动必须解锁
    if (lock) await setLocalLock(lock.password, lock.biometric)
    await bootstrap(id)
  }

  function generateIdentity() {
    const id = createIdentity(128)
    setMnemonic(id.mnemonic)
    setConfirmed(false)
    setOnboardStep('create')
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

  /** 创建/导入完成后进入本地密码设置步（可跳过） */
  function startLockStep(id: IdentityMaterial) {
    pendingIdentity.current = id
    setPw1('')
    setPw2('')
    setBioOn(false)
    setOnboardStep('lock')
  }

  async function enterAfterOnboard(withLock: boolean) {
    const id = pendingIdentity.current
    if (!id || lockBusy) return
    if (withLock) {
      if (pw1.length < 6) { notify('本地密码至少 6 位'); return }
      if (pw1 !== pw2) { notify('两次输入的密码不一致'); return }
    }
    setLockBusy(true)
    try {
      await enterWith(id, withLock ? { password: pw1, biometric: bioSupported && bioOn } : undefined)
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

  async function addContact() {
    if (!identity) return
    try {
      const contact = didInput.trim().startsWith('{') ? contactFromQr(didInput.trim()) : contactFromDid(didInput.trim(), aliasInput || undefined)
      if (contact.did === identity.did) throw new Error('不能添加自己为联系人')
      await putContact(contact, identity.vaultKey)
      await reload(identity)
      setAddOpen(false)
      setDidInput('')
      setAliasInput('')
      notify('已添加联系人', contact.alias)
    } catch (e) {
      notify('添加失败', (e as Error).message)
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
    if (!identity || !target || busy) return
    setBusy(true)
    setProgress(0)
    const id = makeId()
    addLog('开始传输加密备份')
    try {
      const { bytes } = await createBackup(messages, identity)
      await transport.current?.sendFile(target, bytes, 'nexuschat-backup.json.enc', mode, (r) => setProgress(r), id)
      addLog('传输完成，接收端已自动校验')
      notify('发送完成', '接收端正在执行导入校验')
    } catch (e) {
      notify('传输失败', (e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function logout() {
    Alert.alert(
      '退出登录',
      '警告：退出将永久销毁本机所有聊天记录，且无法恢复！',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '确认退出并销毁',
          style: 'destructive',
          onPress: () => void (async () => {
            await burnMessages()
            await clearPersistedIdentity()
            transport.current?.stop()
            transport.current = null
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
          })(),
        },
      ],
    )
  }

  if (!ready) {
    return <SafeAreaView style={styles.center}><ActivityIndicator size="large" color="#5eead4" /><Text style={styles.muted}>正在解锁本地身份…</Text></SafeAreaView>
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
            placeholderTextColor="#8b97b5"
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
                {mnemonic.split(' ').map((w, i) => <Text key={i} style={styles.word}>{i + 1}. {w}</Text>)}
              </View>
              <TouchableOpacity style={styles.btn} onPress={() => setConfirmed(!confirmed)}>
                <Text style={styles.btnText}>{confirmed ? '✓ 我已安全保存助记词' : '○ 我已安全保存助记词'}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.primary} disabled={!confirmed} onPress={() => startLockStep(identityFromMnemonic(mnemonic))}>
                <Text style={styles.primaryText}>下一步 · 设置本地密码</Text>
              </TouchableOpacity>
            </>
          )}
          {onboardStep === 'import' && (
            <>
              <Text style={styles.h2}>导入助记词</Text>
              <Text style={styles.lead}>恢复身份不会恢复任何聊天记录。</Text>
              <TextInput style={styles.input} multiline value={importText} onChangeText={setImportText} placeholder="输入 12 或 24 个单词" placeholderTextColor="#8b97b5" />
              <TouchableOpacity style={styles.primary} onPress={() => restoreIdentity()}><Text style={styles.primaryText}>下一步 · 设置本地密码</Text></TouchableOpacity>
            </>
          )}
          {onboardStep === 'lock' && (
            <>
              <Text style={styles.h2}>设置本地密码</Text>
              <Text style={styles.lead}>用于打开 App 时快速解锁，只保存在这台设备上，不能替代助记词身份，换设备后需重新设置。可以跳过。</Text>
              <TextInput style={styles.input} value={pw1} onChangeText={setPw1} placeholder="本地密码（至少 6 位）" placeholderTextColor="#8b97b5" secureTextEntry />
              <TextInput style={styles.input} value={pw2} onChangeText={setPw2} placeholder="确认密码" placeholderTextColor="#8b97b5" secureTextEntry />
              {bioSupported && (
                <TouchableOpacity style={styles.btn} onPress={() => setBioOn(!bioOn)}>
                  <Text style={styles.btnText}>{bioOn ? '✓' : '○'} 同时启用面容 / 指纹解锁</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity style={styles.primary} disabled={lockBusy} onPress={() => void enterAfterOnboard(true)}>
                <Text style={styles.primaryText}>{lockBusy ? '处理中…' : '设置并进入 NexusChat'}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.btn} disabled={lockBusy} onPress={() => void enterAfterOnboard(false)}>
                <Text style={styles.btnText}>暂不设置，直接进入</Text>
              </TouchableOpacity>
              <Text style={styles.muted}>稍后可在「我的 → 本地密码锁」随时开启。忘记本地密码时可用助记词重新导入。</Text>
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

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="light-content" backgroundColor="#070b18" />
      <View style={styles.header}>
        <Text style={styles.brand}>NexusChat</Text>
        <Text style={styles.muted}>{identity.shortDid}</Text>
        <TouchableOpacity onPress={() => setQrOpen(true)}><Text style={styles.link}>我的二维码</Text></TouchableOpacity>
      </View>

      {activeChat ? (
        <>
          <View style={styles.header}>
            <TouchableOpacity onPress={() => setActiveChat(null)}><Text style={styles.link}>‹ 返回</Text></TouchableOpacity>
            <Text style={styles.h2}>{activeChat.alias}</Text>
          </View>
          <ScrollView
            ref={chatScrollRef}
            style={styles.flex}
            contentContainerStyle={styles.chat}
            onContentSizeChange={() => chatScrollRef.current?.scrollToEnd({ animated: true })}
          >
            {messages.filter((m) => m.chatDid === activeChat.did).map((m) => (
              <View key={m.id} style={[styles.bubble, m.direction === 'out' ? styles.bubbleOut : styles.bubbleIn]}>
                <Text style={styles.msgText}>{plain[m.id] ?? '…'}</Text>
                <Text style={styles.tiny}>{timeOf(m.ts)} · 端到端密文</Text>
              </View>
            ))}
          </ScrollView>
          <View style={styles.composer}>
            <TextInput style={styles.input} value={draft} onChangeText={setDraft} placeholder="输入加密消息…" placeholderTextColor="#8b97b5" />
            <TouchableOpacity style={styles.primarySmall} disabled={busy} onPress={() => void sendText()}><Text style={styles.primaryText}>发送</Text></TouchableOpacity>
          </View>
        </>
      ) : (
        <ScrollView style={styles.flex} contentContainerStyle={styles.content}>
          {screen === 'chats' && (
            <>
              <Text style={styles.section}>最近会话</Text>
              {contacts.length === 0 && <Text style={styles.muted}>还没有联系人，去「联系人」添加公钥。</Text>}
              {contacts.map((c) => {
                const last = lastByChat.get(c.did)
                return (
                  <TouchableOpacity key={c.did} style={styles.card} onPress={() => setActiveChat(c)}>
                    <Text style={styles.title}>{c.alias}</Text>
                    <Text style={styles.muted}>{last ? plain[last.id] ?? '…' : '开始一段加密对话'}</Text>
                  </TouchableOpacity>
                )
              })}
            </>
          )}
          {screen === 'contacts' && (
            <>
              <Text style={styles.section}>附近设备 · {peers.length}</Text>
              {peers.map((p) => (
                <TouchableOpacity key={p.did} style={styles.card} onPress={() => { setDidInput(p.did); setAliasInput(p.name) }}>
                  <Text style={styles.title}>{p.name}</Text>
                  <Text style={styles.muted}>{p.did.slice(0, 26)}…</Text>
                </TouchableOpacity>
              ))}
              <Text style={styles.section}>联系人 · {contacts.length}</Text>
              {contacts.map((c) => <View key={c.did} style={styles.card}><Text style={styles.title}>{c.alias}</Text><Text style={styles.muted}>{c.did.slice(0, 26)}…</Text></View>)}
              <TouchableOpacity style={styles.btn} onPress={() => setAddOpen(true)}><Text style={styles.btnText}>＋ 通过公钥 / 二维码添加</Text></TouchableOpacity>
            </>
          )}
          {screen === 'me' && (
            <>
              <Text style={styles.section}>身份</Text>
              <View style={styles.card}>
                <Text style={styles.title}>身份 · 密钥即账号</Text>
                <Text style={styles.mono}>{identity.did}</Text>
                <Text style={styles.muted}>在线设备 {peers.length} 台</Text>
              </View>
              {identity.mnemonic ? (
                <View style={styles.card}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.title}>助记词</Text>
                    <TouchableOpacity onPress={() => setShowMnemonic((v) => !v)}>
                      <Text style={styles.link}>{showMnemonic ? '隐藏' : '显示'}</Text>
                    </TouchableOpacity>
                  </View>
                  <Text style={styles.muted}>仅在本次会话可查看。任何人拿到它都能冒充你，请勿截图或转发。</Text>
                  {identity.mnemonic.split(' ').map((w, i) => (
                    <Text key={i} style={styles.word}>{showMnemonic ? w : '••••'}</Text>
                  ))}
                </View>
              ) : null}

              <Text style={styles.section}>本地密码锁</Text>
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
                  <TouchableOpacity style={styles.btn} onPress={() => openLockSheet('off')}>
                    <Text style={styles.btnText}>移除本地密码</Text>
                  </TouchableOpacity>
                </>
              )}

              <Text style={styles.section}>数据与传输</Text>
              <TouchableOpacity style={styles.card} onPress={() => setScreen('backup')}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>聊天记录导入导出</Text>
                    <Text style={styles.muted}>备份文件不含任何密钥 · 可跨设备迁移</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>
              <TouchableOpacity style={styles.card} onPress={() => { setTransferStep(1); setScreen('transfer') }}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>设备传输</Text>
                    <Text style={styles.muted}>局域网 / 蓝牙 直传加密备份 · 分步完成</Text>
                  </View>
                  <Text style={styles.link}>›</Text>
                </View>
              </TouchableOpacity>

              <Text style={styles.section}>账号</Text>
              <TouchableOpacity style={styles.danger} onPress={logout}><Text style={styles.primaryText}>退出登录 · 销毁本机聊天记录</Text></TouchableOpacity>
            </>
          )}
          {screen === 'backup' && (
            <>
              <TouchableOpacity onPress={() => setScreen('me')}><Text style={styles.link}>‹ 我的</Text></TouchableOpacity>
              <Text style={styles.h2}>聊天记录导入导出</Text>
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
              <TouchableOpacity onPress={() => setScreen('me')}><Text style={styles.link}>‹ 我的</Text></TouchableOpacity>
              <Text style={styles.h2}>设备传输</Text>
              <View style={styles.stepsRow}>
                {(['通道', '设备', '发送'] as const).map((label, i) => (
                  <Text key={label} style={[styles.stepPill, transferStep === i + 1 && styles.stepPillActive]}>{i + 1} {label}</Text>
                ))}
              </View>
              {transferStep === 1 && (
                <>
                  <Text style={styles.section}>第 1 步 · 选择传输方式</Text>
                  <TouchableOpacity style={[styles.card, mode === 'lan' && styles.cardSelected]} onPress={() => setMode('lan')}>
                    <Text style={styles.title}>局域网 · mDNS/TLS {mode === 'lan' ? '✓' : ''}</Text>
                    <Text style={styles.muted}>同一 Wi-Fi 下的设备直传，速度快，不经过任何服务器。</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[styles.card, mode === 'bt' && styles.cardSelected]} onPress={() => setMode('bt')}>
                    <Text style={styles.title}>蓝牙 · SPP/OBEX {mode === 'bt' ? '✓' : ''}</Text>
                    <Text style={styles.muted}>近距离蓝牙传输，无需同一网络，速度较慢但更灵活。</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.primary} onPress={() => setTransferStep(2)}><Text style={styles.primaryText}>下一步 · 选择设备</Text></TouchableOpacity>
                </>
              )}
              {transferStep === 2 && (
                <>
                  <Text style={styles.section}>第 2 步 · 选择接收设备</Text>
                  {peers.map((p) => (
                    <TouchableOpacity key={p.did} style={[styles.card, target === p.did && styles.cardSelected]} onPress={() => setTarget(p.did)}>
                      <Text style={styles.title}>{p.name} {target === p.did ? '✓' : ''}</Text>
                      <Text style={styles.muted}>{p.did.slice(0, 26)}…</Text>
                    </TouchableOpacity>
                  ))}
                  {peers.length === 0 && <Text style={styles.muted}>未发现设备。请让对方打开 NexusChat，并保持在同一网络 / 附近。</Text>}
                  <TouchableOpacity style={styles.primary} disabled={!target} onPress={() => setTransferStep(3)}><Text style={styles.primaryText}>下一步 · 确认发送</Text></TouchableOpacity>
                  <TouchableOpacity style={styles.btn} onPress={() => setTransferStep(1)}><Text style={styles.btnText}>上一步</Text></TouchableOpacity>
                </>
              )}
              {transferStep === 3 && (
                <>
                  <Text style={styles.section}>第 3 步 · 发送</Text>
                  <View style={styles.card}>
                    <Text style={styles.title}>传输方式：{mode === 'lan' ? '局域网' : '蓝牙'}</Text>
                    <Text style={styles.muted}>接收设备：{peers.find((p) => p.did === target)?.name ?? '—'}</Text>
                  </View>
                  <TouchableOpacity style={styles.primary} disabled={!target || busy} onPress={() => void sendBackup()}><Text style={styles.primaryText}>发送加密备份</Text></TouchableOpacity>
                  <Text style={styles.muted}>传输进度 {Math.round(progress * 100)}%</Text>
                  <View style={styles.progress}><View style={[styles.progressFill, { width: `${progress * 100}%` }]} /></View>
                  {log.map((line, i) => <Text key={i} style={styles.tiny}>{line}</Text>)}
                  <TouchableOpacity style={styles.btn} onPress={() => setTransferStep(2)}><Text style={styles.btnText}>上一步</Text></TouchableOpacity>
                </>
              )}
            </>
          )}
        </ScrollView>
      )}

      <View style={styles.tabs}>
        {([['chats', '会话'], ['contacts', '联系人'], ['me', '我的']] as [Screen, string][]).map(([id, label]) => (
          <TouchableOpacity key={id} style={styles.tab} onPress={() => { setActiveChat(null); setScreen(id) }}>
            <Text style={[styles.tabText, (screen === id || (id === 'me' && (screen === 'backup' || screen === 'transfer'))) && !activeChat ? styles.tabActive : null]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Modal visible={qrOpen} transparent animationType="slide" onRequestClose={() => setQrOpen(false)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>我的公钥名片</Text>
            <QrView value={identityQrPayload(identity, identity.shortDid)} size={200} />
            <Text style={styles.mono}>{identity.did}</Text>
            <TouchableOpacity style={styles.btn} onPress={() => setQrOpen(false)}><Text style={styles.btnText}>关闭</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={addOpen} transparent animationType="slide" onRequestClose={() => setAddOpen(false)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>添加联系人</Text>
            <TextInput style={styles.input} value={didInput} onChangeText={setDidInput} placeholder="完整 DID 或二维码文本" placeholderTextColor="#8b97b5" multiline />
            <TextInput style={styles.input} value={aliasInput} onChangeText={setAliasInput} placeholder="备注名称" placeholderTextColor="#8b97b5" />
            <TouchableOpacity style={styles.primary} onPress={() => void addContact()}><Text style={styles.primaryText}>添加</Text></TouchableOpacity>
            <TouchableOpacity style={styles.btn} onPress={() => setAddOpen(false)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={lockSheet !== null} transparent animationType="slide" onRequestClose={() => setLockSheet(null)}>
        <View style={styles.modalMask}>
          <View style={styles.modal}>
            <Text style={styles.h2}>
              {lockSheet === 'set' ? '设置本地密码'
                : lockSheet === 'change' ? '修改本地密码'
                : lockSheet === 'bio' ? (lockStatus.biometric ? '关闭面容 / 指纹解锁' : '启用面容 / 指纹解锁')
                : '移除本地密码'}
            </Text>
            <Text style={styles.muted}>本地密码只保存在这台设备上，不上传、不可恢复。</Text>
            {lockSheet !== 'set' && (
              <TextInput style={styles.input} value={pwOld} onChangeText={setPwOld} placeholder="当前本地密码" placeholderTextColor="#8b97b5" secureTextEntry />
            )}
            {(lockSheet === 'set' || lockSheet === 'change') && (
              <>
                <TextInput style={styles.input} value={pw1} onChangeText={setPw1} placeholder="新密码（至少 6 位）" placeholderTextColor="#8b97b5" secureTextEntry />
                <TextInput style={styles.input} value={pw2} onChangeText={setPw2} placeholder="确认新密码" placeholderTextColor="#8b97b5" secureTextEntry />
              </>
            )}
            {lockSheet === 'set' && bioSupported && (
              <TouchableOpacity style={styles.btn} onPress={() => setBioOn(!bioOn)}>
                <Text style={styles.btnText}>{bioOn ? '✓' : '○'} 同时启用面容 / 指纹解锁</Text>
              </TouchableOpacity>
            )}
            {lockSheet === 'bio' && <Text style={styles.muted}>开启后可用面容 / 指纹代替输入密码；关闭会清除本机生物凭据。</Text>}
            {lockSheet === 'off' && <Text style={styles.muted}>移除后启动不再需要解锁，生物识别凭据会一并清除。</Text>}
            <TouchableOpacity style={styles.primary} disabled={lockBusy} onPress={() => void submitLockForm()}>
              <Text style={styles.primaryText}>{lockBusy ? '处理中…' : '确认'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btn} onPress={() => setLockSheet(null)}><Text style={styles.btnText}>取消</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#070b18' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#070b18' },
  flex: { flex: 1 },
  content: { padding: 18, paddingBottom: 40 },
  h1: { fontSize: 34, fontWeight: '800', color: '#e9eefc', marginTop: 28, marginBottom: 12 },
  h2: { fontSize: 20, fontWeight: '700', color: '#e9eefc', marginBottom: 12 },
  lead: { color: '#8b97b5', lineHeight: 22, marginBottom: 24 },
  section: { color: '#8b97b5', fontSize: 12, letterSpacing: 1, marginTop: 18, marginBottom: 10 },
  title: { color: '#e9eefc', fontWeight: '700', marginBottom: 6 },
  muted: { color: '#8b97b5', fontSize: 13, lineHeight: 20 },
  err: { color: '#fb7185', marginBottom: 12 },
  tiny: { color: '#8b97b5', fontSize: 11, marginTop: 4 },
  link: { color: '#5eead4', fontSize: 13 },
  mono: { color: '#8b97b5', fontFamily: 'monospace', fontSize: 11, lineHeight: 18, marginVertical: 8 },
  card: { backgroundColor: 'rgba(255,255,255,0.05)', borderColor: 'rgba(255,255,255,0.09)', borderWidth: 1, borderRadius: 16, padding: 14, marginBottom: 10 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 },
  stepsRow: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  stepPill: { color: '#8b97b5', fontSize: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 },
  stepPillActive: { color: '#5eead4', borderColor: '#5eead4', backgroundColor: 'rgba(94,234,212,0.12)' },
  cardSelected: { borderColor: '#5eead4' },
  word: { color: '#e9eefc', backgroundColor: 'rgba(0,0,0,0.3)', padding: 8, marginBottom: 4, borderRadius: 8, overflow: 'hidden' },
  input: { borderColor: 'rgba(255,255,255,0.12)', borderWidth: 1, backgroundColor: 'rgba(0,0,0,0.3)', borderRadius: 12, padding: 12, color: '#e9eefc', minHeight: 44, marginBottom: 12 },
  primary: { backgroundColor: '#5eead4', borderRadius: 12, padding: 14, alignItems: 'center', marginBottom: 10 },
  primarySmall: { backgroundColor: '#5eead4', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10 },
  primaryText: { color: '#052018', fontWeight: '700' },
  btn: { borderColor: 'rgba(255,255,255,0.15)', borderWidth: 1, borderRadius: 12, padding: 14, alignItems: 'center', marginBottom: 10 },
  btnText: { color: '#e9eefc', fontWeight: '600' },
  danger: { backgroundColor: 'rgba(251,113,133,0.12)', borderColor: 'rgba(251,113,133,0.4)', borderWidth: 1, borderRadius: 12, padding: 14, alignItems: 'center', marginTop: 16 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12, borderBottomColor: 'rgba(255,255,255,0.08)', borderBottomWidth: 1 },
  brand: { color: '#e9eefc', fontWeight: '800', fontSize: 17 },
  chat: { padding: 16, paddingBottom: 30 },
  bubble: { maxWidth: '86%', borderRadius: 14, padding: 11, marginBottom: 10 },
  bubbleIn: { backgroundColor: 'rgba(255,255,255,0.08)', alignSelf: 'flex-start' },
  bubbleOut: { backgroundColor: 'rgba(94,234,212,0.16)', alignSelf: 'flex-end' },
  msgText: { color: '#e9eefc', fontSize: 14 },
  composer: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, borderTopColor: 'rgba(255,255,255,0.08)', borderTopWidth: 1 },
  tabs: { flexDirection: 'row', justifyContent: 'space-around', borderTopColor: 'rgba(255,255,255,0.08)', borderTopWidth: 1, paddingVertical: 8 },
  tab: { paddingHorizontal: 10, paddingVertical: 6 },
  tabText: { color: '#8b97b5', fontSize: 12 },
  tabActive: { color: '#5eead4', fontWeight: '700' },
  modalMask: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(2,5,14,0.72)' },
  modal: { backgroundColor: '#10162a', borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 20, alignItems: 'center' },
  progress: { height: 8, borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.08)', overflow: 'hidden', marginVertical: 8 },
  progressFill: { height: 8, backgroundColor: '#5eead4' },
})
