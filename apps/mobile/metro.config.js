const path = require('path')
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config')

const root = path.resolve(__dirname, '../..')

const config = {
  watchFolders: [root],
  resolver: {
    // 与 metro-config 默认 exclusionList 等价（保留 __tests__ 排除）再叠加打包产物目录：
    // watchFolders 是整个仓库根，electron-builder 增删 dist-desktop/win-unpacked* 会让
    // Metro 遍历到消失的目录而崩溃（ENOENT watch），打包产物一律不进依赖图。
    blockList: [
      /[/\\]__tests__[/\\].*$/,
      /[/\\]dist-desktop[/\\]/,
      /[/\\]dist-apk[/\\]/,
    ],
    nodeModulesPaths: [
      path.resolve(__dirname, 'node_modules'),
      path.resolve(root, 'node_modules'),
    ],
  },
}

module.exports = mergeConfig(getDefaultConfig(__dirname), config)
