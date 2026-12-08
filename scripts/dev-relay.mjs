import { WebSocketServer } from 'ws'

/**
 * 开发用无状态 relay：只按主题转发 JSON 帧，不持久化、不认识账号、不保存消息。
 * 生产请用去中心化 relay 网络（Nostr/Waku），不要把这个脚本当服务部署。
 */
const port = Number(process.env.RELAY_PORT || 8787)
const topics = new Map()
const wss = new WebSocketServer({ port })

wss.on('connection', (socket) => {
  const subscriptions = new Set()
  socket.on('message', (raw) => {
    let frame
    try { frame = JSON.parse(raw.toString()) } catch { return }
    if (frame.type === 'subscribe' && typeof frame.topic === 'string') {
      subscriptions.add(frame.topic)
      if (!topics.has(frame.topic)) topics.set(frame.topic, new Set())
      topics.get(frame.topic).add(socket)
      return
    }
    if (frame.type === 'publish' && typeof frame.topic === 'string' && frame.payload) {
      const data = JSON.stringify({ topic: frame.topic, payload: frame.payload })
      for (const client of topics.get(frame.topic) ?? []) {
        if (client.readyState === 1) client.send(data)
      }
    }
  })
  socket.on('close', () => {
    for (const topic of subscriptions) topics.get(topic)?.delete(socket)
  })
})

console.log(`NexusChat dev relay listening on ws://localhost:${port}`)
