#!/usr/bin/env node
/**
 * 桌面端发布包构建（Windows/macOS/Linux 通用，按当前系统出对应安装包）：
 *   node scripts/build-desktop.mjs            → 当前平台安装包（win=NSIS / mac=dmg / linux=AppImage+deb）
 *   node scripts/build-desktop.mjs --dir      → 仅出未打包目录（快速自测，不生成安装包）
 * 产物统一落到 dist-desktop/ 并拷贝一份到 release-assets/（随仓库分发，deploy-site.sh 发布到下载区）。
 * 跨平台提示：macOS 安装包只能在 macOS 上构建（electron-builder 官方限制）；
 * macOS 未签名产物首次打开需右键→打开（Gatekeeper），上架/公证属签名流程另配。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(desktopDir, '..', '..')
const outDir = join(root, 'dist-desktop')
const releaseDir = join(root, 'release-assets')
const wantDirOnly = process.argv.includes('--dir')

const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) {
    console.error(`✗ 命令失败：${cmd} ${args.join(' ')}`)
    process.exit(r.status ?? 1)
  }
}

// 1) 界面资源：web 构建产物是桌面壳的内容来源（core 唯一真相源，不复制业务代码）
console.log('▶ 构建 web 界面（apps/web/dist）…')
run('npm', ['run', 'build', '-w', '@nexuschat/web'], root)

// 2) 图标（幂等，纯 Node 生成）
console.log('▶ 生成桌面图标…')
run('node', ['scripts/gen-icons.mjs'], desktopDir)

// 3) electron-builder
const ebArgs = wantDirOnly ? ['--dir'] : []
console.log(`▶ 打包桌面安装包（${process.platform}）…`)
run('npx', ['electron-builder', '--config', 'electron-builder.yml', ...ebArgs], desktopDir)

if (wantDirOnly) {
  console.log('✓ 未打包目录已生成（dist-desktop/），可直接用 npx electron . 自测。')
  process.exit(0)
}

// 4) 产物拷贝到 release-assets/（与 APK 同规格：随仓库走，sync-site.sh 发布到下载区）
mkdirSync(releaseDir, { recursive: true })
const artifacts = existsSync(outDir)
  ? readdirSync(outDir).filter((f) => /\.(exe|dmg|AppImage|deb|zip)$/i.test(f)).map((f) => join(outDir, f))
  : []
if (artifacts.length === 0) {
  console.error(`✗ 构建完成但未在 ${outDir} 找到安装包产物。`)
  process.exit(1)
}
for (const file of artifacts) {
  copyFileSync(file, join(releaseDir, file.split(/[\\/]/).pop()))
  console.log(`✓ ${file.split(/[\\/]/).pop()}（${Math.round(statSync(file).size / 1024 / 1024 * 10) / 10}MB）→ dist-desktop/ + release-assets/`)
}
console.log('✓ 桌面端构建完成。')
