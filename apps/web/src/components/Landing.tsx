import { useEffect, useMemo, useState } from 'react'
import { t } from '../i18n'
import { fetchSiteConfig, fmtBytes, fmtDate, osLabelOf, type DownloadItem, type SiteConfig } from '../site-config'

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

        <div className="landing-section">
          <h2>{t('项目精神')}</h2>
          <p className="sub">
            {t('精神力驱动，数字隐私为纲。通讯自由是人类文明的古老理想，数字时代守护它的不是承诺，而是密码学。NexusChat 不为商业、不为流量，只为让每一段对话只属于对话双方——数字隐私不是一项功能，而是人的尊严在数字世界的延伸。')}
          </p>
        </div>

        <div className="landing-section">
          <h2>{t('技术基础')}</h2>
          <p className="sub">{t('四块基石支撑起每一次对话的安全与可信。')}</p>
          <div className="landing-grid">
            <div className="card">
              <div className="title-line">{t('端到端加密')}</div>
              <p className="muted small">{t('消息在发送方设备加密、接收方设备解密，内容只对通信双方可见。')}</p>
            </div>
            <div className="card">
              <div className="title-line">{t('密钥即身份')}</div>
              <p className="muted small">{t('助记词是唯一身份凭证，身份完全由你自己掌控，谁也拿不走、谁也封不掉。')}</p>
            </div>
            <div className="card">
              <div className="title-line">{t('本地优先')}</div>
              <p className="muted small">{t('聊天记录只存本机，随开随读、离线可用；退出即焚可随时销毁，联系人完整保留。')}</p>
            </div>
            <div className="card">
              <div className="title-line">{t('防篡改签名')}</div>
              <p className="muted small">{t('每条消息附带 Ed25519 签名，接收方可以确信内容真实完整。')}</p>
            </div>
          </div>
        </div>

        <div className="landing-section">
          <h2>{t('技术路线')}</h2>
          <p className="sub">
            {t('项目以去中心化架构持续演进：中继节点仅转发密文、全程零存储，网络中的任何单点都无法窥探或控制通讯；全部源代码开放在 GitHub，以可审计、可自行构建的方式赢得信任。「助记词即身份」的密钥体系为将来的主流扩展留好了位置——包括数字货币在内的新场景，都可以在坚持隐私与安全的前提下接入。一切扩展遵循同一把标尺：以隐私与安全为先，以人的尊严为本。')}
          </p>
        </div>

        <div className="landing-section">
          <h2>{t('恒久原则')}</h2>
          <p className="sub">{t('这些原则写进项目骨架，任何时候都不会改变。')}</p>
          <div className="landing-grid">
            <div className="card accent">
              <div className="title-line">{t('永久免费')}</div>
              <p className="muted small">{t('全部功能免费开放，完整体验人人平等、始终如一。')}</p>
            </div>
            <div className="card accent">
              <div className="title-line">{t('纯净专注')}</div>
              <p className="muted small">{t('干净专注的通讯空间，注意力完全属于对话本身。')}</p>
            </div>
            <div className="card accent">
              <div className="title-line">{t('精神力驱动')}</div>
              <p className="muted small">{t('非商业运营，不为流量所动，由社区共识与人类共同利益守护。')}</p>
            </div>
            <div className="card accent">
              <div className="title-line">{t('面向长久')}</div>
              <p className="muted small">{t('架构持续精简，只保留经得起时间检验的设计，向漫长的时间负责。')}</p>
            </div>
          </div>
        </div>

        <div className="landing-section">
          <h2>{t('社区 · 属于全人类的项目')}</h2>
          <p className="sub">
            {t('数字隐私属于全人类，这项工程也属于全人类。开发者、设计师、译者、每一位使用者，都可以留下意见、提交代码、翻译文档。项目在 GitHub 上完全开放，以共识与时间浇灌，为人类文明的数字未来留存一片私密空间。')}
          </p>
          <div className="landing-grid">
            <a className="card" href={`${REPO}/issues`} target="_blank" rel="noreferrer">
              <div className="title-line">{t('反馈与建议 ›')}</div>
              <p className="muted small">{t('提出问题、想法或缺陷报告。')}</p>
            </a>
            <a className="card" href={`${REPO}/discussions`} target="_blank" rel="noreferrer">
              <div className="title-line">{t('社区讨论 ›')}</div>
              <p className="muted small">{t('参与方向讨论与共建规划。')}</p>
            </a>
            <a className="card" href={`${REPO}/pulls`} target="_blank" rel="noreferrer">
              <div className="title-line">{t('贡献代码 ›')}</div>
              <p className="muted small">{t('提交 Pull Request，一起把它变得更好。')}</p>
            </a>
          </div>
        </div>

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
