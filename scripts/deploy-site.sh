#!/usr/bin/env bash
# 服务器部署：以仓库为安装/更新源，构建 H5 并发布到站点目录（宝塔面板）。
# 用法（服务器上）：
#   bash scripts/deploy-site.sh
# 环境变量：
#   SITE_ROOT        站点根目录，默认 /www/wwwroot/mapp.7zan.com
#   VITE_RELAY_URLS  推荐写进 apps/web/.env.production（不入库，git pull 不受影响），
#                    也可以用环境变量传入；留空则 H5 用浏览器内 BroadcastChannel（仅同浏览器互通）
set -euo pipefail

cd "$(dirname "$0")/.."
SITE_ROOT="${SITE_ROOT:-/www/wwwroot/mapp.7zan.com}"

echo "==> 安装依赖"
npm install --no-audit --no-fund

echo "==> 构建 H5（core 类型检查 + vite build）"
npm run build

echo "==> 发布到 ${SITE_ROOT}"
mkdir -p "${SITE_ROOT}"
rm -rf "${SITE_ROOT}/assets"
cp -R apps/web/dist/. "${SITE_ROOT}/"

# relay 由 pm2 托管时随更新顺带重启（未安装/未启动则跳过）
if command -v pm2 >/dev/null 2>&1 && pm2 describe nexuschat-relay >/dev/null 2>&1; then
  pm2 restart nexuschat-relay >/dev/null 2>&1 && echo "==> 已重启 nexuschat-relay"
fi

echo "==> 完成：${SITE_ROOT}"
