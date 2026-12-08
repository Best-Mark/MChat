import { Buffer } from 'buffer'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'

// bip39 / randombytes 在浏览器中依赖 Buffer
;(globalThis as typeof globalThis & { Buffer: typeof Buffer }).Buffer = Buffer

const root = document.getElementById('root')
if (!root) throw new Error('找不到挂载节点')
createRoot(root).render(<App />)
