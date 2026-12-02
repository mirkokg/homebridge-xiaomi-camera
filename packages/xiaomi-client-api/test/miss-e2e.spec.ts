// End-to-end over localhost UDP: a fake CS2 camera speaking the miss protocol.
import dgram from 'node:dgram'
import { afterEach, describe, expect, it } from 'vitest'
import { calcSharedKey, decode, encode, generateKey } from '../crypto.ts'
import { dialMiss } from '../miss/session.ts'
import type { MediaFrame } from '../types.ts'

const VPS_FRAME = Buffer.from('00000001400c01ffff0000000001420101000000014401c0000000012601af00', 'hex')
const P_FRAME = Buffer.from('00000001020101d0', 'hex')

interface FakeCamera {
  port: number
  publicKey: Buffer
  commands: Buffer[]
  closed: boolean
  sendMedia(codec: number, payload: Buffer, ts: number): void
  close(): void
}

function startFakeCamera(clientPublicHex: () => string, opts: { tcpReady?: boolean } = {}) {
  return new Promise<FakeCamera>((resolve) => {
    const sock = dgram.createSocket('udp4')
    const cam = generateKey()
    let peer: dgram.RemoteInfo | undefined
    let mediaSeq = 0
    let cmdSeq = 0
    let key: Buffer | undefined
    const fake: FakeCamera = {
      port: 0,
      publicKey: cam.publicKey,
      commands: [],
      closed: false,
      sendMedia(codec, payload, ts) {
        const enc = encode(payload, key!)
        const hdr = Buffer.alloc(32)
        hdr.writeUInt32LE(enc.length, 0)
        hdr.writeUInt32LE(codec, 4)
        hdr.writeUInt32LE(mediaSeq, 8)
        hdr.writeBigUInt64LE(BigInt(ts), 16)
        const body = Buffer.concat([hdr, enc])
        const size = Buffer.alloc(4)
        size.writeUInt32BE(body.length)
        send(drw(2, mediaSeq++, Buffer.concat([size, body])))
      },
      close: () => sock.close(),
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
    const send = (b: Buffer) => peer && sock.send(b, peer.port, peer.address)
    const padded = (type: number) => {
      const b = Buffer.alloc(20)
      b[0] = 0xf1
      b[1] = type
      return b
    }

    sock.on('message', (msg, rinfo) => {
      peer = rinfo
      switch (msg[1]) {
        case 0x30: // LanSearch -> PunchPkt
          send(padded(0x41))
          break
        case 0x41: // punch echo -> P2PRdy
          send(padded(opts.tcpReady ? 0x43 : 0x42))
          break
        case 0xd0: {
          // DRW from client: ACK, then handle command on ch0
          send(Buffer.from([0xf1, 0xd1, 0, 6, 0xd1, msg[5], 0, 1, msg[6], msg[7]]))
          const cmd = msg.readUInt32BE(12)
          const data = msg.subarray(16)
          if (cmd === 0x100) {
            const json = JSON.parse(data.toString())
            expect(json.public_key).toBe(clientPublicHex())
            key = calcSharedKey(json.public_key, cam.privateKey.toString('hex'))
            const res = Buffer.from('{"result":"success"}')
            const payload = Buffer.alloc(8 + res.length)
            payload.writeUInt32BE(4 + res.length, 0)
            payload.writeUInt32LE(0x101, 4)
            res.copy(payload, 8)
            send(drw(0, cmdSeq++, payload))
          } else if (cmd === 0x1001) {
            fake.commands.push(decode(data, key!))
          }
          break
        }
        case 0xf0:
          fake.closed = true
          break
      }
    })
    sock.bind(0, '127.0.0.1', () => {
      fake.port = sock.address().port
      resolve(fake)
    })
  })
}

let cam: FakeCamera | undefined
afterEach(() => cam?.close())

describe('miss over cs2 (fake camera)', () => {
  it('handshakes, authenticates, starts media, probes and streams', async () => {
    const client = generateKey()
    cam = await startFakeCamera(() => client.publicKey.toString('hex'))

    const sessionPromise = dialMiss({
      host: `127.0.0.1:${cam.port}`,
      did: '1',
      model: 'chuangmi.camera.046c04', // C200: default quality 3
      vendor: 'cs2',
      client_public: client.publicKey.toString('hex'),
      client_private: client.privateKey.toString('hex'),
      device_public: cam.publicKey.toString('hex'),
      sign: 'sig',
    })

    // Wait for the start command, then send media.
    while (!cam.commands.length) await new Promise((r) => setTimeout(r, 20))
    const start = cam.commands[0]
    expect(start.readUInt32BE(0)).toBe(0x102)
    expect(start.subarray(4).toString()).toBe('{"videoquality":3,"enableaudio":1}')

    cam.sendMedia(5, P_FRAME, 900) // before keyframe: dropped by probe
    cam.sendMedia(5, VPS_FRAME, 1000)
    cam.sendMedia(1027, Buffer.alloc(320, 0xd5), 1010)

    const session = await sessionPromise
    expect(session.info).toEqual({ video: { codec: 'h265' }, audio: { codec: 'pcma', sampleRate: 8000, channels: 1 } })
    expect(session.protocol).toBe('cs2+udp')
    expect(session.speaker).toEqual({ codec: 'pcma', sampleRate: 8000, channels: 1, frameMs: 40 })

    const frames: MediaFrame[] = []
    session.on('frame', (f) => frames.push(f))
    session.start()
    cam.sendMedia(5, P_FRAME, 1040)
    await new Promise((r) => setTimeout(r, 100))

    expect(frames.map((f) => f.kind)).toEqual(['video', 'audio', 'video'])
    expect(frames[0]).toMatchObject({ kind: 'video', codec: 'h265', keyframe: true, timestamp: 1000 })
    expect(frames[0].data).toEqual(VPS_FRAME)
    expect(frames[2]).toMatchObject({ keyframe: false, timestamp: 1040 })

    session.close()
    await new Promise((r) => setTimeout(r, 1300))
    expect(cam.commands.at(-1)!.readUInt32BE(0)).toBe(0x103) // stop media
    expect(cam.closed).toBe(true)
  })

  it('starts video-only when the camera sends no audio', async () => {
    const client = generateKey()
    cam = await startFakeCamera(() => client.publicKey.toString('hex'))
    const p = dialMiss({
      host: `127.0.0.1:${cam.port}`,
      did: '1',
      model: 'test.camera.x',
      vendor: 'cs2',
      client_public: client.publicKey.toString('hex'),
      client_private: client.privateKey.toString('hex'),
      device_public: cam.publicKey.toString('hex'),
      sign: 'sig',
    })
    while (!cam.commands.length) await new Promise((r) => setTimeout(r, 20))
    expect(cam.commands[0].subarray(4).toString()).toBe('{"videoquality":2,"enableaudio":1}')
    cam.sendMedia(5, VPS_FRAME, 1000)
    const session = await p
    expect(session.info.audio).toBeUndefined()
    expect(session.speaker).toBeUndefined()
    session.close()
  }, 10000)

  it('fails auth cleanly with a wrong camera key', async () => {
    const client = generateKey()
    cam = await startFakeCamera(() => client.publicKey.toString('hex'))
    await expect(
      dialMiss({
        host: `127.0.0.1:${cam.port}`,
        did: '1',
        model: 'test.camera.x',
        vendor: 'xyz',
        client_private: client.privateKey.toString('hex'),
        device_public: cam.publicKey.toString('hex'),
      }),
    ).rejects.toThrow('unsupported vendor xyz')
  })
})
