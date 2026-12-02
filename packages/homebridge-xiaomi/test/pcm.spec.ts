import { describe, expect, it } from 'vitest'
import { pcmFrameBytes, Rechunker, rtpPayload, swap16 } from '../pcm.ts'
import { hasIdrSlice, nalTypes } from '../nal.ts'

describe('pcm helpers', () => {
  it('swaps 16-bit byte order and drops a trailing odd byte', () => {
    expect([...swap16(Buffer.from([1, 2, 3, 4, 5]))]).toEqual([2, 1, 4, 3])
  })

  it('re-chunks a stream into fixed frames', () => {
    const r = new Rechunker(4)
    expect(r.push(Buffer.from([1, 2, 3]))).toEqual([])
    const out = r.push(Buffer.from([4, 5, 6, 7, 8, 9]))
    expect(out.map((b) => [...b])).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ])
    expect(r.pending).toBe(1)
  })

  it('computes 40 ms frame sizes', () => {
    expect(pcmFrameBytes('pcma', 8000, 1, 40)).toBe(320)
    expect(pcmFrameBytes('pcml', 8000, 1, 40)).toBe(640)
  })

  it('extracts RTP payloads with CSRCs, extensions and padding', () => {
    const basic = Buffer.concat([Buffer.from([0x80, 8, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1]), Buffer.from([9, 9])])
    expect([...rtpPayload(basic)!]).toEqual([9, 9])
    // CC=1, X=1 (1 word), P=1 (2 bytes padding)
    const hdr = Buffer.from([0xb1, 8, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1])
    const csrc = Buffer.alloc(4)
    const ext = Buffer.from([0xbe, 0xde, 0, 1, 1, 2, 3, 4])
    const pkt = Buffer.concat([hdr, csrc, ext, Buffer.from([7, 7, 0, 2])])
    expect([...rtpPayload(pkt)!]).toEqual([7, 7])
    expect(rtpPayload(Buffer.from([0, 1]))).toBeUndefined()
  })
})

describe('nal helpers', () => {
  it('finds H.265 IRAP and H.264 IDR slices', () => {
    const vps = [0, 0, 0, 1, 0x40, 1]
    const idr = [0, 0, 1, 0x26, 1] // type 19 IDR_W_RADL
    const trail = [0, 0, 1, 0x02, 1] // type 1
    expect(nalTypes('h265', Buffer.from([...vps, ...idr]))).toEqual([32, 19])
    expect(hasIdrSlice('h265', Buffer.from([...vps, ...idr]))).toBe(true)
    expect(hasIdrSlice('h265', Buffer.from(trail))).toBe(false)
    expect(hasIdrSlice('h264', Buffer.from([0, 0, 0, 1, 0x67, 0, 0, 0, 1, 0x65]))).toBe(true)
    expect(hasIdrSlice('h264', Buffer.from([0, 0, 0, 1, 0x41]))).toBe(false)
  })
})
