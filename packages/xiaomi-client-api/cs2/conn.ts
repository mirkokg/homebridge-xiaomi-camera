// Port of go2rtc pkg/xiaomi/miss/cs2/conn.go (CS2 P2P, LAN only).
import dgram from 'node:dgram'
import net from 'node:net'
import { isIP } from 'node:net'
import type { Logger, Transport } from '../types.ts'
import { silentLogger } from '../types.ts'
import { AsyncQueue, ClosedError, TimeoutError } from '../util/queue.ts'

export const CS2_PORT = 32108

const magic = 0xf1
const magicDrw = 0xd1
const magicTCP = 0x68
const msgLanSearch = 0x30
const msgPunchPkt = 0x41
const msgP2PRdyUDP = 0x42
const msgP2PRdyTCP = 0x43
const msgDrw = 0xd0
const msgDrwAck = 0xd1
const msgPing = 0xe0
const msgPong = 0xe1
const msgClose = 0xf0
const msgCloseAck = 0xf1

const HDR_SIZE = 32
const DATA_CHANNELS = 4

/** Minimal datagram/stream abstraction used by the worker. */
interface Link {
  readonly isTCP: boolean
  readonly remoteAddress: string
  write(b: Buffer): void
  onMessage(cb: (b: Buffer) => void): void
  onError(cb: (e: Error) => void): void
  close(): void
}

export function splitHostPort(host: string, defPort: number) {
  if (isIP(host)) return { address: host, port: defPort }
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(host)
  if (m) return { address: m[1], port: Number(m[2]) }
  return { address: host, port: defPort }
}

class UdpLink implements Link {
  readonly isTCP = false
  socket: dgram.Socket
  address: string
  port: number
  private messageCb?: (b: Buffer) => void

  constructor(socket: dgram.Socket, address: string, port: number) {
    this.socket = socket
    this.address = address
    this.port = port
    socket.on('message', (msg, rinfo) => {
      // Same filter as go2rtc: from the camera IP, or any packet >= 8 bytes.
      if (rinfo.address === this.address || msg.length >= 8) {
        this.messageCb?.(msg)
      }
    })
  }

  get remoteAddress() {
    return `${this.address}:${this.port}`
  }

  write(b: Buffer) {
    this.socket.send(b, this.port, this.address)
  }

  onMessage(cb: (b: Buffer) => void) {
    this.messageCb = cb
  }

  onError(cb: (e: Error) => void) {
    this.socket.on('error', cb)
    this.socket.on('close', () => cb(new ClosedError('cs2: socket closed')))
  }

  close() {
    try {
      this.socket.close()
    } catch {
      // already closed
    }
  }
}

/** Framing: 2 byte BE size, 0x68, 5 zero bytes, then the CS2 message. */
class TcpLink implements Link {
  readonly isTCP = true
  socket: net.Socket
  remoteAddress: string
  private buf: Buffer = Buffer.alloc(0)
  private messageCb?: (b: Buffer) => void

  constructor(socket: net.Socket, remoteAddress: string) {
    this.socket = socket
    this.remoteAddress = remoteAddress
    socket.setNoDelay(true)
    socket.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
      while (this.buf.length >= 8) {
        const n = this.buf.readUInt16BE(0)
        if (this.buf.length < 8 + n) break
        const msg = Buffer.from(this.buf.subarray(8, 8 + n))
        this.buf = this.buf.subarray(8 + n)
        this.messageCb?.(msg)
      }
    })
  }

  write(b: Buffer) {
    const out = Buffer.alloc(8 + b.length)
    out.writeUInt16BE(b.length, 0)
    out[2] = magicTCP
    b.copy(out, 8)
    this.socket.write(out)
  }

  onMessage(cb: (b: Buffer) => void) {
    this.messageCb = cb
  }

  onError(cb: (e: Error) => void) {
    this.socket.on('error', cb)
    this.socket.on('close', () => cb(new ClosedError('cs2: socket closed')))
  }

  close() {
    this.socket.destroy()
  }
}

/**
 * Data channel with reordering (UDP) and length-prefixed message splitting.
 * Port of go2rtc dataChannel.
 */
export class DataChannel {
  private waitSeq = 0
  private pushBuf?: Map<number, Buffer>
  private pushSize: number
  private waitData = Buffer.alloc(0)
  private waitSize = 0
  popBuf: AsyncQueue<Buffer>

  constructor(pushSize: number, popBuf: AsyncQueue<Buffer>) {
    this.pushSize = pushSize
    if (pushSize > 0) this.pushBuf = new Map()
    this.popBuf = popBuf
  }

  push(b: Buffer) {
    this.waitData = this.waitData.length
      ? Buffer.concat([this.waitData, b])
      : Buffer.from(b)

    while (this.waitData.length > 4) {
      // Every message starts with its size; a packet may carry several.
      if (this.waitSize === 0) {
        this.waitSize = this.waitData.readUInt32BE(0)
        this.waitData = this.waitData.subarray(4)
      }
      if (this.waitSize > this.waitData.length) break

      this.popBuf.push(this.waitData.subarray(0, this.waitSize)) // drops if full
      this.waitData = this.waitData.subarray(this.waitSize)
      this.waitSize = 0
    }
  }

  /**
   * Returns how many seqs were processed; 0 if saved for later or already
   * seen; -1 if it could not be saved (buffer full or disabled).
   */
  pushSeq(seq: number, data: Buffer): number {
    const diff = (((seq - this.waitSeq) & 0xffff) << 16) >> 16 // int16
    if (diff > 0) {
      if (!this.pushBuf) return -1
      if (!this.pushBuf.has(seq)) {
        if (this.pushBuf.size >= this.pushSize) return -1
        this.pushBuf.set(seq, Buffer.from(data))
      }
      return 0
    }
    if (diff < 0) return 0

    for (let i = 1; ; i++) {
      this.push(data)
      this.waitSeq = (this.waitSeq + 1) & 0xffff
      const next = this.pushBuf?.get(this.waitSeq)
      if (!next) return i
      this.pushBuf!.delete(this.waitSeq)
      data = next
    }
  }
}

export function marshalCmd(
  channel: number,
  seq: number,
  cmd: number,
  payload: Buffer,
): Buffer {
  const size = payload.length
  const req = Buffer.alloc(16 + size)
  req[0] = magic
  req[1] = msgDrw
  req.writeUInt16BE(12 + size, 2)
  req[4] = magicDrw
  req[5] = channel
  req.writeUInt16BE(seq & 0xffff, 6)
  req.writeUInt32BE(4 + size, 8)
  req.writeUInt32BE(cmd >>> 0, 12)
  payload.copy(req, 16)
  return req
}

export class CS2Conn implements Transport {
  readonly version = 'CS2'
  private link: Link
  private log: Logger
  private channels: (DataChannel | undefined)[]
  private cmdQueue: AsyncQueue<Buffer>
  private mediaQueue: AsyncQueue<Buffer>
  private seqCh0 = 0
  private seqCh3 = 0
  private keepaliveTS = 0
  private cmdAck?: () => void
  private cmdChain: Promise<unknown> = Promise.resolve()
  private _closed = false
  private err?: Error

  constructor(link: Link, log: Logger = silentLogger) {
    this.link = link
    this.log = log
    this.cmdQueue = new AsyncQueue<Buffer>(10)
    // Channel 2 - media. Some devices (hub mxiang.camera.mwc10) send audio
    // on channel 3, so it shares the output queue with channel 2.
    this.mediaQueue = new AsyncQueue<Buffer>(100)
    this.channels = [
      new DataChannel(0, this.cmdQueue),
      undefined,
      new DataChannel(250, this.mediaQueue),
      new DataChannel(250, this.mediaQueue),
    ]
    link.onMessage((b) => this.handle(b))
    link.onError((e) => this.fail(e))
  }

  get protocol() {
    return this.link.isTCP ? 'cs2+tcp' : 'cs2+udp'
  }

  get remoteAddress() {
    return this.link.remoteAddress
  }

  get closed() {
    return this._closed
  }

  private fail(e: Error) {
    if (this.err) return
    this.err = e instanceof ClosedError ? e : new Error(`cs2: ${e.message}`)
    this.cmdQueue.close(this.err)
    this.mediaQueue.close(this.err)
  }

  private handle(buf: Buffer) {
    if (buf.length < 2) return
    // 0 f1d0 magic, 2 size, 4 d1 magic, 5 channel, 6 seq
    switch (buf[1]) {
      case msgDrw: {
        if (buf.length < 8) return
        const ch = buf[5]
        const channel = ch < DATA_CHANNELS ? this.channels[ch] : undefined

        // Ping every second to keep the connection alive (TCP and UDP).
        const now = Date.now()
        if (now > this.keepaliveTS) {
          this.send(Buffer.from([magic, msgPing, 0, 0]))
          this.keepaliveTS = now + 1000
        }

        if (this.link.isTCP) {
          channel?.push(buf.subarray(8))
        } else {
          let pushed = 0
          const seqHI = buf[6]
          const seqLO = buf[7]
          if (channel) {
            pushed = channel.pushSeq((seqHI << 8) | seqLO, buf.subarray(8))
          }
          if (pushed >= 0 || !channel) {
            // For UDP we must ACK, even for an unknown channel.
            this.send(
              Buffer.from([magic, msgDrwAck, 0, 6, magicDrw, ch, 0, 1, seqHI, seqLO]),
            )
          }
        }
        break
      }
      case msgPing:
        this.send(Buffer.from([magic, msgPong, 0, 0]))
        break
      case msgPong:
      case msgP2PRdyUDP:
      case msgP2PRdyTCP:
      case msgClose:
      case msgCloseAck:
        if (buf[1] === msgClose) this.log.debug('cs2: camera closed session')
        break
      case msgDrwAck: // only for UDP
        this.cmdAck?.()
        break
      default:
        this.log.debug(`cs2: unknown msg: ${buf.toString('hex')}`)
    }
  }

  private send(b: Buffer) {
    if (this._closed) return
    try {
      this.link.write(b)
    } catch (e: any) {
      this.fail(e)
    }
  }

  async readCommand(timeoutMs?: number) {
    const buf = await this.cmdQueue.pop(timeoutMs)
    return { cmd: buf.readUInt32LE(0), data: buf.subarray(4) }
  }

  writeCommand(cmd: number, data: Buffer): Promise<void> {
    const run = () => this.writeCommandNow(cmd, data)
    const p = this.cmdChain.then(run, run)
    this.cmdChain = p.catch(() => {})
    return p
  }

  private writeCommandNow(cmd: number, data: Buffer): Promise<void> {
    if (this.err) return Promise.reject(this.err)
    const req = marshalCmd(0, this.seqCh0, cmd, data)
    this.seqCh0 = (this.seqCh0 + 1) & 0xffff

    if (this.link.isTCP) {
      this.send(req)
      return Promise.resolve()
    }

    // Resend every second until any DRW ACK; give up after 5 sends.
    return new Promise<void>((resolve, reject) => {
      let tries = 0
      let timer: NodeJS.Timeout | undefined
      const done = (err?: Error) => {
        if (timer) clearTimeout(timer)
        this.cmdAck = undefined
        if (err) reject(err)
        else resolve()
      }
      this.cmdAck = () => done()
      const attempt = () => {
        if (this.err) return done(this.err)
        if (tries++ >= 5) {
          return done(new Error(`cs2: can't send command ${cmd}`))
        }
        this.send(req)
        timer = setTimeout(attempt, 1000)
      }
      attempt()
    })
  }

  async readPacket(timeoutMs?: number) {
    const data = await this.mediaQueue.pop(timeoutMs)
    if (data.length < HDR_SIZE) throw new Error('cs2: packet too small')
    return { hdr: data.subarray(0, HDR_SIZE), payload: data.subarray(HDR_SIZE) }
  }

  writePacket(hdr: Buffer, payload: Buffer): Promise<void> {
    const offset = 12
    const n = HDR_SIZE + payload.length
    const req = Buffer.alloc(n + offset)
    req[0] = magic
    req[1] = msgDrw
    req.writeUInt16BE(n + 8, 2)
    req[4] = magicDrw
    req[5] = 3 // channel
    req.writeUInt16BE(this.seqCh3, 6)
    this.seqCh3 = (this.seqCh3 + 1) & 0xffff
    req.writeUInt32BE(n, 8)
    hdr.copy(req, offset, 0, HDR_SIZE)
    payload.copy(req, offset + HDR_SIZE)
    this.send(req)
    return this.err ? Promise.reject(this.err) : Promise.resolve()
  }

  /**
   * Tells the camera to end the session before closing the socket.
   * Otherwise, on UDP, the camera keeps one of its few streaming slots
   * until its own timeout (~20 s).
   */
  close() {
    if (this._closed) return
    this.send(Buffer.from([magic, msgClose, 0, 0]))
    this._closed = true
    this.fail(new ClosedError('cs2: closed'))
    // Give the close message a moment to leave the socket.
    setTimeout(() => this.link.close(), 50)
  }
}

/** LAN handshake: LanSearch -> PunchPkt -> P2PRdy (UDP or TCP). */
export async function dialCS2(
  host: string,
  transport = '',
  log: Logger = silentLogger,
  timeoutMs = 5000,
): Promise<CS2Conn> {
  const { address, port } = splitHostPort(host, CS2_PORT)
  const family = isIP(address) === 6 ? 'udp6' : 'udp4'
  const socket = dgram.createSocket(family)
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, () => {
      socket.off('error', reject)
      resolve()
    })
  })

  const remote = { address, port }
  const deadline = Date.now() + timeoutMs

  // Sends req every second until ok(res) for a packet from the camera IP.
  const writeUntil = (req: Buffer, ok: (res: Buffer) => boolean) =>
    new Promise<Buffer>((resolve, reject) => {
      const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
        if (rinfo.address !== remote.address || msg.length < 16) return
        if (ok(msg)) {
          remote.port = rinfo.port
          cleanup()
          resolve(msg)
        }
      }
      const onError = (e: Error) => {
        cleanup()
        reject(e)
      }
      const send = () => socket.send(req, remote.port, remote.address)
      const interval = setInterval(send, 1000)
      const timer = setTimeout(() => {
        cleanup()
        reject(new TimeoutError(`cs2: handshake timeout with ${address}`))
      }, Math.max(0, deadline - Date.now()))
      const cleanup = () => {
        clearInterval(interval)
        clearTimeout(timer)
        socket.off('message', onMessage)
        socket.off('error', onError)
      }
      socket.on('message', onMessage)
      socket.on('error', onError)
      send()
    })

  try {
    const punch = await writeUntil(
      Buffer.from([magic, msgLanSearch, 0, 0]),
      (res) => res[1] === msgPunchPkt,
    )
    log.debug(`cs2: punch from ${remote.address}:${remote.port}`)

    const allowUDP = transport === '' || transport === 'udp'
    const allowTCP = transport === '' || transport === 'tcp'
    const rdy = await writeUntil(
      Buffer.from(punch),
      (res) =>
        (allowUDP && res[1] === msgP2PRdyUDP) ||
        (allowTCP && res[1] === msgP2PRdyTCP),
    )

    if (rdy[1] === msgP2PRdyTCP) {
      socket.close()
      const tcp = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect({ host: remote.address, port: remote.port })
        const t = setTimeout(() => {
          s.destroy()
          reject(new TimeoutError('cs2: tcp connect timeout'))
        }, 3000)
        s.once('connect', () => {
          clearTimeout(t)
          resolve(s)
        })
        s.once('error', (e) => {
          clearTimeout(t)
          reject(e)
        })
      })
      log.debug(`cs2: tcp connected to ${remote.address}:${remote.port}`)
      return new CS2Conn(
        new TcpLink(tcp, `${remote.address}:${remote.port}`),
        log,
      )
    }

    log.debug(`cs2: udp ready with ${remote.address}:${remote.port}`)
    return new CS2Conn(new UdpLink(socket, remote.address, remote.port), log)
  } catch (e) {
    try {
      socket.close()
    } catch {
      // already closed
    }
    throw e
  }
}
