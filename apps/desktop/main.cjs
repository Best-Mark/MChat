/**
 * NexusChat 桌面端主进程（Windows / macOS / Linux）。
 *
 * 形态：Electron 壳 + web 端同一构建产物（apps/web/dist），core 为唯一真相源，不复制业务逻辑。
 * 为什么用回环 HTTP 而不是 file://：localhost 属于安全上下文，
 * WebCrypto / 录音 / WebSocket 在 Electron 里行为与浏览器完全一致（本项目被 WebCrypto 坑过，不留侥幸）。
 */
const { app, BrowserWindow, dialog, shell, systemPreferences } = require('electron')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const APP_ID = 'com.bestmark.nexuschat'
const isDev = process.argv.includes('--dev') // npm run desktop:dev → 直连 vite 开发服务器
const DEV_URL = 'http://localhost:5173'

const DIST = app.isPackaged
  ? path.join(process.resourcesPath, 'web-dist')
  : path.join(__dirname, '..', 'web', 'dist')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

let mainWindow = null
let localServer = null

/** 回环静态服务：端口随机，只绑定 127.0.0.1，不对外网开放 */
function startLocalServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const urlPath = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname)
        let file = path.normalize(path.join(DIST, urlPath))
        // 路径穿越防护 + SPA 回落：未知路径一律回 index.html
        if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
          file = path.join(DIST, 'index.html')
        }
        if (!fs.existsSync(file)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('NexusChat 资源缺失：请重新安装应用')
          return
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
        })
        const stream = fs.createReadStream(file)
        stream.on('error', () => res.destroy())
        stream.pipe(res)
      } catch {
        res.destroy()
      }
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function entryUrl() {
  if (isDev) return `${DEV_URL}/?app=1`
  const port = localServer?.address()?.port
  // ?app=1：直达应用本体（跳过落地页），与 Web 版同一入口文件
  return `http://127.0.0.1:${port}/index.html?app=1`
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 540,
    height: 920,
    minWidth: 420,
    minHeight: 680,
    backgroundColor: '#14110d',
    title: 'NexusChat',
    autoHideMenuBar: true,
    show: false, // ready-to-show 再显示：避免启动白闪
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.loadURL(entryUrl())

  // 外部链接一律走系统浏览器，应用内不开杂页
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (e, url) => {
    const base = isDev ? DEV_URL : `http://127.0.0.1:${localServer?.address()?.port}`
    if (!url.startsWith(base)) {
      e.preventDefault()
      if (/^https?:/i.test(url)) void shell.openExternal(url)
    }
  })

  // 失败必有提示：加载失败 / 渲染进程崩溃 / 窗口无响应，都给出可操作的出路
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return // -3 = 主动中断（跳转）
    void dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'NexusChat',
      message: '界面加载失败',
      detail: `${desc}（错误码 ${code}）。本地资源缺失时请重新安装应用。`,
      buttons: ['重试', '退出'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) mainWindow?.webContents.reload()
      else app.quit()
    })
  })
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return
    void dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'NexusChat',
      message: '界面进程异常退出',
      detail: `原因：${details.reason}。聊天数据保存在本机，重新打开即可继续使用。`,
      buttons: ['重新打开', '退出'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) mainWindow?.webContents.reload()
      else app.quit()
    })
  })
  mainWindow.on('unresponsive', () => {
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'NexusChat',
      message: '窗口暂无响应',
      detail: '可以再等一会儿，或选择重新加载界面。',
      buttons: ['继续等待', '重新加载'],
      defaultId: 0,
    }).then(({ response }) => {
      if (response === 1) mainWindow?.webContents.reload()
    })
  })

  mainWindow.on('closed', () => { mainWindow = null })
}

// 下载（如「检查更新」里的安装包）不弹保存框，直接落到系统下载目录，重名自动编号
app.on('session-created', (ses) => {
  ses.on('will-download', (_e, item) => {
    const dir = app.getPath('downloads')
    const orig = item.getFilename() || 'download.bin'
    const ext = path.extname(orig)
    const stem = path.basename(orig, ext)
    let target = path.join(dir, orig)
    for (let i = 1; fs.existsSync(target); i += 1) target = path.join(dir, `${stem}(${i})${ext}`)
    item.setSavePath(target)
  })
  // 仅放行媒体设备（语音消息要麦克风），其余权限一律拒绝
  ses.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === 'media' || permission === 'fullscreen')
  })
})

// 单实例：二次启动聚焦已有窗口，不重复开进程
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    app.setAppUserModelId(APP_ID) // Windows 任务栏/通知归属
    if (!isDev) {
      if (!fs.existsSync(path.join(DIST, 'index.html'))) {
        void dialog.showErrorBox('NexusChat', '未找到界面资源（web-dist 缺失）。请重新安装应用后再试。')
        app.quit()
        return
      }
      localServer = await startLocalServer()
    }
    createWindow()
    if (process.platform === 'darwin') {
      // macOS 麦克风授权（语音消息）；拒绝也不阻断主流程，录音时网页层会再提示
      try { await systemPreferences.askForMediaAccess('microphone') } catch { /* 忽略 */ }
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('will-quit', () => {
    try { localServer?.close() } catch { /* 忽略 */ }
  })
}
