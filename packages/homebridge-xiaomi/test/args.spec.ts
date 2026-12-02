import { describe, expect, it } from 'vitest'
import type { StartStreamRequest } from 'homebridge'
import { audioArgs, audioInputArgs, talkbackOutputArgs, videoArgs } from '../camera-source.ts'

const srtp = { srtpKey: Buffer.alloc(16, 1), srtpSalt: Buffer.alloc(14, 2) }
const request = {
  sessionID: 'x',
  type: 'start',
  video: { codec: 0, profile: 2, level: 2, packetizationMode: 0, width: 1280, height: 720, fps: 30, pt: 99, ssrc: 1, max_bit_rate: 299, rtcp_interval: 0.5, mtu: 1378 },
  audio: { codec: 'OPUS', channel: 1, bit_rate: 0, sample_rate: 16, packet_time: 20, pt: 110, ssrc: 2, max_bit_rate: 24, rtcp_interval: 5, comfort_pt: 13, comfortNoiseEnabled: false },
} as unknown as StartStreamRequest

describe('ffmpeg arguments', () => {
  it('transcodes H.265 to H.264 SRTP for HomeKit', () => {
    const a = videoArgs({ codec: 'h265', encoder: 'libx264', request, maxBitrate: 200, ssrc: 5, srtp, targetAddress: '10.0.0.5', port: 5000 })
    const s = a.join(' ')
    expect(s).toContain('-f hevc')
    expect(s).toContain('-c:v libx264')
    expect(s).toContain('-b:v 200k') // capped by maxBitrate
    expect(s).toContain('-profile:v high')
    expect(s).toContain('-level:v 4.0')
    expect(s).toContain('-payload_type 99 -ssrc 5')
    expect(a.at(-1)).toBe('srtp://10.0.0.5:5000?rtcpport=5000&pkt_size=1378')
  })

  it('copies H.264 when configured', () => {
    const s = videoArgs({ codec: 'h264', encoder: 'copy', request, ssrc: 5, srtp, targetAddress: 'a', port: 1 }).join(' ')
    expect(s).toContain('-f h264')
    expect(s).toContain('-c:v copy')
    expect(s).not.toContain('libx264')
  })

  it('maps camera audio to ffmpeg input formats', () => {
    expect(audioInputArgs({ codec: 'pcma', sampleRate: 16000, channels: 1 })).toEqual(['-f', 'alaw', '-ar', '16000', '-ac', '1'])
    expect(audioInputArgs({ codec: 'opus', sampleRate: 48000, channels: 2 })).toEqual(['-f', 'ogg'])
    expect(audioInputArgs({ codec: 'aac', sampleRate: 16000, channels: 1 })).toEqual(['-f', 'aac'])
    const s = audioArgs({ audio: { codec: 'pcma', sampleRate: 8000, channels: 1 }, request, ssrc: 9, srtp, targetAddress: 'h', port: 7 }).join(' ')
    expect(s).toContain('-c:a libopus')
    expect(s).toContain('-frame_duration 20 -ar 16k -ac 1 -b:a 24k')
  })

  it('builds talkback output for each speaker codec', () => {
    expect(talkbackOutputArgs({ codec: 'pcma', sampleRate: 8000, channels: 1, frameMs: 40 }, 9).join(' ')).toBe(
      '-acodec pcm_alaw -ar 8000 -ac 1 -f rtp rtp://127.0.0.1:9',
    )
    expect(talkbackOutputArgs({ codec: 'pcml', sampleRate: 8000, channels: 1, frameMs: 40 }, 9)).toContain('pcm_s16be')
    expect(talkbackOutputArgs({ codec: 'opus', sampleRate: 48000, channels: 2, frameMs: 40 }, 9).join(' ')).toContain(
      '-frame_duration 40 -ar 48000 -ac 2',
    )
  })
})

describe('relay output', () => {
  it('sends plain RTP to the local relay instead of SRTP to the iPhone', () => {
    const request = { video: { width: 1280, height: 720, fps: 30, max_bit_rate: 299, profile: 2, level: 2, pt: 99, mtu: 1378 } } as any
    const a = videoArgs({ codec: 'h264', encoder: 'libx264', request, ssrc: 5, srtp, targetAddress: '10.0.0.5', port: 5000, relayPort: 40000 })
    expect(a.at(-1)).toBe('rtp://127.0.0.1:40000?rtcpport=40000&pkt_size=1378')
    expect(a).not.toContain('-srtp_out_suite')
  })
})
