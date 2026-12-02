import { describe, expect, it } from 'vitest'
import { DataChannel, marshalCmd, splitHostPort } from '../cs2/conn.ts'
import { AsyncQueue } from '../util/queue.ts'

const msg = (s: string) => {
  const b = Buffer.alloc(4 + s.length)
  b.writeUInt32BE(s.length)
  b.write(s, 4)
  return b
}

describe('cs2 DataChannel', () => {
  it('splits several messages in one packet and across packets', async () => {
    const q = new AsyncQueue<Buffer>(10)
    const ch = new DataChannel(0, q)
    const both = Buffer.concat([msg('hello'), msg('world!')])
    ch.push(both.subarray(0, 7))
    ch.push(both.subarray(7))
    expect((await q.pop()).toString()).toBe('hello')
    expect((await q.pop()).toString()).toBe('world!')
  })

  it('reorders by seq and reports processed count', async () => {
    const q = new AsyncQueue<Buffer>(10)
    const ch = new DataChannel(250, q)
    expect(ch.pushSeq(1, msg('b'))).toBe(0) // future, buffered
    expect(ch.pushSeq(2, msg('c'))).toBe(0)
    expect(ch.pushSeq(0, msg('a'))).toBe(3) // flushes 0,1,2
    expect(ch.pushSeq(1, msg('b'))).toBe(0) // past
    expect([(await q.pop()).toString(), (await q.pop()).toString(), (await q.pop()).toString()]).toEqual(['a', 'b', 'c'])
  })

  it('without buffer rejects future seq', () => {
    const ch = new DataChannel(0, new AsyncQueue<Buffer>(10))
    expect(ch.pushSeq(5, msg('x'))).toBe(-1)
  })

  it('handles seq wrap-around', async () => {
    const q = new AsyncQueue<Buffer>(10)
    const ch = new DataChannel(250, q)
    ;(ch as any).waitSeq = 0xffff
    expect(ch.pushSeq(0, msg('n'))).toBe(0)
    expect(ch.pushSeq(0xffff, msg('m'))).toBe(2)
    expect((await q.pop()).toString()).toBe('m')
    expect((await q.pop()).toString()).toBe('n')
  })
})

describe('cs2 helpers', () => {
  it('marshalCmd layout matches go2rtc', () => {
    const b = marshalCmd(0, 7, 0x100, Buffer.from('{}'))
    expect(b.toString('hex')).toBe('f1d0000ed1000007000000060000010' + '07b7d')
  })

  it('splitHostPort', () => {
    expect(splitHostPort('192.168.1.5', 32108)).toEqual({ address: '192.168.1.5', port: 32108 })
    expect(splitHostPort('127.0.0.1:4000', 32108)).toEqual({ address: '127.0.0.1', port: 4000 })
  })
})
