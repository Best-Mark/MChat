/**
 * 通话全屏层（RN）：来电 / 呼出 / 接通中 / 通话中（语音 + 视频），iPhone 原生电话质感。
 * 与 web apps/web/src/components/CallOverlay.tsx 同布局同口径；视频面用 RTCView（react-native-webrtc）。
 */
import { useEffect, useRef, useState } from 'react'
import { Animated, Image, Modal, StyleSheet, Text, TouchableOpacity, Vibration, View } from 'react-native'
import { RTCView, type MediaStream } from 'react-native-webrtc'
import type { CallMedia } from '@nexuschat/core/types'

export type CallUi = {
  state: 'ringing-out' | 'ringing-in' | 'connecting' | 'in-call'
  peerDid: string
  peerName: string
  avatar?: string
  role: 'out' | 'in'
  media: CallMedia
  muted: boolean
  /** 本地摄像头是否开启（用户主动关/摄像头不可用均为 false） */
  videoOn: boolean
  /** 本机是否真的有视频能力（降级为语音后 false，隐藏视频开关） */
  hasVideo: boolean
  /** 进入通话（in-call）的时刻，用于时长计时 */
  startedAt: number
}

const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** 振铃光环呼吸（两圈错相） */
function Halo({ active }: { active: boolean }) {
  const a1 = useRef(new Animated.Value(0)).current
  const a2 = useRef(new Animated.Value(0)).current
  useEffect(() => {
    if (!active) {
      a1.setValue(0)
      a2.setValue(0)
      return
    }
    const pulse = (v: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(v, { toValue: 1, duration: 1400, useNativeDriver: true }),
          Animated.timing(v, { toValue: 0, duration: 1400, useNativeDriver: true }),
        ]),
      ).start()
    pulse(a1, 0)
    pulse(a2, 700)
    return () => { a1.stopAnimation(); a2.stopAnimation() }
  }, [active, a1, a2])
  const styleOf = (v: Animated.Value) => ({
    opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.35, 0] }),
    transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [1, 1.7] }) }],
  })
  return (
    <View pointerEvents="none">
      <Animated.View style={[styles.halo, styleOf(a1)]} />
      <Animated.View style={[styles.halo, styleOf(a2)]} />
    </View>
  )
}

export function CallOverlay({ ui, localStream, remoteStream, onAccept, onReject, onHangup, onToggleMute, onToggleVideo, onSwitchCamera }: {
  ui: CallUi
  localStream: MediaStream | null
  remoteStream: MediaStream | null
  onAccept: () => void
  onReject: () => void
  onHangup: () => void
  onToggleMute: () => void
  onToggleVideo: () => void
  onSwitchCamera: () => void
}) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (ui.state !== 'in-call') return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [ui.state])

  // 来电振动铃声：接听/挂断/卸载即停（本机无铃声资源，振动与 web 铃声同职责）
  useEffect(() => {
    if (ui.state !== 'ringing-in') return
    Vibration.vibrate([0, 700, 600], true)
    return () => Vibration.cancel()
  }, [ui.state])

  const isVideo = ui.media === 'video'
  const inCall = ui.state === 'in-call'
  const remoteUrl = remoteStream?.toURL()
  const localUrl = localStream?.toURL()
  const showRemoteVideo = inCall && isVideo && (remoteStream?.getVideoTracks().length ?? 0) > 0 && !!remoteUrl
  const headline =
    ui.state === 'ringing-in' ? (isVideo ? '视频通话来电' : '语音通话来电')
    : ui.state === 'ringing-out' ? '正在呼叫…'
    : ui.state === 'connecting' ? '正在接通…'
    : fmtDur(now - ui.startedAt)
  const ringing = ui.state === 'ringing-in' || ui.state === 'ringing-out' || ui.state === 'connecting'

  return (
    <Modal visible animationType="fade" statusBarTranslucent onRequestClose={ui.state === 'ringing-in' ? onReject : onHangup}>
      <View style={[styles.root, showRemoteVideo && styles.rootVideo]}>
        {showRemoteVideo && remoteUrl ? (
          <>
            <RTCView style={StyleSheet.absoluteFillObject} objectFit="cover" streamURL={remoteUrl} />
            <View style={styles.veil} pointerEvents="none" />
            {ui.videoOn && (localStream?.getVideoTracks().length ?? 0) > 0 && localUrl ? (
              <RTCView style={styles.pip} objectFit="cover" mirror streamURL={localUrl} zOrder={2} />
            ) : (
              <View style={[styles.pip, styles.pipOff]}><Text style={styles.pipOffText}>摄像头已关闭</Text></View>
            )}
          </>
        ) : null}

        <View style={styles.stage}>
          <View style={styles.top}>
            <Text style={styles.brand}>{isVideo ? '视频通话' : '语音通话'}</Text>
            <Text style={styles.secure}>🔒 端到端加密 · 密钥即身份</Text>
          </View>

          {!showRemoteVideo && (
            <View style={styles.identity}>
              <Halo active={ringing} />
              <View style={styles.avatar}>
                {ui.avatar ? <Image source={{ uri: ui.avatar }} style={styles.avatarImg} /> : <Text style={styles.avatarText}>{ui.peerName.slice(0, 1).toUpperCase()}</Text>}
              </View>
            </View>
          )}
          <Text style={styles.name} numberOfLines={1}>{ui.peerName}</Text>
          <Text style={[styles.sub, inCall && styles.subTimer]}>{headline}</Text>
          {!inCall && isVideo && (
            <Text style={styles.hint}>
              {ui.state === 'ringing-in'
                ? '对方邀请你视频通话'
                : ui.role === 'in'
                  ? '正在接通视频通话'
                  : '正在发起视频通话'}
            </Text>
          )}

          <View style={styles.controls}>
            {ui.state === 'ringing-in' ? (
              <View style={styles.btnRow}>
                <TouchableOpacity style={[styles.ctrl, styles.decline]} onPress={onReject} accessibilityLabel="拒接">
                  <Text style={[styles.ctrlIcon, styles.iconDecline]}>📵</Text>
                  <Text style={styles.ctrlLabel}>拒接</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.ctrl, styles.answer]} onPress={onAccept} accessibilityLabel="接听">
                  <Text style={[styles.ctrlIcon, styles.iconAnswer]}>📞</Text>
                  <Text style={styles.ctrlLabel}>接听</Text>
                </TouchableOpacity>
              </View>
            ) : inCall ? (
              <View style={styles.btnRow}>
                <TouchableOpacity style={[styles.ctrl, ui.muted && styles.ctrlActive]} onPress={onToggleMute} accessibilityLabel={ui.muted ? '取消静音' : '静音'}>
                  <Text style={styles.ctrlIcon}>{ui.muted ? '🔇' : '🎤'}</Text>
                  <Text style={styles.ctrlLabel}>{ui.muted ? '取消静音' : '静音'}</Text>
                </TouchableOpacity>
                {isVideo && ui.hasVideo && (
                  <TouchableOpacity style={[styles.ctrl, !ui.videoOn && styles.ctrlActive]} onPress={onToggleVideo} accessibilityLabel={ui.videoOn ? '关闭视频' : '开启视频'}>
                    <Text style={styles.ctrlIcon}>{ui.videoOn ? '📹' : '🚫'}</Text>
                    <Text style={styles.ctrlLabel}>{ui.videoOn ? '关闭视频' : '开启视频'}</Text>
                  </TouchableOpacity>
                )}
                {isVideo && ui.hasVideo && ui.videoOn && (
                  <TouchableOpacity style={styles.ctrl} onPress={onSwitchCamera} accessibilityLabel="切换摄像头">
                    <Text style={styles.ctrlIcon}>🔄</Text>
                    <Text style={styles.ctrlLabel}>切换摄像头</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity style={[styles.ctrl, styles.decline]} onPress={onHangup} accessibilityLabel="结束">
                  <Text style={[styles.ctrlIcon, styles.iconDecline]}>📵</Text>
                  <Text style={styles.ctrlLabel}>结束</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <View style={styles.btnRow}>
                <TouchableOpacity style={[styles.ctrl, styles.decline]} onPress={onHangup} accessibilityLabel="取消">
                  <Text style={[styles.ctrlIcon, styles.iconDecline]}>📵</Text>
                  <Text style={styles.ctrlLabel}>取消</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0c1018', justifyContent: 'space-between' },
  rootVideo: { backgroundColor: '#000' },
  veil: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.18)' },
  pip: {
    position: 'absolute', top: 56, right: 18, width: 108, height: 152, borderRadius: 14,
    backgroundColor: 'rgba(255,255,255,0.08)', overflow: 'hidden', borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)',
  },
  pipOff: { alignItems: 'center', justifyContent: 'center' },
  pipOffText: { color: 'rgba(255,255,255,0.7)', fontSize: 11, textAlign: 'center', paddingHorizontal: 8 },
  stage: { flex: 1, alignItems: 'center', paddingTop: 28, paddingBottom: 42, paddingHorizontal: 24 },
  top: { alignItems: 'center', gap: 6, marginBottom: 18 },
  brand: { color: 'rgba(255,255,255,0.92)', fontSize: 16, fontWeight: '700', letterSpacing: 1 },
  secure: { color: 'rgba(255,255,255,0.55)', fontSize: 12 },
  identity: { width: 170, height: 170, alignItems: 'center', justifyContent: 'center', marginTop: 30 },
  halo: {
    position: 'absolute', width: 170, height: 170, borderRadius: 85,
    backgroundColor: 'rgba(201,164,104,0.35)',
  },
  avatar: {
    width: 132, height: 132, borderRadius: 66, backgroundColor: '#b08d57',
    alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  avatarImg: { width: '100%', height: '100%' },
  avatarText: { color: '#2c2114', fontWeight: '700', fontSize: 52 },
  name: { color: '#fff', fontSize: 26, fontWeight: '700', marginTop: 22, maxWidth: '86%' },
  sub: { color: 'rgba(255,255,255,0.72)', fontSize: 16, marginTop: 10 },
  subTimer: { fontVariant: ['tabular-nums'], letterSpacing: 1 },
  hint: { color: 'rgba(255,255,255,0.5)', fontSize: 13, marginTop: 12 },
  controls: { marginTop: 'auto', width: '100%' },
  btnRow: { flexDirection: 'row', justifyContent: 'space-evenly', alignItems: 'flex-start' },
  ctrl: { alignItems: 'center', gap: 8, paddingHorizontal: 6 },
  ctrlActive: { opacity: 0.95 },
  ctrlIcon: {
    width: 64, height: 64, borderRadius: 32, textAlign: 'center', lineHeight: 64, fontSize: 26,
    overflow: 'hidden', backgroundColor: 'rgba(255,255,255,0.16)', color: '#fff',
  },
  answer: {},
  decline: {},
  iconAnswer: { backgroundColor: '#34c759' },
  iconDecline: { backgroundColor: '#ff3b30' },
  ctrlLabel: { color: 'rgba(255,255,255,0.82)', fontSize: 12 },
})
