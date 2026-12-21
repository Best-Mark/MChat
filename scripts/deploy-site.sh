#!/usr/bin/env bash
# 服务器部署：以仓库为安装/更新源，构建 H5 并发布到项目主目录根部。
# 项目主目录 = 站点目录（宝塔该站点运行目录，默认 /www/wwwroot/mapp.7zan.com）：
# 仓库就放在这个目录，构建产物 index.html、assets/ 发布到同目录根部，nginx 直接服务；
# 源码/依赖/仓库元数据由 nginx 规则屏蔽（见 README 部署章节）。
# 用法（服务器上）：
#   bash scripts/deploy-site.sh
# 环境变量：
#   SITE_ROOT        发布目标，默认 = 仓库根（即宝塔站点目录）
#   PUBLISH_ONLY=1   只更新：跳过依赖安装与 H5 构建，仅发布安装包并重启 relay（源码未变时用）
#   VITE_RELAY_URLS  推荐写进 apps/web/.env.production（不入库，git pull 不受影响），
#                    也可以用环境变量传入；留空则 H5 用浏览器内 BroadcastChannel（仅同浏览器互通）
set -euo pipefail

cd "$(dirname "$0")/.."
SITE_ROOT="${SITE_ROOT:-$PWD}"
PUBLISH_ONLY="${PUBLISH_ONLY:-0}"

if [ "$PUBLISH_ONLY" = "1" ]; then
  echo "==> 只更新：源码未变，跳过依赖安装与 H5 构建"
  if [ ! -f "${SITE_ROOT}/index.html" ] || [ ! -d "${SITE_ROOT}/assets" ]; then
    echo "✗ 站点产物缺失，无法只更新；请去掉 PUBLISH_ONLY 执行完整重建"
    exit 1
  fi
else
echo "==> 安装依赖"
# 服务器只构建 H5：优先只装 core + web + 根依赖（ws 等），跳过 mobile 原生依赖——
# op-sqlite 等包体积巨大且 npmmirror 常年缺包 404，而 H5 构建根本用不到。
# 工作区安装在个别 npm 版本上有 bug，失败则回退全量安装；镜像缺包再回退官方 registry。
if npm install --no-audit --no-fund --include-workspace-root --workspace=@nexuschat/core --workspace=@nexuschat/web; then
  echo "==> 依赖就绪（web 构建所需）"
elif npm install --no-audit --no-fund; then
  echo "==> 依赖就绪（全量）"
else
  echo "==> npm install 失败（镜像可能缺包），改用官方 registry 重试"
  npm install --no-audit --no-fund --registry=https://registry.npmjs.org/
fi

echo "==> 构建 H5（core 类型检查 + vite build）"
npm run build

# npm install 会按本机 npm 版本改写 package-lock.json，部署机不该改仓库文件——
# 装完立即还原，否则下次 sync 的 ff 合并会被「本地改动」挡住（自愈）。
command git -c safe.directory="$PWD" checkout -- package-lock.json 2>/dev/null || true

echo "==> 发布到 ${SITE_ROOT}"
mkdir -p "${SITE_ROOT}"
rm -rf "${SITE_ROOT}/assets"
cp -R apps/web/dist/. "${SITE_ROOT}/"

# 发布产物权限归一（自愈）：root 部署时 umask/属主不一致会让 nginx 403——
# 站点目录 755、产物属主 www、目录 755、文件 644。
chmod 755 "${SITE_ROOT}" 2>/dev/null || true
if [ "$(id -u)" = "0" ] && id www >/dev/null 2>&1; then
  chown -R www:www "${SITE_ROOT}/index.html" "${SITE_ROOT}/assets" "${SITE_ROOT}/downloads" 2>/dev/null || true
fi
chmod 644 "${SITE_ROOT}/index.html" 2>/dev/null || true
chmod -R u=rwX,go=rX "${SITE_ROOT}/assets" "${SITE_ROOT}/downloads" 2>/dev/null || true
fi # PUBLISH_ONLY

# 发布安装包：仓库 release-assets/（Android APK + 桌面安装包）→ 站点 downloads/
#（nginx 已放行 /downloads/，落地页下载按钮指向它）
shopt -s nullglob
release_files=(release-assets/*.apk release-assets/*.exe release-assets/*.dmg release-assets/*.AppImage release-assets/*.deb)
shopt -u nullglob
if [ "${#release_files[@]}" -gt 0 ]; then
  mkdir -p "${SITE_ROOT}/downloads"
  cp "${release_files[@]}" "${SITE_ROOT}/downloads/"
  echo "==> 已发布安装包到 ${SITE_ROOT}/downloads/"
fi

# relay 由 pm2 托管时随更新顺带重启（未安装/未启动则跳过）
if command -v pm2 >/dev/null 2>&1 && pm2 describe nexuschat-relay >/dev/null 2>&1; then
  pm2 restart nexuschat-relay >/dev/null 2>&1 && echo "==> 已重启 nexuschat-relay"
fi

echo "==> 完成：${SITE_ROOT}"
