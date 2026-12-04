// Wire format of Xiaomi's MiPush channel (the XMPush binary protocol the Mi
// Home Android app speaks). Pure encoders and parsers; the socket is in
// channel.ts.
//
// A frame is [magic, version, length, blob, adler32]; a blob is [type,
// headerLen, payloadLen, protobuf header, payload]. After the CONN handshake
// every blob is RC4-encrypted with a key derived from the challenge.
// Registration payloads are Thrift (binary protocol) structs, RC4-encrypted
// again with the account's ssecurity.
import { createHash, randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import protobuf from 'protobufjs/minimal.js'
import { rc4 } from '../../util/rc4.ts'

export { rc4 }

export const MAGIC = 0xc2fe
export const VERSION = 5
export const DOMAIN = 'xiaomi.com'
export const PUSH_SDK_VERSION_NAME = '5_0_0-C'
export const PUSH_SDK_VERSION_CODE = 50003

// ---- small helpers ----------------------------------------------------------

export function adler32(buf: Buffer): number {
  let a = 1
  let b = 0
  for (const byte of buf) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

/** Signature of a BIND request: sha1 over the method, the sorted params and ssecurity. */
export function bindSig(method: string, params: Record<string, string>, security: string): string {
  const parts = [method.toUpperCase(), ...Object.keys(params).sort().map((k) => `${k}=${params[k]}`), security]
  return createHash('sha1').update(parts.join('&'), 'utf8').digest('base64')
}

/** Channel key: RC4 of the second halves of challenge + device id, keyed with the challenge. */
export function deriveConnKey(challenge: string, deviceId: string): Buffer {
  const mix = challenge.substring(Math.floor(challenge.length / 2)) + deviceId.substring(Math.floor(deviceId.length / 2))
  return rc4(Buffer.from(challenge, 'utf8'), Buffer.from(mix, 'utf8'))
}

/** Key of a SECMSG payload: the account's ssecurity, "_", and the packet id. */
export function secmsgKey(security: string, packetId: string): Buffer {
  return Buffer.concat([Buffer.from(security, 'base64'), Buffer.from(`_${packetId}`, 'utf8')])
}

const ID_PREFIX = Array.from(randomBytes(5), (b) => String.fromCharCode(97 + (b % 26))).join('') + '-'
let idCounter = 0
export function nextPacketId(): string {
  return ID_PREFIX + idCounter++
}

// ---- protobuf (blob headers, CONN and BIND payloads) ------------------------

type Reader = protobuf.Reader

class Proto {
  private w = protobuf.Writer.create()
  num(field: number, value: number): this {
    this.w.uint32(field << 3).uint32(value)
    return this
  }
  /** 64-bit varint, given as a decimal string. */
  long(field: number, value: string): this {
    this.w.uint32(field << 3).uint64(value)
    return this
  }
  str(field: number, value: string): this {
    this.w.uint32((field << 3) | 2).string(value)
    return this
  }
  bytes(field: number, value: Uint8Array): this {
    this.w.uint32((field << 3) | 2).bytes(value)
    return this
  }
  buffer(): Buffer {
    return Buffer.from(this.w.finish())
  }
}

/** Calls the reader for each known field and skips the rest. */
function readProto(buf: Buffer, fields: Record<number, (r: Reader) => void>): void {
  const r = protobuf.Reader.create(buf)
  while (r.pos < r.len) {
    const tag = r.uint32()
    const read = fields[tag >>> 3]
    if (read) read(r)
    else r.skipType(tag & 7)
  }
}

export interface BlobHeader {
  chid?: number
  /** Numeric Xiaomi user id, as a decimal string. */
  fromUser?: string
  fromDomain?: string
  fromResource?: string
  cmd: string
  appid?: string
  id: string
  cipher?: number
}

export function encodeHeader(h: BlobHeader): Buffer {
  const p = new Proto()
  if (h.chid) p.num(1, h.chid)
  if (h.fromUser && h.fromUser !== '0') p.long(2, h.fromUser)
  if (h.fromDomain) p.str(3, h.fromDomain)
  if (h.fromResource) p.str(4, h.fromResource)
  p.str(5, h.cmd)
  if (h.appid) p.str(6, h.appid)
  p.str(7, h.id)
  if (h.cipher) p.num(9, h.cipher)
  return p.buffer()
}

export function parseHeader(buf: Buffer): BlobHeader {
  const h: BlobHeader = { cmd: '', id: '' }
  readProto(buf, {
    1: (r) => (h.chid = r.uint32()),
    2: (r) => (h.fromUser = r.uint64().toString()),
    3: (r) => (h.fromDomain = r.string()),
    4: (r) => (h.fromResource = r.string()),
    5: (r) => (h.cmd = r.string()),
    6: (r) => (h.appid = r.string()),
    7: (r) => (h.id = r.string()),
    9: (r) => (h.cipher = r.uint32()),
  })
  return h
}

/** CONN payload. The constants are the values the Mi Home app's push SDK sends. */
export function encodeConnConfig(deviceId: string, androidSdk = 30, caps = 0): Buffer {
  return new Proto()
    .num(1, 106)
    .str(4, deviceId)
    .num(5, 48)
    .str(6, DOMAIN)
    .bytes(9, new Proto().num(3, caps).buffer())
    .num(10, androidSdk)
    .buffer()
}

export function parseConnResponse(payload: Buffer): { challenge?: string; host?: string } {
  const res: { challenge?: string; host?: string } = {}
  readProto(payload, { 1: (r) => (res.challenge = r.string()), 2: (r) => (res.host = r.string()) })
  return res
}

export function encodeBindHeader(h: {
  token: string
  kick: string
  method: string
  clientAttrs: string
  cloudAttrs: string
  sig: string
}): Buffer {
  const p = new Proto().str(1, h.token).str(2, h.kick).str(3, h.method)
  if (h.clientAttrs) p.str(4, h.clientAttrs)
  if (h.cloudAttrs) p.str(5, h.cloudAttrs)
  return p.str(6, h.sig).buffer()
}

export function parseBindResult(payload: Buffer): { ok: boolean; errorType?: string; error?: string } {
  const res: { ok: boolean; errorType?: string; error?: string } = { ok: false }
  readProto(payload, {
    1: (r) => (res.ok = r.uint32() === 1),
    2: (r) => (res.errorType = r.string()),
    3: (r) => (res.error = r.string()),
  })
  return res
}

// ---- thrift binary protocol (registration structs) --------------------------

const TType = { BOOL: 2, I32: 8, I64: 10, STRING: 11, STRUCT: 12 } as const
/** Byte sizes of the fixed-width thrift types, used to skip unknown fields. */
const THRIFT_FIXED: Record<number, number> = { 2: 1, 3: 1, 4: 8, 6: 2, 8: 4, 10: 8 }

class ThriftWriter {
  private chunks: Buffer[] = []
  private field(type: number, id: number, body: Buffer = Buffer.alloc(0)): this {
    const head = Buffer.alloc(3)
    head[0] = type
    head.writeInt16BE(id, 1)
    this.chunks.push(head, body)
    return this
  }
  str(id: number, value: string | Buffer): this {
    const data = Buffer.from(value as string, 'utf8')
    const len = Buffer.alloc(4)
    len.writeInt32BE(data.length)
    return this.field(TType.STRING, id, Buffer.concat([len, data]))
  }
  i32(id: number, value: number): this {
    const b = Buffer.alloc(4)
    b.writeInt32BE(value)
    return this.field(TType.I32, id, b)
  }
  i64(id: number, value: bigint): this {
    const b = Buffer.alloc(8)
    b.writeBigInt64BE(value)
    return this.field(TType.I64, id, b)
  }
  bool(id: number, value: boolean): this {
    return this.field(TType.BOOL, id, Buffer.from([value ? 1 : 0]))
  }
  /** A nested struct that is already encoded (including its STOP byte). */
  struct(id: number, encoded: Buffer): this {
    return this.field(TType.STRUCT, id, encoded)
  }
  /** Ends the struct. */
  buffer(): Buffer {
    return Buffer.concat([...this.chunks, Buffer.from([0])])
  }
}

type ThriftValue = Buffer | bigint | number | boolean | ThriftStruct
type ThriftStruct = Map<number, ThriftValue>

function thriftParse(buf: Buffer, start = 0): { fields: ThriftStruct; end: number } {
  const fields: ThriftStruct = new Map()
  let i = start
  while (i < buf.length) {
    const type = buf.readUInt8(i++)
    if (type === 0) break
    const id = buf.readInt16BE(i)
    i += 2
    if (type === TType.STRING) {
      const len = buf.readInt32BE(i)
      fields.set(id, buf.subarray(i + 4, i + 4 + len))
      i += 4 + len
    } else if (type === TType.STRUCT) {
      const sub = thriftParse(buf, i)
      fields.set(id, sub.fields)
      i = sub.end
    } else if (THRIFT_FIXED[type]) {
      if (type === TType.I64) fields.set(id, buf.readBigInt64BE(i))
      else if (type === TType.I32) fields.set(id, buf.readInt32BE(i))
      else if (type === TType.BOOL) fields.set(id, buf.readUInt8(i) !== 0)
      i += THRIFT_FIXED[type]
    } else {
      throw new Error(`mipush: unsupported thrift type ${type} (field ${id})`)
    }
  }
  return { fields, end: i }
}

const thriftString = (v?: ThriftValue) => (Buffer.isBuffer(v) ? v.toString('utf8') : undefined)

/** The user/resource struct nested in a container. */
export function encodeTarget(userId: string, resource: string): Buffer {
  return new ThriftWriter().i64(1, 5n).str(2, userId).str(3, DOMAIN).str(4, resource).buffer()
}

export interface RegistrationFields {
  id: string
  appId: string
  appVersion?: string
  packageName?: string
  token: string
  deviceId?: string
  pushSdkVersionName?: string
  pushSdkVersionCode?: number
  appVersionCode?: number
  sysInt?: number
  reason?: number
}

export function encodeRegistration(r: RegistrationFields): Buffer {
  const w = new ThriftWriter().str(3, r.id).str(4, r.appId)
  if (r.appVersion) w.str(5, r.appVersion)
  if (r.packageName) w.str(6, r.packageName)
  w.str(7, r.token)
  if (r.deviceId) w.str(8, r.deviceId)
  if (r.pushSdkVersionName) w.str(12, r.pushSdkVersionName)
  if (r.pushSdkVersionCode !== undefined) w.i32(13, r.pushSdkVersionCode)
  if (r.appVersionCode !== undefined) w.i32(14, r.appVersionCode)
  if (r.sysInt !== undefined && r.sysInt >= 0) w.i32(19, r.sysInt)
  if (r.reason !== undefined) w.i32(20, r.reason)
  return w.buffer()
}

/** Wraps a payload struct (action 1 = registration) in the outer container. */
export function encodeContainer(
  action: number,
  payload: Buffer,
  appId: string,
  packageName: string,
  userId: string,
  resource: string,
): Buffer {
  return new ThriftWriter()
    .i32(1, action)
    .bool(2, false)
    .bool(3, true)
    .str(4, payload)
    .str(5, appId)
    .str(6, packageName)
    .struct(7, encodeTarget(userId, resource))
    .buffer()
}

/** Server pushes may be wrapped as "PUSH" + gzip; returns the inner container. */
export function unwrapPushFrame(payload: Buffer): Buffer {
  if (payload.length > 4 && payload.toString('latin1', 0, 4) === 'PUSH') {
    const gz = payload.indexOf('1f8b08', 0, 'hex')
    if (gz >= 0) return gunzipSync(payload.subarray(gz))
  }
  return payload
}

export interface RegistrationResult {
  regId?: string
  errorCode?: bigint
  reason?: string
}

export function parseRegistrationResult(containerBytes: Buffer): RegistrationResult {
  const payload = thriftParse(unwrapPushFrame(containerBytes)).fields.get(4)
  if (!Buffer.isBuffer(payload)) return {}
  const r = thriftParse(payload).fields
  const errorCode = r.get(6)
  return {
    regId: thriftString(r.get(8)),
    errorCode: typeof errorCode === 'bigint' ? errorCode : undefined,
    reason: thriftString(r.get(7)),
  }
}

// ---- blobs and frames -------------------------------------------------------

export function encodeBlob(type: number, header: Buffer, payload: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeInt16BE(type, 0)
  head.writeInt16BE(header.length, 2)
  head.writeInt32BE(payload.length, 4)
  return Buffer.concat([head, header, payload])
}

export interface ParsedBlob {
  type: number
  header: BlobHeader
  payload: Buffer
}

export function decodeBlob(buf: Buffer): ParsedBlob {
  const headerLen = buf.readInt16BE(2)
  const payloadLen = buf.readInt32BE(4)
  return {
    type: buf.readInt16BE(0),
    header: parseHeader(buf.subarray(8, 8 + headerLen)),
    payload: buf.subarray(8 + headerLen, 8 + headerLen + payloadLen),
  }
}

export function encodeFrame(blob: Buffer, connKey: Buffer | null): Buffer {
  const body = connKey ? rc4(connKey, blob) : blob
  const head = Buffer.alloc(8)
  head.writeUInt16BE(MAGIC, 0)
  head.writeUInt16BE(VERSION, 2)
  head.writeInt32BE(body.length, 4)
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(adler32(Buffer.concat([head, body])))
  return Buffer.concat([head, body, sum])
}
