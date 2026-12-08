import { useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import qrcode from 'qrcode-generator'

/** 纯 JS 二维码矩阵渲染，避免引入 react-native-svg 的 codegen 兼容问题 */
export function QrView({ value, size = 200 }: { value: string; size?: number }) {
  const matrix = useMemo(() => {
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
  }, [value])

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

const styles = StyleSheet.create({
  root: { backgroundColor: '#fff', padding: 0 },
  row: { flexDirection: 'row' },
  cell: { flexShrink: 0 },
})
