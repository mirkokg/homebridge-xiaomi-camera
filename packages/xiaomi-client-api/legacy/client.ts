// Port of go2rtc pkg/xiaomi/legacy/client.go
import { calcSharedKey, decode, decodeNonce } from '../crypto.ts'
import type { DialParams } from '../session.ts'
import type { Logger } from '../types.ts'
import { silentLogger } from '../types.ts'
import { CodecH264, CodecH265 } from '../tutk/codec.ts'
import type { TutkConn } from '../tutk/conn.ts'
import { dialTutk } from '../tutk/conn.ts'
import { xxteaDecrypt } from '../tutk/crypto.ts'
import { icam } from '../tutk/helpers.ts'

export const ModelAqaraG2 = 'lumi.camera.gwagl01'
export const ModelIMILABA1 = 'chuangmi.camera.ipc019e'
export const ModelLoockV1 = 'loock.cateye.v01'
export const ModelXiaobai = 'chuangmi.camera.xiaobai'
export const ModelXiaofang = 'isa.camera.isc5'
/** Supports miss format for new fw and legacy format for old fw. */
export const ModelMijia = 'chuangmi.camera.v2'
/** Supports miss format for new fw and legacy format for old fw. */
export const ModelDafang = 'isa.camera.df3'

/** Models known to use only the legacy format (go2rtc `legacy.Supported`). */
export function isLegacyModel(model: string) {
  switch (model) {
    case ModelAqaraG2:
    case ModelIMILABA1:
    case ModelLoockV1:
    case ModelXiaobai:
    case ModelXiaofang:
      return true
  }
  return false
}

const cmdVideoStart = 0x01ff
const cmdVideoStop = 0x02ff
const cmdAudioStart = 0x0300
export const cmdAudioStop = 0x0301
const cmdStreamCtrlReq = 0x0320

const commandTimeoutMs = 5000

export class LegacyClient {
  conn: TutkConn
  key?: Buffer
  model: string

  constructor(conn: TutkConn, model: string, key?: Buffer) {
    this.conn = conn
    this.model = model
    this.key = key
  }

  get version() {
    return `${this.conn.version} (${this.model})`
  }

  async readPacket(timeoutMs?: number): Promise<{ hdr: Buffer; payload: Buffer }> {
    const { hdr, payload } = await this.conn.readPacket(timeoutMs)
    if (!this.key) return { hdr, payload }
    const decoded = decodePayload(this.model, hdr[0], payload, this.key)
    return { hdr, payload: decoded ?? Buffer.alloc(0) }
  }

  writeCommand(ctrlType: number, data: Buffer) {
    return this.conn.writeCommand(ctrlType, data)
  }

  writeCommandJSON(ctrlType: number, json: string) {
    return this.conn.writeCommand(ctrlType, Buffer.from(json))
  }

  async startMedia(video: string, _audio = ''): Promise<void> {
    switch (this.model) {
      case ModelAqaraG2: {
        // 0 - 1920x1080, 1 - 1280x720, 2 - ?
        switch (video) {
          case '':
          case 'fhd':
            video = '0'
            break
          case 'hd':
            video = '1'
            break
          case 'sd':
            video = '2'
            break
        }
        return joinErrors([
          () => this.writeCommandJSON(cmdVideoStart, '{}'),
          () => this.writeCommandJSON(0x0605, `{"channel":${video}}`),
          () => this.writeCommandJSON(0x0704, '{}'), // don't know why
        ])
      }

      case ModelIMILABA1:
      case ModelMijia:
        // 0 - auto, 1 - low, 3 - hd
        switch (video) {
          case '':
          case 'hd':
            video = '3'
            break
          case 'sd':
            video = '1' // 2 is also low quality
            break
          case 'auto':
            video = '0'
            break
        }
        // quality after start
        return joinErrors([
          () => this.writeCommandJSON(cmdAudioStart, '{}'),
          () => this.writeCommandJSON(cmdVideoStart, '{}'),
          () => this.writeCommandJSON(cmdStreamCtrlReq, `{"videoquality":${video}}`),
        ])

      case ModelXiaobai: {
        // 00030000 7b7d  audio on
        // 01030000 7b7d  audio off
        // 20030000 0000000001000000  fhd (1920x1080)
        // 20030000 0000000002000000  hd (1280x720)
        // 20030000 0000000004000000  low (640x360)
        // 20030000 00000000ff000000  auto (1920x1080)
        // ff010000 7b7d  video tart
        // ff020000 7b7d  video stop
        let b = 0
        switch (video) {
          case '':
          case 'fhd':
            b = 1
            break
          case 'hd':
            b = 2
            break
          case 'sd':
            b = 4
            break
          case 'auto':
            b = 0xff
            break
        }
        // quality before start
        return joinErrors([
          () => this.writeCommandJSON(cmdAudioStart, '{}'),
          () => this.writeCommand(cmdStreamCtrlReq, Buffer.from([0, 0, 0, 0, b, 0, 0, 0])),
          () => this.writeCommandJSON(cmdVideoStart, '{}'),
        ])
      }

      case ModelDafang:
      case ModelXiaofang:
        // Bitrate commands are commented out in go2rtc; the stream starts after login.
        return
    }

    throw new Error(`xiaomi: unsupported model: ${this.model}`)
  }

  stopMedia(): Promise<void> {
    return joinErrors([
      () => this.writeCommandJSON(cmdVideoStop, '{}'),
      () => this.writeCommand(cmdVideoStop, Buffer.alloc(8)),
    ])
  }

  close(err?: Error) {
    this.conn.close(err)
  }
}

/** Runs every step even if one fails (like Go errors.Join), then throws the joined error. */
async function joinErrors(steps: (() => Promise<void>)[]) {
  const errors: Error[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (e) {
      errors.push(e as Error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new Error(errors.map((e) => e.message).join('\n'))
}

export async function newLegacyClient(params: DialParams, log: Logger = silentLogger): Promise<LegacyClient> {
  const model = params.model

  let username: string
  let password = ''
  let key: Buffer | undefined

  if (params.sign) {
    // Legacy with encryption
    key = calcSharedKey(params.device_public ?? '', params.client_private ?? '')
    username = `{"public_key":"${params.client_public ?? ''}","sign":"${params.sign}","account":"admin"}`
  } else if (model === ModelMijia || model === ModelXiaobai) {
    username = 'admin'
    password = params.password ?? ''
  } else if (model === ModelDafang || model === ModelXiaofang) {
    username = 'admin'
  } else {
    throw new Error(`xiaomi: unsupported model: ${model}`)
  }

  const conn = await dialTutk(params.host, params.uid ?? '', username, password, log)

  if (model === ModelDafang || model === ModelXiaofang) {
    try {
      await xiaofangLogin(conn, params.password ?? '')
    } catch (e) {
      conn.close(e as Error)
      throw e
    }
  }

  return new LegacyClient(conn, model, key)
}

async function xiaofangLogin(conn: TutkConn, password: string) {
  await conn.writeCommand(0x0100, icam(0x0400be)) // ask login

  const { data } = await conn.readCommand(commandTimeoutMs) // login request
  if (data.length < 24 + 16) throw new Error('xiaomi: xiaofang login: short response')

  const enc = Buffer.from(data.subarray(24)) // data[23] == 3
  // XXTEA needs a 16 byte key; go2rtc expects the cloud password to be at least that long.
  const key = Buffer.alloc(16)
  Buffer.from(password).copy(key)
  xxteaDecrypt(enc, enc, key)

  const resp = Buffer.concat([enc, Buffer.from([0, 0, 0, 0, 1, 1, 1])])
  await conn.writeCommand(0x0100, icam(0x0400c0, ...resp)) // login response

  await conn.readCommand(commandTimeoutMs)
}

export function decodePayload(model: string, codec: number, payload: Buffer, key: Buffer): Buffer | undefined {
  if (model === ModelAqaraG2 && (codec === CodecH265 || codec === CodecH264)) {
    return decodeVideo(payload, key)
  }
  // ModelAqaraG2: audio AAC
  // ModelIMILABA1: video HEVC, audio PCMA
  return decode(payload, key)
}

/** Aqara G2 partial video encryption. Returns undefined for frames that should be skipped. */
export function decodeVideo(data: Buffer, key: Buffer): Buffer | undefined {
  if (data.length >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 1) {
    return data
  }

  if (data.length < 9) return undefined
  if (data[8] === 0) return data

  if (data[8] !== 1) {
    // Support could be added, but I haven't seen such cameras.
    throw new Error('xiaomi: unsupported encryption')
  }

  if (data.length < 17) return undefined
  const nonce8 = data.subarray(0, 8)
  const i1 = data.readUInt32LE(9)
  const i2 = data.readUInt32LE(13)
  data = data.subarray(17)
  if (i1 + i2 > data.length) return undefined
  const src = data.subarray(i1, i1 + i2)

  for (let i = 32; i + 16 < src.length; i += 160) {
    const dst = decodeNonce(src.subarray(i, i + 16), nonce8, key)
    dst.copy(src, i) // copy result in same place
  }

  return data
}
