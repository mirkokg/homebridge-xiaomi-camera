import { describe, expect, it } from 'vitest'
import { reverseTransCodePartial, transCodePartial, xxteaDecrypt } from '../tutk/crypto.ts'
import { icam } from '../tutk/helpers.ts'
import { msgMediaFrame, msgMediaLost, ReorderBuffer, Session16 } from '../tutk/session.ts'

const writer = { write() {} }

describe('tutk crypto', () => {
  it('XXTEA decrypts the go2rtc vector', () => {
    const buf = Buffer.from('WERhJxb87WF3zgPa')
    const key = Buffer.from('GAgDiwVPg2E4GMke')
    xxteaDecrypt(buf, buf, key)
    expect(buf.toString('hex')).toBe('c4a62ca1106417a5da02e162a5f06271')
  })

  it('transCode round-trips for lengths 0..40', () => {
    for (let n = 0; n <= 40; n++) {
      const src = Buffer.alloc(n)
      for (let i = 0; i < n; i++) src[i] = (i * 37 + 11) & 0xff
      const enc = transCodePartial(src)
      expect(enc.length).toBe(n)
      if (n >= 2) expect(enc.equals(src)).toBe(false)
      expect(reverseTransCodePartial(enc).equals(src)).toBe(true)
    }
  })
})

describe('tutk helpers', () => {
  it('builds ICAM commands', () => {
    const b = icam(0xff07d8, 1, 1)
    expect(b.toString('hex')).toBe('4943414dd807ff00000000000000000200000000000000' + '0101')
  })
})

describe('Session16', () => {
  it('rejects a fragment with payload past the buffer', () => {
    const s = new Session16(writer, Buffer.alloc(8))
    s.waitFSeq = 1
    s.waitCSeq = 1
    s.waitSize = 2048
    s.waitData = [Buffer.alloc(2048)]
    s.waitLen = 2048

    const cmd = Buffer.alloc(24)
    cmd[0] = 0x01
    cmd[1] = 0x03
    cmd.writeUInt16LE(1, 4)
    cmd.writeUInt32LE(2220, 8)
    cmd.writeUInt16LE(1, 12)

    expect(s.sessionRead(0, cmd)).toBe(msgMediaLost)
  })

  it('rejects truncated media headers', () => {
    const s = new Session16(writer, Buffer.alloc(8))
    expect(s.sessionRead(0, Buffer.from([0x01, 0x03]))).toBe(msgMediaLost)

    const cmd = Buffer.alloc(24)
    cmd[0] = 0x01
    cmd[1] = 0x04
    cmd.writeUInt16LE(1, 14)
    expect(s.sessionRead(0, cmd)).toBe(msgMediaLost)
  })

  it('assembles a fragmented frame', async () => {
    const s = new Session16(writer, Buffer.alloc(8))
    const payload = Buffer.from('0123456789')
    const info = Buffer.from('HDR!')
    const whole = Buffer.concat([payload, info])
    const chunk = (seq: number, data: Buffer) => {
      const cmd = Buffer.alloc(24 + data.length)
      cmd[0] = 0x01
      cmd[1] = 0x03
      cmd.writeUInt16LE(7, 4) // frame seq
      cmd.writeUInt32LE(payload.length, 8)
      cmd.writeUInt16LE(seq, 12)
      cmd.writeUInt16LE(info.length, 14)
      data.copy(cmd, 24)
      return cmd
    }
    s.sessionRead(0, chunk(0, whole.subarray(0, 6)))
    expect(s.sessionRead(0, chunk(1, whole.subarray(6)))).toBe(msgMediaFrame)
    const [hdr, data] = await s.rawPkt.pop(100)
    expect(hdr.toString()).toBe('HDR!')
    expect(data.toString()).toBe('0123456789')
  })
})

describe('ReorderBuffer', () => {
  it('pops in order and drops when full', () => {
    const rb = new ReorderBuffer(2)
    rb.push(1, Buffer.from('b'))
    expect(rb.pop()).toBeUndefined()
    rb.push(2, Buffer.from('c'))
    // full, seq 0 missing => dropped
    expect(rb.pop()?.toString()).toBe('b')
    expect(rb.pop()?.toString()).toBe('c')
    expect(rb.pop()).toBeUndefined()
  })
})
