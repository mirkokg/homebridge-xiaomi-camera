// Vectors generated from go2rtc's Go implementation (pkg/xiaomi/crypto, cloud.go).
import { describe, expect, it } from 'vitest'
import { calcSharedKey, decode, encode } from '../crypto.ts'
import { decodeResponse, encodeRequest, genSignature64, rc4 } from '../cloud.ts'

const seq = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + 3) & 0xff))

describe('crypto (go2rtc vectors)', () => {
  it('rc4 drops 1024 bytes of keystream', () => {
    expect(rc4(seq(32), Buffer.from('{"did":"123"}')).toString('hex')).toBe('d585e7a66272f256c1f485c3ba')
  })

  it('genSignature64', () => {
    expect(genSignature64('POST', '/v2/home/device_list_page', { data: '{"getVirtualModel":false}' }, seq(32))).toBe(
      'EOy3NLkLSuUDQEqnOEGzLU4o6KU=',
    )
  })

  it('chacha20 decode matches Go', () => {
    const ct = Buffer.from('030a11181f262d348de2db131f299c1cf4cf8a01b5710b9472bda2a8dd0705d70be9d5b7383a', 'hex')
    expect(decode(ct, seq(32)).toString()).toBe('hello xiaomi camera 0123456789')
  })

  it('chacha20 encode/decode round trip', () => {
    const key = seq(32)
    const data = Buffer.from('some payload')
    const enc = encode(data, key)
    expect(enc.length).toBe(data.length + 8)
    expect(decode(enc, key)).toEqual(data)
  })

  it('nacl box precompute matches Go', () => {
    expect(
      calcSharedKey(
        'a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209',
        '030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dc',
      ).toString('hex'),
    ).toBe('bd423fb72c50ed13a7b34b456745be3f10d3a8ffad6383645bfa09d9dd46a8ed')
  })

  it('request encoding round trips through decodeResponse', () => {
    const ssecurity = seq(16)
    const { body, signedNonce } = encodeRequest('/v2/home/device_list_page', '{}', ssecurity)
    const form = new URLSearchParams(body)
    expect([...form.keys()].sort()).toEqual(['_nonce', 'data', 'rc4_hash__', 'signature'])
    expect(rc4(signedNonce, Buffer.from(form.get('data')!, 'base64')).toString()).toBe('{}')
    const reply = rc4(signedNonce, Buffer.from('{"code":0,"result":{"ok":1}}')).toString('base64')
    expect(decodeResponse(reply, signedNonce)).toEqual({ ok: 1 })
    const bad = rc4(signedNonce, Buffer.from('{"code":-8,"message":"auth err"}')).toString('base64')
    expect(() => decodeResponse(bad, signedNonce)).toThrow('auth err')
  })
})
