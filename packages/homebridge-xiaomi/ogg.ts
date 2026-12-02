// Minimal Ogg Opus muxer: one Opus packet per page (RFC 3533, RFC 7845).

const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1
    t[i] = r >>> 0
  }
  return t
})()

/** Ogg CRC32: polynomial 0x04C11DB7, initial 0, no reflection, no final xor. */
export function oggCrc32(data: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < data.length; i++) {
    crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ data[i]) & 0xff]) >>> 0
  }
  return crc >>> 0
}

export function oggPage(
  packet: Buffer,
  opts: { serial: number; sequence: number; granule: bigint; bos?: boolean; eos?: boolean },
): Buffer {
  const segments: number[] = []
  let left = packet.length
  while (left >= 255) {
    segments.push(255)
    left -= 255
  }
  segments.push(left) // terminates the packet (0 if length is a multiple of 255)
  if (segments.length > 255) throw new Error('ogg: packet too large for one page')

  const header = Buffer.alloc(27 + segments.length)
  header.write('OggS', 0, 'ascii')
  header[4] = 0 // version
  header[5] = (opts.bos ? 0x02 : 0) | (opts.eos ? 0x04 : 0)
  header.writeBigInt64LE(opts.granule, 6)
  header.writeUInt32LE(opts.serial >>> 0, 14)
  header.writeUInt32LE(opts.sequence >>> 0, 18)
  header.writeUInt32LE(0, 22) // crc placeholder
  header[26] = segments.length
  segments.forEach((s, i) => (header[27 + i] = s))

  const page = Buffer.concat([header, packet])
  page.writeUInt32LE(oggCrc32(page), 22)
  return page
}

export function opusHead(channels: number, inputSampleRate = 48000, preSkip = 312): Buffer {
  const b = Buffer.alloc(19)
  b.write('OpusHead', 0, 'ascii')
  b[8] = 1 // version
  b[9] = channels
  b.writeUInt16LE(preSkip, 10)
  b.writeUInt32LE(inputSampleRate, 12)
  b.writeInt16LE(0, 16) // output gain
  b[18] = 0 // mapping family
  return b
}

export function opusTags(vendor = 'homebridge-xiaomi-camera'): Buffer {
  const v = Buffer.from(vendor)
  const b = Buffer.alloc(8 + 4 + v.length + 4)
  b.write('OpusTags', 0, 'ascii')
  b.writeUInt32LE(v.length, 8)
  v.copy(b, 12)
  b.writeUInt32LE(0, 12 + v.length)
  return b
}

/** Samples (at 48 kHz) in one Opus packet, from its TOC byte (RFC 6716 section 3.1). */
export function opusPacketSamples(packet: Buffer): number {
  if (!packet.length) return 0
  const toc = packet[0]
  const config = toc >> 3
  let frameSamples: number
  if (config < 12) frameSamples = [480, 960, 1920, 2880][config & 3] // SILK 10/20/40/60 ms
  else if (config < 16) frameSamples = [480, 960][config & 1] // Hybrid 10/20 ms
  else frameSamples = [120, 240, 480, 960][config & 3] // CELT 2.5/5/10/20 ms
  let frames: number
  switch (toc & 3) {
    case 0:
      frames = 1
      break
    case 1:
    case 2:
      frames = 2
      break
    default:
      frames = packet.length > 1 ? packet[1] & 0x3f : 0
  }
  return frameSamples * frames
}

export class OggOpusMuxer {
  private serial: number
  private sequence = 0
  private granule = 0n
  private headerWritten = false
  private channels: number

  constructor(channels: number, serial = Math.floor(Math.random() * 0xffffffff)) {
    this.channels = channels
    this.serial = serial
  }

  /** Returns the bytes to write for this packet (headers before the first one). */
  mux(packet: Buffer, samples = opusPacketSamples(packet)): Buffer {
    const out: Buffer[] = []
    if (!this.headerWritten) {
      this.headerWritten = true
      out.push(oggPage(opusHead(this.channels), { serial: this.serial, sequence: this.sequence++, granule: 0n, bos: true }))
      out.push(oggPage(opusTags(), { serial: this.serial, sequence: this.sequence++, granule: 0n }))
    }
    this.granule += BigInt(samples || 960)
    out.push(oggPage(packet, { serial: this.serial, sequence: this.sequence++, granule: this.granule }))
    return Buffer.concat(out)
  }
}
