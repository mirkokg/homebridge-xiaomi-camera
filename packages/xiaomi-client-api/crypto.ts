// Port of go2rtc pkg/xiaomi/crypto.
import { createCipheriv, randomBytes } from 'node:crypto'
import nacl from 'tweetnacl'

export function generateKey(): { publicKey: Buffer; privateKey: Buffer } {
  const kp = nacl.box.keyPair()
  return { publicKey: Buffer.from(kp.publicKey), privateKey: Buffer.from(kp.secretKey) }
}

/** NaCl box.Precompute(devicePublic, clientPrivate); both hex encoded. */
export function calcSharedKey(devicePublicHex: string, clientPrivateHex: string): Buffer {
  const pub = Buffer.from(devicePublicHex, 'hex')
  const priv = Buffer.from(clientPrivateHex, 'hex')
  if (pub.length !== 32 || priv.length !== 32) {
    throw new Error('xiaomi: wrong key length')
  }
  return Buffer.from(nacl.box.before(pub, priv))
}

/** Unauthenticated ChaCha20 (IETF, 12 byte nonce, counter 0) with an 8 byte nonce in nonce[4:]. */
function chacha20(key32: Buffer, nonce8: Buffer, src: Buffer): Buffer {
  // Node's chacha20 IV = 4 byte LE counter + 12 byte nonce.
  const iv = Buffer.alloc(16)
  nonce8.copy(iv, 8)
  const c = createCipheriv('chacha20', key32, iv)
  return Buffer.concat([c.update(src), c.final()])
}

/** Returns nonce8 + ciphertext. */
export function encode(src: Buffer, key32: Buffer): Buffer {
  const nonce = randomBytes(8)
  return Buffer.concat([nonce, chacha20(key32, nonce, src)])
}

export function decode(src: Buffer, key32: Buffer): Buffer {
  if (src.length < 8) throw new Error('xiaomi: encrypted payload too small')
  return chacha20(key32, src.subarray(0, 8), src.subarray(8))
}

export function decodeNonce(src: Buffer, nonce8: Buffer, key32: Buffer): Buffer {
  return chacha20(key32, nonce8, src)
}
