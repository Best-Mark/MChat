import { useEffect, useState } from 'react'
import { fetchSiteConfig } from '../site-config'

const REPO = 'https://github.com/Best-Mark/MChat'
// 安装包放在站点 downloads/ 目录（相对路径，域名不写死）；打包见 docs/03-打包与分发.md
// 首选管理后台发布的最新地址（/relay/config），失败回落此静态地址
const APK_URL = '/downloads/NexusChat-v1.0.0(1)-android.apk'
const IOS_URL = '' // App Store 上架后填写
const DESKTOP_URL = '' // 桌面安装包发布到 downloads/ 后填写（如 /downloads/NexusChat-v1.0.0-win-setup.exe）

/**
 * 项目主页（白皮书式）：陈述项目理念、技术基础与技术路线。
 * 文案口径：正向说明项目是什么、由什么构成、走向何方；
 * 隐私与安全为唯一初衷，社区共建，为生态扩展（含数字货币等主流场景）留好位置。
 */
export function Landing({ onEnter }: { onEnter: () => void }) {
  const [apkUrl, setApkUrl] = useState(APK_URL)
  const [apkNote, setApkNote] = useState('下载 APK 直接安装（需允许安装未知来源）')

  // 安装包地址以管理后台发布为准；配置不可达时保持静态回落，不阻塞页面
  useEffect(() => {
    let alive = true
    void fetchSiteConfig().then((cfg) => {
      if (!alive || !cfg.android?.apkUrl) return
      setApkUrl(cfg.android.apkUrl)
      if (cfg.android.notes) setApkNote(cfg.android.notes)
    }).catch(() => { /* 静默回落静态地址 */ })
    return () => { alive = false }
  }, [])

  return (
    <div className="landing-page">
      <div className="landing-wrap">
        <div className="landing-top">
          <div className="logo-mark">N</div>
          <div className="brand">NexusChat<small>去中心化 · 密钥即身份</small></div>
          <div className="grow" />
          <a className="btn slim" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
        </div>

        <div className="landing-hero hero">
          <span className="chip">◆ 保护隐私与安全，是这个项目的全部初衷</span>
          <h1>为所有人而造的<br />私密通讯</h1>
          <p className="landing-lead">
            NexusChat 是一个去中心化的加密通讯项目：助记词就是身份，消息端到端加密并附带防篡改签名，
            聊天记录只存在于你自己的设备上。通讯自由由密码学守护，数据主权归还每一个人。
          </p>
          <div className="landing-actions">
            <button className="btn primary" onClick={onEnter}>进入 Web 版</button>
            <a className="btn" href={REPO} target="_blank" rel="noreferrer">查看源代码</a>
          </div>
        </div>

        <div className="landing-section">
          <h2>项目理念</h2>
          <p className="sub">
            通讯是基本权利，隐私是人的尊严。NexusChat 把「真正保护人们的隐私与安全」当作唯一初衷——
            一切设计都服务于让每个人的对话只属于对话双方；用最克制的方式对待数据，用坚实的密码学保障自由。
          </p>
        </div>

        <div className="landing-section">
          <h2>技术基础</h2>
          <p className="sub">四块基石支撑起每一次对话的安全与可信。</p>
          <div className="landing-grid">
            <div className="card">
              <div className="title-line">端到端加密</div>
              <p className="muted small">消息在发送方设备加密、接收方设备解密，内容只对通信双方可见。</p>
            </div>
            <div className="card">
              <div className="title-line">密钥即身份</div>
              <p className="muted small">助记词是唯一身份凭证，身份完全由你自己掌控，谁也拿不走、谁也封不掉。</p>
            </div>
            <div className="card">
              <div className="title-line">本地优先</div>
              <p className="muted small">聊天记录只存本机，随开随读、离线可用；退出即焚可随时销毁，联系人完整保留。</p>
            </div>
            <div className="card">
              <div className="title-line">防篡改签名</div>
              <p className="muted small">每条消息附带 Ed25519 签名，接收方可以确信内容真实完整。</p>
            </div>
          </div>
        </div>

        <div className="landing-section">
          <h2>技术路线</h2>
          <p className="sub">
            项目以去中心化架构持续演进：中继节点仅转发密文、全程零存储，网络中的任何单点都无法窥探或控制通讯；
            全部源代码开放在 GitHub，以可审计、可自行构建的方式赢得信任。
            「助记词即身份」的密钥体系为将来的主流扩展留好了位置——包括数字货币在内的新场景，
            都可以在坚持隐私与安全的前提下接入。一切扩展遵循同一把标尺：以隐私与安全为先，以人的尊严为本。
          </p>
        </div>

        <div className="landing-section">
          <h2>我们的原则</h2>
          <p className="sub">这些原则写进项目骨架，任何时候都不会改变。</p>
          <div className="landing-grid">
            <div className="card accent">
              <div className="title-line">永久免费</div>
              <p className="muted small">全部功能免费开放，完整体验人人平等、始终如一。</p>
            </div>
            <div className="card accent">
              <div className="title-line">纯净专注</div>
              <p className="muted small">干净专注的通讯空间，注意力完全属于对话本身。</p>
            </div>
            <div className="card accent">
              <div className="title-line">独立运营</div>
              <p className="muted small">非商业独立运营，由社区共识驱动，只为使用者负责。</p>
            </div>
            <div className="card accent">
              <div className="title-line">面向长久</div>
              <p className="muted small">架构持续精简，只保留经得起时间检验的设计，与你一起长久走下去。</p>
            </div>
          </div>
        </div>

        <div className="landing-section">
          <h2>社区 · 属于全人类的项目</h2>
          <p className="sub">
            这是一个属于全人类的项目，理应由大家共同参与建设。无论你是开发者、设计师、译者还是普通用户，
            都可以留下意见、提交代码、翻译文档。项目在 GitHub 上完全开放，用共识与时间浇灌它。
          </p>
          <div className="landing-grid">
            <a className="card" href={`${REPO}/issues`} target="_blank" rel="noreferrer">
              <div className="title-line">反馈与建议 ›</div>
              <p className="muted small">提出问题、想法或缺陷报告。</p>
            </a>
            <a className="card" href={`${REPO}/discussions`} target="_blank" rel="noreferrer">
              <div className="title-line">社区讨论 ›</div>
              <p className="muted small">参与方向讨论与共建规划。</p>
            </a>
            <a className="card" href={`${REPO}/pulls`} target="_blank" rel="noreferrer">
              <div className="title-line">贡献代码 ›</div>
              <p className="muted small">提交 Pull Request，一起把它变得更好。</p>
            </a>
          </div>
        </div>

        <div className="landing-section">
          <h2>下载与使用</h2>
          <div className="landing-download-row">
            <div>
              <div className="title-line">Web 版</div>
              <div className="sub-line">浏览器即开即用，无需安装</div>
            </div>
            <button className="btn slim primary" onClick={onEnter}>立即进入</button>
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">Android</div>
              <div className="sub-line">{apkUrl ? apkNote : '原生客户端开发中，即将开放下载'}</div>
            </div>
            {apkUrl
              ? <a className="btn slim primary" href={apkUrl} target="_blank" rel="noreferrer">下载 APK</a>
              : <span className="chip warn">即将开放</span>}
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">iOS</div>
              <div className="sub-line">{IOS_URL ? '前往 App Store 下载' : 'TestFlight / App Store 筹备中'}</div>
            </div>
            {IOS_URL
              ? <a className="btn slim primary" href={IOS_URL} target="_blank" rel="noreferrer">前往下载</a>
              : <span className="chip warn">即将开放</span>}
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">桌面版</div>
              <div className="sub-line">{DESKTOP_URL ? 'Windows / macOS / Linux 桌面客户端' : 'Windows / macOS / Linux 构建中'}</div>
            </div>
            {DESKTOP_URL
              ? <a className="btn slim primary" href={DESKTOP_URL} target="_blank" rel="noreferrer">下载安装包</a>
              : <span className="chip warn">即将开放</span>}
          </div>
          <div className="landing-download-row">
            <div>
              <div className="title-line">开源仓库</div>
              <div className="sub-line">全部源代码公开，可自行审计与构建</div>
            </div>
            <a className="btn slim" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
          </div>
        </div>

        <div className="landing-footer">
          NexusChat · 去中心化 · 端到端加密 · 密钥即身份 · 永久免费<br />
          本项目以隐私与安全为初衷。不管多难，因为你在，所以它存在。
        </div>
      </div>
    </div>
  )
}
