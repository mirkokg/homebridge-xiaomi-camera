import { describe, expect, it } from 'vitest'
import { decodePayload, decodeVideo, isLegacyModel, ModelAqaraG2 } from '../legacy/client.ts'
import { probe, toFrame, videoCodec } from '../legacy/session.ts'
import { CodecH264, CodecH265, CodecPCMA } from '../tutk/codec.ts'

// Frame layout from the Aqara G2 (lumi.camera.gwagl01) report in go2rtc issue #2620:
// 8 byte nonce, flag 1, two LE uint32 (offset, size), then Annex B data.
function g2Frame(flag: number, annexb: number[]) {
  return Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, flag, 0, 0, 0, 0, annexb.length, 0, 0, 0, ...annexb])
}

const sps = Buffer.from([
  0, 0, 0, 1, 0x67, 0x42, 0x00, 0x2a, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0x84, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00,
  0x00, 0x03, 0x00, 0xf0, 0x3c, 0x60, 0xc9, 0x20,
])

describe('legacy videoCodec', () => {
  it('skips invalid frames', () => {
    const garbage = Buffer.from([0xff, 0xf1, 0x60, 0x40, 0x0f, 0xe2, 0x0c, 0x01])
    for (const codec of [CodecH264, CodecH265]) {
      expect(videoCodec(codec, garbage)).toBeUndefined()
      expect(videoCodec(codec, undefined)).toBeUndefined()
      expect(videoCodec(codec, Buffer.alloc(0))).toBeUndefined()
    }
  })

  it('detects H264 SPS', () => {
    expect(videoCodec(CodecH264, sps)).toBe('h264')
  })
})

describe('legacy decode', () => {
  it('AqaraG2 H264 uses the video decoder', () => {
    const key = Buffer.alloc(32)
    const start = [0, 0, 0, 1, 0x67, 0x42, 0x00, 0x2a]
    const got = decodePayload(ModelAqaraG2, CodecH264, g2Frame(1, start), key)
    expect(got?.toString('hex')).toBe(Buffer.from(start).toString('hex'))
  })

  it('decodeVideo passes plain Annex B and rejects unknown encryption', () => {
    const key = Buffer.alloc(32)
    expect(decodeVideo(sps, key)).toBe(sps)
    expect(decodeVideo(Buffer.alloc(5), key)).toBeUndefined()
    expect(() => decodeVideo(g2Frame(2, [1, 2, 3]), key)).toThrow(/unsupported encryption/)
  })

  it('knows legacy-only models', () => {
    expect(isLegacyModel(ModelAqaraG2)).toBe(true)
    expect(isLegacyModel('chuangmi.camera.v2')).toBe(false)
  })
})

function fakeReader(packets: [Buffer, Buffer][]) {
  let reads = 0
  return {
    reads: () => reads,
    readPacket() {
      if (reads >= packets.length) return Promise.reject(new Error('timeout'))
      return Promise.resolve({ hdr: packets[reads][0], payload: packets[reads++][1] })
    },
  }
}

describe('legacy probe', () => {
  it('finishes video-only without waiting for the deadline', async () => {
    const f = fakeReader([[Buffer.from([CodecH264]), sps]])
    const { info, frames } = await probe(f)
    expect(info).toEqual({ video: { codec: 'h264' } })
    expect(frames).toHaveLength(1)
    expect(frames[0].kind).toBe('video')
  })

  it('fails without video', async () => {
    const f = fakeReader([[Buffer.from([CodecPCMA]), Buffer.alloc(320)]])
    await expect(probe(f)).rejects.toThrow('timeout')
  })

  it('finds video and audio', async () => {
    const f = fakeReader([
      [Buffer.from([CodecPCMA]), Buffer.alloc(320)],
      [Buffer.from([CodecH264]), sps],
      [Buffer.from([CodecPCMA]), Buffer.alloc(320)],
      [Buffer.from([CodecH264]), sps],
    ])
    const { info, frames } = await probe(f)
    expect(info).toEqual({ video: { codec: 'h264' }, audio: { codec: 'pcma', sampleRate: 8000, channels: 1 } })
    expect(f.reads()).toBe(2) // audio seen before video counts, like go2rtc
    expect(frames.map((x) => x.kind)).toEqual(['video'])
  })

  it('toFrame maps xiaobai audio codec 1 to pcma and marks keyframes', () => {
    const a = toFrame(Buffer.from([1]), Buffer.alloc(320), 5)
    expect(a).toMatchObject({ kind: 'audio', codec: 'pcma', sampleRate: 8000 })
    const v = toFrame(Buffer.from([CodecH264]), sps, 5)
    expect(v).toMatchObject({ kind: 'video', codec: 'h264', keyframe: true })
  })
})
