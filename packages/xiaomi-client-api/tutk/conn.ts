// Port of go2rtc pkg/tutk/conn.go and session0.go
import dgram from 'node:dgram'
import type { Logger, Transport } from '../types.ts'
import { silentLogger } from '../types.ts'
import { ClosedError, TimeoutError } from '../util/queue.ts'
import { reverseTransCodePartial, transCodePartial } from './crypto.ts'
import { genSessionId } from './helpers.ts'
import type { Session } from './session.ts'
import {
  magic,
  msgCh5,
  msgCommandAck,
  msgError,
  msgPing,
  msgUnknown,
  msgUnknownCh1c,
  msgUnknownPing,
  sdkVersion,
  Session16,
  Session25,
} from './session.ts'

// Default port for listening incoming LAN connections.
// Important. It's not using for real connection.
const defaultPort = 32761
const remotePort = 10001
const dialTimeoutMs = 5000

const stageBroadcast = 1
const stageDirect = 2
const stageGetPublicIP = 3
const stageGetRemoteIP = 4
const stageRemoteReq = 5
const stageRemoteAck = 6
const stageRemoteOK = 7

export function connectByUID(stage: number, uid: string, sid8: Buffer): Buffer {
  let b: Buffer

  switch (stage) {
    case stageBroadcast:
    case stageDirect:
      b = Buffer.alloc(68)
      Buffer.from([0x01, 0x06, 0x21]).copy(b, 8)
      sdkVersion.copy(b, 52)
      sid8.copy(b, 56)
      b[64] = stage // 1 or 2
      break
    case stageGetPublicIP:
      b = Buffer.alloc(54)
      Buffer.from([0x07, 0x10, 0x18]).copy(b, 8)
      break
    case stageGetRemoteIP:
      b = Buffer.alloc(112)
      Buffer.from([0x03, 0x02, 0x34]).copy(b, 8)
      sid8.copy(b, 100)
      b[108] = stageDirect
      break
    case stageRemoteReq:
      b = Buffer.alloc(52)
      Buffer.from([0x01, 0x04, 0x33]).copy(b, 8)
      sid8.copy(b, 36)
      sdkVersion.copy(b, 48)
      break
    case stageRemoteAck:
      b = Buffer.alloc(44)
      Buffer.from([0x02, 0x04, 0x33]).copy(b, 8)
      sid8.copy(b, 36)
      break
    case stageRemoteOK:
      b = Buffer.alloc(52)
      Buffer.from([0x04, 0x04, 0x33]).copy(b, 8)
      sid8.copy(b, 36)
      sdkVersion.copy(b, 48)
      break
    default:
      throw new Error(`tutk: unknown stage ${stage}`)
  }

  magic.copy(b)
  b[3] = 0x02 // connection stage
  b.writeUInt16LE(b.length - 16, 4)
  b.write(uid, 16, Math.max(0, b.length - 16), 'latin1')
  return b
}

function indexIs(res: Buffer, needle: number[], at: number) {
  return res.indexOf(Buffer.from(needle)) === at
}

function parseHost(host: string): { ip: string; port: number } {
  // "1.2.3.4" or "1.2.3.4:5678"
  const m = /^(.+):(\d+)$/.exec(host)
  if (m && !m[1].includes(':')) return { ip: m[1], port: Number(m[2]) }
  return { ip: host, port: defaultPort }
}

export async function dialTutk(
  host: string,
  uid: string,
  username: string,
  password: string,
  log: Logger = silentLogger,
): Promise<TutkConn> {
  const { ip, port } = parseHost(host)
  const conn = new TutkConn(ip, port, log)
  try {
    await conn.bind()
    const sid = genSessionId()
    const deadline = Date.now() + dialTimeoutMs

    if (port !== remotePort) {
      await conn.connectDirect(uid, sid, deadline)
    } else {
      await conn.connectRemote(uid, sid, deadline)
    }

    conn.session = conn.ver[0] >= 25 ? new Session25(conn, sid) : new Session16(conn, sid)

    await conn.clientStart(username, password, deadline)
    conn.startWorker()
    return conn
  } catch (e) {
    conn.close(e as Error)
    throw e
  }
}

type Matcher = { ok: (res: Buffer) => boolean; resolve: (res: Buffer) => void }

export class TutkConn implements Transport {
  readonly protocol = 'tutk+udp'
  ip: string
  port: number
  session!: Session
  ver: number[] = []

  private socket = dgram.createSocket('udp4')
  private log: Logger
  private matcher?: Matcher
  private workerStarted = false
  private closedFlag = false
  private err?: Error
  private cmdChain: Promise<void> = Promise.resolve()
  private cmdAck?: () => void

  constructor(ip: string, port: number, log: Logger) {
    this.ip = ip
    this.port = port
    this.log = log
    this.socket.on('message', (msg, rinfo) => this.onMessage(msg, rinfo))
    this.socket.on('error', (err) => this.close(new Error(`tutk: ${err.message}`)))
  }

  get closed() {
    return this.closedFlag
  }

  get remoteAddress() {
    return `${this.ip}:${this.port}`
  }

  get version() {
    const v = this.ver
    if (v.length === 1) return `TUTK/${v[0]}`
    return `TUTK/${v[0]} SDK ${v[1]}.${v[2]}.${v[3]}.${v[4]}`
  }

  bind() {
    return new Promise<void>((resolve, reject) => {
      this.socket.once('error', reject)
      this.socket.bind(0, () => {
        this.socket.off('error', reject)
        resolve()
      })
    })
  }

  /** Sends a (decoded) datagram to the camera. */
  write(b: Buffer) {
    if (this.closedFlag) return
    this.socket.send(transCodePartial(b), this.port, this.ip)
  }

  private onMessage(raw: Buffer, rinfo: dgram.RemoteInfo) {
    if (this.closedFlag) return
    if (rinfo.address !== this.ip || raw.length < 16) return // skip messages from another IP
    if (this.port !== rinfo.port) this.port = rinfo.port

    const msg = reverseTransCodePartial(raw)

    if (this.matcher) {
      if (this.matcher.ok(msg)) this.matcher.resolve(msg)
      return
    }
    if (!this.workerStarted) return

    switch (this.handleMsg(msg)) {
      case msgUnknown:
        this.log.debug(`tutk: unknown msg: ${msg.toString('hex')}`)
        break
      case msgError:
        this.close(new Error('tutk: receive queue overflow'))
        break
      case msgCommandAck:
        this.cmdAck?.()
        break
    }
  }

  handleMsg(msg: Buffer): number {
    // off sample
    // 0   0402      tutk magic
    // 2   120a      tutk version (120a, 190a...)
    // 4   0800      msg size = len(b)-16
    // 6   0000      channel seq
    // 8   28041200  msg type
    // 14  0100      channel (not all msg)
    // 28  0700      msg data (not all msg)
    switch (msg[8]) {
      case 0x08: {
        const ch = msg[14]
        switch (ch) {
          case 0:
          case 1:
            return this.session.sessionRead(ch, msg.subarray(Math.min(28, msg.length)))
          case 5:
            if (msg.length === 48) {
              this.write(msgAckCh5(msg))
              return msgCh5
            }
            break
          case 0x1c:
            return msgUnknownCh1c
        }
        break
      }
      case 0x18:
        return msgUnknownPing
      case 0x28:
        if (msg.length === 24) {
          this.write(msgAckPing(msg))
          return msgPing
        }
        break
    }
    return msgUnknown
  }

  /** Resends req every second until ok(res) or the deadline. */
  private writeAndWait(deadline: number, ok: (res: Buffer) => boolean, ...req: Buffer[]) {
    return new Promise<Buffer>((resolve, reject) => {
      const send = () => {
        for (const b of req) this.write(b)
      }
      const finish = (err?: Error, res?: Buffer) => {
        clearInterval(interval)
        clearTimeout(timer)
        this.matcher = undefined
        if (err) reject(err)
        else resolve(res!)
      }
      const interval = setInterval(send, 1000)
      const timer = setTimeout(
        () => finish(new TimeoutError('tutk: handshake timeout')),
        Math.max(0, deadline - Date.now()),
      )
      this.matcher = { ok, resolve: (res) => finish(undefined, res) }
      send()
    })
  }

  async connectDirect(uid: string, sid: Buffer, deadline: number) {
    const res = await this.writeAndWait(
      deadline,
      (r) => indexIs(r, [0x02, 0x06, 0x12, 0x00], 8),
      connectByUID(stageBroadcast, uid, sid),
    )
    const n = res.length // should be 200
    this.ver = [res[2], res[n - 13], res[n - 14], res[n - 15], res[n - 16]]
    this.write(connectByUID(stageDirect, uid, sid))
  }

  async connectRemote(uid: string, sid: Buffer, deadline: number) {
    let res = await this.writeAndWait(
      deadline,
      (r) => indexIs(r, [0x01, 0x03, 0x43], 8),
      connectByUID(stageGetRemoteIP, uid, sid),
    )

    // Read real IP from cloud server response.
    this.ip = `${res[40]}.${res[41]}.${res[42]}.${res[43]}`
    this.port = res.readUInt16BE(38)

    res = await this.writeAndWait(
      deadline,
      (r) => indexIs(r, [0x04, 0x04, 0x33], 8),
      connectByUID(stageRemoteAck, uid, sid),
    )

    if (res.length === 52) {
      this.ver = [res[2], res[51], res[50], res[49], res[48]]
    } else {
      this.ver = [res[2]]
    }

    this.write(connectByUID(stageRemoteOK, uid, sid))
  }

  async clientStart(username: string, password: string, deadline: number) {
    await this.writeAndWait(
      deadline,
      (r) => r.length >= 84 && r[28] === 0 && (r[29] === 0x14 || r[29] === 0x21),
      this.session.clientStart(0, username, password),
      this.session.clientStart(1, username, password),
    )
  }

  startWorker() {
    this.workerStarted = true
  }

  async readCommand(timeoutMs?: number) {
    const buf = await this.session.rawCmd.pop(timeoutMs)
    return { cmd: buf.readUInt32LE(0), data: buf.subarray(4) }
  }

  writeCommand(cmd: number, data: Buffer): Promise<void> {
    const run = () => this.doWriteCommand(cmd, data)
    const p = this.cmdChain.then(run, run)
    this.cmdChain = p.catch(() => {})
    return p
  }

  private async doWriteCommand(ctrlType: number, ctrlData: Buffer) {
    if (this.closedFlag) throw this.error()

    const buf = this.session.sendIOCtrl(ctrlType, ctrlData)

    for (let attempt = 0; attempt < 5; attempt++) {
      let resolveAck!: (acked: boolean) => void
      const acked = new Promise<boolean>((r) => (resolveAck = r))
      const timer = setTimeout(() => resolveAck(false), 1000)
      this.cmdAck = () => resolveAck(true)

      this.session.sessionWrite(0, buf)

      const ok = await acked
      clearTimeout(timer)
      this.cmdAck = undefined
      if (this.closedFlag) throw this.error()
      if (ok) return
    }

    throw new Error(`tutk: can't send command ${ctrlType}`)
  }

  async readPacket(timeoutMs?: number) {
    const [hdr, payload] = await this.session.rawPkt.pop(timeoutMs)
    return { hdr, payload }
  }

  async writePacket(hdr: Buffer, payload: Buffer) {
    if (this.closedFlag) throw this.error()
    const buf = this.session.sendFrameData(hdr, payload)
    if (!buf) throw new Error('tutk: sending media is not supported by this session')
    this.session.sessionWrite(1, buf)
  }

  private error() {
    return this.err ?? new ClosedError('tutk: connection closed')
  }

  close(err?: Error) {
    if (this.closedFlag) return
    this.closedFlag = true
    this.err = err
    this.cmdAck?.()
    this.session?.close(this.error())
    try {
      this.socket.close()
    } catch {
      // already closed
    }
  }
}

function msgAckPing(msg: Buffer): Buffer {
  // <- [24] 0402120a 08000000 28041200 000000005b0d4202070aa8c0
  // -> [24] 04021a0a 08000000 27042100 000000005b0d4202070aa8c0
  msg[8] = 0x27
  msg[10] = 0x21
  return msg
}

function msgAckCh5(msg: Buffer): Buffer {
  // <- [48] 0402190a 20000400 07042100 7ecc05000c0000007ecc93c456c2561f 5a97c2f101050000000000000000000000010000
  // -> [48] 0402190a 20000400 08041200 7ecc05000c0000007ecc93c456c2561f 5a97c2f141050000000000000000000000010000
  msg[8] = 0x07
  msg[10] = 0x21
  msg[32] = 0x41
  return msg
}

// Unused stages kept for completeness with go2rtc.
export const stages = { stageGetPublicIP, stageRemoteReq }
