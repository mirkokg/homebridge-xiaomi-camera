import { RtcpPacketConverter, RtcpRrPacket, RtcpSenderInfo, RtcpSrPacket, RtpPacket, SrtcpSession, SrtpSession } from 'werift'
import { createCryptoLine, encodeSrtpOptions, generateSrtpOptions, reservePorts, RtpSplitter } from '@homebridge/camera-utils'
import type { SrtpOptions } from '@homebridge/camera-utils'
import type {
  CameraController,
  CameraStreamingDelegate,
  PrepareStreamCallback,
  PrepareStreamRequest,
  SnapshotRequest,
  SnapshotRequestCallback,
  StartStreamRequest,
  StreamingRequest,
  StreamRequestCallback,
} from 'homebridge'
import type { AudioFrame, CameraSession, Logger, MediaFrame, SpeakerInfo, VideoFrame } from 'xiaomi-client-api'
import type { ResolvedCameraConfig } from './config.ts'
import { FfmpegProcess } from './ffmpeg.ts'
import { hap } from './hap.ts'
import { OggOpusMuxer } from './ogg.ts'
import { pcmFrameBytes, Rechunker, rtpPayload, swap16 } from './pcm.ts'
import type { Lease, SessionManager } from './session-manager.ts'
import type { SnapshotService } from './snapshot.ts'

/** Frames buffered while ffmpeg starts (cap so a stuck start cannot grow memory). */
const maxBufferedFrames = 900
const homeKitSilenceMs = 30000
const reconnectGraceMs = 15000
const prepareTimeoutMs = 30000

const profiles = ['baseline', 'main', 'high']
const levels = ['3.1', '3.2', '4.0']

/**
 * ffmpeg's RTP destination. With relayPort, ffmpeg sends plain RTP to a local
 * relay and the plugin encrypts and sends it from the port advertised to
 * HomeKit (HomeKit ignores media coming from any other port).
 */
function rtpOutput(opts: { srtp: SrtpOptions; targetAddress: string; port: number; relayPort?: number }, pktSize: number) {
  if (opts.relayPort) return [`rtp://127.0.0.1:${opts.relayPort}?rtcpport=${opts.relayPort}&pkt_size=${pktSize}`]
  return [
    '-srtp_out_suite',
    'AES_CM_128_HMAC_SHA1_80',
    '-srtp_out_params',
    encodeSrtpOptions(opts.srtp),
    `srtp://${opts.targetAddress}:${opts.port}?rtcpport=${opts.port}&pkt_size=${pktSize}`,
  ]
}

export function videoArgs(opts: {
  codec: 'h264' | 'h265'
  encoder: string
  request: StartStreamRequest
  maxBitrate?: number
  ssrc: number
  srtp: SrtpOptions
  targetAddress: string
  port: number
  relayPort?: number
  debug?: boolean
}): string[] {
  const { video } = opts.request
  const bitrate = Math.min(video.max_bit_rate, opts.maxBitrate ?? Infinity)
  const encode: string[] =
    opts.encoder === 'copy'
      ? ['-c:v', 'copy']
      : [
          '-c:v',
          opts.encoder,
          '-pix_fmt',
          'yuv420p',
          '-r',
          String(video.fps),
          '-vf',
          `scale=${video.width}:${video.height}:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`,
          '-b:v',
          `${bitrate}k`,
          '-maxrate',
          `${bitrate}k`,
          '-bufsize',
          `${bitrate * 2}k`,
          '-g',
          String(video.fps * 2),
          '-profile:v',
          profiles[video.profile] ?? 'main',
          ...(opts.encoder === 'libx264'
            ? ['-preset', 'ultrafast', '-tune', 'zerolatency', '-level:v', levels[video.level] ?? '4.0', '-bf', '0']
            : []),
          ...(opts.encoder === 'h264_videotoolbox' ? ['-realtime', '1', '-allow_sw', '1'] : []),
        ]
  return [
    '-hide_banner',
    '-loglevel',
    opts.debug ? 'info' : 'warning',
    '-f',
    opts.codec === 'h265' ? 'hevc' : 'h264',
    '-use_wallclock_as_timestamps',
    '1',
    '-fflags',
    '+genpts+nobuffer',
    '-flags',
    'low_delay',
    '-probesize',
    '32',
    '-analyzeduration',
    '0',
    '-i',
    'pipe:0',
    '-an',
    '-sn',
    '-dn',
    ...encode,
    '-payload_type',
    String(video.pt),
    '-ssrc',
    String(opts.ssrc),
    '-f',
    'rtp',
    ...rtpOutput(opts, video.mtu || 1316),
  ]
}

export function audioInputArgs(audio: { codec: string; sampleRate: number; channels: number }): string[] {
  switch (audio.codec) {
    case 'pcma':
      return ['-f', 'alaw', '-ar', String(audio.sampleRate), '-ac', String(audio.channels)]
    case 'pcmu':
      return ['-f', 'mulaw', '-ar', String(audio.sampleRate), '-ac', String(audio.channels)]
    case 'pcml':
      return ['-f', 's16le', '-ar', String(audio.sampleRate), '-ac', String(audio.channels)]
    case 'aac':
      return ['-f', 'aac']
    case 'opus':
      return ['-f', 'ogg']
  }
  throw new Error(`unsupported camera audio codec ${audio.codec}`)
}

export function audioArgs(opts: {
  audio: { codec: string; sampleRate: number; channels: number }
  request: StartStreamRequest
  ssrc: number
  srtp: SrtpOptions
  targetAddress: string
  port: number
  relayPort?: number
  debug?: boolean
}): string[] {
  const a = opts.request.audio
  return [
    '-hide_banner',
    '-loglevel',
    opts.debug ? 'info' : 'warning',
    '-fflags',
    '+nobuffer',
    '-flags',
    'low_delay',
    '-probesize',
    '32',
    '-analyzeduration',
    '0',
    ...audioInputArgs(opts.audio),
    '-i',
    'pipe:0',
    '-vn',
    '-c:a',
    'libopus',
    '-application',
    'lowdelay',
    '-frame_duration',
    String(a.packet_time),
    '-ar',
    `${a.sample_rate}k`,
    '-ac',
    String(a.channel),
    '-b:a',
    `${a.max_bit_rate}k`,
    '-payload_type',
    String(a.pt),
    '-ssrc',
    String(opts.ssrc),
    '-f',
    'rtp',
    ...rtpOutput(opts, 188),
  ]
}

/** ffmpeg output args turning HomeKit return audio into the camera speaker codec. */
export function talkbackOutputArgs(speaker: SpeakerInfo, port: number): string[] {
  let codec: string[]
  switch (speaker.codec) {
    case 'pcma':
      codec = ['-acodec', 'pcm_alaw', '-ar', String(speaker.sampleRate), '-ac', String(speaker.channels)]
      break
    case 'pcmu':
      codec = ['-acodec', 'pcm_mulaw', '-ar', String(speaker.sampleRate), '-ac', String(speaker.channels)]
      break
    case 'pcml':
      // RTP L16 is big-endian; samples are swapped back to s16le before sending.
      codec = ['-acodec', 'pcm_s16be', '-ar', String(speaker.sampleRate), '-ac', String(speaker.channels)]
      break
    case 'opus':
      codec = [
        '-acodec',
        'libopus',
        '-application',
        'lowdelay',
        '-frame_duration',
        String(speaker.frameMs || 40),
        '-ar',
        '48000',
        '-ac',
        String(speaker.channels),
        '-b:a',
        '32k',
      ]
      break
    default:
      throw new Error(`unsupported speaker codec ${speaker.codec}`)
  }
  return [...codec, '-f', 'rtp', `rtp://127.0.0.1:${port}`]
}

class StreamSession {
  readonly videoSsrc = hap.CameraController.generateSynchronisationSource()
  readonly audioSsrc = hap.CameraController.generateSynchronisationSource()
  readonly videoSrtp = generateSrtpOptions()
  readonly audioSrtp = generateSrtpOptions()
  readonly videoSplitter = new RtpSplitter()
  readonly audioSplitter = new RtpSplitter()
  private readonly videoRelay = new RtpSplitter()
  private readonly audioRelay = new RtpSplitter()
  private keepalive?: NodeJS.Timeout

  private lease?: Lease
  private leasePromise: Promise<Lease>
  private buffered: MediaFrame[] = []
  private videoProc?: FfmpegProcess
  private audioProc?: FfmpegProcess
  private ogg?: OggOpusMuxer
  private talkback?: FfmpegProcess
  private talkSplitter?: RtpSplitter
  private lastHomeKitPacket = Date.now()
  private watchdog?: NodeJS.Timeout
  private statsTimer?: NodeJS.Timeout
  private framesIn = 0
  private framesOut = 0
  private reported?: { highest: number; lost: number; fraction: number; jitter: number }
  private reports = 0
  private relayed = 0
  private sendJitter = 0
  private prevSend?: [number, number]
  private lastSeq = -1
  private relayErrors = 0
  private lastRelayError = ''
  private reconnectTimer?: NodeJS.Timeout
  private prepareTimer?: NodeJS.Timeout
  private stopped = false
  private started = false
  private startedAt = Date.now()
  private firstVideo = true

  readonly id: string
  readonly prepare: PrepareStreamRequest
  private cfg: ResolvedCameraConfig
  private log: Logger
  private name: string
  private onForceStop: () => void

  constructor(opts: {
    id: string
    prepare: PrepareStreamRequest
    manager: SessionManager
    cfg: ResolvedCameraConfig
    log: Logger
    name: string
    onForceStop: () => void
  }) {
    this.id = opts.id
    this.prepare = opts.prepare
    this.cfg = opts.cfg
    this.log = opts.log
    this.name = opts.name
    this.onForceStop = opts.onForceStop

    const seen = () => {
      this.lastHomeKitPacket = Date.now()
      return null
    }
    this.videoSplitter.addMessageHandler(seen)
    this.audioSplitter.addMessageHandler(seen)

    // Connect while HomeKit is still negotiating, to save time on start.
    this.leasePromise = opts.manager.acquire({
      onFrame: (f) => this.onFrame(f),
      onDisconnect: () => this.onDisconnect(),
    })
    this.leasePromise.then(
      (l) => {
        if (this.stopped) l.release()
        else this.lease = l
      },
      () => {},
    )
    this.prepareTimer = setTimeout(() => {
      if (!this.started) {
        this.log.debug(`${this.name}: stream prepared but never started, cleaning up`)
        this.stop()
      }
    }, prepareTimeoutMs)
  }

  async ports() {
    return { video: await this.videoSplitter.portPromise, audio: await this.audioSplitter.portPromise }
  }

  async start(request: StartStreamRequest) {
    this.started = true
    if (this.prepareTimer) clearTimeout(this.prepareTimer)
    const lease = await this.leasePromise
    if (this.stopped) return
    const session = lease.session
    const { targetAddress } = this.prepare


    // Like homebridge-ring: all media and RTCP to the iPhone must come from the
    // ports we advertised. ffmpeg sends plain RTP to local relays; we encrypt
    // here and send from the advertised sockets.
    const keys = (o: SrtpOptions) => ({
      keys: { localMasterKey: o.srtpKey, localMasterSalt: o.srtpSalt, remoteMasterKey: o.srtpKey, remoteMasterSalt: o.srtpSalt },
      profile: 1,
    })
    const relay = (from: RtpSplitter, to: RtpSplitter, srtpOpts: SrtpOptions, port: number) => {
      const srtp = new SrtpSession(keys(srtpOpts))
      from.addMessageHandler(({ message, isRtpMessage }) => {
        if (!isRtpMessage) return null // ffmpeg's own RTCP: replaced by the keepalive below
        try {
          const rtp = RtpPacket.deSerialize(message)
          if (from === this.videoRelay) {
            this.relayed++
            this.lastSeq = rtp.header.sequenceNumber
            // RFC 3550 interarrival jitter at our send side, in 90 kHz units,
            // to compare with the jitter the iPhone reports.
            const now = performance.now() * 90
            const ts = rtp.header.timestamp
            if (this.prevSend) {
              const d = Math.abs(now - this.prevSend[1] - ((ts - this.prevSend[0]) | 0))
              this.sendJitter += (d - this.sendJitter) / 16
            }
            this.prevSend = [ts, now]
          }
          to.send(srtp.encrypt(rtp.payload, rtp.header), { port, address: targetAddress }).catch((e) => {
            this.relayErrors++
            this.lastRelayError = (e as Error).message
          })
        } catch (e) {
          // A throw would end this handler's subscription and silently stop the stream.
          this.relayErrors++
          this.lastRelayError = (e as Error).message
        }
        return null
      })
    }
    relay(this.videoRelay, this.videoSplitter, this.videoSrtp, this.prepare.video.port)
    relay(this.audioRelay, this.audioSplitter, this.audioSrtp, this.prepare.audio.port)
    // "Without this, HomeKit assumes the stream is dead after 30 second and
    // sends a stop request" (homebridge-ring).
    const videoSrtcp = new SrtcpSession(keys(this.videoSrtp))
    this.keepalive = setInterval(() => {
      const report = new RtcpSrPacket({
        ssrc: this.videoSsrc,
        senderInfo: new RtcpSenderInfo({ ntpTimestamp: BigInt(0), packetCount: 0, octetCount: 0, rtpTimestamp: 0 }),
      })
      this.videoSplitter
        .send(videoSrtcp.encrypt(report.serialize()), { port: this.prepare.video.port, address: targetAddress })
        .catch(() => {})
    }, 500)
    const videoRelayPort = await this.videoRelay.portPromise
    const audioRelayPort = await this.audioRelay.portPromise

    // HomeKit sends ffmpeg to the ports the iPhone gave in its request, not to
    // the ports we advertised. The iPhone's receiver reports arrive at our
    // video port; decrypt them so the log shows what it actually receives.
    const hk = this.prepare.video
    const homekitSrtcp = new SrtcpSession({
      keys: {
        localMasterKey: hk.srtp_key,
        localMasterSalt: hk.srtp_salt,
        remoteMasterKey: hk.srtp_key,
        remoteMasterSalt: hk.srtp_salt,
      },
      profile: 1,
    })
    this.videoSplitter.addMessageHandler(({ message, isRtpMessage }) => {
      if (isRtpMessage) return null
      try {
        for (const pkt of RtcpPacketConverter.deSerialize(homekitSrtcp.decrypt(message))) {
          if (!(pkt instanceof RtcpRrPacket || pkt instanceof RtcpSrPacket)) continue
          const r = pkt.reports.find((x) => x.ssrc === this.videoSsrc)
          if (!r) continue
          this.reports++
          this.reported = { highest: r.highestSequence, lost: r.packetsLost, fraction: r.fractionLost, jitter: r.jitter }
        }
      } catch {
        // not decryptable: ignore
      }
      return null
    })
    let lastHighest = -1
    this.statsTimer = setInterval(() => {
      const r = this.reported
      const iphone = r
        ? `iPhone receiving: highest seq ${r.highest}${r.highest === lastHighest ? ' (STALLED)' : ''}, lost ${r.lost} (${Math.round((r.fraction / 256) * 100)}%), jitter ${r.jitter}, ${this.reports} reports`
        : 'iPhone receiving: NO reports yet (video not reaching the iPhone?)'
      lastHighest = r?.highest ?? -1
      const errs = this.relayErrors ? `, relay errors ${this.relayErrors} (${this.lastRelayError})` : ''
      this.log.info(
        `${this.name}: stats 10s: camera frames ${this.framesIn}, sent to encoder ${this.framesOut}, video packets sent to iPhone ${this.relayed} (last seq ${this.lastSeq}, send jitter ${Math.round(this.sendJitter)})${errs}; ${iphone}`,
      )
      this.framesIn = this.framesOut = this.reports = this.relayed = this.relayErrors = 0
    }, 10000)

    let encoder = this.cfg.videoEncoder
    if (encoder === 'copy' && session.info.video.codec !== 'h264') {
      this.log.info(`${this.name}: camera sends H.265, which iPhones need as H.264; transcoding with libx264`)
      encoder = 'libx264'
    }

    this.videoProc = new FfmpegProcess(
      this.cfg.ffmpegPath,
      videoArgs({
        codec: session.info.video.codec,
        encoder,
        request,
        maxBitrate: this.cfg.maxBitrate,
        ssrc: this.videoSsrc,
        srtp: this.videoSrtp,
        targetAddress,
        port: this.prepare.video.port,
        relayPort: videoRelayPort,
        debug: this.cfg.debug,
      }),
      this.log,
      `${this.name} video`,
    )
    this.videoProc.exited.then(() => {
      if (!this.stopped) {
        this.log.warn(`${this.name}: video ffmpeg ended, stopping stream`)
        this.onForceStop()
      }
    })

    const audio = session.info.audio
    if (audio && !this.cfg.disableAudio && request.audio.codec === 'OPUS') {
      this.audioProc = new FfmpegProcess(
        this.cfg.ffmpegPath,
        audioArgs({
          audio,
          request,
          ssrc: this.audioSsrc,
          srtp: this.audioSrtp,
          targetAddress,
          port: this.prepare.audio.port,
          relayPort: audioRelayPort,
          debug: this.cfg.debug,
        }),
        this.log,
        `${this.name} audio`,
      )
      if (audio.codec === 'opus') this.ogg = new OggOpusMuxer(audio.channels)
    }

    // Flush frames that arrived during startup (GOP first, so video starts at a keyframe).
    for (const f of this.buffered.splice(0)) this.deliver(f)

    if (session.speaker && !this.cfg.disableTalkback && request.audio.codec === 'OPUS') {
      await this.startTalkback(session, request)
    }

    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastHomeKitPacket > homeKitSilenceMs) {
        this.log.info(`${this.name}: no packets from HomeKit for ${homeKitSilenceMs / 1000}s, stopping stream`)
        this.onForceStop()
      }
    }, 5000)
  }

  private async startTalkback(session: CameraSession, request: StartStreamRequest) {
    const speaker = session.speaker!
    const frameBytes =
      speaker.codec === 'opus' ? 0 : pcmFrameBytes(speaker.codec as 'pcma', speaker.sampleRate, speaker.channels, speaker.frameMs || 40)
    const rechunk = frameBytes ? new Rechunker(frameBytes) : undefined
    let speakerReady: Promise<void> | undefined
    let queue = Promise.resolve()
    let backlog = 0

    const send = (frame: Buffer) => {
      if (backlog > 25) return // ~1 s behind: drop instead of building latency
      backlog++
      queue = queue
        .then(() => (speakerReady ??= session.startSpeaker().then(() => this.log.debug(`${this.name}: speaker started`))))
        .then(() => session.writeSpeaker(frame))
        .catch((e: Error) => this.log.debug(`${this.name}: talkback write failed: ${e.message}`))
        .finally(() => backlog--)
    }

    this.talkSplitter = new RtpSplitter(({ message, isRtpMessage }) => {
      if (!isRtpMessage || session.closed) return null
      let payload = rtpPayload(message)
      if (!payload?.length) return null
      if (speaker.codec === 'pcml') payload = swap16(payload)
      if (rechunk) for (const chunk of rechunk.push(payload)) send(chunk)
      else send(Buffer.from(payload))
      return null
    })

    // HomeKit sends microphone audio only while the user holds the mic button.
    // Start ffmpeg on the first packet, and again after it exits on silence.
    const outPort = await this.talkSplitter.portPromise
    const [rtpPort] = await reservePorts({ count: 2 })
    const { targetAddress, addressVersion } = this.prepare
    const { srtp_key: srtpKey, srtp_salt: srtpSalt } = this.prepare.audio
    const { sample_rate, channel, pt } = request.audio
    const sdp = [
      'v=0',
      'o=- 0 0 IN IP4 127.0.0.1',
      's=Talk',
      `c=IN ${addressVersion.replace('v', '').toUpperCase()} ${targetAddress}`,
      't=0 0',
      `m=audio ${rtpPort} RTP/AVP ${pt}`,
      'b=AS:24',
      `a=rtpmap:${pt} opus/${sample_rate}000/${channel}`,
      `a=fmtp:${pt} minptime=10;useinbandfec=1`,
      createCryptoLine({ srtpKey, srtpSalt }),
      '',
    ].join('\n')

    const spawnTalk = () => {
      if (this.stopped || this.talkback?.running) return
      this.log.debug(`${this.name}: talkback started`)
      const proc = new FfmpegProcess(
        this.cfg.ffmpegPath,
        [
          '-hide_banner',
          '-protocol_whitelist',
          'pipe,udp,rtp,file,crypto',
          '-f',
          'sdp',
          '-acodec',
          'libopus',
          '-i',
          'pipe:',
          '-map',
          '0:0',
          ...talkbackOutputArgs(speaker, outPort),
        ],
        this.log,
        `${this.name} talkback`,
      )
      proc.write(Buffer.from(sdp))
      proc.endInput()
      this.talkback = proc
      void proc.exited.then(() => {
        if (this.talkback === proc) this.talkback = undefined
      })
    }

    this.audioSplitter.addMessageHandler(({ isRtpMessage }) => {
      // RTCP is not needed by the decoder.
      if (!isRtpMessage || this.stopped) return null
      spawnTalk()
      return { port: rtpPort }
    })
  }

  private onFrame(frame: MediaFrame) {
    if (frame.kind === 'video') this.framesIn++
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (!this.videoProc) {
      if (this.buffered.length < maxBufferedFrames) this.buffered.push(frame)
      return
    }
    this.deliver(frame)
  }

  private deliver(frame: MediaFrame) {
    if (frame.kind === 'video') this.deliverVideo(frame)
    else this.deliverAudio(frame)
  }

  private deliverVideo(frame: VideoFrame) {
    if (this.firstVideo) {
      if (!frame.keyframe) return
      this.firstVideo = false
      this.log.info(`${this.name}: streaming (${((Date.now() - this.startedAt) / 1000).toFixed(1)}s)`)
    }
    if (this.videoProc) this.framesOut++
    this.videoProc?.write(frame.data)
  }

  private deliverAudio(frame: AudioFrame) {
    if (!this.audioProc) return
    this.audioProc.write(this.ogg ? this.ogg.mux(frame.data) : frame.data)
  }

  private onDisconnect() {
    if (this.stopped || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.log.warn(`${this.name}: camera did not come back within ${reconnectGraceMs / 1000}s, stopping stream`)
      this.onForceStop()
    }, reconnectGraceMs)
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    for (const t of [this.watchdog, this.reconnectTimer, this.prepareTimer]) if (t) clearTimeout(t)
    if (this.statsTimer) clearInterval(this.statsTimer)
    if (this.keepalive) clearInterval(this.keepalive)
    this.lease?.release()
    this.videoProc?.stop()
    this.audioProc?.stop()
    this.talkback?.stop()
    this.talkSplitter?.close()
    this.videoSplitter.close()
    this.audioSplitter.close()
    this.videoRelay.close()
    this.audioRelay.close()
    this.buffered = []
  }
}

export class CameraSource implements CameraStreamingDelegate {
  readonly controller: CameraController
  private sessions = new Map<string, StreamSession>()
  private manager: SessionManager
  private snapshots: SnapshotService
  private cfg: ResolvedCameraConfig
  private log: Logger
  private name: string

  constructor(opts: {
    name: string
    manager: SessionManager
    snapshots: SnapshotService
    cfg: ResolvedCameraConfig
    log: Logger
    twoWayAudio: boolean
  }) {
    this.name = opts.name
    this.manager = opts.manager
    this.snapshots = opts.snapshots
    this.cfg = opts.cfg
    this.log = opts.log

    const { H264Level, H264Profile, SRTPCryptoSuites, AudioStreamingCodecType, AudioStreamingSamplerate } = hap
    this.controller = new hap.CameraController({
      cameraStreamCount: 4,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [1920, 1080, 30],
            [1600, 900, 30],
            [1280, 960, 30],
            [1280, 720, 30],
            [1024, 768, 30],
            [640, 480, 30],
            [640, 360, 30],
            [480, 360, 30],
            [480, 270, 30],
            [320, 240, 30],
            [320, 240, 15], // Apple Watch
            [320, 180, 30],
          ],
          codec: {
            profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
            levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
          },
        },
        audio: {
          twoWayAudio: opts.twoWayAudio,
          codecs: [
            { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_16 },
            { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_24 },
          ],
        },
      },
    })
  }

  async handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback) {
    try {
      callback(undefined, await this.snapshots.get(request.width))
    } catch (e) {
      callback(e as Error)
    }
  }

  async prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback) {
    this.log.info(`${this.name}: preparing live stream`)
    try {
      const session = new StreamSession({
        id: request.sessionID,
        prepare: request,
        manager: this.manager,
        cfg: this.cfg,
        log: this.log,
        name: this.name,
        onForceStop: () => this.forceStop(request.sessionID),
      })
      this.sessions.set(request.sessionID, session)
      const ports = await session.ports()
      callback(undefined, {
        video: {
          port: ports.video,
          ssrc: session.videoSsrc,
          srtp_key: session.videoSrtp.srtpKey,
          srtp_salt: session.videoSrtp.srtpSalt,
        },
        audio: {
          port: ports.audio,
          ssrc: session.audioSsrc,
          srtp_key: session.audioSrtp.srtpKey,
          srtp_salt: session.audioSrtp.srtpSalt,
        },
      })
    } catch (e) {
      this.log.error(`${this.name}: failed to prepare stream: ${(e as Error).message}`)
      callback(e as Error)
    }
  }

  async handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback) {
    const session = this.sessions.get(request.sessionID)
    if (request.type === 'start') {
      if (!session) return callback(new Error(`unknown stream session ${request.sessionID}`))
      try {
        await session.start(request)
        callback()
      } catch (e) {
        this.log.error(`${this.name}: failed to start stream: ${(e as Error).message}`)
        this.stopSession(request.sessionID)
        callback(e as Error)
      }
    } else if (request.type === 'stop') {
      this.log.info(`${this.name}: live stream stopped`)
      this.stopSession(request.sessionID)
      callback()
    } else {
      // reconfigure: resolution/bitrate changes are rare; keep the running encoder
      callback()
    }
  }

  private stopSession(id: string) {
    this.sessions.get(id)?.stop()
    this.sessions.delete(id)
  }

  private forceStop(id: string) {
    this.stopSession(id)
    try {
      this.controller.forceStopStreamingSession(id)
    } catch {
      // session may already be gone on the HomeKit side
    }
  }

  shutdown() {
    for (const id of [...this.sessions.keys()]) this.stopSession(id)
  }
}
