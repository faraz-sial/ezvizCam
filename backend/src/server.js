import cors from 'cors'
import dotenv from 'dotenv'
import express from 'express'
import { createRequire } from 'node:module'
import net from 'node:net'
import { createH264Extractor } from './h264.js'
import { createWsHub } from './ws.js'

dotenv.config()

const require = createRequire(import.meta.url)
const { control, ptzFrameTail, PTZ, cloud } = require('ezviz-local')

const HOST = process.env.HOST || '0.0.0.0'
const PORT = Number(process.env.PORT || 8080)
const RAW_TCP_PORT = Number(process.env.RAW_TCP_PORT || 8090)
const CAMERA_HOST_ENV = (process.env.CAMERA_HOST || '').trim()
const CAMERA_USER = process.env.CAMERA_USER || 'admin'
const CAMERA_PASS = process.env.CAMERA_PASS || 'PYLIYC'
const CAMERA_CMD_PORT = Number(process.env.CAMERA_CMD_PORT || 8000)
const CAMERA_SERIAL_ENV = (process.env.CAMERA_SERIAL || '').trim()
const EZVIZ_ACCOUNT = (process.env.EZVIZ_ACCOUNT || '').trim()
const EZVIZ_ACCOUNT_PASSWORD = process.env.EZVIZ_ACCOUNT_PASSWORD || ''
const SLEEP_SWITCH = (process.env.CAMERA_SLEEP_SWITCH || 'SLEEP').trim().toUpperCase()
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
  cameraSerial: CAMERA_SERIAL_ENV || null,
  localSerial: null,
  sleeping: null,
  lastPtz: null,
  lastMoveCmd: null,
  lastSleep: null,
}

/** @type {Set<import('node:net').Socket>} */
const espSockets = new Set()

/** @type {null | { apiDomain: string, sessionId: string, feature?: string }} */
let cloudSession = null
let cloudLoginAt = 0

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

  const result = await control({
    host,
    port: CAMERA_CMD_PORT,
    username: CAMERA_USER,
    password: CAMERA_PASS,
    commandId: PTZ.COMMAND_ID,
    bodyTail: ptzFrameTail(cmd, { channel: 1, speed: PTZ_SPEED }),
    timeoutMs: 5000,
  })

  // Local SDK "serial" is NOT the EZVIZ cloud deviceSerial — never use it for sleep.
  if (result?.serial) state.localSerial = String(result.serial).trim()

  return { ok: true, host, cmd, serial: state.cameraSerial }
}

function cloudConfigured() {
  return Boolean(EZVIZ_ACCOUNT && EZVIZ_ACCOUNT_PASSWORD)
}

async function ensureCloudSession() {
  if (!cloudConfigured()) {
    const err = new Error('Set EZVIZ_ACCOUNT and EZVIZ_ACCOUNT_PASSWORD in backend .env for sleep')
    err.status = 503
    throw err
  }
  const fresh = cloudSession && Date.now() - cloudLoginAt < 50 * 60 * 1000
  if (fresh) return cloudSession
  cloudSession = await cloud.cloudLogin({
    account: EZVIZ_ACCOUNT,
    password: EZVIZ_ACCOUNT_PASSWORD,
  })
  cloudLoginAt = Date.now()
  return cloudSession
}

function collectCloudSerials(page) {
  const serials = new Set()
  const switchMap = page?.SWITCH
  if (switchMap && typeof switchMap === 'object' && !Array.isArray(switchMap)) {
    for (const key of Object.keys(switchMap)) serials.add(key)
  }
  for (const info of page?.deviceInfos || []) {
    if (info?.deviceSerial) serials.add(String(info.deviceSerial))
  }
  for (const info of page?.resourceInfos || []) {
    if (info?.deviceSerial) serials.add(String(info.deviceSerial))
  }
  return [...serials]
}

async function resolveSerial(session) {
  // Prefer explicit .env cloud serial (short id like BW0888793), never local SDK string.
  if (CAMERA_SERIAL_ENV) {
    state.cameraSerial = CAMERA_SERIAL_ENV
    return state.cameraSerial
  }
  if (state.cameraSerial && !String(state.cameraSerial).startsWith('CS-')) {
    return state.cameraSerial
  }

  const page = await cloud.getDevices({ session })
  const keys = collectCloudSerials(page)
  if (keys.length === 1) {
    state.cameraSerial = keys[0]
    console.log(`[sleep] cloud serial auto ${state.cameraSerial}`)
    return state.cameraSerial
  }
  if (keys.length > 1) {
    const err = new Error(`Multiple cameras — set CAMERA_SERIAL in .env (${keys.join(', ')})`)
    err.status = 400
    throw err
  }
  const err = new Error('No camera on this EZVIZ account — check login / CAMERA_SERIAL')
  err.status = 503
  throw err
}

async function readSleepState() {
  const session = await ensureCloudSession()
  const serial = await resolveSerial(session)
  const states = await cloud.getSwitchStates({ session, serial })
  const type = cloud.DeviceSwitchType[SLEEP_SWITCH] ?? cloud.DeviceSwitchType.SLEEP
  const sleeping = Boolean(states[type])
  state.sleeping = sleeping
  return { sleeping, serial, switch: SLEEP_SWITCH }
}

async function setSleepState(enable) {
  const session = await ensureCloudSession()
  const serial = await resolveSerial(session)
  const typeName = SLEEP_SWITCH in cloud.DeviceSwitchType ? SLEEP_SWITCH : 'SLEEP'
  const want = Boolean(enable)

  try {
    await cloud.setSwitch({ session, serial, type: typeName, enable: want })
  } catch (err) {
    // Right after sleep, camera sometimes returns meta 2004 — one retry helps wake.
    if (err?.code === 'switch_failed') {
      await new Promise((r) => setTimeout(r, 2000))
      await cloud.setSwitch({ session, serial, type: typeName, enable: want })
    } else {
      throw err
    }
  }

  state.sleeping = want
  return { sleeping: state.sleeping, serial, switch: typeName }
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
    camera_serial: state.cameraSerial,
    sleeping: state.sleeping,
    sleep_cloud: cloudConfigured(),
    last_ptz: state.lastPtz,
    last_sleep: state.lastSleep,
  })
})

app.get('/api/sleep', async (_req, res) => {
  try {
    const result = await readSleepState()
    res.json({ ok: true, ...result, cloud: true })
  } catch (err) {
    const detail = err.message || String(err)
    const code = err.code ? ` (${err.code})` : ''
    console.error(`[sleep] status failed:${code}`, detail)
    res.status(err.status || 502).json({
      ok: false,
      detail: detail + code,
      sleeping: state.sleeping,
      cloud: cloudConfigured(),
    })
  }
})

app.post('/api/sleep', async (req, res) => {
  const enable = Boolean(req.body?.sleep ?? req.body?.enable)
  try {
    const result = await setSleepState(enable)
    state.lastSleep = { sleeping: enable, at: new Date().toISOString() }
    console.log(`[sleep] ${enable ? 'on' : 'off'} -> ${result.serial} (${result.switch})`)
    res.json({ ok: true, ...result })
  } catch (err) {
    const detail = err.message || String(err)
    const code = err.code ? ` (${err.code})` : ''
    console.error(`[sleep] set failed:${code}`, detail)
    state.lastSleep = { error: detail, at: new Date().toISOString() }
    res.status(err.status || 502).json({ ok: false, detail: detail + code })
  }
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
  console.log(`Sleep    POST /api/sleep  { "sleep": true|false }  (EZVIZ cloud)`)
  if (state.cameraHost) console.log(`Camera   ${state.cameraHost}`)
  if (!cloudConfigured()) console.log(`Sleep    waiting for EZVIZ_ACCOUNT + EZVIZ_ACCOUNT_PASSWORD in .env`)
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
