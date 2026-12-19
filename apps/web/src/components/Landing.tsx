import { useEffect, useMemo, useState } from 'react'
import { t } from '../i18n'
import { fetchSiteConfig, fmtBytes, fmtDate, osLabelOf, type DownloadItem, type SiteConfig } from '../site-config'
import { ProjectAbout } from './ProjectAbout'

const REPO = 'https://github.com/Best-Mark/MChat'
// 安装包放在站点 downloads/ 目录（相对路径，域名不写死）；打包见 docs/03-打包与分发.md
// 首选管理后台维护的下载注册表（/relay/config 自动接线），失败回落此静态地址
const APK_URL = '/downloads/NexusChat-v1.0.0(1)-android.apk'
const IOS_URL = '' // App Store 上架后填写（管理后台可覆盖）
const DESKTOP_URL = '' // 管理后台/下载目录自动发现优先；配置不可达时的静态回落

/** 下载区副标题：管理端备注 + 自动解析的大小/日期 */
function downloadSubline(item: DownloadItem | null, fallbackNote: string): string {
  if (!item) return fallbackNote
  const bits: string[] = []
  if (item.notes) bits.push(item.notes)
  else if (item.version) bits.push(`v${item.version}`)
  if (item.size) bits.push(fmtBytes(item.size))
  if (item.mtime) bits.push(fmtDate(item.mtime))
  return bits.length ? bits.join(' · ') : fallbackNote
}

/**
 * 项目主页（白皮书式）：陈述项目精神、技术基础与技术路线。
 * 文案口径：宏大叙事——精神力驱动、数字隐私、人类文明；不写「我们」式主观口吻，
 * 以宣言体陈述项目是什么、守护什么、走向何方。
 */
export function Landing({ onEnter }: { onEnter: () => void }) {
  const [cfg, setCfg] = useState<SiteConfig | null>(null)

  // 安装包地址以管理后台维护的下载注册表为准（downloads/ 目录里新出现的文件也会自动出现）；
  // 配置不可达时保持静态回落，不阻塞页面
  useEffect(() => {
    let alive = true
    void fetchSiteConfig().then((c) => {
      if (alive) setCfg(c)
    }).catch(() => { /* 静默回落静态地址 */ })
    return () => { alive = false }
  }, [])

  const downloads = useMemo(
    () => (cfg && Array.isArray(cfg.downloads) ? cfg.downloads.filter((d) => d.enabled !== false) : []),
    [cfg],
  )
  const androidDl = downloads.find((d) => d.platform === 'android') || null
  const desktopDls = downloads.filter((d) => d.platform === 'desktop')

  const apkUrl = cfg?.android?.apkUrl || androidDl?.url || APK_URL
  const apkNote = downloadSubline(androidDl, cfg?.android?.notes || t('下载 APK 直接安装（需允许安装未知来源）'))
  const iosUrl = cfg?.ios?.url || IOS_URL
  // 桌面多系统包（exe/dmg/AppImage/deb）并列展示；单包时也是一排按系统命名的按钮
  const desktopButtons: DownloadItem[] = desktopDls.length
    ? desktopDls
    : (DESKTOP_URL ? [{ id: 'static', platform: 'desktop', url: DESKTOP_URL, fileName: '' } as DownloadItem] : [])
  const desktopSub = desktopButtons.length
    ? [
        ...new Set(desktopButtons.map((d) => osLabelOf(d)).filter(Boolean)),
        desktopButtons[0]?.size ? fmtBytes(desktopButtons[0].size) : '',
      ].filter(Boolean).join(' · ') || t('Windows / macOS / Linux 桌面客户端')
    : t('Windows / macOS / Linux 构建中')

  /** 进入 Web 版：新窗口打开应用本体（?app=1 跳过落地页），弹窗被拦截则回落当前页进入 */
  const enterWeb = () => {
    try {
      const u = new URL(window.location.href)
      u.searchParams.set('app', '1')
      const w = window.open(u.toString(), '_blank', 'noopener,noreferrer')
      if (!w) onEnter()
    } catch {
      onEnter()
    }
  }

  return (
    <div className="landing-page">
      <div className="landing-wrap">
        <div className="landing-top">
          <div className="logo-mark">N</div>
          <div className="brand">NexusChat<small>{t('去中心化 · 密钥即身份')}</small></div>
          <div className="grow" />
          <a className="btn slim" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
        </div>

        <div className="landing-hero hero">
          <span className="chip">{t('◆ 精神力驱动 · 数字隐私 · 人类文明')}</span>
          <h1>{t('为所有人而造的')}<br />{t('私密通讯')}</h1>
          <p className="landing-lead">
            {t('NexusChat 是一个去中心化的加密通讯项目：助记词就是身份，消息端到端加密并附带防篡改签名，聊天记录只存在于你自己的设备上。数字隐私是人的尊严在数字时代的延伸，通讯自由由密码学守护，数据主权归还每一个人。')}
          </p>
          <div className="landing-actions">
            <button className="btn primary" onClick={enterWeb}>{t('进入 Web 版')}</button>
            <a className="btn" href={REPO} target="_blank" rel="noreferrer">{t('查看源代码')}</a>
          </div>
        </div>

        {/* 项目说明（与原生端「我的 → 关于」同模板同内容，内容源 ProjectAbout） */}
        <ProjectAbout />

        <div className="landing-section">
          <h2>{t('下载与使用')}</h2>
          <div className="landing-download-row">
            <div>
              <div className="title-line">{t('Web 版')}</div>
              <div className="sub-line">{t('浏览器即开即用，无需安装（新窗口打开）')}</div>
            </div>
            <button className="btn slim primary" onClick={enterWeb}>{t('立即进入')}</button>
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">Android</div>
              <div className="sub-line">{apkUrl ? apkNote : t('原生客户端开发中，即将开放下载')}</div>
            </div>
            {apkUrl
              ? <a className="btn slim primary" href={apkUrl} target="_blank" rel="noreferrer">{t('下载 APK')}</a>
              : <span className="chip warn">{t('即将开放')}</span>}
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">iOS</div>
              <div className="sub-line">{iosUrl ? t('前往 App Store 下载') : t('TestFlight / App Store 筹备中')}</div>
            </div>
            {iosUrl
              ? <a className="btn slim primary" href={iosUrl} target="_blank" rel="noreferrer">{t('前往下载')}</a>
              : <span className="chip warn">{t('即将开放')}</span>}
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">{t('桌面版')}</div>
              <div className="sub-line">{desktopSub}</div>
            </div>
            {desktopButtons.length
              ? (
                  <div className="landing-dl-btns">
                    {desktopButtons.map((d) => (
                      <a key={d.id || d.url} className="btn slim primary" href={d.url} target="_blank" rel="noreferrer">
                        {osLabelOf(d)}
                      </a>
                    ))}
                  </div>
                )
              : <span className="chip warn">{t('即将开放')}</span>}
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">{t('开源仓库')}</div>
              <div className="sub-line">{t('全部源代码公开，可自行审计与构建')}</div>
            </div>
            <a className="btn slim" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
          </div>
        </div>

        <div className="landing-footer">
          {t('NexusChat · 去中心化 · 端到端加密 · 密钥即身份 · 永久免费')}<br />
          {t('精神力驱动 · 守护数字时代的隐私与尊严。不管多难，因为你在，所以它存在。')}
        </div>
      </div>
    </div>
  )
}
