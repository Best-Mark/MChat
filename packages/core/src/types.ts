/** 通话媒体类型：P1 仅音频；video 为后续视频通话预留 */
export type CallMedia = 'audio' | 'video'
/** 通话结局（时间线条目展示依据） */
export type CallResult = 'completed' | 'missed' | 'rejected' | 'cancelled' | 'failed' | 'busy'
/** 通话信令载荷：SDP/ICE 走消息信封（端到端加密 + Ed25519 签名），媒体流走 WebRTC 直连 */
export type CallSignal = {
  /** 会话 id：一通呼叫一个，信令与摘要共用 */
  sessionId: string
  media: CallMedia
  /** call-offer / call-answer 的 SDP */
  sdp?: string
  /** call-ice 的 ICE 候选（JSON 序列化的 RTCIceCandidateInit） */
  candidate?: string
  /** call-bye 的结束原因 */
  reason?: CallResult
}

export type PlainMessage = {
  /** hello = 添加联系人时的握手消息（对方未加你时也能看到并回加）；call-* = 通话信令（不落时间线）；call = 通话摘要（进时间线）；其余为常规消息 */
  kind: 'text' | 'media' | 'voice' | 'tx' | 'hello' | 'call-offer' | 'call-answer' | 'call-ice' | 'call-bye' | 'call-busy' | 'call'
  from: string
  to: string
  text?: string
  media?: {
    name: string
    size: number
    mime?: string
    /** 附件内容（base64）：随信封端到端加密传输（与语音同通道），不经任何服务器 */
    dataB64?: string
    /** 去中心化存储 CID（扩展预留；内联传输时无） */
    cid?: string
    /** 存储加密密钥（扩展预留；内联传输时无） */
    keyB64?: string
  }
  /** 语音消息：录音随信封端到端传输，不经过任何存储服务 */
  voice?: { dataB64: string; mime: string; durationMs: number }
  /** 交易意图：加密传输的链上转账请求 */
  tx?: {
    id: string
    chain: string
    fromAddress: string
    toAddress: string
    amount: string
    symbol: string
    memo?: string
    status: string
  }
  /** 通话信令载荷（kind 为 call-* 时必填） */
  callSignal?: CallSignal
  /** 通话摘要载荷（kind 为 call 时必填）：双方时间线共用这一条记录 */
  call?: { result: CallResult; durationMs: number; media: CallMedia }
  ts: number
}

export type Envelope = {
  v: 1
  /** 信封唯一 id：ACK 确认与重复投递去重的依据（旧信封可无） */
  id?: string
  to: string
  from: string
  fromX: string
  nonce: string
  ciphertext: string
  ts: number
  kind: PlainMessage['kind']
  /** 发送方 Ed25519 签名，覆盖除 sig 外的所有字段 */
  sig: string
}

export type StoredMessage = {
  id: string
  chatDid: string
  direction: 'in' | 'out'
  senderDid: string
  envelope: Envelope
  ts: number
  status: 'sent' | 'delivered' | 'queued'
  mediaCid?: string
}

export type Contact = {
  did: string
  alias: string
  edPub: string
  xPub: string
  createdAt: number
  /** 对方自称昵称（随二维码点对点交换而来，仅存本机） */
  nickname?: string
  /** 对方头像小图 dataURL（同上，未交换到则无） */
  avatar?: string
}

export type BackupRecord = {
  id: string
  chat_did: string
  sender_did: string
  envelope: string
  ts: number
  media_cid: string | null
}

export type BackupHeader = {
  v: 1
  owner_did: string
  key_fingerprint: string
  nonce: string
  ts: number
  count: number
  algorithm: string
}

export type BackupFile = {
  header: BackupHeader
  ciphertext: string
  signature: string
  payload: 'nexuschat-backup'
}

export type TransferMode = 'lan' | 'bt'
