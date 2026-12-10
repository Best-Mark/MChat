import { Buffer } from 'buffer'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'
import './native.css'
import { hideSplash } from './native'

// bip39 / randombytes 在浏览器中依赖 Buffer
;(globalThis as typeof globalThis & { Buffer: typeof Buffer }).Buffer = Buffer

const root = document.getElementById('root')
if (!root) throw new Error('找不到挂载节点')
createRoot(root).render(<App />)

// 原生壳启动屏：首帧渲染后淡出（浏览器中无感）
hideSplash()
