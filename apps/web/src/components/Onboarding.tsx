import { useMemo, useRef, useState } from 'react'
import { passwordStrengthError } from '@nexuschat/core/applock'
import { createIdentity, identityFromMnemonic, type IdentityMaterial } from '@nexuschat/core/identity'
import { t } from '../i18n'
import { MnemonicWords } from './MnemonicWords'

type Step = 'welcome' | 'create' | 'verify' | 'import' | 'lock'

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

export function Onboarding({ onReady, onBack }: {
  onReady: (identity: IdentityMaterial, lock: { password: string }) => void | Promise<void>
  onBack?: () => void
}) {
  const [step, setStep] = useState<Step>('welcome')
  const [mnemonic, setMnemonic] = useState('')
  const [importText, setImportText] = useState('')
  /** 创建确认：独立的下一页随机抽 3 词回填，全对才放行；返回上页重抄会重新抽题 */
  const [quizPos, setQuizPos] = useState<number[]>([])
  const [quizAns, setQuizAns] = useState<string[]>(['', '', ''])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [lockPw1, setLockPw1] = useState('')
  const [lockPw2, setLockPw2] = useState('')
  const pending = useRef<IdentityMaterial | null>(null)

  const quizWords = useMemo(() => (mnemonic.trim() ? mnemonic.trim().split(/\s+/) : []), [mnemonic])
  const quizOk = quizPos.length === 3 && quizPos.every((p, i) => (quizAns[i] ?? '').trim().toLowerCase() === (quizWords[p] ?? ''))

  const generate = () => {
    const identity = createIdentity(128)
    pending.current = identity
    setMnemonic(identity.mnemonic)
    setQuizPos([])
    setQuizAns(['', '', ''])
    setError('')
    setStep('create')
  }

  /** 进入校验页时现场抽题：返回重抄再进来会换一组位置 */
  const goVerify = () => {
    setQuizPos(pickQuizPositions(quizWords.length))
    setQuizAns(['', '', ''])
    setError('')
    setStep('verify')
  }

  const restore = () => {
    try {
      pending.current = identityFromMnemonic(importText)
      setError('')
      setStep('lock')
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const submitLock = async () => {
    const identity = pending.current
    if (!identity || busy) return
    const strengthError = passwordStrengthError(lockPw1)
    if (strengthError) { setError(strengthError); return }
    if (lockPw1 !== lockPw2) { setError(t('两次输入的密码不一致')); return }
    setError('')
    setBusy(true)
    try {
      // 先让「正在设置」状态完成绘制，再进入会短暂占用主线程的 PBKDF2 密钥派生
      await new Promise((resolve) => { setTimeout(resolve, 30) })
      await onReady(identity, { password: lockPw1 })
    } catch (e) {
      setError((e as Error).message || t('设置失败，请重试'))
    } finally {
      setBusy(false)
    }
  }

  if (step === 'welcome') {
    return (
      <div className="content">
        {onBack && (
          <button className="btn slim" style={{ width: 'auto', marginBottom: 8 }} onClick={onBack}>{t('← 返回项目主页')}</button>
        )}
        <div className="hero">
          <span className="chip">{t('◆ 无服务器 · 密钥即身份')}</span>
          <h1>NexusChat</h1>
          <p>{t('没有账号，没有云端，没有历史同步。你的助记词就是身份，聊天记录只属于这台设备。')}</p>
        </div>
        <div className="card accent">
          <div className="stat-grid">
            <div className="stat"><b>0</b><span>{t('中心服务器')}</span></div>
            <div className="stat"><b>P2P</b><span>{t('密文直连')}</span></div>
            <div className="stat"><b>{t('焚')}</b><span>{t('退出即销毁')}</span></div>
          </div>
        </div>
        <button className="btn primary" onClick={generate}>{t('创建全新身份')}</button>
        <div style={{ height: 12 }} />
        <button className="btn" onClick={() => setStep('import')}>{t('导入助记词恢复身份')}</button>
        <p className="muted small" style={{ lineHeight: 1.7, marginTop: 20 }}>
          {t('首次使用请妥善抄写助记词。丢失助记词将永久无法恢复身份，也没有任何机构可以帮你找回。')}
        </p>
      </div>
    )
  }

  if (step === 'create') {
    return (
      <div className="content">
        <div className="hero">
          <span className="chip warn">{t('请离线抄写 · 仅显示这一次')}</span>
          <h1 style={{ fontSize: 24 }}>{t('你的身份助记词')}</h1>
          <p>{t('按顺序抄写全部 12 个单词。任何人拿到它都能冒充你。')}</p>
        </div>
        <div className="card">
          <MnemonicWords mnemonic={mnemonic} numbered />
          <div className="warn-box">
            {t('警告：退出登录后本机聊天记录会被永久销毁；若同时丢失助记词，联系人与身份将无法恢复。')}
          </div>
        </div>
        {error && <p className="small" style={{ color: 'var(--danger)' }}>{error}</p>}
        <button className="btn primary" onClick={goVerify}>{t('我已抄写 · 下一步核对')}</button>
        <div style={{ height: 10 }} />
        <button className="btn" onClick={() => setStep('welcome')}>{t('返回')}</button>
      </div>
    )
  }

  if (step === 'verify') {
    return (
      <div className="content">
        <div className="hero">
          <span className="chip warn">{t('随机核对 · 3 个单词')}</span>
          <h1 style={{ fontSize: 24 }}>{t('确认已抄写')}</h1>
          <p>{t('填入下列 3 个单词，确认你已安全保存；填不出可返回重新抄写。')}</p>
        </div>
        <div className="card">
          <p className="muted small">{t('为确认你已抄写，请填入下列单词')}</p>
          {quizPos.map((p, i) => {
            const val = quizAns[i] ?? ''
            const wrong = !!val.trim() && val.trim().toLowerCase() !== (quizWords[p] ?? '')
            return (
              <div key={p} style={{ marginTop: 10 }}>
                <label>{t('第 {n} 个单词', { n: p + 1 })}</label>
                <input
                  className="field mono"
                  value={val}
                  onChange={(e) => setQuizAns((prev) => prev.map((x, j) => (j === i ? e.target.value : x)))}
                  placeholder={t('第 {n} 个单词', { n: p + 1 })}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                />
                {wrong && <p className="small" style={{ color: 'var(--danger)', marginTop: 6 }}>{t('与抄写不一致，请对照再试')}</p>}
              </div>
            )
          })}
          {quizOk && <p className="small muted" style={{ marginTop: 10 }}>{t('✓ 已核对通过')}</p>}
        </div>
        {error && <p className="small" style={{ color: 'var(--danger)' }}>{error}</p>}
        <button className="btn primary" disabled={!quizOk || !pending.current} onClick={() => setStep('lock')}>{t('下一步 · 设置本地密码')}</button>
        <div style={{ height: 10 }} />
        <button className="btn" onClick={() => { setQuizAns(['', '', '']); setError(''); setStep('create') }}>{t('返回重新抄写')}</button>
      </div>
    )
  }

  if (step === 'lock') {
    const pwErr = lockPw1 ? passwordStrengthError(lockPw1) : null
    return (
      <div className="content">
        <div className="hero">
          <span className="chip">{t('只保存在这台设备上')}</span>
          <h1 style={{ fontSize: 24 }}>{t('设置本地密码')}</h1>
          <p>{t('用于打开 App 时快速解锁，只保存在这台设备上，不能替代助记词身份，换设备后需重新设置。')}</p>
        </div>
        <div className="card">
          <label>{t('本地密码（至少 8 位，含字母 / 数字 / 符号至少两类）')}</label>
          <input className="field" type="password" value={lockPw1} onChange={(e) => setLockPw1(e.target.value)} placeholder={t('至少 8 位，含两类字符')} autoComplete="new-password" />
          {pwErr && <p className="small" style={{ color: 'var(--danger)', marginTop: 8 }}>{pwErr}</p>}
          <label>{t('确认密码')}</label>
          <input className="field" type="password" value={lockPw2} onChange={(e) => setLockPw2(e.target.value)} placeholder={t('再输入一次')} autoComplete="new-password" />
          {error && <p className="small" style={{ color: 'var(--danger)', marginTop: 10 }}>{error}</p>}
        </div>
        <button className="btn primary" disabled={busy} onClick={() => void submitLock()}>
          {busy ? t('正在设置，请稍候…') : t('设置并进入 NexusChat')}
        </button>
        <p className="muted small" style={{ lineHeight: 1.7, marginTop: 16 }}>
          {t('忘记本地密码时，可用助记词重新导入身份；本地密码可在「我的 → 本地密码锁」中修改。')}
        </p>
      </div>
    )
  }

  return (
    <div className="content">
      <div className="hero">
        <span className="chip">{t('恢复身份')}</span>
        <h1 style={{ fontSize: 24 }}>{t('导入助记词')}</h1>
        <p>{t('输入 12 或 24 个单词，用空格分隔。恢复身份不会恢复任何聊天记录。')}</p>
      </div>
      <div className="card">
        <label>{t('助记词')}</label>
        <textarea className="field mono" value={importText} onChange={(e) => setImportText(e.target.value)} placeholder={t('例如：orbit witness cobalt …')} />
        {error && <p className="small" style={{ color: 'var(--danger)' }}>{error}</p>}
      </div>
      <button className="btn primary" onClick={restore}>{t('下一步 · 设置本地密码')}</button>
      <div style={{ height: 10 }} />
      <button className="btn" onClick={() => setStep('welcome')}>{t('返回')}</button>
    </div>
  )
}
