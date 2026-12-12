/** 下载注册表自愈冒烟：手动放入的安装包自动登记、改名、删除、元信息自动解析 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SITE = path.join(ROOT, '.tmp-smoke-site')
const PORT = 18787
const TOKEN = 'smoke-token-12345678'
const API = `http://127.0.0.1:${PORT}`

function req(method, p, { token, body, raw } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(API + p, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* raw */ }
        resolve({ status: res.statusCode, json, text })
      })
    })
    r.on('error', reject)
    if (raw) r.end(raw)
    else if (body) r.end(JSON.stringify(body))
    else r.end()
  })
}

function fail(msg) { console.error('✗', msg); process.exit(1) }
function ok(msg) { console.log('✓', msg) }

// 准备隔离站点：downloads/ 里手动放两个安装包（模拟 scp 上传）
fs.rmSync(SITE, { recursive: true, force: true })
fs.mkdirSync(path.join(SITE, 'downloads'), { recursive: true })
const exeName = 'NexusChat-1.0.0-win-setup.exe'
const apkName = 'NexusChat-v1.0.0(1)-android.apk'
fs.writeFileSync(path.join(SITE, 'downloads', exeName), Buffer.alloc(2048, 1))
fs.writeFileSync(path.join(SITE, 'downloads', apkName), Buffer.alloc(4096, 2))

const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'dev-relay.mjs')], {
  env: { ...process.env, SITE_ROOT: SITE, ADMIN_TOKEN: TOKEN, RELAY_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stderr.on('data', (c) => process.stderr.write(c))

await new Promise((r) => setTimeout(r, 1200))

try {
  // 1. 公开配置：自动发现两个文件，元信息按磁盘解析
  let res = await req('GET', '/relay/config')
  if (res.status !== 200) fail(`公开配置 ${res.status}`)
  const dls = res.json.downloads || []
  const exe = dls.find((d) => d.fileName === exeName)
  const apk = dls.find((d) => d.fileName === apkName)
  if (!exe) fail('手动放入的 EXE 未自动登记')
  if (!apk) fail('手动放入的 APK 未自动登记')
  if (exe.platform !== 'desktop') fail(`EXE 平台应为 desktop，实为 ${exe.platform}`)
  if (apk.platform !== 'android') fail(`APK 平台应为 android，实为 ${apk.platform}`)
  if (exe.size !== 2048) fail(`EXE 大小应为 2048，实为 ${exe.size}`)
  if (exe.os !== 'windows') fail(`EXE os 应为 windows，实为 ${exe.os}`)
  if (!exe.version) fail('EXE 版本未从文件名解析')
  if (!exe.mtime) fail('EXE 修改日期未解析')
  ok(`自动发现 + 元信息解析（exe v${exe.version} ${exe.os} ${exe.size}B, apk v${apk.version}）`)

  // 2. 鉴权
  res = await req('GET', '/relay/admin/api/downloads')
  if (res.status !== 401) fail(`未登录应 401，实为 ${res.status}`)
  ok('管理接口鉴权拦截')

  res = await req('POST', '/relay/admin/api/login', { body: { token: TOKEN } })
  if (res.status !== 200) fail(`登录失败 ${res.status}`)
  const tok = res.json.token
  ok('登录成功')

  // 3. 改名
  const newExe = 'NexusChat-Setup-1.0.0.exe'
  res = await req('POST', `/relay/admin/api/downloads/${exe.id}`, { token: tok, body: { fileName: newExe } })
  if (res.status !== 200) fail(`改名失败 ${res.status} ${res.text}`)
  if (!fs.existsSync(path.join(SITE, 'downloads', newExe))) fail('磁盘文件未改名')
  if (fs.existsSync(path.join(SITE, 'downloads', exeName))) fail('旧文件名仍存在')
  const renamed = (res.json.downloads || []).find((d) => d.fileName === newExe)
  if (!renamed || renamed.url !== `/downloads/${newExe}`) fail('改名后 url 未跟随')
  ok(`改名 → ${newExe}，下载路径 ${renamed.url}`)

  // 4. 备注 + 隐藏/上架
  res = await req('POST', `/relay/admin/api/downloads/${renamed.id}`, { token: tok, body: { notes: 'Windows 安装包', enabled: false } })
  if (res.status !== 200) fail('备注/隐藏失败')
  res = await req('GET', '/relay/config')
  const hidden = (res.json.downloads || []).find((d) => d.fileName === newExe)
  if (hidden) fail('隐藏后不应出现在公开配置')
  ok('隐藏后首页自动下线')
  res = await req('POST', `/relay/admin/api/downloads/${renamed.id}`, { token: tok, body: { enabled: true } })
  res = await req('GET', '/relay/config')
  const shown = (res.json.downloads || []).find((d) => d.fileName === newExe)
  if (!shown) fail('上架后应重新出现在公开配置')
  ok('上架后首页自动恢复')

  // 5. 上传新安装包（通用上传口）
  const upName = 'NexusChat-1.0.0-linux.AppImage'
  res = await req('POST', `/relay/admin/api/downloads/upload?fileName=${encodeURIComponent(upName)}&notes=Linux`, {
    token: tok, raw: Buffer.alloc(3072, 3),
  })
  if (res.status !== 200) fail(`上传失败 ${res.status} ${res.text}`)
  const up = res.json.entry
  if (!up || up.platform !== 'desktop' || up.os !== 'linux') fail('上传后平台/系统识别错误')
  ok(`上传 AppImage 自动识别 platform=desktop os=linux size=${up.size}`)

  // 6. 删除
  res = await req('DELETE', `/relay/admin/api/downloads/${up.id}`, { token: tok })
  if (res.status !== 200) fail('删除失败')
  if (fs.existsSync(path.join(SITE, 'downloads', upName))) fail('磁盘文件未删除')
  ok('删除同步移除磁盘文件')

  // 7. 自愈：磁盘再丢一个文件进目录（不经过 API），下次读取自动登记
  const dropName = 'NexusChat-1.2.0-mac.dmg'
  fs.writeFileSync(path.join(SITE, 'downloads', dropName), Buffer.alloc(1024, 4))
  res = await req('GET', '/relay/config')
  const dropped = (res.json.downloads || []).find((d) => d.fileName === dropName)
  if (!dropped) fail('磁盘新文件未自动登记')
  if (dropped.os !== 'macos') fail(`dmg os 应为 macos，实为 ${dropped.os}`)
  ok(`磁盘新增 ${dropName} 自动登记 os=${dropped.os}`)

  // 8. 自愈：磁盘文件消失 → 死链自动剔除
  fs.unlinkSync(path.join(SITE, 'downloads', dropName))
  res = await req('GET', '/relay/config')
  const gone = (res.json.downloads || []).find((d) => d.fileName === dropName)
  if (gone) fail('已删除的文件仍出现在配置（死链）')
  ok('死链自动剔除')

  console.log('\n全部冒烟通过')
} finally {
  child.kill()
  fs.rmSync(SITE, { recursive: true, force: true })
}
