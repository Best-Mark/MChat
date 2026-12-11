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
# HTTP/1.1 + 大 postBuffer：GitHub 大 pack 传输在 HTTP/2 下更容易被中途重置。
git() {
  command git \
    -c safe.directory="$PWD" \
    -c http.version=HTTP/1.1 \
    -c http.postBuffer=524288000 \
    "$@"
}

# fetch 带重试：仓库含安装包等大文件时，GitHub 长连接偶发「RPC failed / early EOF」，
# 重试即可续上（每次都是完整 pack，失败不留脏状态，重跑安全）。
fetch_ok=0
for i in 1 2 3 4 5; do
  if git fetch -q origin main; then
    fetch_ok=1
    break
  fi
  echo "==> git fetch 失败（第 ${i} 次），${i}0 秒后重试…"
  sleep $((i * 10))
done
if [ "$fetch_ok" -ne 1 ]; then
  echo "✗ git fetch 连续 5 次失败。多为 GitHub 链路抖动，稍后重跑本脚本即可；"
  echo "  若持续失败，可在宝塔终端手动 git fetch / git pull 观察具体报错。"
  exit 1
fi

if [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] \
  && [ -f "${SITE_ROOT}/index.html" ] && [ -d "${SITE_ROOT}/assets" ]; then
  echo "==> 仓库无更新且站点已发布，跳过（首次部署或强制重建请直接跑 scripts/deploy-site.sh）"
  exit 0
fi

echo "==> 同步仓库并部署"
# fetch 已完成，直接对齐 origin/main，不再走网络（pull 会二次 fetch，没必要）。
# 不用 ff 合并：工作区可能被「上传部署包」（install-bundle.sh）改写过，
# ff 合并会被本地改动挡住；部署机仓库只是发布源，reset --hard 即自愈
#（未跟踪的 .env/node_modules/.data 不受影响）。
git reset -q --hard origin/main
bash scripts/deploy-site.sh
