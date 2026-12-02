/** RTSP interleaved TCP ($ + channel + len + RTP) → Annex-B H264 NALs */

const START = Buffer.from([0x00, 0x00, 0x00, 0x01])

export function createH264Extractor(onNal) {
  let buf = Buffer.alloc(0)
  let fu = null
  let nals = 0

  const stats = () => ({ nals, buffered: buf.length })

  const emit = (nal) => {
    if (!nal?.length) return
    nals += 1
    onNal?.(Buffer.concat([START, nal]))
  }

  const handlePayload = (payload) => {
    if (!payload?.length) return
    const type = payload[0] & 0x1f

    if (type >= 1 && type <= 23) {
      fu = null
      emit(payload)
      return
    }

    if (type === 24) {
      let off = 1
      while (off + 2 <= payload.length) {
        const size = payload.readUInt16BE(off)
        off += 2
        if (off + size > payload.length) break
        emit(payload.subarray(off, off + size))
        off += size
      }
      fu = null
      return
    }

    if (type === 28 && payload.length >= 2) {
      const fh = payload[1]
      const start = (fh & 0x80) !== 0
      const end = (fh & 0x40) !== 0
      const header = (payload[0] & 0xe0) | (fh & 0x1f)
      const frag = payload.subarray(2)

      if (start) fu = [Buffer.from([header]), frag]
      else if (fu) fu.push(frag)
      else return

      if (end && fu) {
        emit(Buffer.concat(fu))
        fu = null
      }
    }
  }

  const handleRtp = (pkt) => {
    if (pkt.length < 12 || pkt[0] >> 6 !== 2) return
    const cc = pkt[0] & 0x0f
    const hasExt = (pkt[0] & 0x10) !== 0
    const hasPad = (pkt[0] & 0x20) !== 0
    let off = 12 + cc * 4
    if (off > pkt.length) return

    if (hasExt) {
      if (off + 4 > pkt.length) return
      off += 4 + pkt.readUInt16BE(off + 2) * 4
      if (off > pkt.length) return
    }

    let end = pkt.length
    if (hasPad) end -= pkt[pkt.length - 1]
    if (end < off) return
    handlePayload(pkt.subarray(off, end))
  }

  return {
    stats,
    reset() {
      buf = Buffer.alloc(0)
      fu = null
      nals = 0
    },
    push(chunk) {
      if (!chunk?.length) return
      buf = Buffer.concat([buf, chunk])

      while (buf.length >= 4) {
        if (buf[0] !== 0x24) {
          const i = buf.indexOf(0x24, 1)
          if (i < 0) {
            if (buf.length > 2048) buf = buf.subarray(buf.length - 3)
            break
          }
          buf = buf.subarray(i)
          continue
        }

        const channel = buf[1]
        const size = buf.readUInt16BE(2)
        if (buf.length < 4 + size) break

        const pkt = buf.subarray(4, 4 + size)
        buf = buf.subarray(4 + size)
        if (channel === 0) handleRtp(pkt)
      }

      if (buf.length > 2 * 1024 * 1024) buf = buf.subarray(buf.length - 65536)
    },
  }
}
