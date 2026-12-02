import { useEffect, useRef, useState } from 'react'
import JMuxer from 'jmuxer'
import './App.css'

const API_BASE = import.meta.env.VITE_API_BASE || 'http://127.0.0.1:8080'
const WS_URL = (import.meta.env.VITE_WS_URL || API_BASE.replace(/^http/, 'ws')) + '/ws/stream'
const SILENT_REFRESH_MS = 10 * 60 * 1000
const STALL_RESYNC_MS = 6000

async function sendPtz(action) {
  const res = await fetch(`${API_BASE}/api/ptz`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw new Error(data.detail || `PTZ failed (${res.status})`)
  }
}

function holdLastFrame(video, canvas) {
  if (!video || !canvas || video.readyState < 2) return false
  const w = video.videoWidth
  const h = video.videoHeight
  if (!w || !h) return false
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return false
  try {
    ctx.drawImage(video, 0, 0, w, h)
    canvas.classList.add('show')
    return true
  } catch {
    return false
  }
}

export default function App() {
  const videoRef = useRef(null)
  const freezeRef = useRef(null)
  const [status, setStatus] = useState('connecting')
  const [health, setHealth] = useState(null)
  const [error, setError] = useState('')
  const [nals, setNals] = useState(0)
  const [ptzMsg, setPtzMsg] = useState('')

  useEffect(() => {
    let alive = true
    const tick = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/health`)
        const data = await res.json()
        if (alive) setHealth(data)
      } catch {
        if (alive) setHealth(null)
      }
    }
    tick()
    const id = setInterval(tick, 4000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [])

  useEffect(() => {
    const video = videoRef.current
    const freeze = freezeRef.current
    if (!video) return undefined

    setStatus('connecting')
    setError('')
    setNals(0)

    let jmuxer = null
    let ws = null
    let reconnectTimer = null
    let refreshTimer = null
    let stallTimer = null
    let connId = 0
    let count = 0
    let lastNalAt = 0
    let stopped = false
    let silent = false
    let waitingFresh = false

    const makeJmuxer = () =>
      new JMuxer({
        node: video,
        mode: 'video',
        flushingTime: 300,
        maxDelay: 3000,
        fps: 15,
        debug: false,
      })

    const hideFreeze = () => {
      freeze?.classList.remove('show')
    }

    const clearReconnect = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
    }

    // Avoid "closed before established" by not close()-ing a CONNECTING socket.
    const abandonSocket = (sock) => {
      if (!sock) return
      sock.onmessage = null
      sock.onerror = null
      sock.onclose = null
      if (sock.readyState === WebSocket.CONNECTING) {
        sock.onopen = () => {
          try {
            sock.close()
          } catch {
            // ignore
          }
        }
        return
      }
      sock.onopen = null
      if (sock.readyState === WebSocket.OPEN) {
        try {
          sock.close()
        } catch {
          // ignore
        }
      }
    }

    const destroyJmuxer = () => {
      if (!jmuxer) return
      try {
        jmuxer.destroy()
      } catch {
        // ignore
      }
      jmuxer = null
    }

    const connect = () => {
      if (stopped) return
      clearReconnect()
      const id = ++connId
      abandonSocket(ws)
      ws = null

      const sock = new WebSocket(WS_URL)
      ws = sock
      sock.binaryType = 'arraybuffer'

      sock.onopen = () => {
        if (stopped || id !== connId) {
          try {
            sock.close()
          } catch {
            // ignore
          }
          return
        }
        if (!silent) setStatus('waiting')
      }

      sock.onmessage = (ev) => {
        if (stopped || id !== connId || typeof ev.data === 'string' || !jmuxer) return
        try {
          jmuxer.feed({ video: new Uint8Array(ev.data) })
          count += 1
          lastNalAt = Date.now()
          if (count === 1 || count % 100 === 0) setNals(count)
          if (waitingFresh || count === 1) {
            waitingFresh = false
            silent = false
            setStatus('playing')
            video.play().catch(() => {})
            setTimeout(hideFreeze, 250)
          }
        } catch (e) {
          if (!silent) setError(e.message || 'decode error')
        }
      }

      sock.onerror = () => {
        if (stopped || id !== connId || silent) return
        setStatus('error')
        setError('WebSocket error')
      }

      sock.onclose = () => {
        if (stopped || id !== connId) return
        if (!silent) setStatus('reconnecting')
        reconnectTimer = setTimeout(connect, 1200)
      }
    }

    const silentResync = () => {
      if (stopped) return
      silent = true
      waitingFresh = true
      holdLastFrame(video, freeze)
      clearReconnect()
      ++connId
      abandonSocket(ws)
      ws = null
      destroyJmuxer()
      count = 0
      lastNalAt = Date.now()
      jmuxer = makeJmuxer()
      connect()
    }

    const checkStall = () => {
      if (stopped || silent || waitingFresh) return
      if (!lastNalAt) return
      if (Date.now() - lastNalAt < STALL_RESYNC_MS) return
      // Decoder / WS stuck while page still says playing — soft recover.
      silentResync()
    }

    jmuxer = makeJmuxer()
    connect()
    refreshTimer = setInterval(silentResync, SILENT_REFRESH_MS)
    stallTimer = setInterval(checkStall, 2000)

    return () => {
      stopped = true
      clearInterval(refreshTimer)
      clearInterval(stallTimer)
      clearReconnect()
      ++connId
      abandonSocket(ws)
      ws = null
      destroyJmuxer()
      hideFreeze()
    }
  }, [])

  const hold = (action) => ({
    onPointerDown: async (e) => {
      e.preventDefault()
      e.currentTarget.setPointerCapture?.(e.pointerId)
      try {
        await sendPtz(action)
        setPtzMsg(action)
        setError('')
      } catch (err) {
        setError(err.message || 'PTZ failed')
      }
    },
    onPointerUp: async () => {
      try {
        await sendPtz('stop')
        setPtzMsg('stop')
      } catch {
        // ignore
      }
    },
    onPointerCancel: async () => {
      try {
        await sendPtz('stop')
      } catch {
        // ignore
      }
    },
    onPointerLeave: async (e) => {
      if (e.buttons) {
        try {
          await sendPtz('stop')
          setPtzMsg('stop')
        } catch {
          // ignore
        }
      }
    },
  })

  return (
    <main className="page">
      <header className="top">
        <h1>Camera Monitor</h1>
        <span className={`pill ${status}`}>{status}</span>
      </header>

      <section className="stage">
        <video ref={videoRef} controls muted autoPlay playsInline />
        <canvas ref={freezeRef} className="stage-freeze" aria-hidden="true" />
      </section>

      <section className="ptz">
        <p className="ptz-label">PTZ control</p>
        <div className="ptz-pad">
          <span />
          <button type="button" {...hold('up')}>
            ↑
          </button>
          <span />
          <button type="button" {...hold('left')}>
            ←
          </button>
          <button type="button" {...hold('stop')}>
            ■
          </button>
          <button type="button" {...hold('right')}>
            →
          </button>
          <span />
          <button type="button" {...hold('down')}>
            ↓
          </button>
          <span />
        </div>
        {ptzMsg && <p className="ptz-status">last: {ptzMsg}</p>}
      </section>

      <section className="info">
        <p>
          <code>{WS_URL}</code>
        </p>
        <p>NALs: {nals}</p>
        {health && (
          <p>
            Cam: {health.camera_host || '—'} · ESP bytes: {health.bytes ?? 0} · H264: {health.nals ?? 0} ·
            WS: {health.ws_clients ?? 0} · ESP: {health.esp_clients ?? 0}
          </p>
        )}
        {error && <p className="err">{error}</p>}
      </section>
    </main>
  )
}
