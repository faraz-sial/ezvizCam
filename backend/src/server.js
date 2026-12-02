import cors from 'cors'
import dotenv from 'dotenv'
import express from 'express'
import { createRequire } from 'node:module'
import net from 'node:net'
import { createH264Extractor } from './h264.js'
import { createWsHub } from './ws.js'

dotenv.config()

const require = createRequire(import.meta.url)
const { control, ptzFrameTail, PTZ } = require('ezviz-local')

const HOST = process.env.HOST || '0.0.0.0'
const PORT = Number(process.env.PORT || 8080)
const RAW_TCP_PORT = Number(process.env.RAW_TCP_PORT || 8090)
const CAMERA_HOST_ENV = (process.env.CAMERA_HOST || '').trim()
const CAMERA_USER = process.env.CAMERA_USER || 'admin'
const CAMERA_PASS = process.env.CAMERA_PASS || 'PYLIYC'
const CAMERA_CMD_PORT = Number(process.env.CAMERA_CMD_PORT || 8000)
const PTZ_SPEED = Math.min(7, Math.max(1, Number(process.env.PTZ_SPEED || 4)))
const PTZ_ACTIONS = new Set(['left', 'right', 'up', 'down', 'stop'])
const DIR_CMD = { up: PTZ.UP, down: PTZ.DOWN, left: PTZ.LEFT, right: PTZ.RIGHT }

const app = express()
app.use(cors())
app.use(express.json({ limit: '8kb' }))

const state = {
  bytes: 0,
  packets: 0,
  espClients: 0,
  nals: 0,
  cameraHost: CAMERA_HOST_ENV || null,
  lastPtz: null,
  lastMoveCmd: null,
}

/** @type {Set<import('node:net').Socket>} */
const espSockets = new Set()

let ws = null
const h264 = createH264Extractor((nal) => {
  state.nals += 1
  ws?.send(nal)
})

async function sendCameraPtz(action) {
  const host = state.cameraHost
  if (!host) {
    const err = new Error('Camera IP unknown — set CAMERA_HOST or wait for ESP CAM line')
    err.status = 503
    throw err
  }

  let cmd
  if (action === 'stop') {
    if (state.lastMoveCmd == null) return { skipped: true, host }
    cmd = PTZ.stopOf(state.lastMoveCmd)
    state.lastMoveCmd = null
  } else {
    cmd = DIR_CMD[action]
    state.lastMoveCmd = cmd
  }

  await control({
    host,
    port: CAMERA_CMD_PORT,
    username: CAMERA_USER,
    password: CAMERA_PASS,
    commandId: PTZ.COMMAND_ID,
    bodyTail: ptzFrameTail(cmd, { channel: 1, speed: PTZ_SPEED }),
    timeoutMs: 5000,
  })

  return { ok: true, host, cmd }
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    bytes: state.bytes,
    packets: state.packets,
    nals: state.nals,
    h264: h264.stats(),
    esp_clients: state.espClients,
    ws_clients: ws?.count() || 0,
    camera_host: state.cameraHost,
    last_ptz: state.lastPtz,
  })
})

app.post('/api/ptz', async (req, res) => {
  const action = String(req.body?.action || '').toLowerCase()
  if (!PTZ_ACTIONS.has(action)) {
    return res.status(400).json({ ok: false, detail: 'action must be left|right|up|down|stop' })
  }

  try {
    const result = await sendCameraPtz(action)
    state.lastPtz = { action, result, at: new Date().toISOString() }
    console.log(`[ptz] ${action} -> camera ${state.cameraHost} ok`)
    res.json({ ok: true, action, camera_host: state.cameraHost, ...result })
  } catch (err) {
    const detail = err.message || String(err)
    const code = err.code ? ` (${err.code})` : ''
    console.error(`[ptz] ${action} failed:${code}`, detail)
    state.lastPtz = { action, error: detail, at: new Date().toISOString() }
    res.status(err.status || 502).json({ ok: false, detail: detail + code })
  }
})

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`HTTP/WS  http://${HOST}:${PORT}  (ws /ws/stream)`)
  console.log(`PTZ API  POST /api/ptz  (SDK port ${CAMERA_CMD_PORT})`)
  if (state.cameraHost) console.log(`Camera   ${state.cameraHost}`)
})
ws = createWsHub(httpServer)

const tcp = net.createServer((socket) => {
  // Drop any previous ESP half-open sockets so only one feeder runs.
  for (const old of espSockets) {
    if (old !== socket && !old.destroyed) {
      try {
        old.destroy()
      } catch {
        // ignore
      }
    }
  }

  state.espClients += 1
  espSockets.add(socket)
  h264.reset()
  console.log(`[esp] connected (${state.espClients}) — h264 reset`)
  socket.setNoDelay(true)
  socket.setKeepAlive(true, 5000)
  socket.setTimeout(0)

  let headerBuf = Buffer.alloc(0)
  let headerDone = false

  socket.on('data', (buf) => {
    state.packets += 1
    state.bytes += buf.length

    if (!headerDone) {
      headerBuf = Buffer.concat([headerBuf, buf])
      const nl = headerBuf.indexOf(0x0a)
      if (nl < 0) {
        if (headerBuf.length > 128) {
          // no CAM line — treat all as video
          headerDone = true
          h264.push(headerBuf)
          headerBuf = Buffer.alloc(0)
        }
        return
      }

      const line = headerBuf.subarray(0, nl).toString('utf8').trim()
      if (line.startsWith('CAM ')) {
        const ip = line.slice(4).trim()
        if (ip) {
          state.cameraHost = ip
          console.log(`[esp] camera host ${ip}`)
        }
      }
      headerDone = true
      const rest = headerBuf.subarray(nl + 1)
      headerBuf = Buffer.alloc(0)
      if (rest.length) h264.push(rest)
      return
    }

    h264.push(buf)
  })

  socket.on('close', () => {
    espSockets.delete(socket)
    state.espClients = Math.max(0, state.espClients - 1)
    console.log(`[esp] disconnected (${state.espClients})`)
  })

  socket.on('error', () => {
    espSockets.delete(socket)
  })
})

tcp.listen(RAW_TCP_PORT, HOST, () => {
  console.log(`ESP TCP  ${HOST}:${RAW_TCP_PORT}`)
})

const stop = () => {
  tcp.close()
  httpServer.close(() => process.exit(0))
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
