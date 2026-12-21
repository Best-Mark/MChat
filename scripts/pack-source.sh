#!/usr/bin/env bash
# 打包本地部署包（源码包）：GitHub 不可达时的备用更新通道。
# 用法（开发机）：bash scripts/pack-source.sh
# 产物：仓库根 nexuschat-deploy-<时间戳>.tgz；服务器可用宝塔文件管理传上去后，
# 在终端跑 scripts/install-bundle.sh 安装（管理后台已统一走「同步更新」）。
# 只打包 git 跟踪文件（不含 node_modules/.env/.data/安装包），构建在服务器上完成，
# 保证与 git 同步路径同一套构建配置（apps/web/.env.production 以服务器为准）。
set -euo pipefail

cd "$(dirname "$0")/.."
OUT="nexuschat-deploy-$(date +%Y%m%d%H%M%S).tgz"

echo "==> 打包源码（仅 git 跟踪文件，排除 release-assets 安装包）"
# -z/--null 空格与中文文件名安全（git ls-files 默认会给非 ASCII 名加引号）；
# 成员路径都是仓库相对路径（install-bundle.sh 按此校验与展开）。
git ls-files -z | grep -zv '^release-assets/' | tar czf "$OUT" --null -T -

echo "==> 完成：$PWD/$OUT（$(du -h "$OUT" | cut -f1)）"
