/**
 * 桌面端品牌图标生成（纯 Node，确定性输出，无图形依赖）。
 *
 * 配方与 web 顶部 logo-mark 同源：圆角方块 + 135° 香槟金渐变（#c9a468 → #8c6f4a）+ 深色 N（#241a0c）。
 * 产物（apps/desktop/build/）：
 *   icon.png          512×512（Linux / 通用）
 *   icon.ico          Windows（PNG-in-ICO：256/48/32）
 *   icon.icns         macOS（ic07 128 / ic08 256 / ic09 512 / ic10 1024）
 *   icons/*.png       electron-builder Linux 备选尺寸
 * 用法：node scripts/gen-icons.mjs
 */
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const buildDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'build')
mkdirSync(join(buildDir, 'icons'), { recursive: true })

// ---------- 渲染（4× 超采样后方框降采样，等效抗锯齿） ----------
const GOLD_TL = [0xc9, 0xa4, 0x68] // var(--accent)
const GOLD_BR = [0x8c, 0x6f, 0x4a] // var(--accent2)
const INK = [0x24, 0x1a, 0x0c] // var(--on-accent)

function inRect(x, y, x0, y0, x1, y1) {
  return x >= x0 && x <= x1 && y >= y0 && y <= y1
}

function inPoly(x, y, pts) {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const [xi, yi] = pts[i]
    const [xj, yj] = pts[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function renderIcon(size) {
  const SS = 4
  const S = size * SS
  const half = S / 2
  const radius = S * 0.3
  // 字母 N 的几何（相对图标尺寸的比例，与 logo-mark 的视觉重量一致）
  const w = S * 0.105 // 笔画宽
  const x0 = S * 0.27
  const x1 = S * 0.73
  const y0 = S * 0.27
  const y1 = S * 0.73
  const diag = [[x0, y0], [x0 + w, y0], [x1, y1], [x1 - w, y1]]

  const big = new Uint8Array(S * S * 4)
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      const px = x + 0.5
      const py = y + 0.5
      // 圆角方块（SDF 硬判定；超采样降噪）
      const qx = Math.abs(px - half) - (half - radius)
      const qy = Math.abs(py - half) - (half - radius)
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius
      if (outside > 0) continue
      // 135° 线性渐变（左上 → 右下）
      const t = (px + py) / (2 * S)
      let r = Math.round(GOLD_TL[0] + (GOLD_BR[0] - GOLD_TL[0]) * t)
      let g = Math.round(GOLD_TL[1] + (GOLD_BR[1] - GOLD_TL[1]) * t)
      let b = Math.round(GOLD_TL[2] + (GOLD_BR[2] - GOLD_TL[2]) * t)
      // 深色 N：左竖 + 右竖 + 斜画
      if (inRect(px, py, x0, y0, x0 + w, y1) || inRect(px, py, x1 - w, y0, x1, y1) || inPoly(px, py, diag)) {
        r = INK[0]; g = INK[1]; b = INK[2]
      }
      const o = (y * S + x) * 4
      big[o] = r; big[o + 1] = g; big[o + 2] = b; big[o + 3] = 255
    }
  }

  // 4×4 方框降采样
  const out = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0; let g = 0; let b = 0; let a = 0
      for (let dy = 0; dy < SS; dy += 1) {
        for (let dx = 0; dx < SS; dx += 1) {
          const o = ((y * SS + dy) * S + (x * SS + dx)) * 4
          r += big[o]; g += big[o + 1]; b += big[o + 2]; a += big[o + 3]
        }
      }
      const n = SS * SS
      const o = (y * size + x) * 4
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n)
    }
  }
  return out
}

// ---------- PNG 编码 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function encodePng(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0 // filter: none
    Buffer.from(rgba.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1)
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))])
}

// ---------- ICO（PNG-in-ICO，Win10+ 原生支持） ----------
function encodeIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(entries.length, 4)
  const dirLen = 6 + 16 * entries.length
  let offset = dirLen
  const dirs = []
  const blobs = []
  for (const { size, png } of entries) {
    const d = Buffer.alloc(16)
    d[0] = size >= 256 ? 0 : size
    d[1] = size >= 256 ? 0 : size
    d[2] = 0; d[3] = 0
    d.writeUInt16LE(1, 4) // planes
    d.writeUInt16LE(32, 6) // bit count
    d.writeUInt32LE(png.length, 8)
    d.writeUInt32LE(offset, 12)
    offset += png.length
    dirs.push(d)
    blobs.push(png)
  }
  return Buffer.concat([header, ...dirs, ...blobs])
}

// ---------- ICNS（PNG 条目） ----------
function encodeIcns(entries) {
  const body = Buffer.concat(entries.map(({ type, png }) => {
    const head = Buffer.alloc(8)
    head.write(type, 0, 'ascii')
    head.writeUInt32BE(8 + png.length, 4)
    return Buffer.concat([head, png])
  }))
  const out = Buffer.alloc(8)
  out.write('icns', 0, 'ascii')
  out.writeUInt32BE(8 + body.length, 4)
  return Buffer.concat([out, body])
}

// ---------- 生成 ----------
const cache = new Map()
const iconOf = (size) => {
  if (!cache.has(size)) cache.set(size, encodePng(size, renderIcon(size)))
  return cache.get(size)
}

writeFileSync(join(buildDir, 'icon.png'), iconOf(512))
writeFileSync(join(buildDir, 'icons', '256x256.png'), iconOf(256))
writeFileSync(join(buildDir, 'icons', '512x512.png'), iconOf(512))
writeFileSync(join(buildDir, 'icon.ico'), encodeIco([
  { size: 256, png: iconOf(256) },
  { size: 48, png: iconOf(48) },
  { size: 32, png: iconOf(32) },
]))
writeFileSync(join(buildDir, 'icon.icns'), encodeIcns([
  { type: 'ic07', png: iconOf(128) },
  { type: 'ic08', png: iconOf(256) },
  { type: 'ic09', png: iconOf(512) },
  { type: 'ic10', png: iconOf(1024) },
]))

console.log('✓ 桌面图标已生成：apps/desktop/build/（icon.png / icon.ico / icon.icns / icons/）')
