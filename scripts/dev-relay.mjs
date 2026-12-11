import { WebSocketServer } from 'ws'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * 自托管 relay + 管理后台（同一进程、同一端口）：
 * - WS 层：只按主题转发 JSON 帧，不持久化、不认识账号、不保存消息（消息零落库的底线不变）。
 * - HTTP 层：站点配置/版本发布管理。只存「站点参数与发版元数据」，与消息完全无关。
 *
 * 路由（nginx 已把 /relay 前缀整体反代到本进程，无需改 nginx）：
 *   GET    /relay/config                        公开配置（公告/参数/最新版本）
 *   GET    /relay/admin                         管理后台页（scripts/admin.html）
 *   POST   /relay/admin/api/login               校验 ADMIN_TOKEN，换发无状态会话令牌
 *   GET    /relay/admin/api/config              完整配置 + 发版列表（需鉴权）
 *   PUT    /relay/admin/api/config              保存配置（需鉴权）
 *   POST   /relay/admin/api/upload              上传 APK（需鉴权，原始流，管理页 XHR 显示上传进度条）
 *   POST   /relay/admin/api/updates/:id/promote 把某次发版设为当前版本（需鉴权）
 *   DELETE /relay/admin/api/updates/:id         删除发版记录与安装包（需鉴权）
 *   GET    /relay/admin/api/deploy              部署状态 + 日志尾部（需鉴权）
 *   POST   /relay/admin/api/deploy              触发部署：{action:'sync'|'rebuild'}（需鉴权）
 *   POST   /relay/admin/api/deploy/upload       上传部署包并安装（需鉴权，原始流 .tgz）
 *
 * 数据落 .data/（点目录已被 nginx 屏蔽），安装包落站点 downloads/（nginx 已放行 /downloads/）。
 * 鉴权：进程环境变量 ADMIN_TOKEN（不设置则管理接口整体 503，公开配置不受影响）。
 * 部署：只执行固定脚本白名单（scripts/sync-site.sh、scripts/deploy-site.sh），
 * 不接受任何命令字符串——令牌泄露也不等于任意命令执行。
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SITE_ROOT = path.resolve(process.env.SITE_ROOT || path.join(__dirname, '..'))
const DATA_DIR = path.join(SITE_ROOT, '.data')
const DOWNLOADS_DIR = path.join(SITE_ROOT, 'downloads')
const ADMIN_HTML = path.join(__dirname, 'admin.html')
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim()
const PORT = Number(process.env.RELAY_PORT || 8787)
const MAX_UPLOAD = 512 * 1024 * 1024 // 安装包上限 512MB
const MAX_JSON = 256 * 1024

const DEFAULT_CONFIG = {
  announcement: '',
  params: {},
  android: {
    versionName: '1.0.0',
    versionCode: 1,
    apkUrl: '/downloads/NexusChat-v1.0.0(1)-android.apk',
    notes: '',
    minVersionCode: 0,
  },
  ios: { url: '' },
  web: { version: '0.1.0', notes: '' },
}

// ---------- 存储（JSON 文件 + 原子写；缺失/损坏自动回落默认，自愈不拖垮主流程） ----------
const CONFIG_FILE = path.join(DATA_DIR, 'config.json')
const UPDATES_FILE = path.join(DATA_DIR, 'updates.json')

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const v = JSON.parse(raw)
    return v ?? fallback
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

function loadConfig() {
  const saved = readJson(CONFIG_FILE, {})
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    android: { ...DEFAULT_CONFIG.android, ...(saved.android || {}) },
    ios: { ...DEFAULT_CONFIG.ios, ...(saved.ios || {}) },
    web: { ...DEFAULT_CONFIG.web, ...(saved.web || {}) },
    params: saved.params && typeof saved.params === 'object' ? saved.params : {},
  }
}

function loadUpdates() {
  const list = readJson(UPDATES_FILE, [])
  return Array.isArray(list) ? list : []
}

// ---------- 鉴权：无状态 HMAC 会话令牌（进程重启不失效），登录失败限流 ----------
function sessionToken() {
  const exp = Date.now() + 12 * 3600 * 1000
  const sig = crypto.createHmac('sha256', ADMIN_TOKEN).update(String(exp)).digest('hex')
  return `${exp}.${sig}`
}

function checkSession(token) {
  const [expStr, sig = ''] = String(token || '').split('.')
  const exp = Number(expStr)
  if (!Number.isFinite(exp) || exp < Date.now()) return false
  const want = crypto.createHmac('sha256', ADMIN_TOKEN).update(String(exp)).digest('hex')
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(want, 'hex'))
  } catch {
    return false
  }
}

const loginFails = new Map() // ip -> { n, until }；仅限流用，丢内存无害
function loginThrottled(ip) {
  const rec = loginFails.get(ip)
  return !!rec && rec.until > Date.now()
}
function recordLoginFail(ip) {
  const rec = loginFails.get(ip) || { n: 0, until: 0 }
  rec.n += 1
  if (rec.n >= 10) { rec.until = Date.now() + 5 * 60 * 1000; rec.n = 0 }
  loginFails.set(ip, rec)
}

// ---------- HTTP 小工具 ----------
function send(res, code, body, type = 'application/json; charset=utf-8') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  })
  res.end(buf)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const buf = await readBody(req, MAX_JSON)
  try {
    return JSON.parse(buf.toString('utf8') || '{}')
  } catch {
    throw new Error('JSON 解析失败')
  }
}

function authed(req) {
  const h = req.headers.authorization || ''
  return ADMIN_TOKEN.length >= 8 && checkSession(h.replace(/^Bearer\s+/i, ''))
}

// ---------- 部署：固定脚本白名单（同步更新 / 强制重建 / 上传部署包） ----------
// 部署进程独立于 relay（detached）：deploy-site.sh 末尾会 pm2 restart 本进程，
// 进度与结果以 .data/deploy-* 文件为准，relay 重启后照样可查（自愈）。
const DEPLOY_SCRIPTS = {
  sync: 'sync-site.sh', // 拉取 GitHub 更新，有更新才构建发布，无更新立即跳过
  rebuild: 'deploy-site.sh', // 跳过更新检查，强制安装依赖并构建发布
  upload: 'install-bundle.sh', // 安装本地部署包（GitHub 不可达时的备用通道）
}
const DEPLOY_LOG = path.join(DATA_DIR, 'deploy.log')
const DEPLOY_STATUS = path.join(DATA_DIR, 'deploy-status.json')
const BUNDLES_DIR = path.join(DATA_DIR, 'bundles')
const DEPLOY_LOG_TAIL = 64 * 1024
const MAX_BUNDLE = 256 * 1024 * 1024 // 部署包上限 256MB（源码包实际仅几 MB）

function readTail(file, max) {
  try {
    const st = fs.statSync(file)
    const len = Math.min(st.size, max)
    if (len <= 0) return ''
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(len)
      fs.readSync(fd, buf, 0, len, st.size - len)
      return buf.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

function deployState() {
  const st = readJson(DEPLOY_STATUS, null)
  if (!st || typeof st !== 'object' || !st.state) return { state: 'idle' }
  if (st.state !== 'running') return st
  // 自愈一：包装层退出时把 __EXIT__=码 追加进日志（进程独立于 relay，pm2 重启不丢结果）
  const m = /__EXIT__=(\d+)/.exec(readTail(DEPLOY_LOG, 4096))
  if (m) {
    const done = { ...st, state: Number(m[1]) === 0 ? 'success' : 'failed', exitCode: Number(m[1]), finishedAt: Date.now() }
    writeJson(DEPLOY_STATUS, done)
    return done
  }
  // 自愈二：进程没了也没有退出标记 = 意外中断
  let alive = true
  if (!st.pid) alive = false
  else {
    try { process.kill(st.pid, 0) } catch { alive = false }
  }
  if (!alive) {
    const done = { ...st, state: 'failed', exitCode: -1, finishedAt: Date.now(), error: '部署进程意外中断' }
    writeJson(DEPLOY_STATUS, done)
    return done
  }
  return st
}

function deployView() {
  const status = deployState()
  return { running: status.state === 'running', status, log: readTail(DEPLOY_LOG, DEPLOY_LOG_TAIL) }
}

function startDeploy(action, extraArgs = []) {
  const rel = DEPLOY_SCRIPTS[action]
  if (!rel) throw new Error('未知操作')
  if (deployState().state === 'running') return false
  // Windows 下 spawn 传裸 fd 作 stdio 不可靠（子进程直接退 1 且无输出），
  // 改由包装层自己 `>>` 追加日志：输出经子进程句柄落盘，relay 被 pm2 重启也不丢。
  const scriptAbs = path.join(__dirname, rel).replace(/\\/g, '/')
  const logPath = DEPLOY_LOG.replace(/\\/g, '/')
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const label = action === 'rebuild' ? '强制重建' : action === 'upload' ? '上传部署' : '同步更新'
  fs.writeFileSync(DEPLOY_LOG, `[${new Date().toISOString()}] 开始${label}（${rel}）\n`)
  // 固定命令白名单：日志路径进 $1，脚本与附加参数进 $2..，不拼接任何用户输入。
  // 包装层结束时把 bash 的退出码写进日志（printf 的 $? 取自 bash 的退出码）。
  const child = spawn('bash', ['-c', '{ log="$1"; shift; { bash "$@" 2>&1; printf "\\n__EXIT__=%s\\n" "$?"; } >> "$log"; }', 'nexus-deploy', logPath, scriptAbs, ...extraArgs], {
    cwd: path.join(__dirname, '..'),
    detached: true, // 独立进程组：脚本末尾 pm2 restart relay 也不中断部署
    stdio: ['ignore', 'ignore', 'ignore'],
    env: { ...process.env, SITE_ROOT },
  })
  child.on('error', (err) => {
    try { fs.appendFileSync(DEPLOY_LOG, `\n✗ 启动失败：${err.message}\n__EXIT__=127\n`) } catch { /* 忽略 */ }
  })
  child.unref()
  writeJson(DEPLOY_STATUS, { state: 'running', action, pid: child.pid || 0, startedAt: Date.now(), finishedAt: 0, exitCode: null })
  return true
}

const publicView = (config) => ({
  announcement: config.announcement,
  params: config.params,
  android: config.android,
  ios: config.ios,
  web: config.web,
})

// ---------- 路由 ----------
async function handleApi(req, res, url) {
  const p = url.pathname

  if (p === '/relay/config') {
    send(res, 200, publicView(loadConfig()))
    return
  }

  // —— 以下为管理接口 ——
  if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 8) {
    send(res, 503, { error: '管理后台未启用：请以 ADMIN_TOKEN 环境变量启动 relay 后重试' })
    return
  }

  if (p === '/relay/admin/api/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || 'unknown'
    if (loginThrottled(ip)) { send(res, 429, { error: '尝试过于频繁，请 5 分钟后再试' }); return }
    const body = await readJsonBody(req)
    const ok = Buffer.byteLength(String(body.token || '')) === Buffer.byteLength(ADMIN_TOKEN)
      && crypto.timingSafeEqual(Buffer.from(String(body.token || '')), Buffer.from(ADMIN_TOKEN))
    if (!ok) { recordLoginFail(ip); send(res, 401, { error: '令牌错误' }); return }
    loginFails.delete(ip)
    send(res, 200, { token: sessionToken() })
    return
  }

  if (!authed(req)) { send(res, 401, { error: '请先登录' }); return }

  if (p === '/relay/admin/api/deploy' && req.method === 'GET') {
    send(res, 200, deployView())
    return
  }

  if (p === '/relay/admin/api/deploy' && req.method === 'POST') {
    const body = await readJsonBody(req)
    const action = String(body.action || '')
    if (!DEPLOY_SCRIPTS[action] || action === 'upload') { send(res, 400, { error: '未知操作（仅支持 sync / rebuild，上传部署包请走 /deploy/upload）' }); return }
    if (!startDeploy(action)) { send(res, 409, { error: '已有部署任务在执行中，请等待完成' }); return }
    send(res, 200, { ok: true, started: true })
    return
  }

  if (p === '/relay/admin/api/deploy/upload' && req.method === 'POST') {
    if (deployState().state === 'running') { send(res, 409, { error: '已有部署任务在执行中，请等待完成' }); return }
    fs.mkdirSync(BUNDLES_DIR, { recursive: true })
    const file = path.join(BUNDLES_DIR, `bundle-${Date.now().toString(36)}.tgz`)
    const out = fs.createWriteStream(file)
    let size = 0
    let head = null // 前两字节：gzip 魔数 1f 8b
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (c) => {
          size += c.length
          if (size > MAX_BUNDLE) { reject(new Error('部署包超过 256MB 上限')); req.destroy(); return }
          if (!head && c.length) head = c.subarray(0, Math.min(2, c.length))
          out.write(c)
        })
        req.on('end', () => out.end(resolve))
        req.on('error', reject)
        out.on('error', reject)
      })
      if (size < 128) throw new Error('部署包为空或过小')
      if (!head || head[0] !== 0x1f || head[1] !== 0x8b) throw new Error('部署包不是 .tgz（gzip）格式')
    } catch (e) {
      out.destroy()
      try { fs.unlinkSync(file) } catch { /* 清理失败无害 */ }
      send(res, 400, { error: (e && e.message) || '上传失败' })
      return
    }
    if (!startDeploy('upload', [file.replace(/\\/g, '/')])) {
      try { fs.unlinkSync(file) } catch { /* 清理失败无害 */ }
      send(res, 409, { error: '已有部署任务在执行中，请等待完成' })
      return
    }
    send(res, 200, { ok: true, started: true })
    return
  }

  if (p === '/relay/admin/api/config' && req.method === 'GET') {
    send(res, 200, { config: loadConfig(), updates: loadUpdates() })
    return
  }

  if (p === '/relay/admin/api/config' && req.method === 'PUT') {
    const body = await readJsonBody(req)
    const cur = loadConfig()
    const next = { ...cur }
    if (typeof body.announcement === 'string') next.announcement = body.announcement.slice(0, 2000)
    if (body.params && typeof body.params === 'object') {
      const params = {}
      for (const [k, v] of Object.entries(body.params).slice(0, 50)) {
        if (/^[\w.-]{1,40}$/.test(k)) params[k] = String(v).slice(0, 500)
      }
      next.params = params
    }
    if (body.web && typeof body.web === 'object') {
      next.web = { ...cur.web }
      if (typeof body.web.version === 'string') next.web.version = body.web.version.slice(0, 20)
      if (typeof body.web.notes === 'string') next.web.notes = body.web.notes.slice(0, 1000)
    }
    if (body.ios && typeof body.ios === 'object' && typeof body.ios.url === 'string') {
      next.ios = { url: body.ios.url.slice(0, 500) }
    }
    if (body.android && typeof body.android === 'object') {
      // 版本主体由上传发版写入；这里只允许调 notes/minVersionCode，防两处真相源打架
      next.android = {
        ...cur.android,
        ...(typeof body.android.notes === 'string' ? { notes: body.android.notes.slice(0, 1000) } : {}),
        ...(Number.isFinite(Number(body.android.minVersionCode)) ? { minVersionCode: Math.max(0, Math.floor(Number(body.android.minVersionCode))) } : {}),
      }
    }
    writeJson(CONFIG_FILE, next)
    send(res, 200, { config: next })
    return
  }

  if (p === '/relay/admin/api/upload' && req.method === 'POST') {
    const versionName = String(url.searchParams.get('versionName') || '').trim()
    const versionCode = Math.floor(Number(url.searchParams.get('versionCode') || 0))
    const notes = String(url.searchParams.get('notes') || '').slice(0, 1000)
    if (!/^[\w.\-()+ ]{1,40}$/.test(versionName)) { send(res, 400, { error: '版本号格式不正确' }); return }
    if (!(versionCode >= 1 && versionCode <= 99999)) { send(res, 400, { error: 'versionCode 需为 1..99999 的整数' }); return }

    const file = `NexusChat-v${versionName}(${versionCode})-android.apk`
    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true })
    const tmp = path.join(DOWNLOADS_DIR, `${file}.uploading`)
    const out = fs.createWriteStream(tmp)
    let size = 0
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (c) => {
          size += c.length
          if (size > MAX_UPLOAD) { reject(new Error('安装包超过 512MB 上限')); req.destroy(); return }
          out.write(c)
        })
        req.on('end', () => out.end(resolve))
        req.on('error', reject)
        out.on('error', reject)
      })
      if (size < 1024) throw new Error('文件为空或过小')
      fs.renameSync(tmp, path.join(DOWNLOADS_DIR, file))
    } catch (e) {
      out.destroy()
      try { fs.unlinkSync(tmp) } catch { /* 清理失败无害 */ }
      send(res, 400, { error: (e && e.message) || '上传失败' })
      return
    }

    const entry = {
      id: `${versionCode}-${Date.now().toString(36)}`,
      versionName, versionCode, notes,
      file, url: `/downloads/${file}`, size,
      createdAt: Date.now(),
    }
    const updates = loadUpdates()
    updates.unshift(entry)
    writeJson(UPDATES_FILE, updates.slice(0, 50))

    // 发布更高版本自动设为当前版本（参数唯一真相源：config.android 只由这里/promote 写入）
    const config = loadConfig()
    if (versionCode >= config.android.versionCode) {
      config.android = {
        versionName, versionCode, notes,
        apkUrl: entry.url,
        minVersionCode: config.android.minVersionCode,
      }
      writeJson(CONFIG_FILE, config)
    }
    send(res, 200, { entry, config })
    return
  }

  const promote = p.match(/^\/relay\/admin\/api\/updates\/([\w-]+)\/promote$/)
  if (promote && req.method === 'POST') {
    const entry = loadUpdates().find((u) => u.id === promote[1])
    if (!entry) { send(res, 404, { error: '发版记录不存在' }); return }
    const config = loadConfig()
    config.android = {
      versionName: entry.versionName,
      versionCode: entry.versionCode,
      notes: entry.notes || '',
      apkUrl: entry.url,
      minVersionCode: config.android.minVersionCode,
    }
    writeJson(CONFIG_FILE, config)
    send(res, 200, { config })
    return
  }

  const del = p.match(/^\/relay\/admin\/api\/updates\/([\w-]+)$/)
  if (del && req.method === 'DELETE') {
    const updates = loadUpdates()
    const entry = updates.find((u) => u.id === del[1])
    if (!entry) { send(res, 404, { error: '发版记录不存在' }); return }
    writeJson(UPDATES_FILE, updates.filter((u) => u.id !== del[1]))
    if (entry.file && /^[\w.\-()+ ]+\.apk$/.test(entry.file)) {
      try { fs.unlinkSync(path.join(DOWNLOADS_DIR, entry.file)) } catch { /* 已不在则忽略 */ }
    }
    // 删掉的恰是当前版本：清空下载链接，避免客户端拿到死链
    const config = loadConfig()
    if (config.android.versionCode === entry.versionCode) {
      config.android = { ...config.android, apkUrl: '' }
      writeJson(CONFIG_FILE, config)
    }
    send(res, 200, { ok: true })
    return
  }

  send(res, 404, { error: '接口不存在' })
}

async function handleHttp(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    })
    res.end()
    return
  }
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  try {
    if (url.pathname === '/relay/admin' || url.pathname === '/relay/admin/') {
      try {
        send(res, 200, fs.readFileSync(ADMIN_HTML), 'text/html; charset=utf-8')
      } catch {
        send(res, 500, '管理页文件缺失：scripts/admin.html', 'text/plain; charset=utf-8')
      }
      return
    }
    if (url.pathname.startsWith('/relay/admin/api/') || url.pathname === '/relay/config') {
      await handleApi(req, res, url)
      return
    }
    send(res, 404, { error: 'not found' })
  } catch (e) {
    const msg = (e && e.message) || '服务器错误'
    if (!res.headersSent) send(res, 500, { error: msg })
    else res.end()
  }
}

// ---------- 启动：HTTP + WS 同端口（WS 行为与原 dev-relay 完全一致） ----------
const server = http.createServer((req, res) => { void handleHttp(req, res) })
const topics = new Map()
const wss = new WebSocketServer({ server })

server.on('error', (err) => {
  console.error(`relay 监听失败（port=${PORT}）：${err.message}`)
  process.exit(1)
})

wss.on('connection', (socket) => {
  const subscriptions = new Set()
  socket.on('message', (raw) => {
    let frame
    try { frame = JSON.parse(raw.toString()) } catch { return }
    if (frame.type === 'subscribe' && typeof frame.topic === 'string') {
      subscriptions.add(frame.topic)
      if (!topics.has(frame.topic)) topics.set(frame.topic, new Set())
      topics.get(frame.topic).add(socket)
      return
    }
    if (frame.type === 'publish' && typeof frame.topic === 'string' && frame.payload) {
      const data = JSON.stringify({ topic: frame.topic, payload: frame.payload })
      for (const client of topics.get(frame.topic) ?? []) {
        if (client.readyState === 1) client.send(data)
      }
    }
  })
  socket.on('close', () => {
    for (const topic of subscriptions) topics.get(topic)?.delete(socket)
  })
})

server.listen(PORT, () => {
  console.log(`NexusChat relay listening on ws://localhost:${PORT}（管理后台 /relay/admin${ADMIN_TOKEN ? '' : ' 未启用：缺 ADMIN_TOKEN'}）`)
})
