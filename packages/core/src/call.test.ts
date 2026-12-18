import { describe, expect, it, vi } from 'vitest'
import { CallSession, type CallAction, type CallTimers } from './call'
import type { CallSignal } from './types'

/** 假计时器：手动推进时间，保证振铃超时可测 */
function fakeTimers() {
  const jobs = new Map<number, { fn: () => void; at: number }>()
  let seq = 1
  let now = 0
  const timers: CallTimers = {
    set(fn, ms) {
      const id = seq++
      jobs.set(id, { fn, at: now + ms })
      return id
    },
    clear(id) {
      jobs.delete(id as number)
    },
  }
  const advance = (ms: number) => {
    now += ms
    for (const [id, job] of [...jobs]) {
      if (job.at <= now) {
        jobs.delete(id)
        job.fn()
      }
    }
  }
  return { timers, advance }
}

function collect() {
  const actions: CallAction[] = []
  return {
    actions,
    onAction: (a: CallAction) => actions.push(a),
    of: <T extends CallAction['type']>(type: T) => actions.filter((a) => a.type === type) as Extract<CallAction, { type: T }>[],
  }
}

const sig = (over: Partial<CallSignal> = {}): CallSignal => ({ sessionId: '', media: 'audio', ...over })

describe('通话状态机', () => {
  it('发起呼叫：ringing-out → offer 信令，接通后计时，挂断发 bye + 摘要', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const { timers, advance } = fakeTimers()
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers, ringTimeoutMs: 30_000 })
    const sid = s.startCall('peer-a')
    expect(sid).toBeTruthy()
    expect(s.current.state).toBe('ringing-out')

    // 适配器回传 offer → call-offer 信令
    s.provideOffer(sid, 'sdp-offer-x')
    const offer = c.of('signal').find((a) => a.kind === 'call-offer')
    expect(offer?.to).toBe('peer-a')
    expect(offer?.signal.sdp).toBe('sdp-offer-x')

    // 对端接听 → connecting
    s.onAnswer('peer-a', sig({ sessionId: sid, sdp: 'sdp-answer-y' }))
    expect(s.current.state).toBe('connecting')
    expect(c.of('apply-answer')[0]?.sdp).toBe('sdp-answer-y')

    // ICE 连通 → in-call
    s.notifyConnected()
    expect(s.current.state).toBe('in-call')

    // 通话 5 秒后挂断
    advance(5_000)
    vi.setSystemTime(1_005_000)
    s.hangup()
    const bye = c.of('signal').find((a) => a.kind === 'call-bye')
    expect(bye?.signal.reason).toBe('completed')
    const summary = c.of('summary')[0]
    expect(summary?.result).toBe('completed')
    expect(summary?.durationMs).toBe(5_000)
    expect(summary?.to).toBe('peer-a')
    expect(s.current.state).toBe('idle')
    vi.useRealTimers()
  })

  it('被叫流程：offer → 振铃 → 接听 → answer 信令；被叫挂断不发摘要', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    s.onOffer('peer-b', sig({ sessionId: 'sid-1', sdp: 'remote-offer' }))
    expect(s.current.state).toBe('ringing-in')
    expect(s.current.role).toBe('in')

    s.accept()
    expect(s.current.state).toBe('connecting')
    s.provideAnswer('sid-1', 'local-answer')
    const answer = c.of('signal').find((a) => a.kind === 'call-answer')
    expect(answer?.signal.sdp).toBe('local-answer')

    s.notifyConnected()
    s.hangup() // 通话中挂断
    const bye = c.of('signal').find((a) => a.kind === 'call-bye')
    expect(bye?.signal.reason).toBe('completed')
    expect(c.of('summary')).toHaveLength(0) // 被叫不发摘要
  })

  it('拒接：发 bye(rejected)，被叫无摘要', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    s.onOffer('peer-c', sig({ sessionId: 'sid-2', sdp: 'o' }))
    s.reject()
    const bye = c.of('signal').find((a) => a.kind === 'call-bye')
    expect(bye?.signal.reason).toBe('rejected')
    expect(c.of('ended')[0]?.reason).toBe('rejected')
    expect(c.of('summary')).toHaveLength(0)
  })

  it('对端拒接：发起方收到 bye(rejected) → 摘要 rejected', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    const sid = s.startCall('peer-d')
    s.provideOffer(sid, 'o')
    s.onBye('peer-d', sig({ sessionId: sid, reason: 'rejected' }))
    expect(c.of('summary')[0]?.result).toBe('rejected')
    expect(s.current.state).toBe('idle')
  })

  it('振铃超时：发起方 bye(missed) + 摘要 missed；被叫仅本地结束', () => {
    const { timers, advance } = fakeTimers()
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers, ringTimeoutMs: 30_000 })
    const sid = s.startCall('peer-e')
    s.provideOffer(sid, 'o')
    advance(30_000)
    const bye = c.of('signal').find((a) => a.kind === 'call-bye')
    expect(bye?.signal.reason).toBe('missed')
    expect(c.of('summary')[0]?.result).toBe('missed')
    expect(s.current.state).toBe('idle')

    // 被叫侧超时：无摘要（摘要由发起方发）
    const c2 = collect()
    const s2 = new CallSession({ selfDid: 'me', onAction: c2.onAction, timers, ringTimeoutMs: 30_000 })
    s2.onOffer('peer-f', sig({ sessionId: 'sid-3', sdp: 'o' }))
    advance(30_000)
    expect(c2.of('ended')[0]?.reason).toBe('missed')
    expect(c2.of('summary')).toHaveLength(0)
  })

  it('忙线：通话中再来 offer 直接回 call-busy；发起方收 busy → 摘要 busy', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    s.onOffer('peer-g', sig({ sessionId: 'sid-a', sdp: 'o' }))
    s.accept()
    s.notifyConnected()
    s.onOffer('peer-h', sig({ sessionId: 'sid-b', sdp: 'o2' }))
    const busy = c.of('signal').find((a) => a.kind === 'call-busy')
    expect(busy?.to).toBe('peer-h')
    expect(s.current.sessionId).toBe('sid-a') // 原通话不受影响

    // 发起方视角
    const c2 = collect()
    const s2 = new CallSession({ selfDid: 'me', onAction: c2.onAction, timers: fakeTimers().timers })
    const sid = s2.startCall('peer-i')
    s2.provideOffer(sid, 'o')
    s2.onBusy('peer-i', sig({ sessionId: sid }))
    expect(c2.of('summary')[0]?.result).toBe('busy')
  })

  it('媒体连接失败：bye(failed) + 摘要 failed', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    const sid = s.startCall('peer-j')
    s.provideOffer(sid, 'o')
    s.onAnswer('peer-j', sig({ sessionId: sid, sdp: 'a' }))
    s.notifyFailed()
    const bye = c.of('signal').find((a) => a.kind === 'call-bye')
    expect(bye?.signal.reason).toBe('failed')
    expect(c.of('summary')[0]?.result).toBe('failed')
  })

  it('信令会话不匹配时忽略，不影响当前通话', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    const sid = s.startCall('peer-k')
    s.provideOffer(sid, 'o')
    s.onAnswer('peer-k', sig({ sessionId: 'other', sdp: 'x' }))
    expect(s.current.state).toBe('ringing-out') // 未被错误接听
    s.onBye('stranger', sig({ sessionId: sid, reason: 'rejected' }))
    expect(s.current.state).toBe('ringing-out') // 非本对端的 bye 忽略
  })

  it('本地 ICE 在 SDP 发出前排队：信令顺序恒为 offer 先于 ice（防对端先收候选丢弃）', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    const sid = s.startCall('peer-ice')
    // 适配器在 setLocalDescription 后立刻吐候选（此刻 offer 信令还没发出去）
    s.notifyLocalCandidate('cand-1')
    s.notifyLocalCandidate('cand-2')
    expect(c.of('signal').filter((a) => a.kind === 'call-ice')).toHaveLength(0) // 还压着没发

    s.provideOffer(sid, 'sdp-o')
    const seq = c.of('signal').map((a) => a.kind)
    expect(seq).toEqual(['call-offer', 'call-ice', 'call-ice']) // offer 严格在前

    // SDP 发出后的候选即时发送
    s.notifyLocalCandidate('cand-3')
    expect(c.of('signal').filter((a) => a.kind === 'call-ice')).toHaveLength(3)
  })

  it('远端 ICE 先于 offer 到达：暂存，建会话后回放', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    // trickle 快于 offer：候选先落进来
    s.onIce('peer-m', sig({ sessionId: 'sid-ice', candidate: 'remote-1' }))
    s.onIce('peer-m', sig({ sessionId: 'sid-ice', candidate: 'remote-2' }))
    expect(c.of('apply-candidate')).toHaveLength(0) // 会话未建，先不下发

    s.onOffer('peer-m', sig({ sessionId: 'sid-ice', sdp: 'o' }))
    const applied = c.of('apply-candidate')
    expect(applied.map((a) => a.candidate)).toEqual(['remote-1', 'remote-2'])

    // 会话建立后的候选即时下发
    s.onIce('peer-m', sig({ sessionId: 'sid-ice', candidate: 'remote-3' }))
    expect(c.of('apply-candidate')).toHaveLength(3)
  })

  it('振铃期间 offer 每 2.5s 重传一次（信令发后即忘，靠重传兜底）', () => {
    const { timers, advance } = fakeTimers()
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers, ringTimeoutMs: 30_000 })
    const sid = s.startCall('peer-rt')
    s.provideOffer(sid, 'sdp-rt')
    expect(c.of('signal').filter((a) => a.kind === 'call-offer')).toHaveLength(1)

    advance(2_500)
    expect(c.of('signal').filter((a) => a.kind === 'call-offer')).toHaveLength(2)
    advance(2_500)
    expect(c.of('signal').filter((a) => a.kind === 'call-offer')).toHaveLength(3)

    // 收到 answer 后停止重传
    s.onAnswer('peer-rt', sig({ sessionId: sid, sdp: 'a' }))
    advance(10_000)
    expect(c.of('signal').filter((a) => a.kind === 'call-offer')).toHaveLength(3)
  })

  it('视频通话：offer/answer/ended 全程带 media=video，摘要也按视频落', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    const sid = s.startCall('peer-v', 'video')
    s.provideOffer(sid, 'v-offer')
    expect(c.of('signal').find((a) => a.kind === 'call-offer')?.signal.media).toBe('video')

    // 被叫接听：need-answer 必须带 video，否则宿主会按语音取流
    const c2 = collect()
    const s2 = new CallSession({ selfDid: 'you', onAction: c2.onAction, timers: fakeTimers().timers })
    s2.onOffer('peer-u', sig({ sessionId: 'v1', media: 'video', sdp: 'v-offer' }))
    expect(s2.current.media).toBe('video')
    s2.accept()
    expect(c2.of('need-answer')[0]?.media).toBe('video')
    s2.provideAnswer('v1', 'v-answer')
    expect(c2.of('signal').find((a) => a.kind === 'call-answer')?.signal.media).toBe('video')

    // 通话中挂断：ended/summary 均带 video
    s.onAnswer('peer-v', sig({ sessionId: sid, sdp: 'v-answer' }))
    s.notifyConnected()
    s.hangup()
    expect(c.of('summary')[0]?.media).toBe('video')
    expect(c.of('ended')[0]?.media).toBe('video')
  })

  it('同一通呼叫的 offer 重传：振铃中不回 busy、不重建会话；接通后补发 answer', () => {
    const c = collect()
    const s = new CallSession({ selfDid: 'me', onAction: c.onAction, timers: fakeTimers().timers })
    // 振铃中收到重复 offer：静默忽略
    s.onOffer('peer-n', sig({ sessionId: 'sid-dup', sdp: 'o' }))
    s.onOffer('peer-n', sig({ sessionId: 'sid-dup', sdp: 'o' }))
    expect(c.of('signal').filter((a) => a.kind === 'call-busy')).toHaveLength(0)
    expect(s.current.state).toBe('ringing-in')

    // 接听后收到重复 offer：补发 answer（防 answer 丢失），仍不回 busy
    s.accept()
    s.provideAnswer('sid-dup', 'local-ans')
    s.onOffer('peer-n', sig({ sessionId: 'sid-dup', sdp: 'o' }))
    const answers = c.of('signal').filter((a) => a.kind === 'call-answer')
    expect(answers).toHaveLength(2) // 原始 + 重传补发
    expect(answers[1]?.signal.sdp).toBe('local-ans')
    expect(c.of('signal').filter((a) => a.kind === 'call-busy')).toHaveLength(0)
    expect(s.current.sessionId).toBe('sid-dup') // 原会话不受影响

    // 不同会话的 offer 仍然是忙线
    s.onOffer('peer-other', sig({ sessionId: 'sid-else', sdp: 'o2' }))
    expect(c.of('signal').filter((a) => a.kind === 'call-busy')).toHaveLength(1)
  })
})
