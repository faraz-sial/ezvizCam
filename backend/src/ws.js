import { WebSocketServer } from 'ws'

function nalType(b) {
  if (!b || b.length < 5) return -1
  if (b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 1) return b[4] & 0x1f
  if (b[0] === 0 && b[1] === 0 && b[2] === 1) return b[3] & 0x1f
  return b[0] & 0x1f
}

/** Only skip when the browser socket is badly backed up. */
const HARD_BACKLOG = 1.5 * 1024 * 1024

export function createWsHub(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/stream' })
  const clients = new Set()
  let sps = null
  let pps = null

  wss.on('connection', (ws) => {
    ws._skipToIdr = false
    clients.add(ws)
    if (sps) ws.send(sps, { binary: true })
    if (pps) ws.send(pps, { binary: true })
    ws.on('close', () => clients.delete(ws))
    ws.on('error', () => clients.delete(ws))
  })

  return {
    count: () => clients.size,
    send(nal) {
      const t = nalType(nal)
      if (t === 7) sps = Buffer.from(nal)
      if (t === 8) pps = Buffer.from(nal)

      for (const ws of clients) {
        if (ws.readyState !== 1) continue

        if (ws.bufferedAmount > HARD_BACKLOG) ws._skipToIdr = true

        if (ws._skipToIdr) {
          if (t === 7 || t === 8) {
            try {
              ws.send(nal, { binary: true })
            } catch {
              // ignore
            }
            continue
          }
          if (t !== 5) continue
          ws._skipToIdr = false
          try {
            if (sps) ws.send(sps, { binary: true })
            if (pps) ws.send(pps, { binary: true })
          } catch {
            // ignore
          }
        }

        try {
          ws.send(nal, { binary: true })
        } catch {
          // ignore
        }
      }
    },
  }
}
