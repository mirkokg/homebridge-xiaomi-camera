// Port of go2rtc pkg/xiaomi/legacy/producer.go
import { h264NaluType, h265NaluType, H264_SPS, H265_VPS, isAnnexB, isKeyframe, parseADTS, splitAnnexB } from '../codec.ts'
import type { DialParams } from '../session.ts'
import { CameraSession } from '../session.ts'
import type { AudioCodec, Logger, MediaFrame, MediaInfo, StreamOptions, VideoCodec } from '../types.ts'
import { silentLogger } from '../types.ts'
import { sleep } from '../util/queue.ts'
import { CodecAACLATM, CodecH264, CodecH265, CodecPCMA, CodecPCML } from '../tutk/codec.ts'
import type { LegacyClient } from './client.ts'
import { newLegacyClient } from './client.ts'

/** chuangmi.camera.xiaobai */
export const codecXiaobaiPCMA = 1

/** The part of LegacyClient that probe needs (so it can be tested). */
export interface PacketReader {
  readPacket(timeoutMs?: number): Promise<{ hdr: Buffer; payload: Buffer }>
}

/** Bounds how long we wait for audio after finding video. */
const probeAudioWaitMs = 2000
const readTimeoutMs = 5000
const maxPendingFrames = 300

/**
 * Returns the codec if the frame starts with SPS (H264) or VPS (H265).
 * A frame that is not valid Annex B (some cameras send those at the start of
 * a session) is skipped.
 */
export function videoCodec(codec: number, payload: Buffer | undefined): VideoCodec | undefined {
  if (!payload || !isAnnexB(payload)) return undefined
  const first = splitAnnexB(payload)[0]
  if (!first || first.length < 1) return undefined
  if (codec === CodecH264) {
    if (h264NaluType(first) === H264_SPS) return 'h264'
  } else if (codec === CodecH265) {
    if (h265NaluType(first) === H265_VPS) return 'h265'
  }
  return undefined
}

function audioInfo(codec: number, payload: Buffer): MediaInfo['audio'] | undefined {
  switch (codec) {
    case CodecPCMA:
    case codecXiaobaiPCMA:
      return { codec: 'pcma', sampleRate: 8000, channels: 1 }
    case CodecPCML:
      return { codec: 'pcml', sampleRate: 8000, channels: 1 }
    case CodecAACLATM: {
      const adts = parseADTS(payload)
      if (adts) return { codec: 'aac', sampleRate: adts.sampleRate, channels: adts.channels }
    }
  }
  return undefined
}

/** Converts one legacy packet to a MediaFrame, or undefined to skip it. */
export function toFrame(
  hdr: Buffer,
  payload: Buffer,
  timestamp: number,
  audio?: MediaInfo['audio'],
): MediaFrame | undefined {
  const codec = hdr[0]
  switch (codec) {
    case CodecH264:
    case CodecH265: {
      if (!isAnnexB(payload)) return undefined // not valid Annex B, skip the frame
      const vc: VideoCodec = codec === CodecH264 ? 'h264' : 'h265'
      return { kind: 'video', codec: vc, data: payload, timestamp, keyframe: isKeyframe(vc, payload) }
    }
    case CodecPCMA:
    case codecXiaobaiPCMA:
    case CodecPCML:
    case CodecAACLATM: {
      if (!payload.length) return undefined
      const info = audioInfo(codec, payload) ?? (codec === CodecAACLATM ? audio : undefined)
      if (!info) return undefined
      const ac: AudioCodec = info.codec
      return { kind: 'audio', codec: ac, sampleRate: info.sampleRate, channels: info.channels, data: payload, timestamp }
    }
  }
  return undefined
}

export interface ProbeResult {
  info: MediaInfo
  /** Frames read after the video codec was found (starting with the SPS/VPS frame). */
  frames: MediaFrame[]
}

/** Port of go2rtc legacy probe: up to 15 s for video, then a 2 s grace period for audio. */
export async function probe(
  client: PacketReader,
  options: { timeoutMs?: number; audio?: boolean; now?: () => number } = {},
): Promise<ProbeResult> {
  const now = options.now ?? Date.now
  const wantAudio = options.audio !== false
  const start = now()
  let deadline = start + (options.timeoutMs ?? 15000)
  let audioDeadlineSet = false

  let vcodec: VideoCodec | undefined
  let acodec: MediaInfo['audio'] | undefined
  const frames: MediaFrame[] = []

  for (;;) {
    let hdr: Buffer
    let payload: Buffer
    try {
      ;({ hdr, payload } = await client.readPacket(Math.max(1, deadline - now())))
    } catch (e) {
      // Video is enough to start a video-only stream. This also lets
      // cameras without audio finish probing at the shorter deadline.
      if (vcodec) break
      throw e
    }
    if (!hdr || !hdr.length) continue

    const codec = hdr[0]
    switch (codec) {
      case CodecH264:
      case CodecH265:
        if (!vcodec) vcodec = videoCodec(codec, payload)
        break
      case CodecPCMA:
      case codecXiaobaiPCMA:
      case CodecPCML:
      case CodecAACLATM:
        if (!acodec && wantAudio) acodec = audioInfo(codec, payload)
        break
    }

    if (vcodec) {
      const f = toFrame(hdr, payload, now() - start, acodec)
      if (f && (f.kind === 'video' || wantAudio) && frames.length < maxPendingFrames) frames.push(f)
    }

    if (vcodec && (acodec || !wantAudio)) break

    // Give audio a bounded grace period after discovering video.
    if (vcodec && !acodec && !audioDeadlineSet) {
      deadline = now() + probeAudioWaitMs
      audioDeadlineSet = true
    }
  }

  const info: MediaInfo = { video: { codec: vcodec! } }
  if (acodec) info.audio = acodec
  return { info, frames }
}

export class LegacySession extends CameraSession {
  readonly format = 'xiaomi/legacy' as const
  readonly info: MediaInfo
  readonly protocol = 'tutk+udp'
  readonly remoteAddress: string
  readonly userAgent: string
  readonly speaker = undefined

  private client: LegacyClient
  private log: Logger
  private startTime: number
  private started = false

  constructor(client: LegacyClient, probed: ProbeResult, startTime: number, log: Logger = silentLogger) {
    super()
    this.client = client
    this.info = probed.info
    this.pending = probed.frames
    this.startTime = startTime
    this.remoteAddress = client.conn.remoteAddress
    this.userAgent = client.version
    this.log = log
  }

  startSpeaker(): Promise<void> {
    return Promise.reject(new Error('xiaomi/legacy: two-way audio is not supported'))
  }

  writeSpeaker(_data: Buffer): Promise<void> {
    return Promise.reject(new Error('xiaomi/legacy: two-way audio is not supported'))
  }

  start() {
    if (this.started) return
    this.started = true
    const pending = this.pending
    this.pending = []
    for (const f of pending) this.emitFrame(f)
    void this.loop()
  }

  private emitFrame(f: MediaFrame) {
    try {
      this.emit('frame', f)
    } catch (e) {
      this.log.error(`xiaomi/legacy: frame listener failed: ${(e as Error).message}`)
    }
  }

  private async loop() {
    while (!this.closed) {
      let pkt: { hdr: Buffer; payload: Buffer }
      try {
        pkt = await this.client.readPacket(readTimeoutMs)
      } catch (e) {
        this.close(e as Error)
        return
      }
      if (this.closed) return
      const f = toFrame(pkt.hdr, pkt.payload, Date.now() - this.startTime, this.info.audio)
      if (!f || (f.kind === 'audio' && !this.info.audio)) continue
      this.emitFrame(f)
    }
  }

  protected onClose() {
    const client = this.client
    // Best effort: tell the camera to stop, but don't wait for ACKs for long.
    const stop = client.stopMedia().catch(() => {})
    void Promise.race([stop, sleep(1000)]).finally(() => client.close())
  }
}

export async function dialLegacy(
  params: DialParams,
  options: StreamOptions = {},
  log: Logger = silentLogger,
): Promise<LegacySession> {
  const client = await newLegacyClient(params, log)
  try {
    await client.startMedia(options.subtype ?? '', '')
    const startTime = Date.now()
    const probed = await probe(client, {
      timeoutMs: options.probeTimeoutMs ?? 15000,
      audio: options.audio,
    })
    return new LegacySession(client, probed, startTime, log)
  } catch (e) {
    client.close(e as Error)
    throw e
  }
}
