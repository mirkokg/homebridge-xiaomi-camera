// Request signing and RC4 encryption of the Mi Home cloud API.
import { createHash, randomBytes } from 'node:crypto'
import { form } from './cloud-http.ts'
import { rc4 as rc4Stream } from './util/rc4.ts'

/** RC4 that drops the first 1024 keystream bytes (Xiaomi "rc4_hash" scheme). */
export function rc4(key: Buffer, data: Buffer): Buffer {
  return rc4Stream(key, data, 1024)
}

export function genNonce(now = Date.now()): Buffer {
  const nonce = Buffer.alloc(12)
  randomBytes(8).copy(nonce)
  nonce.writeUInt32BE(Math.floor(now / 60000) >>> 0, 8)
  return nonce
}

export function genSignedNonce(ssecurity: Buffer, nonce: Buffer): Buffer {
  return createHash('sha256').update(ssecurity).update(nonce).digest()
}

export function genSignature64(
  method: string,
  path: string,
  values: { data: string; rc4_hash__?: string },
  signedNonce: Buffer,
) {
  let s = `${method}&${path}&data=${values.data}`
  if (values.rc4_hash__ !== undefined) s += `&rc4_hash__=${values.rc4_hash__}`
  s += '&' + signedNonce.toString('base64')
  return createHash('sha1').update(s).digest('base64')
}

export function encodeValues(
  method: 'GET' | 'POST',
  apiURL: string,
  params: string,
  ssecurity: Buffer,
  nonce = genNonce(),
) {
  const signedNonce = genSignedNonce(ssecurity, nonce)
  const values: { data: string; rc4_hash__?: string } = { data: params }
  values.rc4_hash__ = genSignature64(method, apiURL, values, signedNonce)
  values.data = rc4(signedNonce, Buffer.from(values.data)).toString('base64')
  values.rc4_hash__ = rc4(signedNonce, Buffer.from(values.rc4_hash__)).toString(
    'base64',
  )
  const signature = genSignature64(method, apiURL, values, signedNonce)
  return {
    signedNonce,
    values: {
      data: values.data,
      rc4_hash__: values.rc4_hash__,
      signature,
      _nonce: nonce.toString('base64'),
    },
  }
}

/** Builds the encrypted form body for an API request (exported for tests). */
export function encodeRequest(
  apiURL: string,
  params: string,
  ssecurity: Buffer,
  nonce = genNonce(),
) {
  const { signedNonce, values } = encodeValues('POST', apiURL, params, ssecurity, nonce)
  return { signedNonce, body: form(values) }
}

export function decodeResponse(body: string, signedNonce: Buffer) {
  const plain = rc4(signedNonce, Buffer.from(body.trim(), 'base64'))
  const res = JSON.parse(plain.toString()) as {
    code: number
    message?: string
    result?: unknown
  }
  if (res.code !== 0) throw new Error(`xiaomi: ${res.message ?? res.code}`)
  return res.result
}
