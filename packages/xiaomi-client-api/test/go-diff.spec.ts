// Differential tests: identical inputs go through go2rtc's ORIGINAL Go code
// (tools/go2rtc-diff, build with tools/go2rtc-diff/setup.sh) and through this
// port; the outputs must match. Skipped when the Go binary is not built.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encode, generateKey } from '../crypto.ts'
import { DataChannel, marshalCmd } from '../cs2/conn.ts'
import { decodePayload, decodeVideo } from '../legacy/client.ts'
import { dialMiss, MissClient, modelSpeakerCodec, videoStartPayload } from '../miss/session.ts'
import { reverseTransCodePartial, transCodePartial } from '../tutk/crypto.ts'
import { Session16, Session25 } from '../tutk/session.ts'
import type { MediaFrame, Transport } from '../types.ts'
import { AsyncQueue } from '../util/queue.ts'
import { startFakeCamera } from './fake-camera.ts'

const BIN = fileURLToPath(new URL('../../../tools/go2rtc-diff/bin/go2rtc-diff', import.meta.url))
const haveGo = existsSync(BIN)

// ---- deterministic PRNG -----------------------------------------------------
function rng(seed: number) {
  let s = seed >>> 0
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const bytes = (n: number) => Buffer.from(Array.from({ length: n }, () => int(0, 255)))
  const pick = <T>(a: T[]) => a[int(0, a.length - 1)]
  return { next, int, bytes, pick }
}

// ---- Go process --------------------------------------------------------------
let go: ReturnType<typeof spawn> | undefined
let pending: ((v: any) => void)[] = []

function callGo(req: object): Promise<any> {
  return new Promise((resolve) => {
    pending.push(resolve)
    go!.stdin!.write(JSON.stringify(req) + '\n')
  })
}

beforeAll(() => {
  if (!haveGo) return
  go = spawn(BIN, [], { stdio: ['pipe', 'pipe', 'inherit'] })
  createInterface({ input: go.stdout! }).on('line', (line) => pending.shift()?.(JSON.parse(line)))
})

afterAll(() => {
  go?.kill()
  pending = []
})

const hex = (b: Buffer) => b.toString('hex')

function drain<T>(q: AsyncQueue<T>) {
  const out: T[] = []
  while (q.length) out.push((q as any).items.shift())
  return out
}

const d = haveGo ? describe : describe.skip

// ---- CS2 data channel ---------------------------------------------------------
d('go2rtc diff: cs2 dataChannel', () => {
  const lenPrefixed = (r: ReturnType<typeof rng>, n: number) => {
    const body = r.bytes(n)
    const b = Buffer.alloc(4 + n)
    b.writeUInt32BE(n)
    body.copy(b, 4)
    return b
  }

  it('UDP: reordered, duplicated, lost and wrapping packets', async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed)
      const pushSize = r.pick([0, 5, 250])
      const popSize = r.pick([3, 10, 100])
      // A stream of messages split at random points into packets.
      const stream = Buffer.concat(Array.from({ length: r.int(1, 30) }, () => lenPrefixed(r, r.int(0, 300))))
      const chunks: Buffer[] = []
      for (let i = 0; i < stream.length; ) {
        const n = r.int(1, 400)
        chunks.push(stream.subarray(i, i + n))
        i += n
      }
      const start = r.pick([0, 0xfff0, r.int(0, 0xffff)])
      let packets = chunks.map((c, i) => ({ seq: (start + i) & 0xffff, data: c }))
      // reorder within a small window, duplicate and drop some
      for (let i = 0; i < packets.length; i++) {
        if (r.next() < 0.3) {
          const j = Math.min(packets.length - 1, i + r.int(1, 4))
          ;[packets[i], packets[j]] = [packets[j], packets[i]]
        }
      }
      packets = packets.flatMap((p) => (r.next() < 0.05 ? [] : r.next() < 0.1 ? [p, p] : [p]))

      // go2rtc starts waitSeq at 0: emulate a camera stream starting at `start`
      // by prefixing the missing range only when start is small.
      if (start > 50) packets = packets.map((p) => ({ ...p, seq: (p.seq - start) & 0xffff }))

      const goRes = await callGo({
        op: 'datachannel',
        pushSize,
        popSize,
        packets: packets.map((p) => ({ seq: p.seq, data: hex(p.data) })),
      })

      const q = new AsyncQueue<Buffer>(popSize)
      const ch = new DataChannel(pushSize, q)
      const results = packets.map((p) => ch.pushSeq(p.seq, p.data))
      expect({ seed, results, pops: drain(q).map(hex) }).toEqual({
        seed,
        results: goRes.results ?? [],
        pops: goRes.pops ?? [],
      })
    }
  })

  it('TCP: stream chopped at random points', async () => {
    for (let seed = 1; seed <= 100; seed++) {
      const r = rng(seed * 7)
      const stream = Buffer.concat(Array.from({ length: r.int(1, 20) }, () => lenPrefixed(r, r.int(0, 500))))
      const packets: { seq: number; data: string }[] = []
      for (let i = 0; i < stream.length; ) {
        const n = r.int(1, 700)
        packets.push({ seq: 0, data: hex(stream.subarray(i, i + n)) })
        i += n
      }
      const goRes = await callGo({ op: 'datachannel', pushSize: 0, popSize: 100, tcp: true, packets })
      const q = new AsyncQueue<Buffer>(100)
      const ch = new DataChannel(0, q)
      for (const p of packets) ch.push(Buffer.from(p.data, 'hex'))
      expect(drain(q).map(hex)).toEqual(goRes.pops ?? [])
    }
  })

  it('marshalCmd', async () => {
    const r = rng(42)
    for (let i = 0; i < 50; i++) {
      const payload = r.bytes(r.int(0, 100))
      const seq = r.int(0, 0xffff)
      const goRes = await callGo({ op: 'marshalcmd', codec: seq, data: hex(payload) })
      expect(hex(marshalCmd(0, seq, 0x100, payload))).toBe(goRes.out)
    }
  })
})

// ---- TUTK sessions -------------------------------------------------------------
function u16(b: Buffer, off: number, v: number) {
  b.writeUInt16LE(v & 0xffff, off)
}
function u32(b: Buffer, off: number, v: number) {
  b.writeUInt32LE(v >>> 0, off)
}

/** Session16 channel 0/1 messages (msg[28:] as passed to SessionRead). */
function genSession16(r: ReturnType<typeof rng>) {
  const msgs: { ch: number; cmd: Buffer }[] = []
  let frameSeq = r.int(0, 100)
  for (let f = 0; f < r.int(1, 12); f++) {
    const kind = r.next()
    if (kind < 0.55) {
      // fragmented media frame 0x01 0x03
      const payloadSize = r.int(1, 3000)
      const hdrSize = r.pick([32, 32, 40, 0])
      const data = r.bytes(payloadSize + hdrSize)
      const chunk = r.int(100, 1200)
      for (let c = 0, i = 0; i < data.length; c++, i += chunk) {
        const cmd = Buffer.alloc(24 + Math.min(chunk, data.length - i))
        cmd[0] = 1
        cmd[1] = 3
        u16(cmd, 4, frameSeq)
        u32(cmd, 8, r.next() < 0.03 ? payloadSize + 1 : payloadSize) // corrupt size
        u16(cmd, 12, c)
        u16(cmd, 14, hdrSize)
        data.copy(cmd, 24, i, i + chunk)
        if (r.next() < 0.05) continue // lost chunk
        msgs.push({ ch: 0, cmd })
      }
      frameSeq++
    } else if (kind < 0.65) {
      // single media 0x01 0x04
      const hdrSize = r.pick([16, 32, 200])
      const cmd = Buffer.concat([Buffer.alloc(24), r.bytes(r.int(0, 300))])
      cmd[0] = 1
      cmd[1] = 4
      u16(cmd, 14, hdrSize)
      msgs.push({ ch: 0, cmd })
    } else if (kind < 0.8) {
      // command from camera 0x00 0x70 / 0x12 / 0x71
      const t = r.pick([0x70, 0x70, 0x12, 0x71])
      const cmd = Buffer.concat([Buffer.alloc(24), r.bytes(r.pick([4, 12, 40]))])
      cmd[1] = t
      cmd[2] = 8
      u16(cmd, 4, r.int(0, 50))
      r.bytes(4).copy(cmd, 20)
      msgs.push({ ch: 0, cmd })
    } else if (kind < 0.95) {
      // channel 1 (two-way audio control)
      const t = r.pick([0x00, 0x07, 0x08, 0x13, 0x55])
      const cmd = Buffer.concat([Buffer.alloc(24), r.bytes(t === 0 ? r.pick([32, 64]) : 12)])
      cmd[1] = t
      r.bytes(4).copy(cmd, 20)
      msgs.push({ ch: 1, cmd })
    } else {
      msgs.push({ ch: 0, cmd: Buffer.concat([Buffer.from([r.int(0, 3), r.int(0, 255)]), r.bytes(r.int(22, 60))]) })
    }
  }
  return msgs
}

/** Session25 channel 0/1 messages. */
function genSession25(r: ReturnType<typeof rng>) {
  const msgs: { ch: number; cmd: Buffer }[] = []
  let seq = 0
  let frame = 1
  for (let f = 0; f < r.int(1, 10); f++) {
    const kind = r.next()
    if (kind < 0.6) {
      const data = r.bytes(r.int(33, 2500))
      const chunk = r.int(200, 1000)
      const count = Math.ceil(data.length / chunk)
      const chunks: Buffer[] = []
      for (let c = 0; c < count; c++) {
        const ext = r.next() < 0.2
        const last = c === count - 1
        const body = data.subarray(c * chunk, (c + 1) * chunk)
        const off = ext ? 16 : 8
        const cmd = Buffer.alloc(off + 20 + body.length)
        cmd[0] = r.pick([3, 5, 7])
        cmd[1] = (ext ? 0b1000 : 0) | (last ? 1 : 0)
        u16(cmd, off + 2, seq)
        u16(cmd, off + 4, count)
        u16(cmd, off + 6, last && r.next() < 0.5 ? 0x20 : c)
        u32(cmd, off + 12, frame)
        body.copy(cmd, off + 20)
        chunks.push(cmd)
        seq = (seq + 1) & 0xffff
      }
      // mild reordering / loss
      for (let i = 0; i + 1 < chunks.length; i++) {
        if (r.next() < 0.15) [chunks[i], chunks[i + 1]] = [chunks[i + 1], chunks[i]]
      }
      for (const c of chunks) if (r.next() > 0.03) msgs.push({ ch: 0, cmd: c })
      frame++
    } else if (kind < 0.8) {
      const t = r.pick([0x10, 0x21, 0x70, 0x71])
      const cmd = Buffer.concat([Buffer.alloc(28), r.bytes(r.pick([4, 16]))])
      cmd[1] = t
      u16(cmd, 2, r.int(0, 100))
      msgs.push({ ch: 0, cmd })
    } else if (kind < 0.9) {
      const cmd = Buffer.alloc(28)
      cmd[0] = r.pick([0x09, 0x0a])
      cmd[1] = 8
      u16(cmd, 12, r.int(0, 20))
      r.bytes(4).copy(cmd, 8)
      msgs.push({ ch: 0, cmd })
    } else {
      const t = r.pick([0x0000, 0x0007, 0x0020, 0x0900, 0x0a08])
      const cmd = Buffer.concat([Buffer.alloc(28), r.bytes(36)])
      cmd[0] = t >> 8
      cmd[1] = t & 0xff
      r.bytes(4).copy(cmd, 20)
      msgs.push({ ch: 1, cmd })
    }
  }
  return msgs
}

/** msgAckCounters carries a millisecond clock at msg[48:50]. */
function maskWrites(ws: string[]) {
  return ws.map((w) => (w.slice(56, 60) === '0900' ? w.slice(0, 96) + 'xxxx' + w.slice(100) : w))
}

function runTsSession(ver: number, sid: Buffer, msgs: { ch: number; cmd: Buffer }[]) {
  const writes: string[] = []
  const conn = { write: (b: Buffer) => writes.push(hex(Buffer.from(b))) }
  const s = ver >= 25 ? new Session25(conn, sid) : new Session16(conn, sid)
  const results = msgs.map((m) => s.sessionRead(m.ch, Buffer.from(m.cmd)))
  return {
    results,
    cmds: drain(s.rawCmd).map(hex),
    pkts: drain(s.rawPkt).map(([a, b]) => [hex(a), hex(b)]),
    writes: maskWrites(writes),
  }
}

d('go2rtc diff: tutk sessions', () => {
  for (const ver of [16, 25]) {
    it(`Session${ver} fuzzed message streams`, async () => {
      let compared = 0
      let goPanics = 0
      for (let seed = 1; seed <= 300; seed++) {
        const r = rng(seed * 31 + ver)
        const sid = r.bytes(8)
        const msgs = ver === 16 ? genSession16(r) : genSession25(r)
        const goRes = await callGo({
          op: 'session',
          ver,
          sid: hex(sid),
          msgs: msgs.map((m) => ({ ch: m.ch, cmd: hex(m.cmd) })),
        })
        if (goRes.panic) {
          goPanics++ // go2rtc crashed on this input; the port must not throw
          expect(() => runTsSession(ver, sid, msgs)).not.toThrow()
          continue
        }
        const ts = runTsSession(ver, sid, msgs)
        expect({ seed, ...ts }).toEqual({
          seed,
          results: goRes.results ?? [],
          cmds: goRes.cmds ?? [],
          pkts: goRes.pkts ?? [],
          writes: maskWrites(goRes.writes ?? []),
        })
        compared++
      }
      expect(compared).toBeGreaterThan(250)
      if (goPanics) console.log(`Session${ver}: go2rtc panicked on ${goPanics} inputs (port handled them)`)
    })
  }

  it('transcode / reverse transcode on random data', async () => {
    const r = rng(9)
    for (let i = 0; i < 200; i++) {
      const data = r.bytes(r.int(0, 1200))
      const goRes = await callGo({ op: 'transcode', data: hex(data) })
      expect(hex(Buffer.from(transCodePartial(data)))).toBe(goRes.enc)
      expect(hex(Buffer.from(reverseTransCodePartial(data)))).toBe(goRes.dec)
    }
  })
})

// ---- legacy -------------------------------------------------------------------
function tsResult(fn: () => Buffer | undefined) {
  try {
    const out = fn()
    return out === undefined ? { out: null } : { out: hex(out) }
  } catch (e: any) {
    return { err: e.message }
  }
}

d('go2rtc diff: legacy', () => {
  it('DecodeVideo (Aqara G2 partial encryption) on random frames', async () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed * 13)
      const key = r.bytes(32)
      let data: Buffer
      const k = r.next()
      if (k < 0.1) data = Buffer.concat([Buffer.from([0, 0, 0, 1]), r.bytes(r.int(0, 50))])
      else if (k < 0.2) data = r.bytes(r.int(0, 20))
      else {
        const body = r.bytes(r.int(0, 2000))
        const head = Buffer.alloc(17)
        r.bytes(8).copy(head)
        head[8] = r.pick([0, 1, 1, 1, 2])
        const i1 = r.int(0, 40)
        const i2 = r.next() < 0.9 ? Math.max(0, body.length - i1 - r.int(0, 10)) : body.length + 5
        u32(head, 9, i1)
        u32(head, 13, i2)
        data = Buffer.concat([head, body])
      }
      const goRes = await callGo({ op: 'decodevideo', data: hex(data), key: hex(key) })
      const ts = tsResult(() => decodeVideo(Buffer.from(data), key))
      expect({ seed, ...ts }).toEqual({ seed, ...goRes })
    }
  })

  it('decodePayload by model and codec', async () => {
    const r = rng(77)
    for (let i = 0; i < 100; i++) {
      const key = r.bytes(32)
      const model = r.pick(['lumi.camera.gwagl01', 'chuangmi.camera.ipc019e'])
      const codec = r.pick([0x4e, 0x50, 0x8a, 0x88])
      const payload = encode(r.bytes(r.int(0, 300)), key)
      const goRes = await callGo({ op: 'decodepayload', model, codec, data: hex(payload), key: hex(key) })
      const ts = tsResult(() => decodePayload(model, codec, Buffer.from(payload), key))
      expect(ts).toEqual(goRes)
    }
  })
})

// ---- miss ---------------------------------------------------------------------
const MODELS = [
  'isa.camera.hlc7',
  'chuangmi.camera.046c04',
  'chuangmi.camera.72ac1',
  'xiaomi.camera.c01a01',
  'isa.camera.df3',
  'isa.camera.isc5c1',
  'loock.cateye.v02',
  'yunlu.door.sd2106',
  'isa.camera.hlc6',
]

d('go2rtc diff: miss', () => {
  it('start/stop media commands for every model, channel, quality, audio, subdid', async () => {
    const key = rng(5).bytes(32)
    for (const model of MODELS) {
      for (const channel of ['', '0', '2']) {
        for (const quality of ['', 'hd', 'sd', 'auto', '3', '5']) {
          for (const audio of ['1', '0']) {
            for (const subdid of ['', '1122334455']) {
              const goRes = await callGo({ op: 'missstart', model, key: hex(key), channel, quality, audio, subdid })
              const ts = videoStartPayload(model, channel, quality, audio, subdid).map((b) => '1001:' + hex(b))
              expect({ model, channel, quality, audio, subdid, cmds: ts }).toEqual({
                model,
                channel,
                quality,
                audio,
                subdid,
                cmds: goRes.cmds,
              })
              expect(modelSpeakerCodec(model)).toBe(goRes.speaker)
            }
          }
        }
      }
    }
  })

  it('stop media command', async () => {
    const key = rng(6).bytes(32)
    for (const subdid of ['', '99']) {
      const goRes = await callGo({ op: 'missstop', model: 'x', key: hex(key), subdid })
      const sent: Buffer[] = []
      const conn = {
        writeCommand: (_cmd: number, data: Buffer) => {
          sent.push(data)
          return Promise.resolve()
        },
      } as unknown as Transport
      await new MissClient(conn, key, 'x', subdid).stopMedia()
      const { decode } = await import('../crypto.ts')
      expect(sent.map((b) => '1001:' + hex(decode(b, key)))).toEqual(goRes.cmds)
    }
  })

  it('media packet parsing (codec, seq, flags, timestamp, sample rate, decryption)', async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = rng(seed * 3)
      const key = r.bytes(32)
      const model = r.pick(MODELS)
      const hdr = r.bytes(32)
      hdr.writeBigUInt64LE(BigInt(r.int(0, 2 ** 40)), 16)
      const payload = encode(r.bytes(r.int(0, 500)), key)
      const goRes = await callGo({ op: 'missread', model, key: hex(key), hdr: hex(hdr), data: hex(payload) })
      const conn = { readPacket: () => Promise.resolve({ hdr, payload }) } as unknown as Transport
      const pkt = await new MissClient(conn, key, model).readPacket()
      const { packetSampleRate } = await import('../miss/session.ts')
      const wallclock = ['isa.camera.df3', 'isa.camera.isc5c1', 'loock.cateye.v02'].includes(model)
      expect({
        codec: pkt.codecId,
        seq: pkt.sequence,
        flags: pkt.flags,
        ts: wallclock ? 'now' : pkt.timestamp,
        payload: hex(pkt.payload),
        rate: packetSampleRate(pkt.flags),
      }).toEqual({ ...goRes, ts: wallclock ? 'now' : goRes.ts })
    }
  })

  for (const tcp of [false, true]) {
    it(`live: go2rtc client and port behave the same against one fake camera (${tcp ? 'TCP' : 'UDP'})`, async () => {
      const r = rng(tcp ? 2 : 1)
      const vps = Buffer.from('00000001400c01ffff0000000001420101000000014401c0000000012601af00', 'hex')
      const script = [
        { codec: 5, payload: Buffer.concat([vps, r.bytes(200)]), ts: 1000 },
        { codec: 1027, payload: r.bytes(320), ts: 1010, flags: 0b1_0011_000 },
        ...Array.from({ length: 20 }, (_, i) =>
          i % 3 === 2
            ? { codec: 1027, payload: r.bytes(320), ts: 1050 + i * 40, flags: 0b1_0011_000 }
            : { codec: 5, payload: Buffer.concat([Buffer.from('0000000102', 'hex'), r.bytes(r.int(50, 3000))]), ts: 1040 + i * 40 },
        ),
      ]
      const client = generateKey()
      const params = {
        model: 'isa.camera.hlc7',
        vendor: 'cs2',
        client_public: hex(client.publicKey),
        client_private: hex(client.privateKey),
        sign: 'c2lnbmF0dXJl',
      }

      // 1. go2rtc's Go client
      const camGo = await startFakeCamera({ tcp, script })
      const q = new URLSearchParams({ ...params, device_public: hex(camGo.publicKey) })
      const goRes = await callGo({
        op: 'live',
        url: `xiaomi://127.0.0.1:${camGo.port}?${q}`,
        count: script.length,
        audio: '1',
      })
      await new Promise((res) => setTimeout(res, 300))
      camGo.close()
      expect(goRes.err).toBeUndefined()

      // 2. the TypeScript port
      const camTs = await startFakeCamera({ tcp, script })
      const session = await dialMiss({
        host: `127.0.0.1:${camTs.port}`,
        did: '1',
        ...params,
        device_public: hex(camTs.publicKey),
      })
      const frames: MediaFrame[] = []
      session.on('frame', (f) => frames.push(f))
      session.start()
      while (frames.length < script.length) await new Promise((res) => setTimeout(res, 20))
      session.close()
      await new Promise((res) => setTimeout(res, 1200))
      camTs.close()

      // Same protocol and the same bytes on the wire (camera's view).
      expect(session.protocol).toBe(goRes.protocol)
      expect(camTs.handshake).toEqual(camGo.handshake)
      expect(camTs.logins).toEqual(camGo.logins)
      expect(camTs.commands.map(hex)).toEqual(camGo.commands.map(hex)) // start + stop
      expect(camTs.closed).toBe(camGo.closed)

      // Same media out of the client.
      expect(frames.map((f) => ({ ts: f.timestamp, payload: hex(f.data) }))).toEqual(
        goRes.pkts.map((p: any) => ({ ts: p.ts, payload: p.payload })),
      )
      expect(frames.map((f) => (f.kind === 'video' ? 5 : 1027))).toEqual(goRes.pkts.map((p: any) => p.codec))
      const audio = frames.find((f) => f.kind === 'audio')!
      expect(audio).toMatchObject({ codec: 'pcma', sampleRate: 16000 })
    }, 30000)
  }
})
