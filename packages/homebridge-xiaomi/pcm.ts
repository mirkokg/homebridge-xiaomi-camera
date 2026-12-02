/** Swaps byte order of 16-bit samples (L16 big-endian <-> s16le). Odd trailing byte is dropped. */
export function swap16(src: Buffer): Buffer {
  const n = src.length & ~1
  const dst = Buffer.allocUnsafe(n)
  for (let i = 0; i < n; i += 2) {
    dst[i] = src[i + 1]
    dst[i + 1] = src[i]
  }
  return dst
}

/** Re-chunks a byte stream into fixed-size frames. */
export class Rechunker {
  private buf: Buffer = Buffer.alloc(0)
  readonly size: number

  constructor(size: number) {
    if (size <= 0) throw new Error('chunk size must be positive')
    this.size = size
  }

  push(data: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data
    const out: Buffer[] = []
    let off = 0
    while (this.buf.length - off >= this.size) {
      out.push(Buffer.from(this.buf.subarray(off, off + this.size)))
      off += this.size
    }
    this.buf = this.buf.subarray(off)
    return out
  }

  get pending() {
    return this.buf.length
  }
}

/** RTP payload (skips CSRCs, header extension and padding). */
export function rtpPayload(packet: Buffer): Buffer | undefined {
  if (packet.length < 12 || packet[0] >> 6 !== 2) return
  const cc = packet[0] & 0x0f
  let off = 12 + cc * 4
  if (packet[0] & 0x10) {
    if (packet.length < off + 4) return
    off += 4 + packet.readUInt16BE(off + 2) * 4
  }
  let end = packet.length
  if (packet[0] & 0x20) end -= packet[packet.length - 1]
  if (off > end) return
  return packet.subarray(off, end)
}

/** Bytes per frame of `ms` for 8-bit (A-law) or 16-bit PCM. */
export function pcmFrameBytes(codec: 'pcma' | 'pcmu' | 'pcml', sampleRate: number, channels: number, ms: number) {
  const bytesPerSample = codec === 'pcml' ? 2 : 1
  return Math.round((sampleRate * ms) / 1000) * bytesPerSample * channels
}
