#!/usr/bin/env bash
# 安装本地部署包（源码包）：GitHub 不可达时的备用更新通道。
# 用法（服务器上）：bash scripts/install-bundle.sh /path/to/nexuschat-deploy-xxx.tgz
# 流程：校验包内路径安全 → 展开到临时目录 → 覆盖源码 → 复用 deploy-site.sh
#（安装依赖 + 构建 H5 + 发布到站点 + 重启 relay）。构建配置以服务器本地
# apps/web/.env.production 为准，与 git 同步路径完全一致。
# 包由开发机 scripts/pack-source.sh 生成，只含 git 跟踪文件；
# 服务器本地的 node_modules/.env/.data/downloads 等未打包内容不受影响。
set -euo pipefail

BUNDLE="${1:?用法: bash scripts/install-bundle.sh <bundle.tgz>}"
[ -f "$BUNDLE" ] || { echo "✗ 部署包不存在：$BUNDLE"; exit 1; }
# 先解析成 绝对目录 + 纯文件名：tar 调用一律用纯文件名（盘符路径 C:/... 会被
# MSYS tar 当远程主机语法解析——Windows 开发机冒烟踩过），跨平台一致。
BUNDLE_DIR=$(cd "$(dirname "$BUNDLE")" && pwd)
BUNDLE_NAME=$(basename "$BUNDLE")

cd "$(dirname "$0")/.."
REPO_ROOT="$PWD"

# zip-slip 防护：成员路径不得为绝对路径或含 ..
# 注意 tar 读取失败必须整体拒绝——否则空列表会让校验形同虚设。
cd "$BUNDLE_DIR"
LISTING=$(tar tzf "$BUNDLE_NAME") || { echo "✗ 部署包无法读取（tar 解析失败）"; exit 1; }
if printf '%s\n' "$LISTING" | grep -E '(^/|(^|/)\.\.(/|$))'; then
  echo "✗ 部署包含有不安全路径，已中止"
  exit 1
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "==> 展开部署包"
tar xzf "$BUNDLE_NAME" -C "$TMP" || { echo "✗ 部署包展开失败"; exit 1; }
[ -f "$TMP/scripts/deploy-site.sh" ] || { echo "✗ 部署包内容不完整（缺 scripts/deploy-site.sh）"; exit 1; }

echo "==> 覆盖源码（node_modules/.env/.data 等未打包内容不受影响）"
# 不用 cp -a：--preserve=all 会把 mktemp 目录的 700 权限与打包端属主带到站点目录，
# 曾导致 nginx 无法进入站点根（403：仅静态路径挂、/relay 反代正常）。
cp -R "$TMP/." "$REPO_ROOT/"
chmod 755 "$REPO_ROOT" 2>/dev/null || true

echo "==> 构建并发布"
cd "$REPO_ROOT"
bash scripts/deploy-site.sh

rm -f "$BUNDLE_DIR/$BUNDLE_NAME"
echo "==> 部署包已安装并清理"
