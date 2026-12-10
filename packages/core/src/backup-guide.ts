/**
 * 资产安全备份引导：强化用户对助记词与钱包资产的安全意识。
 *
 * 红线约束：
 *  - 导出备份文件绝不包含助记词、私钥、会话密钥
 *  - 助记词只在创建时显示一次，之后只能通过「验证备份」确认用户确实抄好了
 *  - 钱包私钥永远不落盘、不进备份、不进二维码
 *
 * 引导流程（三步强制确认）：
 *  1. 创建身份 → 显示助记词 → 强制手抄确认（逐词勾选）
 *  2. 随机抽查 3 个词（词序验证）→ 通过才算备份完成
 *  3. 资产提示 → 告知「助记词 = 钱包私钥」，丢失即资产永久丢失
 */

import type { IdentityMaterial } from './identity'
import { fingerprint, toHex } from './crypto'

// ---------- 备份引导状态 ----------

export type BackupGuideState = {
  /** 用户是否已确认手抄助记词 */
  mnemonicCopied: boolean
  /** 词序抽查是否通过 */
  quizPassed: boolean
  /** 资产风险提示是否已阅读 */
  assetWarningRead: boolean
  /** 备份完成时间 */
  completedAt?: number
  /** 身份指纹（校验备份的是同一身份） */
  identityFingerprint: string
}

export type BackupQuizQuestion = {
  /** 词序位置（1-based） */
  position: number
  /** 正确答案（助记词中的词） */
  correctWord: string
  /** 干扰选项（3 个错误词 + 1 个正确词，随机排序） */
  options: string[]
}

// ---------- 词序抽查 ----------

/** 常见 BIP-39 干扰词（用于生成选项） */
const DECOY_WORDS = [
  'abandon', 'ability', 'able', 'about', 'above', 'absent', 'absorb', 'abstract',
  'absurd', 'abuse', 'access', 'accident', 'account', 'accuse', 'achieve', 'acid',
  'acoustic', 'acquire', 'across', 'act', 'action', 'actor', 'actress', 'actual',
  'adapt', 'add', 'addict', 'address', 'adjust', 'admit', 'adult', 'advance',
  'advice', 'aerobic', 'affair', 'afford', 'afraid', 'again', 'age', 'agent',
  'agree', 'ahead', 'aim', 'air', 'airport', 'aisle', 'alarm', 'album',
]

/**
 * 生成助记词抽查题：随机选 3 个词位，每题 4 选 1。
 * 只返回题目（含正确答案索引由调用方内部记录），不返回完整助记词。
 */
export function generateBackupQuiz(mnemonic: string): BackupQuizQuestion[] {
  const words = mnemonic.trim().split(/\s+/)
  if (words.length < 12) throw new Error('助记词长度异常')

  // 随机选 3 个不重复的位置
  const positions = new Set<number>()
  while (positions.size < 3) {
    positions.add(Math.floor(Math.random() * words.length))
  }

  return [...positions].map((pos) => {
    const correctWord = words[pos]
    // 生成 3 个干扰词（不与正确词重复）
    const decoys = new Set<string>()
    while (decoys.size < 3) {
      const decoy = DECOY_WORDS[Math.floor(Math.random() * DECOY_WORDS.length)]
      if (decoy !== correctWord && !words.includes(decoy)) decoys.add(decoy)
    }
    // 打乱选项
    const options = [correctWord, ...decoys].sort(() => Math.random() - 0.5)
    return { position: pos + 1, correctWord, options }
  })
}

/** 校验抽查答案 */
export function checkQuizAnswers(
  questions: BackupQuizQuestion[],
  answers: string[],
): { passed: boolean; wrongPositions: number[] } {
  const wrongPositions: number[] = []
  for (let i = 0; i < questions.length; i++) {
    if (answers[i] !== questions[i].correctWord) {
      wrongPositions.push(questions[i].position)
    }
  }
  return { passed: wrongPositions.length === 0, wrongPositions }
}

// ---------- 备份状态管理 ----------

/** 创建初始备份状态 */
export function initBackupGuide(identity: IdentityMaterial): BackupGuideState {
  return {
    mnemonicCopied: false,
    quizPassed: false,
    assetWarningRead: false,
    identityFingerprint: fingerprint(identity.edPub),
  }
}

/** 标记助记词已手抄 */
export function markMnemonicCopied(state: BackupGuideState): BackupGuideState {
  return { ...state, mnemonicCopied: true }
}

/** 标记抽查通过 */
export function markQuizPassed(state: BackupGuideState): BackupGuideState {
  return { ...state, quizPassed: true }
}

/** 标记资产提示已阅读 */
export function markAssetWarningRead(state: BackupGuideState): BackupGuideState {
  return { ...state, assetWarningRead: true }
}

/** 完成备份引导（三步全部完成后调用） */
export function completeBackupGuide(state: BackupGuideState): BackupGuideState {
  if (!state.mnemonicCopied || !state.quizPassed || !state.assetWarningRead) {
    throw new Error('备份引导未完成：请先完成手抄确认、词序抽查和风险提示阅读')
  }
  return { ...state, completedAt: Date.now() }
}

/** 备份是否已完成 */
export function isBackupComplete(state: BackupGuideState): boolean {
  return state.mnemonicCopied && state.quizPassed && state.assetWarningRead && !!state.completedAt
}

// ---------- 资产风险提示文案 ----------

export const ASSET_WARNING_TEXT = `
## 资产安全须知

你的助记词不仅是聊天身份的密钥，也是**链上钱包的私钥**。

**必须了解的三件事：**

1. **助记词 = 资产**
   同一组助记词派生出你的聊天身份和加密货币钱包。任何拿到助记词的人都能控制你的聊天记录和链上资产。

2. **丢失 = 永久丢失**
   没有"忘记密码"功能。助记词丢失后，你的身份和资产将永远无法找回。请手抄在纸上，存放在安全的地方。

3. **绝不联网**
   不要截图、不要存在云笔记、不要通过聊天工具发送。只用手写。

**建议的备份方式：**
- 抄写在防火防水的纸上
- 存放在保险柜或银行保管箱
- 重要资产可考虑拆分成两半存放在不同地点
`.trim()

export const MNEMONIC_COPY_HINT = `
请按顺序抄写以下 12 个单词到纸上。抄完后勾选确认，系统会随机抽查 3 个词验证你确实保存了。
`.trim()

export const QUIZ_HINT = `
请从选项中选出对应位置的正确单词，验证你已经正确保存了助记词。
`.trim()

export const BACKUP_COMPLETE_TEXT = `
备份完成！你的身份和资产已安全备份。

请妥善保管你的助记词纸条。需要恢复时，输入助记词即可在任何设备上重建身份和钱包。
`.trim()

// ---------- 导出安全校验 ----------

/**
 * 校验导出数据中不包含敏感密钥材料（红线检查）。
 * 在导出流程中调用，确保不会把私钥/助记词写入备份文件。
 */
export function validateExportSafety(exportData: Record<string, unknown>): { safe: boolean; violations: string[] } {
  const violations: string[] = []

  // 递归检查所有字符串值中是否包含助记词特征
  function checkValue(val: unknown, path: string) {
    if (typeof val === 'string') {
      // 检查是否有连续 12+ 个英文单词（助记词特征）
      const words = val.trim().split(/\s+/)
      if (words.length >= 12 && words.every((w) => /^[a-z]{2,8}$/.test(w))) {
        violations.push(`${path}: 疑似包含助记词`)
      }
      // 检查是否有 64 字符十六进制串（可能是私钥）
      if (/^[0-9a-fA-F]{64}$/.test(val.trim())) {
        violations.push(`${path}: 疑似包含私钥（64 字符 hex）`)
      }
    } else if (Array.isArray(val)) {
      val.forEach((item, i) => checkValue(item, `${path}[${i}]`))
    } else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        checkValue(v, `${path}.${k}`)
      }
    }
  }

  // 白名单检查：敏感字段名直接拒绝
  const FORBIDDEN_KEYS = ['mnemonic', 'seed', 'privateKey', 'privKey', 'xPriv', 'edPriv', 'vaultKey', 'backupKey', 'secret']
  function checkKeys(obj: Record<string, unknown>, path: string) {
    for (const [k, v] of Object.entries(obj)) {
      const lower = k.toLowerCase()
      if (FORBIDDEN_KEYS.some((fk) => lower.includes(fk.toLowerCase()))) {
        violations.push(`${path}.${k}: 字段名包含敏感关键词`)
      }
      if (v && typeof v === 'object') {
        checkKeys(v as Record<string, unknown>, `${path}.${k}`)
      }
    }
  }

  checkKeys(exportData, 'export')
  checkValue(exportData, 'export')

  return { safe: violations.length === 0, violations }
}
