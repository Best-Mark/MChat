import { t } from '../i18n'

const REPO = 'https://github.com/Best-Mark/MChat'

/**
 * 项目说明（唯一内容源）：网页落地页与各端「关于」共用，同模板同内容。
 * 口径：项目说明只出现在网页主页与原生端「我的 → 关于」，应用其余界面一律直接使用。
 */
export function ProjectAbout() {
  return (
    <>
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
    </>
  )
}
