import { describe, expect, it } from 'vitest'
import {
  bindSig,
  decodeBlob,
  deriveConnKey,
  encodeBindHeader,
  encodeBlob,
  encodeConnConfig,
  encodeContainer,
  encodeFrame,
  encodeHeader,
  encodeRegistration,
  encodeTarget,
  parseBindResult,
  parseConnResponse,
  parseHeader,
  parseRegistrationResult,
  rc4,
  secmsgKey,
  unwrapPushFrame,
} from '../push/mipush/codec.ts'
import {
  APP_ID,
  BINDID,
  CHALLENGE,
  CLIENT_ATTRS,
  CLOUD_ATTRS,
  PKG,
  REGISTRATION,
  RESOURCE,
  SECID,
  SSECURITY,
  TOKEN,
  USERID,
  UUID,
} from './mipush-fixtures.ts'

const hex = (b: Buffer) => b.toString('hex')

const HEADER = {
  chid: 5,
  fromUser: USERID,
  fromDomain: 'xiaomi.com',
  fromResource: RESOURCE,
  cmd: 'SECMSG',
  appid: 'message',
  id: 'abcde-7',
  cipher: 1,
}
const HEADER_HEX =
  '080510e9f582c0ba041a0a7869616f6d692e636f6d2207613730356562302a065345434d534732076d6573736167653a0761626364652d374801'

describe('mipush channel — golden vectors (vs real decompiled SDK)', () => {
  it('encodeConnConfig (an.e): regInfo uses inner field 3', () => {
    expect(hex(encodeConnConfig(UUID, 30, 0))).toBe(
      '086a2210303132333435363738396162636465662830320a7869616f6d692e636f6d4a021800501e',
    )
  })

  it('deriveConnKey (bi.m485a)', () => {
    expect(hex(deriveConnKey(CHALLENGE, UUID))).toBe('a084bad85c1c73c00415de9627')
  })

  it('bindSig (ba.java + x.java)', () => {
    const sig = bindSig(
      'XMPUSH-PASS',
      {
        challenge: CHALLENGE,
        token: TOKEN,
        chid: '5',
        from: USERID + '@xiaomi.com/' + RESOURCE,
        id: BINDID,
        to: 'xiaomi.com',
        kick: '0',
        client_attrs: CLIENT_ATTRS,
        cloud_attrs: CLOUD_ATTRS,
      },
      SSECURITY,
    )
    expect(sig).toBe('2V1Q/79tcM+aoI7HQaS/0ehp0UI=')
  })

  it('encodeBindHeader (an.c)', () => {
    const sig = '2V1Q/79tcM+aoI7HQaS/0ehp0UI='
    expect(
      hex(encodeBindHeader({ token: TOKEN, kick: '0', method: 'XMPUSH-PASS', clientAttrs: CLIENT_ATTRS, cloudAttrs: CLOUD_ATTRS, sig })),
    ).toBe(
      '0a144649584544544f4b454e6162636465666768696a1201301a0b584d505553482d50415353228c0173646b5f7665723a34382c6370766e3a355f305f302d432c637076633a35303030332c636f756e7472795f636f64653a55532c726567696f6e3a55532c6d6975695f766e3a2c6d6975695f76633a302c786d73665f76633a302c616e64726f69645f7665723a33302c6e5f62656c6f6e675f746f5f6170703a66616c73652c73797374656d75695f76633a302a2d61707069643a323838323330333736313531373233333139372c6c6f63616c653a656e5f55532c73796e633a31321c325631512f373974634d2b616f4937485161532f306568703055493d',
    )
  })

  it('encodeTarget (cu): includes field 3 = "xiaomi.com"', () => {
    expect(hex(encodeTarget(USERID, RESOURCE))).toContain('0b00030000000a7869616f6d692e636f6d')
  })

  it('encodeRegistration (de): ends with the Thrift STOP byte', () => {
    const de = encodeRegistration(REGISTRATION)
    const h = hex(de)
    expect(h).toBe(
      '0b000300000020524547494e464f303030303030303030303030303030303030303030303030410b000400000013323838323330333736313531373233333139370b000500000001300b000600000014636f6d2e7869616f6d692e736d617274686f6d650b00070000000d353534313732333331303139370b0008000000064444444444440b000c00000007355f305f302d4308000d0000c35308000e000000010800140000000200',
    )
    expect(h.endsWith('00')).toBe(true)
  })

  it('encodeContainer (da): full registration container', () => {
    const de = encodeRegistration(REGISTRATION)
    expect(hex(encodeContainer(1, de, APP_ID, PKG, USERID, RESOURCE))).toBe(
      '0800010000000102000200020003010b0004000000a90b000300000020524547494e464f303030303030303030303030303030303030303030303030410b000400000013323838323330333736313531373233333139370b000500000001300b000600000014636f6d2e7869616f6d692e736d617274686f6d650b00070000000d353534313732333331303139370b0008000000064444444444440b000c00000007355f305f302d4308000d0000c35308000e0000000108001400000002000b000500000013323838323330333736313531373233333139370b000600000014636f6d2e7869616f6d692e736d617274686f6d650c00070a000100000000000000050b00020000000c3135333134323437353439370b00030000000a7869616f6d692e636f6d0b000400000007613730356562300000',
    )
  })

  it('secmsgKey + rc4: encrypted SECMSG payload matches', () => {
    const de = encodeRegistration(REGISTRATION)
    const container = encodeContainer(1, de, APP_ID, PKG, USERID, RESOURCE)
    const key = secmsgKey(SSECURITY, SECID)
    expect(hex(key)).toBe(
      '303132333435363738396162636465665f5345433030303030303030303030303030303030303030303030303030303031',
    )
    expect(hex(rc4(key, container))).toBe(
      '2a5aada35915aaa14fd57a4b4ac8fcb1f34118303ebec6c04dc434dd861fd5e389adc0ec74f54a9bf2a85d0b63e7b04158f1b8dbb4fc6fa31ad5b70b6aada6922c3a1d80ed33a1ce4fc0c30f20a3e2d38f264a6d7879b87a700121d056cdbe43d369c50db54fd8044666158ff066caa953b4db80d2532c2bdadb67328c38066782836128cb9d256b08e7b8ebbc048b04a41b8fedd3204e7c75d6acfd3e2cf2dce695fdd8837438f3eaea3ed8c7565c957185fd9583d58dd9c6353d04fd5ce7ec1ebdb2ee1125a2d0202ec4e6feda9779aa549312f4fd046ea0b13b7f11234fb1c6f5d0a4ff6a88625fbbf5f58b72e8f990b71c551456146b90be5b89b4d68f4525dcea97709df6d7a0e3f2b2c7ae9d55636ef7975e2cfaa77a459f99f7adccf528e5aca0c2526ea942cf0bef0c33bbd2a7d017a4cebc',
    )
  })

  it('unwrapPushFrame: passes through non-PUSH bytes unchanged', () => {
    const raw = Buffer.from('0800010000000100', 'hex')
    expect(unwrapPushFrame(raw)).toEqual(raw)
  })
})

describe('mipush channel — headers, blobs and frames', () => {
  it('encodeHeader: byte-identical to the original hand-written encoder', () => {
    expect(hex(encodeHeader(HEADER))).toBe(HEADER_HEX)
    expect(hex(encodeHeader({ cmd: 'CONN', fromDomain: 'xiaomi.com', id: 'abcde-0' }))).toBe(
      '1a0a7869616f6d692e636f6d2a04434f4e4e3a0761626364652d30',
    )
  })

  it('parseHeader reads back what encodeHeader wrote', () => {
    expect(parseHeader(Buffer.from(HEADER_HEX, 'hex'))).toEqual(HEADER)
  })

  it('encodeBlob / decodeBlob round trip', () => {
    const blob = encodeBlob(1, encodeHeader(HEADER), Buffer.from('payload'))
    expect(hex(blob)).toBe('0001003a00000007' + HEADER_HEX + '7061796c6f6164')
    const parsed = decodeBlob(blob)
    expect(parsed.type).toBe(1)
    expect(parsed.header).toEqual(HEADER)
    expect(parsed.payload.toString()).toBe('payload')
  })

  it('encodeFrame: magic, version, length and adler32, with and without the channel key', () => {
    const blob = encodeBlob(1, encodeHeader(HEADER), Buffer.from('payload'))
    expect(hex(encodeFrame(blob, null))).toBe('c2fe000500000049' + hex(blob) + '78da1758')
    expect(hex(encodeFrame(blob, deriveConnKey(CHALLENGE, UUID)))).toBe(
      'c2fe0005000000494d88ae948389bef5e52ef084329790030cc75de43d27d0001c2f36ae372896f9bd1f0d3faf2057040a10c8ceca7121ffea50b82ded241cda3f93ae50c5a4ebc74068eab5d30714f7759b69253c',
    )
  })

  it('parseConnResponse and parseBindResult read protobuf replies', () => {
    // field 1 = "5398360000", field 2 = "host"
    expect(parseConnResponse(Buffer.from('0a0a35333938333630303030' + '1204686f7374', 'hex'))).toEqual({
      challenge: CHALLENGE,
      host: 'host',
    })
    expect(parseBindResult(Buffer.from('0801', 'hex'))).toEqual({ ok: true })
    // field 1 = 0, field 2 = "auth", field 3 = "bad"
    expect(parseBindResult(Buffer.from('0800' + '120461757468' + '1a03626164', 'hex'))).toEqual({
      ok: false,
      errorType: 'auth',
      error: 'bad',
    })
  })

  it('parseRegistrationResult reads the regId or the error out of a container', () => {
    const thriftString = (id: number, v: string) =>
      Buffer.concat([Buffer.from([11, 0, id, 0, 0, 0, v.length]), Buffer.from(v), Buffer.alloc(0)])
    const stop = Buffer.from([0])
    const ok = Buffer.concat([thriftString(8, 'REGID123'), stop])
    expect(parseRegistrationResult(encodeContainer(1, ok, APP_ID, PKG, USERID, RESOURCE))).toEqual({
      regId: 'REGID123',
      errorCode: undefined,
      reason: undefined,
    })
    // i64 field 6 = 22022, string field 7 = "Invalid"
    const failed = Buffer.concat([Buffer.from('0a00060000000000005606', 'hex'), thriftString(7, 'Invalid'), stop])
    expect(parseRegistrationResult(encodeContainer(1, failed, APP_ID, PKG, USERID, RESOURCE))).toEqual({
      regId: undefined,
      errorCode: 22022n,
      reason: 'Invalid',
    })
  })
})
