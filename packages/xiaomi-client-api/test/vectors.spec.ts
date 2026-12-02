// TUTK vectors generated from go2rtc's Go implementation.
import { describe, expect, it } from 'vitest'
import { reverseTransCodePartial, transCodePartial } from '../tutk/crypto.ts'
import { icam } from '../tutk/helpers.ts'

const seq = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + 3) & 0xff))
const transcode: Record<string, string> = {
  '0': '',
  '1': '40',
  '2': '6240',
  '4': '706a4062',
  '8': '14736a7062484f40',
  '15': '4062706a734f4814523169243f3b45',
  '16': 'ed0ad9321085360d1d4028adb2fd89b9',
  '17': 'ed0ad9321085360d1d4028adb2fd89b930',
  '24': 'ed0ad9321085360d1d4028adb2fd89b984e3fae012f8ff30',
  '32': 'ed0ad9321085360d1d4028adb2fd89b9e4055622818d3d06ba502fa4bb6c83b0',
  '40': 'ed0ad9321085360d1d4028adb2fd89b9e4055622818d3d06ba502fa4bb6c83b034938a9082686fa0',
}

describe('tutk vectors', () => {
  for (const [n, hex] of Object.entries(transcode)) {
    it(`transCodePartial(${n}) matches Go and reverses`, () => {
      const enc = transCodePartial(seq(Number(n)))
      expect(Buffer.from(enc).toString('hex')).toBe(hex)
      expect(Buffer.from(reverseTransCodePartial(enc))).toEqual(seq(Number(n)))
    })
  }

  it('icam matches Go', () => {
    expect(icam(0xff07d8, 1, 1).toString('hex')).toBe('4943414dd807ff000000000000000002000000000000000101')
  })
})
