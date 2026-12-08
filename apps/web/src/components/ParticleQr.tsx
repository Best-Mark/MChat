import { useEffect, useMemo, useRef } from 'react'
import qrcode from 'qrcode-generator'

/**
 * 沙粒动态码（苹果配对码式的时时动态二维码）：
 * - 数据模块 = 一对在格内来回漂的沙粒（主粒 + 反向卫星粒），持续「沸腾」；
 * - 游离尘埃在整码面缓慢往返，营造沙粒飞舞氛围；
 * - 三个定位角保持稳定实心，保证扫码器随时锁定；
 * - 码面内容照常由上层轮换（nonce），本组件只负责连续动态渲染。
 * 识别率约束：沙粒始终留在各自模块格内（振幅 < 0.2 格）、深色浅底高对比，
 * 尘埃低透明度（读作白底），任何一帧都是一张可扫的标准码。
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

/** 伪随机相位：同格永远同相位，换码内容时沙粒人格不变 */
function phaseOf(r: number, c: number): number {
  const h = Math.sin(r * 127.1 + c * 311.7) * 43758.5453
  return (h - Math.floor(h)) * Math.PI * 2
}

/** 定位角区域（含 7×7 角块），保持稳定 */
function inEye(r: number, c: number, n: number): boolean {
  return (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7)
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, rad: number) {
  const r = Math.min(rad, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function drawEye(ctx: CanvasRenderingContext2D, x: number, y: number, cell: number, ink: string) {
  ctx.fillStyle = ink
  roundRect(ctx, x, y, cell * 7, cell * 7, cell * 2)
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  roundRect(ctx, x + cell, y + cell, cell * 5, cell * 5, cell * 1.5)
  ctx.fill()
  ctx.fillStyle = ink
  roundRect(ctx, x + 2 * cell, y + 2 * cell, cell * 3, cell * 3, cell * 0.8)
  ctx.fill()
}

export function ParticleQr({ value, size = 196 }: { value: string; size?: number }) {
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

    // 游离尘埃：整码面缓慢往返的沙尘
    const dust = Array.from({ length: 56 }, (_, i) => ({
      x: 1 + ((i * 0.6180339) % 1) * (total - 2),
      y: 1 + ((i * 0.3773317) % 1) * (total - 2),
      r: 0.05 + ((i * 0.2137) % 1) * 0.07,
      ax: 0.7 + ((i * 0.1319) % 1) * 1.1,
      ay: 0.6 + ((i * 0.2971) % 1) * 1.0,
      sx: 0.10 + ((i * 0.0731) % 1) * 0.16,
      sy: 0.08 + ((i * 0.1723) % 1) * 0.14,
      p: phaseOf(i, 7),
    }))

    let raf = 0
    const draw = (now: number) => {
      const t = (now - startRef.current) / 1000
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)

      // 稳定定位角：扫码器锚点
      drawEye(ctx, QUIET * cell, QUIET * cell, cell, ink)
      drawEye(ctx, (QUIET + matrix.count - 7) * cell, QUIET * cell, cell, ink)
      drawEye(ctx, QUIET * cell, (QUIET + matrix.count - 7) * cell, cell, ink)

      // 数据模块：格内对飞的沙粒
      ctx.fillStyle = ink
      for (let r = 0; r < matrix.count; r++) {
        for (let c = 0; c < matrix.count; c++) {
          if (!matrix.rows[r][c] || inEye(r, c, matrix.count)) continue
          const ph = phaseOf(r, c)
          const wob = t * 1.7
          const cx = (QUIET + c + 0.5) * cell
          const cy = (QUIET + r + 0.5) * cell
          const ox = Math.sin(wob + ph) * 0.13 * cell
          const oy = Math.cos(wob * 0.9 + ph * 1.7) * 0.13 * cell
          const rad = (0.355 + 0.05 * Math.sin(wob * 1.3 + ph)) * cell
          ctx.beginPath()
          ctx.arc(cx + ox, cy + oy, rad, 0, Math.PI * 2)
          ctx.fill()
          ctx.beginPath()
          ctx.arc(cx - ox * 1.15, cy - oy * 1.15, 0.13 * cell, 0, Math.PI * 2)
          ctx.fill()
        }
      }

      // 尘埃层：低透明度，扫码阈值下读作白底
      ctx.fillStyle = ink
      for (const d of dust) {
        const x = (d.x + Math.sin(t * d.sx + d.p) * d.ax) * cell
        const y = (d.y + Math.cos(t * d.sy + d.p) * d.ay) * cell
        ctx.globalAlpha = 0.14
        ctx.beginPath()
        ctx.arc(x, y, d.r * cell, 0, Math.PI * 2)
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
