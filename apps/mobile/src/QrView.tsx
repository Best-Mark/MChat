import { useEffect, useMemo, useRef } from 'react'
import { Animated, Easing, StyleSheet, View } from 'react-native'
import qrcode from 'qrcode-generator'

/**
 * 二维码渲染：
 * - 默认：静态实心模块格（身份码等需要稳定码面的场景）。
 * - dynamic：动态曲线码（配对码），与 web ParticleQr 同一配方（jsQR 逐帧实测 12/12）：
 *   几何层铁稳——定位角/时序线 = 直角实心方块（扫码锚点，不能圆角化），
 *   数据模块 = 直径 0.94 格的软圆点（低于此直径整码掉识别）；
 *   动态层不进二值化——行级呼吸亮度波沿曲线相位扫过（暗点亮度变化在阈值内）、
 *   白色曲光带来回扫过（白 18% 提亮深点仍读深色）、浮尘 14% 合成飞舞、
 *   码面内容每 9 秒轮换（nonce）整场重排。
 * 识别率配方：纠错 M、四格静区、高对比 #22201c/白、深点永不粘连。
 */
type Matrix = { rows: boolean[][]; count: number }

function buildMatrix(value: string): Matrix {
  const qr = qrcode(0, 'M')
  qr.addData(value)
  qr.make()
  const count = qr.getModuleCount()
  const rows: boolean[][] = []
  for (let row = 0; row < count; row++) {
    const cells: boolean[] = []
    for (let col = 0; col < count; col++) cells.push(qr.isDark(row, col))
    rows.push(cells)
  }
  return { rows, count }
}

const QUIET = 4

/** 结构区（三个定位角 8×8 + 时序线）：直角实心方块，扫码锚点 */
function isStruct(r: number, c: number, n: number): boolean {
  return (r < 8 && c < 8) || (r < 8 && c >= n - 8) || (r >= n - 8 && c < 8) || r === 6 || c === 6
}

export function QrView({ value, size = 200, dynamic = false }: { value: string; size?: number; dynamic?: boolean }) {
  const matrix = useMemo(() => buildMatrix(value), [value])
  const cell = size / (matrix.count + QUIET * 2)
  if (dynamic) return <SandQr matrix={matrix} cell={cell} />
  return (
    <View style={[styles.root, { width: size, height: size, padding: cell * QUIET }]}>
      {matrix.rows.map((row, r) => (
        <View key={r} style={styles.row}>
          {row.map((dark, c) => <View key={c} style={[styles.cell, { width: cell, height: cell, backgroundColor: dark ? '#000' : '#fff' }]} />)}
        </View>
      ))}
    </View>
  )
}

/** 动态曲线码：软点格 + 呼吸亮度波 + 曲光带 + 浮尘（动态层均在二值化阈值内，好扫） */
function SandQr({ matrix, cell }: { matrix: Matrix; cell: number }) {
  const px = cell * (matrix.count + QUIET * 2)
  const wave = useRef(new Animated.Value(0)).current
  const drift = useRef(new Animated.Value(0)).current

  useEffect(() => {
    const w = Animated.loop(Animated.timing(wave, { toValue: 1, duration: 6000, easing: Easing.linear, useNativeDriver: true }))
    const d = Animated.loop(Animated.timing(drift, { toValue: 1, duration: 9000, easing: Easing.linear, useNativeDriver: true }))
    w.start()
    d.start()
    return () => { w.stop(); d.stop() }
  }, [wave, drift])

  // 行级呼吸亮度波：相位带曲率（r² 项）→ 波峰呈曲线扫过；只动亮度不动几何（好扫）
  const rows = useMemo(() => matrix.rows.map((row, r) => {
    const ph = r * 0.52 + r * r * 0.008
    return {
      opacity: wave.interpolate({
        inputRange: [0, 0.25, 0.5, 0.75, 1],
        outputRange: [0, 0.25, 0.5, 0.75, 1].map((u) => 0.94 + 0.06 * Math.cos(ph + u * Math.PI * 2)),
      }),
      dots: row.reduce<number[]>((acc, dark, c) => { if (dark) acc.push(c); return acc }, []),
    }
  }), [matrix, wave])

  // 曲光带：白色宽带沿斜向缓慢来回扫过（白 18% 提亮深点仍读深色）
  const ribbons = useMemo(() => [0, 1, 2].map((b) => ({
    top: px * (0.08 + b * 0.3),
    h: cell * (5 + b),
    rot: `${(b - 1) * 7}deg`,
    tx: drift.interpolate({
      inputRange: [0, 0.25, 0.5, 0.75, 1],
      outputRange: [0, 0.25, 0.5, 0.75, 1].map((u) => Math.sin(b * 2.1 + u * Math.PI * 2) * px * 0.22),
    }),
  })), [px, cell, drift])

  // 浮尘：14% 深色合成飞舞（白底读白、暗点不变）
  const dust = useMemo(() => Array.from({ length: 14 }, (_, i) => {
    const ph = i * 1.13
    return {
      left: ((i * 0.271) % 1) * px * 0.84 + px * 0.08,
      top: ((i * 0.413) % 1) * px * 0.84 + px * 0.08,
      size: Math.max(2, cell * 0.4),
      tx: drift.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [0, 0.25, 0.5, 0.75, 1].map((u) => Math.sin(ph + u * Math.PI * 2) * px * 0.3) }),
      ty: drift.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [0, 0.25, 0.5, 0.75, 1].map((u) => Math.cos(ph * 0.8 + u * Math.PI * 2) * px * 0.22) }),
    }
  }), [px, cell, drift])

  return (
    <View style={[styles.root, { width: px, height: px }]}>
      {rows.map((row, r) => (
        <Animated.View key={r} style={[styles.sandRow, { top: (QUIET + r) * cell, height: cell, opacity: row.opacity }]}>
          {row.dots.map((c) => isStruct(r, c, matrix.count) ? (
            <View key={c} style={[styles.dot, { left: (QUIET + c) * cell, top: 0, width: cell, height: cell, borderRadius: 0 }]} />
          ) : (
            <View key={c} style={[styles.dot, { left: (QUIET + c) * cell + cell * 0.03, top: cell * 0.03, width: cell * 0.94, height: cell * 0.94, borderRadius: cell * 0.47 }]} />
          ))}
        </Animated.View>
      ))}
      {ribbons.map((rb, i) => (
        <Animated.View key={i} style={[styles.ribbon, { top: rb.top, height: rb.h, borderRadius: rb.h / 2, transform: [{ rotate: rb.rot }, { translateX: rb.tx }] }]} />
      ))}
      {dust.map((d, i) => (
        <Animated.View key={i} style={[styles.dot, styles.dust, { left: d.left, top: d.top, width: d.size, height: d.size, borderRadius: d.size / 2, transform: [{ translateX: d.tx }, { translateY: d.ty }] }]} />
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { backgroundColor: '#fff', padding: 0, position: 'relative' },
  row: { flexDirection: 'row' },
  cell: { flexShrink: 0 },
  sandRow: { position: 'absolute', left: 0, right: 0 },
  dot: { position: 'absolute', backgroundColor: '#22201c' },
  ribbon: { position: 'absolute', left: '-15%', width: '130%', backgroundColor: '#fff', opacity: 0.18 },
  dust: { opacity: 0.14 },
})
