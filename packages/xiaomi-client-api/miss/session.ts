// Port of go2rtc pkg/xiaomi/miss (client.go, producer.go, backchannel.go).
import { calcSharedKey, decode, encode } from '../crypto.ts'
import { dialCS2 } from '../cs2/conn.ts'
import { dialTutk } from '../tutk/conn.ts'
import { icam } from '../tutk/helpers.ts'
import { hasParameterSets, isKeyframe } from '../codec.ts'
import type { DialParams, SpeakerInfo } from '../session.ts'
import { CameraSession } from '../session.ts'
import type {
  AudioCodec,
  Logger,
  MediaFrame,
  MediaInfo,
  StreamOptions,
  Transport,
  VideoCodec,
} from '../types.ts'
import { silentLogger } from '../types.ts'
import { sleep, TimeoutError } from '../util/queue.ts'

export const codecH264 = 4
export const codecH265 = 5
export const codecPCM = 1024
export const codecPCMU = 1026
export const codecPCMA = 1027
export const codecOPUS = 1032

const cmdAuthReq = 0x100
const cmdVideoStart = 0x102
const cmdVideoStop = 0x103
const cmdSpeakerStartReq = 0x106
const cmdEncoded = 0x1001

export const ModelDafang = 'isa.camera.df3'
export const ModelLoockV2 = 'loock.cateye.v02'
export const ModelC200 = 'chuangmi.camera.046c04'
export const ModelC300 = 'chuangmi.camera.72ac1'
export const ModelC300v2 = 'xiaomi.camera.c01a01'
/** Smart door peephole camera: media timestamps in microseconds. */
export const ModelYunluP50 = 'yunlu.door.sd2106'
/** Same firmware as Dafang. Older isa.camera.isc5 is legacy only. */
export const ModelXiaofang = 'isa.camera.isc5c1'

const HDR_SIZE = 32

export interface MissPacket {
  codecId: number
  sequence: number
  flags: number
  /** Milliseconds. */
  timestamp: number
  payload: Buffer
}

/** flag 1 0011 000 => 16000; flag 100 00 01 0000 000 => 8000 */
export function packetSampleRate(flags: number) {
  return (flags >> 3) & 0b1111 ? 16000 : 8000
}

function be32(n: number) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}

function dafangRaw(cmd: number, ...args: number[]) {
  const payload = icam(cmd, ...args)
  return Buffer.concat([
    Buffer.from([0x7f, 0xff, 0xff, 0xff]),
    Buffer.from(payload.toString('hex')),
  ])
}

/** Resolves miss quality the way go2rtc does. */
export function videoStartPayload(
  model: string,
  channel = '',
  quality = '',
  audio = '1',
  subdid = '',
): Buffer[] {
  if (subdid) {
    return [
      Buffer.concat([
        be32(cmdVideoStart),
        Buffer.from(`{"enableaudio":${audio},"subdid":"${subdid}"}`),
      ]),
    ]
  }

  if (model === ModelDafang || model === ModelXiaofang) {
    const q = quality === 'sd' ? 1 : 0 // 0 - hd, 1 - sd
    const a = audio !== '0' ? 1 : 0
    return [dafangRaw(0xff07d5, q), dafangRaw(0xff07d8, 1, a)]
  }

  // 0 - auto, 1 - sd, 2 - hd, default - hd
  switch (quality) {
    case '':
    case 'hd':
      // Some models have broken codec settings in quality 3, some have
      // low quality in quality 2.
      quality =
        model === ModelC200 || model === ModelC300 || model === ModelC300v2
          ? '3'
          : '2'
      break
    case 'sd':
      quality = '1'
      break
    case 'auto':
      quality = '0'
      break
  }

  const json =
    channel === '' || channel === '0'
      ? `{"videoquality":${quality},"enableaudio":${audio}}`
      : `{"videoquality":-1,"videoquality2":${quality},"enableaudio":${audio}}`
  return [Buffer.concat([be32(cmdVideoStart), Buffer.from(json)])]
}

/** Non-standard two-way codec for some models; 0 = same as camera audio. */
export function modelSpeakerCodec(model: string) {
  switch (model) {
    case ModelDafang:
    case ModelXiaofang:
    case 'isa.camera.hlc6':
      return codecPCM
    case ModelC300:
      return codecOPUS
  }
  return 0
}

export class MissClient {
  conn: Transport
  key: Buffer
  model: string
  subdid: string

  constructor(conn: Transport, key: Buffer, model: string, subdid = '') {
    this.conn = conn
    this.key = key
    this.model = model
    this.subdid = subdid
  }

  get version() {
    return `${this.conn.version} (${this.model})`
  }

  async login(clientPublic: string, sign: string, timeoutMs = 10000) {
    const s = `{"public_key":"${clientPublic}","sign":"${sign}","uuid":"","support_encrypt":0}`
    await this.conn.writeCommand(cmdAuthReq, Buffer.from(s))
    const { data } = await this.conn.readCommand(timeoutMs)
    if (!data.includes('"result":"success"')) {
      throw new Error(`miss: auth: ${data.toString()}`)
    }
  }

  writeCommand(data: Buffer) {
    return this.conn.writeCommand(cmdEncoded, encode(data, this.key))
  }

  async startMedia(channel = '', quality = '', audio = '1') {
    for (const cmd of videoStartPayload(
      this.model,
      channel,
      quality,
      audio,
      this.subdid,
    )) {
      await this.writeCommand(cmd)
    }
  }

  stopMedia() {
    let json = ''
    if (this.subdid) {
      json = `{"videoquality":0,"enableaudio":0,"subdid":"${this.subdid}"}`
    }
    return this.writeCommand(
      Buffer.concat([be32(cmdVideoStop), Buffer.from(json)]),
    )
  }

  startSpeaker() {
    return this.writeCommand(be32(cmdSpeakerStartReq))
  }

  async readPacket(timeoutMs?: number): Promise<MissPacket> {
    const { hdr, payload } = await this.conn.readPacket(timeoutMs)
    if (hdr.length < HDR_SIZE) throw new Error('miss: packet header too small')

    let timestamp: number
    switch (this.model) {
      case ModelDafang:
      case ModelXiaofang:
      case ModelLoockV2:
        // Dafang: ts in sec; LoockV2: ms for video, zero for audio.
        timestamp = Date.now()
        break
      case ModelYunluP50:
        timestamp = Number(hdr.readBigUInt64LE(16) / 1000n)
        break
      default:
        timestamp = Number(hdr.readBigUInt64LE(16))
    }

    return {
      codecId: hdr.readUInt32LE(4),
      sequence: hdr.readUInt32LE(8),
      flags: hdr.readUInt32LE(12),
      timestamp,
      payload: decode(payload, this.key),
    }
  }

  writeAudio(codecId: number, payload: Buffer) {
    const enc = encode(payload, this.key) // new payload has a new size
    const header = Buffer.alloc(HDR_SIZE)
    header.writeUInt32LE(enc.length, 0)
    header.writeUInt32LE(codecId, 4)
    header.writeBigUInt64LE(BigInt(Date.now()), 16)
    return this.conn.writePacket(header, enc)
  }
}

function videoCodecOf(id: number): VideoCodec | undefined {
  if (id === codecH264) return 'h264'
  if (id === codecH265) return 'h265'
}

function audioOf(pkt: MissPacket) {
  switch (pkt.codecId) {
    case codecPCMA:
      return { codec: 'pcma' as AudioCodec, sampleRate: packetSampleRate(pkt.flags), channels: 1 }
    case codecPCMU:
      return { codec: 'pcmu' as AudioCodec, sampleRate: packetSampleRate(pkt.flags), channels: 1 }
    case codecOPUS:
      return { codec: 'opus' as AudioCodec, sampleRate: 48000, channels: 2 }
  }
}

export function packetToFrame(pkt: MissPacket): MediaFrame | undefined {
  const vcodec = videoCodecOf(pkt.codecId)
  if (vcodec) {
    return {
      kind: 'video',
      codec: vcodec,
      data: pkt.payload,
      timestamp: pkt.timestamp,
      keyframe: isKeyframe(vcodec, pkt.payload),
    }
  }
  const a = audioOf(pkt)
  if (a) {
    return { kind: 'audio', ...a, data: pkt.payload, timestamp: pkt.timestamp }
  }
}

/** Reader interface so probe can be unit tested. */
export interface MissPacketReader {
  readPacket(timeoutMs?: number): Promise<MissPacket>
}

/**
 * Reads packets until the video codec (from a frame with VPS/SPS) and, if
 * wanted, the audio codec are known. Unlike go2rtc, a camera that sends no
 * audio within audioGraceMs after video still starts video-only.
 */
export async function probe(
  reader: MissPacketReader,
  wantAudio: boolean,
  timeoutMs = 15000,
  audioGraceMs = 3000,
): Promise<{ info: MediaInfo; frames: MediaFrame[] }> {
  let deadline = Date.now() + timeoutMs
  let video: MediaInfo['video'] | undefined
  let audio: MediaInfo['audio'] | undefined
  const frames: MediaFrame[] = []

  for (;;) {
    let pkt: MissPacket
    try {
      pkt = await reader.readPacket(Math.max(1, deadline - Date.now()))
    } catch (e) {
      if (video && e instanceof TimeoutError) break // video-only
      const what = audio ? 'no video' : (e as Error).message
      throw new Error(`xiaomi: probe: ${what}`)
    }

    const vcodec = videoCodecOf(pkt.codecId)
    if (vcodec && !video && hasParameterSets(vcodec, pkt.payload)) {
      video = { codec: vcodec }
      if (wantAudio && !audio) {
        deadline = Math.min(deadline, Date.now() + audioGraceMs)
      }
    }
    if (!audio) audio = audioOf(pkt)

    // Keep frames from the first keyframe on, so consumers start instantly.
    if (video) {
      const frame = packetToFrame(pkt)
      if (frame && (frame.kind === 'video' || frames.length)) frames.push(frame)
    }

    if (video && (audio || !wantAudio)) break
  }

  return { info: { video: video!, audio: wantAudio ? audio : undefined }, frames }
}

export class MissSession extends CameraSession {
  readonly format = 'xiaomi/miss'
  readonly info: MediaInfo
  readonly speaker?: SpeakerInfo
  readonly client: MissClient
  private log: Logger
  private speakerCodecId = 0
  private started = false

  constructor(
    client: MissClient,
    info: MediaInfo,
    pending: MediaFrame[],
    log: Logger,
  ) {
    super()
    this.client = client
    this.info = info
    this.pending = pending
    this.log = log

    const special = modelSpeakerCodec(client.model)
    const a = info.audio
    if (a?.codec === 'pcma' || a?.codec === 'pcmu') {
      if (special === codecPCM) {
        this.speaker = { codec: 'pcml', sampleRate: 8000, channels: 1, frameMs: 40 }
        this.speakerCodecId = codecPCM
      } else {
        this.speaker = { codec: a.codec, sampleRate: 8000, channels: 1, frameMs: 40 }
        this.speakerCodecId = a.codec === 'pcma' ? codecPCMA : codecPCMU
      }
    } else if (a?.codec === 'opus') {
      // Known cameras send 40 ms packets; C300 requires 40 ms on the way back.
      this.speaker = {
        codec: 'opus',
        sampleRate: 48000,
        channels: 1,
        frameMs: special === codecOPUS ? 40 : 20,
      }
      this.speakerCodecId = codecOPUS
    }
  }

  get protocol() {
    return this.client.conn.protocol
  }

  get remoteAddress() {
    return this.client.conn.remoteAddress
  }

  get userAgent() {
    return this.client.version
  }

  async startSpeaker() {
    if (!this.speaker) throw new Error('miss: two-way audio not supported')
    await this.client.startSpeaker()
    // go2rtc waits a second before sending audio.
    await sleep(1000)
  }

  writeSpeaker(data: Buffer) {
    if (!this.speakerCodecId) {
      return Promise.reject(new Error('miss: two-way audio not supported'))
    }
    return this.client.writeAudio(this.speakerCodecId, data)
  }

  start() {
    if (this.started) return
    this.started = true
    const pending = this.pending
    this.pending = []
    for (const f of pending) this.emit('frame', f)
    void this.loop()
  }

  private async loop() {
    while (!this.closed) {
      let pkt: MissPacket
      try {
        pkt = await this.client.readPacket(10000)
      } catch (e: any) {
        // Free the camera slot right away.
        if (!this.closed) {
          this.log.debug(`miss: read error: ${e.message}`)
          this.close(e)
        }
        return
      }
      const frame = packetToFrame(pkt)
      if (frame) this.emit('frame', frame)
    }
  }

  protected onClose() {
    const conn = this.client.conn
    const stop = this.client.stopMedia().catch(() => {})
    void Promise.race([stop, sleep(1000)]).finally(() => conn.close())
  }
}

export async function dialMiss(
  params: DialParams,
  options: StreamOptions = {},
  log: Logger = silentLogger,
): Promise<MissSession> {
  if (!params.device_public || !params.client_private) {
    throw new Error('miss: missing keys')
  }
  // 1. Check that the shared key can be created.
  const key = calcSharedKey(params.device_public, params.client_private)

  // 2. Check that the vendor is supported.
  let conn: Transport
  switch (params.vendor) {
    case 'cs2':
      conn = await dialCS2(params.host, options.transport ?? '', log)
      break
    case 'tutk':
      conn = await dialTutk(params.host, params.uid ?? '', 'Miss', 'client', log)
      break
    default:
      throw new Error(`miss: unsupported vendor ${params.vendor}`)
  }

  const client = new MissClient(conn, key, params.model, params.subdid ?? '')
  try {
    await client.login(params.client_public ?? '', params.sign ?? '')
    const audio = options.audio === false ? '0' : '1'
    await client.startMedia(options.channel ?? '', options.subtype ?? '', audio)
    const { info, frames } = await probe(
      client,
      audio !== '0',
      options.probeTimeoutMs ?? 15000,
    )
    log.debug(
      `miss: ${conn.protocol} ${client.version} video=${info.video.codec}` +
        (info.audio ? ` audio=${info.audio.codec}/${info.audio.sampleRate}` : ''),
    )
    return new MissSession(client, info, frames, log)
  } catch (e) {
    conn.close()
    throw e
  }
}
