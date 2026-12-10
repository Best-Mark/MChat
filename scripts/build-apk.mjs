#!/usr/bin/env node
/**
 * Android 发布包构建（Windows/macOS/Linux 通用）：
 *   node scripts/build-apk.mjs        → 输出正式签名 APK（sideload 分发用）
 *   node scripts/build-apk.mjs --aab  → 输出 AAB（Google Play 上架用）
 * 产物统一拷贝到 dist-apk/ 并带上版本号。
 * 前置条件见 docs/03-打包与分发.md（Android SDK + JDK，keystore.properties 可选）。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const androidDir = join(root, 'apps', 'mobile', 'android')
const wantAab = process.argv.includes('--aab')
const task = wantAab ? 'bundleRelease' : 'assembleRelease'

// 先应用 patches/ 里的依赖补丁（幂等；重装 node_modules 后自愈）
console.log('▶ 应用依赖补丁（patch-package）…')
const patchRun = spawnSync('npx', ['patch-package'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
if (patchRun.status !== 0) {
  console.error('✗ patch-package 失败，中止构建。')
  process.exit(patchRun.status ?? 1)
}

// 版本号读 apps/mobile/android/app/build.gradle 的唯一真相源
const gradle = readFileSync(join(androidDir, 'app', 'build.gradle'), 'utf8')
const versionName = /versionName\s+"([^"]+)"/.exec(gradle)?.[1] ?? '0.0.0'
const versionCode = /versionCode\s+(\d+)/.exec(gradle)?.[1] ?? '0'

if (!process.env.ANDROID_HOME && !process.env.ANDROID_SDK_ROOT) {
  console.warn('⚠️ 未检测到 ANDROID_HOME / ANDROID_SDK_ROOT，若 Gradle 报 SDK 找不到请先安装 Android Studio 并配置环境变量。')
}

const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew'
// 发布 APK 只带 arm64-v8a（当代手机全覆盖；全 ABI 包体积翻 4 倍且没人装 x86）；
// AAB 交给 Google Play 做 ABI 分发，不用此参数。
const archArgs = wantAab ? [] : ['-PreactNativeArchitectures=arm64-v8a']
console.log(`▶ 构建 ${wantAab ? 'AAB（Google Play）' : 'APK（arm64-v8a）'}：${gradlew} ${task} …`)
const run = spawnSync(gradlew, [task, ...archArgs], { cwd: androidDir, stdio: 'inherit', shell: process.platform === 'win32' })
if (run.status !== 0) {
  console.error('✗ 构建失败。请确认已安装 Android Studio（SDK）与 JDK 17，并阅读 docs/03-打包与分发.md。')
  process.exit(run.status ?? 1)
}

// 定位最新产物并拷贝到 dist-apk/
const outDir = wantAab
  ? join(androidDir, 'app', 'build', 'outputs', 'bundle', 'release')
  : join(androidDir, 'app', 'build', 'outputs', 'apk', 'release')
const ext = wantAab ? '.aab' : '.apk'
const artifact = readdirSync(outDir)
  .filter((f) => f.endsWith(ext))
  .map((f) => join(outDir, f))
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
if (!artifact || !existsSync(artifact)) {
  console.error(`✗ 构建完成但未在 ${outDir} 找到 ${ext} 产物。`)
  process.exit(1)
}

const distDir = join(root, 'dist-apk')
mkdirSync(distDir, { recursive: true })
const target = join(distDir, `NexusChat-v${versionName}(${versionCode})-android${ext}`)
copyFileSync(artifact, target)
console.log(`✓ 完成：${target}`)
console.log('  分发提示：APK 可直接放官网/发群里安装（用户需允许“安装未知来源”）；AAB 用于 Google Play 上传。')
