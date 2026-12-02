import { execFileSync, spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { oggCrc32, OggOpusMuxer, oggPage, opusHead, opusPacketSamples } from '../ogg.ts'

/** Packets of an Ogg stream (assumes each packet is complete within its page, like our muxer). */
function parsePages(buf: Buffer) {
  const pages: { flags: number; granule: bigint; seq: number; crc: number; packet: Buffer; raw: Buffer }[] = []
  let off = 0
  while (off < buf.length) {
    expect(buf.toString('ascii', off, off + 4)).toBe('OggS')
    const nseg = buf[off + 26]
    const segs = [...buf.subarray(off + 27, off + 27 + nseg)]
    const len = segs.reduce((a, b) => a + b, 0)
    const start = off + 27 + nseg
    const raw = buf.subarray(off, start + len)
    pages.push({
      flags: buf[off + 5],
      granule: buf.readBigInt64LE(off + 6),
      seq: buf.readUInt32LE(off + 18),
      crc: buf.readUInt32LE(off + 22),
      packet: buf.subarray(start, start + len),
      raw,
    })
    off = start + len
  }
  return pages
}

/** All packets of an Ogg stream, split by lacing values (handles many packets per page). */
function parsePackets(buf: Buffer) {
  const packets: Buffer[] = []
  let current: Buffer[] = []
  let off = 0
  while (off < buf.length) {
    const nseg = buf[off + 26]
    let pos = off + 27 + nseg
    for (let i = 0; i < nseg; i++) {
      const len = buf[off + 27 + i]
      current.push(buf.subarray(pos, pos + len))
      pos += len
      if (len < 255) {
        packets.push(Buffer.concat(current))
        current = []
      }
    }
    off = pos
  }
  return packets
}

describe('ogg', () => {
  it('computes the Ogg CRC32 check value', () => {
    // CRC-32 poly 0x04C11DB7, init 0, no reflection, no xorout: check("123456789") = 0x89A1897F
    expect(oggCrc32(Buffer.from('123456789'))).toBe(0x89a1897f)
  })

  it('writes a page whose CRC verifies', () => {
    const page = oggPage(Buffer.alloc(600, 7), { serial: 0x1234, sequence: 5, granule: 960n })
    const copy = Buffer.from(page)
    copy.writeUInt32LE(0, 22)
    expect(page.readUInt32LE(22)).toBe(oggCrc32(copy))
    // 600 = 255 + 255 + 90 -> 3 lacing values
    expect(page[26]).toBe(3)
    expect([...page.subarray(27, 30)]).toEqual([255, 255, 90])
    expect(page.readUInt32LE(14)).toBe(0x1234)
    expect(page.readUInt32LE(18)).toBe(5)
  })

  it('adds a zero lacing value for packets that are multiples of 255', () => {
    const page = oggPage(Buffer.alloc(255), { serial: 1, sequence: 0, granule: 0n })
    expect(page[26]).toBe(2)
    expect([...page.subarray(27, 29)]).toEqual([255, 0])
  })

  it('emits OpusHead and OpusTags before the first packet', () => {
    const mux = new OggOpusMuxer(2, 42)
    // TOC config 31 (CELT 20 ms), code 0 -> 960 samples
    const pkt = Buffer.from([0xf8, 1, 2, 3])
    const pages = parsePages(Buffer.concat([mux.mux(pkt), mux.mux(pkt)]))
    expect(pages).toHaveLength(4)
    expect(pages[0].flags & 0x02).toBe(2) // BOS
    expect(pages[0].packet.toString('ascii', 0, 8)).toBe('OpusHead')
    expect(pages[0].packet[9]).toBe(2)
    expect(pages[1].packet.toString('ascii', 0, 8)).toBe('OpusTags')
    expect(pages.map((p) => p.seq)).toEqual([0, 1, 2, 3])
    expect(pages[2].granule).toBe(960n)
    expect(pages[3].granule).toBe(1920n)
    expect(opusHead(1).length).toBe(19)
  })

  it('reads Opus packet durations from the TOC byte', () => {
    expect(opusPacketSamples(Buffer.from([0xf8]))).toBe(960) // CELT 20 ms
    expect(opusPacketSamples(Buffer.from([0x08 | 0x01]))).toBe(1920) // SILK 20 ms x2 (code 1)
    expect(opusPacketSamples(Buffer.from([0x18, 0]))).toBe(2880) // SILK 60 ms
    expect(opusPacketSamples(Buffer.from([0xfb, 0x02]))).toBe(1920) // CELT 20 ms, code 3, 2 frames
  })

  const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0
  it.skipIf(!hasFfmpeg)('produces a stream ffmpeg can decode', () => {
    // Encode 1 s of tone with 40 ms frames, take the raw Opus packets and re-mux them with our muxer.
    const ref = execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:a', 'libopus', '-frame_duration', '40', '-ac', '2', '-ar', '48000', '-f', 'ogg', 'pipe:1',
    ])
    const packets = parsePackets(ref).slice(2)
    expect(packets.length).toBeGreaterThan(20)
    const mux = new OggOpusMuxer(2)
    const ours = Buffer.concat(packets.map((p) => mux.mux(p)))
    const pcm = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'ogg', '-i', 'pipe:0', '-f', 's16le', 'pipe:1'], {
      input: ours,
    })
    // ~1 s of 48 kHz stereo s16 (minus pre-skip)
    expect(pcm.length).toBeGreaterThan(48000 * 4 * 0.9)
  })
})
