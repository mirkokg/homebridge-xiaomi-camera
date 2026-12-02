// A fake CS2 camera speaking the miss protocol (UDP or TCP), for tests.
// It records everything the client sends so different clients can be compared.
import dgram from 'node:dgram'
import net from 'node:net'
import { calcSharedKey, decode, encode, generateKey } from '../crypto.ts'

export interface ScriptPacket {
  codec: number
  payload: Buffer
  ts: number
  flags?: number
}

export interface FakeCameraOptions {
  tcp?: boolean
  /** Sent after the first start-media command. */
  script?: ScriptPacket[]
}

export interface FakeCamera {
  port: number
  publicKey: Buffer
  privateKey: Buffer
  /** Raw login JSON received with cmd 0x100. */
  logins: string[]
  /** Decrypted 0x1001 commands, in order. */
  commands: Buffer[]
  /** Handshake message types received over UDP, in order (0x30, 0x41, ...). */
  handshake: number[]
  closed: boolean
  sendMedia(p: ScriptPacket): void
  close(): void
}

export function startFakeCamera(opts: FakeCameraOptions = {}) {
  return new Promise<FakeCamera>((resolve) => {
    const sock = dgram.createSocket('udp4')
    const keys = generateKey()
    let tcpServer: net.Server | undefined
    let tcpConn: net.Socket | undefined
    let peer: dgram.RemoteInfo | undefined
    let mediaSeq = 0
    let packetNo = 0
    let cmdSeq = 0
    let key: Buffer | undefined
    let scriptSent = false

    const raw = (b: Buffer) => {
      if (tcpConn) {
        const out = Buffer.alloc(8 + b.length)
        out.writeUInt16BE(b.length, 0)
        out[2] = 0x68
        b.copy(out, 8)
        tcpConn.write(out)
      } else if (peer) {
        sock.send(b, peer.port, peer.address)
      }
    }
    const drw = (ch: number, seq: number, data: Buffer) => {
      const b = Buffer.alloc(8 + data.length)
      b[0] = 0xf1
      b[1] = 0xd0
      b.writeUInt16BE(4 + data.length, 2)
      b[4] = 0xd1
      b[5] = ch
      b.writeUInt16BE(seq & 0xffff, 6)
      data.copy(b, 8)
      return b
    }
    const padded = (type: number) => {
      const b = Buffer.alloc(20)
      b[0] = 0xf1
      b[1] = type
      return b
    }

    const fake: FakeCamera = {
      port: 0,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      logins: [],
      commands: [],
      handshake: [],
      closed: false,
      sendMedia(p) {
        const enc = encode(p.payload, key!)
        const hdr = Buffer.alloc(32)
        hdr.writeUInt32LE(enc.length, 0)
        hdr.writeUInt32LE(p.codec, 4)
        hdr.writeUInt32LE(packetNo++, 8)
        hdr.writeUInt32LE(p.flags ?? 0, 12)
        hdr.writeBigUInt64LE(BigInt(p.ts), 16)
        const body = Buffer.concat([hdr, enc])
        const size = Buffer.alloc(4)
        size.writeUInt32BE(body.length)
        // Real cameras fragment messages into datagrams of at most ~1100 bytes
        // (go2rtc reads with a 1200 byte buffer).
        const msg = Buffer.concat([size, body])
        for (let i = 0; i < msg.length; i += 1024) {
          raw(drw(2, mediaSeq++, msg.subarray(i, i + 1024)))
        }
      },
      close() {
        tcpConn?.destroy()
        tcpServer?.close()
        try {
          sock.close()
        } catch {
          // closed
        }
      },
    }

    const onDrw = (msg: Buffer, udp: boolean) => {
      if (udp) raw(Buffer.from([0xf1, 0xd1, 0, 6, 0xd1, msg[5], 0, 1, msg[6], msg[7]]))
      if (msg[5] !== 0) return // speaker audio (ch3) ignored
      const cmd = msg.readUInt32BE(12)
      const data = msg.subarray(16)
      if (cmd === 0x100) {
        fake.logins.push(data.toString())
        const json = JSON.parse(data.toString())
        key = calcSharedKey(json.public_key, keys.privateKey.toString('hex'))
        const res = Buffer.from('{"result":"success"}')
        const payload = Buffer.alloc(8 + res.length)
        payload.writeUInt32BE(4 + res.length, 0)
        payload.writeUInt32LE(0x101, 4)
        res.copy(payload, 8)
        raw(drw(0, cmdSeq++, payload))
      } else if (cmd === 0x1001) {
        const plain = decode(data, key!)
        fake.commands.push(plain)
        if (!scriptSent && plain.length >= 4 && plain.readUInt32BE(0) === 0x102 && opts.script) {
          scriptSent = true
          // Small gap between packets keeps UDP ordering realistic.
          opts.script.forEach((p, i) => setTimeout(() => fake.sendMedia(p), 5 + i * 2))
        }
      }
    }

    const onMessage = (msg: Buffer, udp: boolean) => {
      switch (msg[1]) {
        case 0x30:
          fake.handshake.push(0x30)
          raw(padded(0x41))
          break
        case 0x41:
          fake.handshake.push(0x41)
          raw(padded(opts.tcp ? 0x43 : 0x42))
          break
        case 0xd0:
          onDrw(msg, udp)
          break
        case 0xf0:
          fake.closed = true
          break
      }
    }

    sock.on('message', (msg, rinfo) => {
      peer = rinfo
      onMessage(msg, true)
    })

    sock.bind(0, '127.0.0.1', () => {
      fake.port = sock.address().port
      if (!opts.tcp) return resolve(fake)
      tcpServer = net.createServer((c) => {
        tcpConn = c
        let buf = Buffer.alloc(0)
        c.on('data', (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk])
          while (buf.length >= 8) {
            const n = buf.readUInt16BE(0)
            if (buf.length < 8 + n) break
            const msg = buf.subarray(8, 8 + n)
            buf = buf.subarray(8 + n)
            onMessage(msg, false)
          }
        })
        c.on('error', () => {})
      })
      tcpServer.listen(fake.port, '127.0.0.1', () => resolve(fake))
    })
  })
}
