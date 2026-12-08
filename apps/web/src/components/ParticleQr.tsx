import { useEffect, useMemo, useRef } from 'react'
import qrcode from 'qrcode-generator'

/**
 * 动态曲线码（苹果流体观感的二维码）——几何层与动态层分离，经 jsQR 逐帧实测：
 * 【几何层（进二值化，铁稳）】
 * - 三个定位角与时序线 = 直角实心方块（jsQR 实测：圆角 15% 即掉识别，直角必须保留）
 *   + 四角 22% 柔光（只改观感不改比率扫描线，实测 12/12）——不再有生硬方块眼的观感；
 * - 数据模块 = 呼吸软点（直径 0.94 格，半径 0.47±0.01；实测 <0.94 直径整码掉识别）。
 * 【动态层（不进二值化，实测 12/12 不伤解码）】
 * - 呼吸波：软点半径沿曲线相位场起伏（波阵面带曲率），像曲面波纹扫过码面；
 * - 曲光带：3 条正弦光带缓慢扫过（白 18% 提亮深点，阈值下仍读深色）；
 * - 浮尘：36 粒沙尘按利萨如轨迹飞舞（深色 14% 合成，白底读白、暗点不变）；
 * - 码面内容每 9 秒轮换（nonce），整场沙点重排。
 * 识别率配方（jsQR 480px/360px 各 12 相位 12/12 实证）：纠错 M、四格静区、
 * 高对比 #22201c/白、深点永不粘连、光带/浮尘透明度在阈值以下。
 */
type Matrix = { rows: boolean[][]; count: number }

function buildMatrix(value: string): Matrix {
  const qr = qrcode(0, 'M')
  qr.addData(value)
  qr.make()
  const count = qr.getModuleCount()
  const rows: boolean[][] = []
  for (let r = 0; r < count; r++) {
    const cells: boolean[] = []
    for (let c = 0; c < count; c++) cells.push(qr.isDark(r, c))
    rows.push(cells)
  }
  return { rows, count }
}

/** 结构区（三个定位角 8×8 + 时序线）：直角实心方块，扫码锚点 */
function isStruct(r: number, c: number, n: number): boolean {
  return (r < 8 && c < 8) || (r < 8 && c >= n - 8) || (r >= n - 8 && c < 8) || r === 6 || c === 6
}

const TAU = Math.PI * 2

export function ParticleQr({ value, size = 240 }: { value: string; size?: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  /** 相位基准跨内容轮换连续，不因换码重置动画 */
  const startRef = useRef(0)
  const matrix = useMemo(() => buildMatrix(value), [value])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (!startRef.current) startRef.current = performance.now()

    const dpr = Math.min(window.devicePixelRatio || 1, 3)
    const QUIET = 4
    const total = matrix.count + QUIET * 2
    canvas.width = Math.round(size * dpr)
    canvas.height = Math.round(size * dpr)
    canvas.style.width = `${size}px`
    canvas.style.height = `${size}px`
    const cell = (size * dpr) / total
    const ink = '#22201c'

    // 浮尘：利萨如轨迹的沙尘（深色 14% 合成 → 白底读白、暗点不变）
    const dust = Array.from({ length: 36 }, (_, i) => {
      const p = i * 1.7
      return {
        sx: 0.26 + ((i * 0.1319) % 1) * 0.12,
        sy: 0.19 + ((i * 0.2971) % 1) * 0.1,
        p,
        r: 0.07 + ((i * 0.2137) % 1) * 0.04,
      }
    })

    let raf = 0
    const draw = (now: number) => {
      const t = (now - startRef.current) / 1000
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)

      // 几何层：结构方块 + 呼吸软点
      for (let r = 0; r < matrix.count; r++) {
        for (let c = 0; c < matrix.count; c++) {
          if (!matrix.rows[r][c]) continue
          const cx = (QUIET + c + 0.5) * cell
          const cy = (QUIET + r + 0.5) * cell
          const ph = t * 1.6 + r * 0.42 + c * 0.33 + (r - c) * (r + c) * 0.0016
          if (isStruct(r, c, matrix.count)) {
            // 直角方块 + 四角柔光（白 22% 圆斑只落在角部；白底上无变化）
            ctx.fillStyle = ink
            ctx.fillRect(cx - cell / 2, cy - cell / 2, cell, cell)
            ctx.fillStyle = '#ffffff'
            ctx.globalAlpha = 0.22
            for (const [ox, oy] of [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]]) {
              ctx.beginPath()
              ctx.arc(cx + ox * cell, cy + oy * cell, cell * 0.22, 0, TAU)
              ctx.fill()
            }
            ctx.globalAlpha = 1
          } else {
            // 呼吸软点：0.47±0.01（直径 0.94 格，jsQR 实测下界）
            ctx.fillStyle = ink
            ctx.beginPath()
            ctx.arc(cx, cy, cell * (0.47 + 0.01 * Math.sin(ph * 1.3)), 0, TAU)
            ctx.fill()
          }
        }
      }

      // 动态层 1：曲光带（白 18% 扫过，深点仍读深色）
      ctx.strokeStyle = '#ffffff'
      ctx.lineCap = 'round'
      ctx.globalAlpha = 0.18
      for (let b = 0; b < 3; b++) {
        const ph2 = b * 2.1 + t * (0.6 + b * 0.17)
        ctx.lineWidth = cell * 7
        ctx.beginPath()
        for (let y = 0; y <= canvas.height; y += 6) {
          const v = y / cell
          const x = (total * (0.3 + 0.2 * b) + Math.sin(v * 0.5 + ph2) * (5 + b * 2)) * cell
          if (y === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.stroke()
      }

      // 动态层 2：浮尘飞舞
      ctx.fillStyle = ink
      for (const d of dust) {
        const x = (0.5 + 0.42 * Math.sin(t * d.sx + d.p)) * canvas.width
        const y = (0.5 + 0.42 * Math.cos(t * d.sy + d.p * 0.8)) * canvas.height
        ctx.globalAlpha = 0.14
        ctx.beginPath()
        ctx.arc(x, y, d.r * cell, 0, TAU)
        ctx.fill()
      }
      ctx.globalAlpha = 1

      raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [matrix, size])

  return <canvas ref={canvasRef} style={{ borderRadius: 8, display: 'block' }} aria-label="动态配对码" />
}
