// Minimal MiPush channel client, used only to obtain a MiPush regId:
// connect -> CONN challenge -> BIND -> registration SECMSG -> regId.
// The wire format is in codec.ts.
import { randomBytes } from 'node:crypto'
import { connect as netConnect, type Socket } from 'node:net'
import type { Logger } from '../../types.ts'
import { silentLogger } from '../../types.ts'
import {
  bindSig,
  decodeBlob,
  deriveConnKey,
  DOMAIN,
  encodeBindHeader,
  encodeBlob,
  encodeConnConfig,
  encodeContainer,
  encodeFrame,
  encodeHeader,
  encodeRegistration,
  MAGIC,
  nextPacketId,
  parseBindResult,
  parseConnResponse,
  parseRegistrationResult,
  PUSH_SDK_VERSION_CODE,
  PUSH_SDK_VERSION_NAME,
  rc4,
  secmsgKey,
  VERSION,
  type ParsedBlob,
  type RegistrationResult,
} from './codec.ts'

export const CHANNEL_HOST = 'app.chat.global.xiaomi.net'
export const CHANNEL_PORT = 443

export interface MiPushChannelOptions {
  deviceId: string
  host?: string
  port?: number
  log?: Logger
  timeoutMs?: number
}

interface Waiter {
  onBlob(blob: ParsedBlob): void
  fail(e: Error): void
}

export class MiPushChannel {
  private socket?: Socket
  private pending: Buffer = Buffer.alloc(0)
  private connKey: Buffer | null = null
  private challenge?: string
  private waiters = new Set<Waiter>()
  private opts: MiPushChannelOptions
  private log: Logger

  constructor(opts: MiPushChannelOptions) {
    this.opts = opts
    this.log = opts.log ?? silentLogger
  }

  /** Opens the socket and completes the CONN handshake; resolves with the challenge. */
  async connect(): Promise<string> {
    const { host = CHANNEL_HOST, port = CHANNEL_PORT, timeoutMs = 20000, deviceId } = this.opts
    const socket = netConnect({ host, port }, () => {
      socket.setNoDelay(true)
      this.log.debug(`mipush: TCP connected to ${host}:${port}`)
      const header = encodeHeader({ cmd: 'CONN', fromDomain: DOMAIN, id: nextPacketId() })
      this.send(encodeBlob(2, header, encodeConnConfig(deviceId)))
    })
    this.socket = socket
    socket.on('data', (chunk: Buffer) => {
      try {
        this.receive(chunk)
      } catch (e) {
        this.fail(e as Error)
      }
    })
    socket.on('error', (e) => this.fail(e))
    socket.on('close', () => this.fail(new Error('mipush: socket closed')))

    try {
      return await this.waitFor('channel handshake', timeoutMs, (blob) => {
        if (blob.header.cmd !== 'CONN') return undefined
        const { challenge, host: h } = parseConnResponse(blob.payload)
        if (!challenge) throw new Error('mipush: CONN response had no challenge')
        // Set synchronously: every frame after this one is encrypted.
        this.challenge = challenge
        this.connKey = deriveConnKey(challenge, deviceId)
        this.log.info(`mipush: connected, challenge received (host=${h ?? '?'})`)
        return challenge
      })
    } catch (e) {
      this.close()
      throw e
    }
  }

  bind(acct: {
    chid: string
    userId: string
    token: string
    security: string
    resource: string
    clientAttrs?: string
    cloudAttrs?: string
  }): Promise<void> {
    if (!this.challenge) throw new Error('mipush: bind before connect')
    const id = nextPacketId()
    const { clientAttrs = '', cloudAttrs = '' } = acct
    const method = 'XMPUSH-PASS'
    const sig = bindSig(
      method,
      {
        challenge: this.challenge,
        chid: acct.chid,
        client_attrs: clientAttrs,
        cloud_attrs: cloudAttrs,
        from: `${acct.userId}@${DOMAIN}/${acct.resource}`,
        id,
        kick: '0',
        to: DOMAIN,
        token: acct.token,
      },
      acct.security,
    )
    const header = encodeHeader({
      chid: Number(acct.chid),
      fromUser: acct.userId,
      fromDomain: DOMAIN,
      fromResource: acct.resource,
      cmd: 'BIND',
      id,
    })
    const payload = encodeBindHeader({ token: acct.token, kick: '0', method, clientAttrs, cloudAttrs, sig })
    this.send(encodeBlob(2, header, payload))

    return this.waitFor('bind', 15000, (blob) => {
      if (blob.header.cmd !== 'BIND' || blob.header.chid !== Number(acct.chid)) return undefined
      const res = parseBindResult(blob.payload)
      this.log.info(`mipush: bind response ${JSON.stringify(res)}`)
      if (!res.ok) throw new Error(`mipush: bind failed (${res.error ?? 'unknown'})`)
      return true
    }).then(() => undefined)
  }

  /** Registers the app on the bound channel; resolves with the MiPush regId. */
  register(acct: {
    chid: string
    userId: string
    resource: string
    security: string
    appId: string
    appKey: string
    packageName: string
    regSecret: string
    appVersion?: string
  }): Promise<string> {
    const id = nextPacketId()
    const registration = encodeRegistration({
      id: randomBytes(16).toString('hex'),
      appId: acct.appId,
      token: acct.appKey,
      deviceId: acct.regSecret,
      packageName: acct.packageName,
      appVersion: acct.appVersion,
      pushSdkVersionName: PUSH_SDK_VERSION_NAME,
      pushSdkVersionCode: PUSH_SDK_VERSION_CODE,
      appVersionCode: 1,
      reason: 2,
    })
    const container = encodeContainer(1, registration, acct.appId, acct.packageName, acct.userId, acct.resource)
    const header = encodeHeader({
      chid: Number(acct.chid),
      fromUser: acct.userId,
      fromDomain: DOMAIN,
      fromResource: acct.resource,
      cmd: 'SECMSG',
      appid: 'message',
      id,
      cipher: 1,
    })
    this.send(encodeBlob(1, header, rc4(secmsgKey(acct.security, id), container)))

    return this.waitFor('registration', 20000, (blob) => {
      if (blob.header.cmd !== 'SECMSG' || blob.header.chid !== Number(acct.chid)) return undefined
      let result: RegistrationResult
      try {
        result = parseRegistrationResult(rc4(secmsgKey(acct.security, blob.header.id), blob.payload))
      } catch (e) {
        // Some other SECMSG; keep waiting for the registration result.
        this.log.debug(`mipush: SECMSG not a registration result: ${(e as Error).message}`)
        return undefined
      }
      if (result.regId === undefined && result.errorCode === undefined) return undefined
      this.log.info(`mipush: registration result ${JSON.stringify({ ...result, errorCode: result.errorCode?.toString() })}`)
      if (!result.regId) {
        throw new Error(`mipush: registration failed (code ${result.errorCode}, ${result.reason ?? '?'})`)
      }
      return result.regId
    })
  }

  close() {
    this.socket?.destroy()
  }

  private send(blob: Buffer) {
    this.socket!.write(encodeFrame(blob, this.connKey))
  }

  /** Splits the stream into frames and hands each decoded blob to the waiters. */
  private receive(chunk: Buffer) {
    this.pending = Buffer.concat([this.pending, chunk])
    while (this.pending.length >= 8) {
      if (this.pending.readUInt16BE(0) !== MAGIC || this.pending.readUInt16BE(2) !== VERSION) {
        throw new Error('mipush: malformed frame (bad magic/version)')
      }
      const blobLen = this.pending.readInt32BE(4)
      const total = 8 + blobLen + 4
      if (this.pending.length < total) break
      const body = this.pending.subarray(8, 8 + blobLen)
      this.pending = this.pending.subarray(total)
      // Frames too short to hold a blob are control frames; nothing to dispatch.
      if (blobLen < 8) continue
      const blob = decodeBlob(this.connKey ? rc4(this.connKey, body) : body)
      this.log.debug(`mipush: RCV cmd=${blob.header.cmd} chid=${blob.header.chid ?? 0} id=${blob.header.id}`)
      for (const w of [...this.waiters]) w.onBlob(blob)
    }
  }

  private fail(e: Error) {
    for (const w of [...this.waiters]) w.fail(e)
  }

  /**
   * Resolves with the first non-undefined value `match` returns for an incoming
   * blob. Rejects if `match` throws, on timeout, or when the socket fails.
   */
  private waitFor<T>(what: string, timeoutMs: number, match: (blob: ParsedBlob) => T | undefined): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const settle = (fn: () => void) => {
        clearTimeout(timer)
        this.waiters.delete(waiter)
        fn()
      }
      const waiter: Waiter = {
        onBlob: (blob) => {
          try {
            const value = match(blob)
            if (value !== undefined) settle(() => resolve(value))
          } catch (e) {
            settle(() => reject(e))
          }
        },
        fail: (e) => settle(() => reject(e)),
      }
      const timer = setTimeout(() => waiter.fail(new Error(`mipush: ${what} timed out`)), timeoutMs)
      this.waiters.add(waiter)
    })
  }
}
