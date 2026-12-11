# NexusChat（暂定）

无服务器、去中心化、基于密钥身份的即时通讯应用。仓库为 monorepo：跨平台核心包 + H5 验证原型 + React Native 双端应用。技术方案见 [docs/01-技术设计.md](docs/01-技术设计.md)，任务清单见 [docs/02-任务清单.md](docs/02-任务清单.md)。

## 红线

1. 不存在中心化用户数据库与消息中转数据库；只转发密文分组。
2. 助记词推导的密钥对是唯一身份；无手机号、邮箱注册。
3. A 设备绝对无法解密、导入 B 设备的聊天记录。
4. 导出文件不含助记词、私钥、会话密钥，仅含聊天内容密文，并做身份封印与签名。
5. 退出登录或卸载重装销毁本机消息与媒体缓存，仅保留身份和联系人。

## 目录

```
packages/core/   跨平台核心：身份、加密、消息、备份、存储/传输适配器
apps/web/        H5 验证原型（Vite + React）
apps/mobile/     React Native 0.76 双端应用（iOS / Android）
scripts/         开发用无状态 relay
docs/            技术方案与任务清单
```

## 快速开始

```bash
npm install
npm test                 # 核心链路测试（含身份隔离、签名、relay 传输）
npm run build            # 核心类型检查 + H5 构建
npm run dev              # H5 原型 http://localhost:5173
```

### 走真实网络（可选）

```bash
npm run dev:relay        # 启动开发用无状态 relay ws://localhost:8787
cp apps/web/.env.example apps/web/.env
npm run dev              # 此时 H5 通过 WebSocket relay 通信
```

开发 relay 只按主题转发密文，不持久化、不认识账号，不能当生产服务部署。生产替换为自托管 Nostr/Waku relay。

### APP 端

```bash
# 先启动 Metro
npm run start -w @nexuschat/mobile

# 另一个终端（需本机配置 Xcode / Android SDK）
npm run ios -w @nexuschat/mobile
npm run android -w @nexuschat/mobile
```

Android 模拟器若无法连接 `ws://localhost:8787`，把 `apps/mobile/src/config.ts` 中的地址改为 `ws://10.0.2.2:8787`；真机改为电脑的局域网地址。

### 桌面端（Windows / macOS / Linux）

桌面端是 Electron 壳复用 web 端同一构建产物（core 为唯一真相源）；与 APP 端、Web 端走同一套 relay/P2P 协议，
同一助记词身份可在任意端登录，多端互通互发。打包见 `docs/03-打包与分发.md`。

```bash
npm run desktop:dev      # 开发模式（需另开终端先 npm run dev）
npm run desktop          # 构建当前系统安装包 → dist-desktop/ + release-assets/
npx electron apps/desktop --dev   # 直连 vite 开发服务器调试
```

macOS 安装包只能在 macOS 上构建；未签名产物首次打开需右键 → 打开。

## 服务器部署（宝塔面板 · 仓库安装 / 更新）

服务器要求：Node ≥ 20、git；跑 relay 另需 pm2。部署与更新一律走本仓库，不手工传文件。

**目录模型（单目录）**：项目主目录 = 站点目录 = `/www/wwwroot/mapp.7zan.com`（宝塔该站点的运行目录，nginx 对外服务的就是它）。仓库直接克隆在这个目录，构建产物 `index.html`、`assets/` 发布到同目录根部；源码、依赖、仓库元数据通过 nginx 规则屏蔽（见下方配置），不会外泄。发布产物已列入 `.gitignore`，`git pull` 不冲突。

**一次性安装**（宝塔建站后，站点目录已存在、含默认 index.html 也不影响）：

```bash
# 宝塔终端/计划任务以 root 运行，而站点目录属主是 www，git 会报 dubious ownership，先加白名单
git config --global --add safe.directory /www/wwwroot/mapp.7zan.com
cd /www/wwwroot/mapp.7zan.com
git init
git remote add origin https://github.com/Best-Mark/MChat.git
git fetch origin main
git checkout -B main origin/main
echo 'VITE_RELAY_URLS=wss://mapp.7zan.com/relay' > apps/web/.env.production
bash scripts/deploy-site.sh
```

`scripts/deploy-site.sh` 会安装依赖、构建 H5（core 类型检查 + vite build），并把 `apps/web/dist` 的 `index.html`、`assets/` 发布到项目主目录根部。`.env.production` 不入库，`git pull` 不会动它。

**以后更新（自动同步）**：代码推送 GitHub 后，在服务器执行一条命令即可拉取 + 构建 + 发布：

```bash
bash /www/wwwroot/mapp.7zan.com/scripts/sync-site.sh
```

`scripts/sync-site.sh` 会先 `git fetch` 对比远端：有更新才 `git pull` 并构建发布；无更新且站点已发布过则直接跳过（不浪费构建）。首次部署或想强制重建，直接跑 `scripts/deploy-site.sh`。

**全自动更新**：宝塔「计划任务」新建任务，执行周期选每 5 分钟，命令填：

```bash
bash /www/wwwroot/mapp.7zan.com/scripts/sync-site.sh
```

推送 GitHub 后 5 分钟内服务器自动同步上线，无需登录服务器。

**relay（跨设备消息必须）**：无状态、只按主题转发密文，不持久化、不认识账号。一次性（`ADMIN_TOKEN` 换成自己的强口令，管理后台登录用）：

```bash
cd /www/wwwroot/mapp.7zan.com
ADMIN_TOKEN='换成你的强口令' pm2 start scripts/dev-relay.mjs --name nexuschat-relay && pm2 save
```

管理后台地址：`https://mapp.7zan.com/relay/admin`（登录令牌即 `ADMIN_TOKEN`）。可维护公告、自定义参数、各端版本信息，上传 APK 发布新版本（带上传进度条）；客户端「检查更新」与落地页下载按钮读取该配置。数据存站点 `.data/` 目录（nginx 已屏蔽点目录），安装包存 `downloads/`。未设置 `ADMIN_TOKEN` 时管理接口整体关闭，公开配置与 relay 不受影响。

`deploy-site.sh`（含 `sync-site.sh` 自动同步触发的部署）检测到 pm2 托管的 `nexuschat-relay` 会随更新自动重启。nginx 站点配置（宝塔「网站 → 配置文件」）加 WebSocket 反代与源码屏蔽：

```nginx
# 敏感目录/文件一律 404（源码、依赖、仓库元数据不外泄）
location ^~ /. { return 404; }
location ^~ /apps/ { return 404; }
location ^~ /packages/ { return 404; }
location ^~ /scripts/ { return 404; }
location ^~ /src/ { return 404; }
location ^~ /docs/ { return 404; }
location ^~ /dist/ { return 404; }
location ^~ /node_modules/ { return 404; }
location = /package.json { return 404; }
location = /package-lock.json { return 404; }
location = /README.md { return 404; }

# 构建产物、下载目录、证书校验正常放行
location ^~ /.well-known/ { }
location ^~ /assets/ { }
location ^~ /downloads/ { }
location = /index.html { }
location = / { index index.html; }

# relay WebSocket 反代
location ^~ /relay {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 3600s;
}
```

说明：前缀越长优先级越高，`/.well-known/` 会压过 `/.`，证书校验不受影响；`^~` 前缀会跳过宝塔模板里的 `js/css` 等正则放行规则，源码目录即使带 `.js` 后缀也拿不到。新增根级静态文件（如 favicon.ico）无需改配置即可访问。

**HTTPS 必须**：摄像头扫码只在安全上下文可用，站点需签发证书并强制 HTTPS。仓库若为私有，在服务器生成 SSH 密钥并添加到 GitHub Deploy keys 后再 `git clone`。

## M1 已实现

- 核心层平台适配：`setCryptoProvider` / `setSecureStore` / `setVaultDriver`，Web 用 Web Crypto/IndexedDB/localStorage，移动端用 quick-crypto/Keychain/SQLCipher。
- 消息信封增加 Ed25519 签名，接收方用联系人公钥验签。
- `RelayTransport`：可配置 relay 的 WebSocket 传输，支持密文消息、设备发现、分块传输与 ACK。
- RN 双端骨架：身份创建/导入、会话、联系人、备份、传输、退出即焚。

## 限制

- 原生构建必须在 macOS（iOS）与配置 Android SDK 的机器上完成，当前环境只做代码与静态检查。
- 多媒体加密上传、WebRTC 通话、蓝牙/LAN 传输属于 M3/M4，尚未实现。
- H5 原型默认使用 BroadcastChannel；设置 `VITE_RELAY_URLS` 后才走真实 relay。
