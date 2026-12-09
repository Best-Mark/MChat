#!/usr/bin/env bash
# 自动同步仓库更新并部署：有更新才拉取并构建发布；无更新且站点已发布过则立即跳过。
# 用法（服务器上）：bash scripts/sync-site.sh
# 宝塔「计划任务」每 5 分钟执行本脚本，即可实现推送 GitHub 后自动更新。
# 环境变量同 deploy-site.sh：SITE_ROOT（发布目标，默认 = 仓库根即项目主目录）
set -euo pipefail

cd "$(dirname "$0")/.."
SITE_ROOT="${SITE_ROOT:-$PWD}"

# 宝塔计划任务/终端以 root 运行而仓库目录属主是 www 时，git 会报 dubious ownership。
# 包一层 git 逐次注入 safe.directory（仅本进程生效，不改全局配置，重复执行无副作用）。
git() { command git -c safe.directory="$PWD" "$@"; }

git fetch -q origin
if [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] \
  && [ -f "${SITE_ROOT}/index.html" ] && [ -d "${SITE_ROOT}/assets" ]; then
  echo "==> 仓库无更新且站点已发布，跳过（首次部署或强制重建请直接跑 scripts/deploy-site.sh）"
  exit 0
fi

echo "==> 同步仓库并部署"
git pull -q --ff-only origin main
bash scripts/deploy-site.sh
