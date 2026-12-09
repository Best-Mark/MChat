#!/usr/bin/env bash
# 自动同步仓库更新并部署：有更新才拉取并构建发布；无更新且站点已发布过则立即跳过。
# 用法（服务器上）：bash scripts/sync-site.sh
# 宝塔「计划任务」每 5 分钟执行本脚本，即可实现推送 GitHub 后自动更新。
# 环境变量同 deploy-site.sh：SITE_ROOT（站点根目录，默认 /www/wwwroot/mapp.7zan.com）
set -euo pipefail

cd "$(dirname "$0")/.."
SITE_ROOT="${SITE_ROOT:-/www/wwwroot/mapp.7zan.com}"

if ! git rev-parse @{u} >/dev/null 2>&1; then
  echo "==> 未配置远端跟踪分支，按当前检出直接部署"
  bash scripts/deploy-site.sh
  exit 0
fi

git fetch -q
if [ "$(git rev-parse HEAD)" = "$(git rev-parse @{u})" ] && [ -f "${SITE_ROOT}/index.html" ]; then
  echo "==> 仓库无更新且站点已发布，跳过（首次部署或强制重建请直接跑 scripts/deploy-site.sh）"
  exit 0
fi

echo "==> 同步仓库并部署"
git pull -q --ff-only
bash scripts/deploy-site.sh
