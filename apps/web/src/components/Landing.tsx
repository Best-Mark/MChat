import { useEffect, useState } from 'react'
import { fetchSiteConfig } from '../site-config'

const REPO = 'https://github.com/Best-Mark/MChat'
// 安装包放在站点 downloads/ 目录（相对路径，域名不写死）；打包见 docs/03-打包与分发.md
// 首选管理后台发布的最新地址（/relay/config），失败回落此静态地址
const APK_URL = '/downloads/NexusChat-v1.0.0(1)-android.apk'
const IOS_URL = '' // App Store 上架后填写

/**
 * 项目主页：介绍的是初衷与底线，不是卖点。
 * 隐私与安全为唯一初衷——无增值功能、无广告、无商业性；
 * 社区共建，为将来的生态扩展（含数字货币等主流场景）留好位置。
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
          <div className="brand">NexusChat<small>无服务器 · 密钥即身份</small></div>
          <div className="grow" />
          <a className="btn slim" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
        </div>

        <div className="landing-hero hero">
          <span className="chip">◆ 保护隐私与安全，是这个项目的全部初衷</span>
          <h1>为所有人而造的<br />私密通讯</h1>
          <p className="landing-lead">
            NexusChat 是一个去中心化的加密通讯项目：没有账号体系，没有中心服务器，没有数据采集。
            助记词就是身份，消息端到端加密并附带防篡改签名，聊天记录只存在于你自己的设备上。
          </p>
          <div className="landing-actions">
            <button className="btn primary" onClick={onEnter}>进入 Web 版</button>
            <a className="btn" href={REPO} target="_blank" rel="noreferrer">查看源代码</a>
          </div>
        </div>

        <div className="landing-section">
          <h2>项目初衷</h2>
          <p className="sub">
            这不是产品卖点，而是底线：通讯是基本权利，隐私不该被交易。
            我们把「真正保护人们的隐私与安全」当作唯一初衷——能不收集的绝不收集，能不依赖中心的绝不依赖中心。
          </p>
          <div className="landing-grid">
            <div className="card">
              <div className="title-line">端到端加密</div>
              <p className="muted small">消息在发送方设备加密、接收方设备解密，任何中转节点只能看到密文。</p>
            </div>
            <div className="card">
              <div className="title-line">密钥即身份</div>
              <p className="muted small">没有账号、没有手机号注册。助记词是唯一身份凭证，谁也拿不走、谁也封不掉。</p>
            </div>
            <div className="card">
              <div className="title-line">本地优先</div>
              <p className="muted small">聊天记录只存本机，不上传云端。退出即焚可随时销毁，联系人保留。</p>
            </div>
            <div className="card">
              <div className="title-line">防篡改签名</div>
              <p className="muted small">每条消息附带 Ed25519 签名，任何改动都会被接收方直接拒收。</p>
            </div>
          </div>
        </div>

        <div className="landing-section">
          <h2>我们的承诺</h2>
          <p className="sub">这些不是运营策略，是写进项目骨架里的约束，任何时候都不会改变。</p>
          <div className="landing-grid">
            <div className="card accent">
              <div className="title-line">无增值功能</div>
              <p className="muted small">全部功能免费开放，没有付费墙，没有功能阉割。</p>
            </div>
            <div className="card accent">
              <div className="title-line">无广告</div>
              <p className="muted small">不投放广告，不接入任何广告 SDK，不出售任何注意力。</p>
            </div>
            <div className="card accent">
              <div className="title-line">无商业性</div>
              <p className="muted small">不做商业化变现，不设增长指标，不把用户当作资产。</p>
            </div>
            <div className="card accent">
              <div className="title-line">经得起时间考验</div>
              <p className="muted small">架构只做减法：凡是违背人性的设计一律摒弃，这是一条铁律。</p>
            </div>
          </div>
        </div>

        <div className="landing-section">
          <h2>为未来预留空间</h2>
          <p className="sub">
            「助记词即身份」的密钥体系为将来的主流扩展留好了位置——包括数字货币在内的新场景，
            可以在不破坏隐私与安全底线的前提下接入。一切扩展都必须通过同一把标尺：不收集、不作恶、不违背人性。
          </p>
        </div>

        <div className="landing-section">
          <h2>社区 · 属于全人类的项目</h2>
          <p className="sub">
            这是一个属于全人类的项目，理应由大家共同参与建设。无论你是开发者、设计师、译者还是普通用户，
            都可以留下意见、提交代码、翻译文档。项目在 GitHub 上完全开放，用共识与时间打磨它。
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
              <div className="title-line">开源仓库</div>
              <div className="sub-line">全部源代码公开，可自行审计与构建</div>
            </div>
            <a className="btn slim" href={REPO} target="_blank" rel="noreferrer">GitHub</a>
          </div>
        </div>

        <div className="landing-footer">
          NexusChat · 无服务器 · 端到端加密 · 无广告 · 无商业性<br />
          本项目以隐私与安全为初衷，愿它经得起时间的考验。
        </div>
      </div>
    </div>
  )
}
