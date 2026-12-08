import { useEffect, useMemo, useRef } from 'react'
import { Animated, Easing, StyleSheet, View } from 'react-native'
import qrcode from 'qrcode-generator'

/**
 * 二维码渲染：
 * - 默认：静态实心模块格（身份码等需要稳定码面的场景）。
 * - dynamic：沙粒动态码（配对码）——数据模块化作来回漂的沙点（行级波纹相位错开），
 *   再叠一层缓慢往返的游离尘埃；定位角随行轻微摆动但保持实心，任何一帧都可扫。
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

export function QrView({ value, size = 200, dynamic = false }: { value: string; size?: number; dynamic?: boolean }) {
  const matrix = useMemo(() => buildMatrix(value), [value])
  if (dynamic) return <SandQr matrix={matrix} size={size} />
  const cell = Math.floor(size / matrix.count)
  return (
    <View style={[styles.root, { width: cell * matrix.count, height: cell * matrix.count }]}>
      {matrix.rows.map((row, r) => (
        <View key={r} style={styles.row}>
          {row.map((dark, c) => <View key={c} style={[styles.cell, { width: cell, height: cell, backgroundColor: dark ? '#000' : '#fff' }]} />)}
        </View>
      ))}
    </View>
  )
}

/** 沙粒动态码：行级正弦波纹（原生驱动）+ 尘埃层，模块始终留在格内，识别率不受影响 */
function SandQr({ matrix, size }: { matrix: Matrix; size: number }) {
  const cell = Math.max(3, Math.floor(size / matrix.count))
  const px = cell * matrix.count
  const wave = useRef(new Animated.Value(0)).current
  const dustT = useRef(new Animated.Value(0)).current

  useEffect(() => {
    const waveAnim = Animated.loop(Animated.timing(wave, { toValue: 1, duration: 6000, easing: Easing.linear, useNativeDriver: true }))
    const dustAnim = Animated.loop(Animated.timing(dustT, { toValue: 1, duration: 9000, easing: Easing.linear, useNativeDriver: true }))
    waveAnim.start()
    dustAnim.start()
    return () => { waveAnim.stop(); dustAnim.stop() }
  }, [wave, dustT])

  // 每行独立相位 → 沙纹错落起伏；沙点只在行内随行平移，不越出模块格列位
  const rows = useMemo(() => {
    const amp = cell * 0.16
    return matrix.rows.map((row, r) => {
      const ph = r * 0.45
      const s = (k: number) => Math.sin(ph + k) * amp
      return {
        dots: row.reduce<number[]>((acc, dark, c) => { if (dark) acc.push(c); return acc }, []),
        tx: wave.interpolate({
          inputRange: [0, 0.25, 0.5, 0.75, 1],
          outputRange: [s(0), s(Math.PI / 2), s(Math.PI), s(Math.PI * 1.5), s(Math.PI * 2)],
        }),
      }
    })
  }, [matrix, cell, wave])

  // 游离尘埃：低透明度往返漂移，扫码阈值下读作白底
  const dust = useMemo(() => Array.from({ length: 12 }, (_, i) => {
    const ph = i * 1.13
    const sx = (k: number) => Math.sin(ph + k) * px * 0.3
    const sy = (k: number) => Math.cos(ph * 0.8 + k) * px * 0.22
    return {
      left: ((i * 0.271) % 1) * px * 0.84 + px * 0.08,
      top: ((i * 0.413) % 1) * px * 0.84 + px * 0.08,
      size: Math.max(2, cell * 0.4),
      tx: dustT.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [sx(0), sx(Math.PI / 2), sx(Math.PI), sx(Math.PI * 1.5), sx(Math.PI * 2)] }),
      ty: dustT.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [sy(0), sy(Math.PI / 2), sy(Math.PI), sy(Math.PI * 1.5), sy(Math.PI * 2)] }),
    }
  }), [px, cell, dustT])

  return (
    <View style={[styles.root, { width: px, height: px }]}>
      {rows.map((row, r) => (
        <Animated.View key={r} style={[styles.sandRow, { top: r * cell, height: cell, transform: [{ translateX: row.tx }] }]}>
          {row.dots.map((c) => (
            <View key={c} style={[styles.dot, { left: c * cell + cell * 0.17, top: cell * 0.17, width: cell * 0.66, height: cell * 0.66, borderRadius: cell * 0.33 }]} />
          ))}
        </Animated.View>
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
  dust: { opacity: 0.16 },
})
