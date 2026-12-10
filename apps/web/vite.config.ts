import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const coreDir = fileURLToPath(new URL('../../packages/core/src', import.meta.url))
const coreIndex = fileURLToPath(new URL('../../packages/core/src/index.ts', import.meta.url))

export default defineConfig({
  // 相对路径：Capacitor 本地加载（capacitor://localhost）和 H5 部署都兼容
  base: './',
  plugins: [react()],
  resolve: {
    alias: [
      { find: /^@nexuschat\/core$/, replacement: coreIndex },
      { find: /^@nexuschat\/core\/(.*)$/, replacement: `${coreDir}/$1.ts` },
    ],
  },
  server: { port: 5173 },
  build: { target: 'es2020', outDir: 'dist' },
})
