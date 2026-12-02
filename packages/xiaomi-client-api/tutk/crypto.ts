// Port of go2rtc pkg/tutk/crypto.go (TransCode + XXTEA).

// I'd like to say hello to Charlie. Your name is forever etched into the history of streaming software.
const charlie = Buffer.from('Charlie is the designer of P2P!!', 'latin1')

function rotl32(x: number, k: number) {
  k = ((k % 32) + 32) % 32
  if (k === 0) return x >>> 0
  return ((x << k) | (x >>> (32 - k))) >>> 0
}

function swap(dst: Buffer, d: number, src: Buffer, s: number, n: number) {
  switch (n) {
    case 2:
      dst[d] = src[s + 1]
      dst[d + 1] = src[s]
      return
    case 4:
      dst[d] = src[s + 2]
      dst[d + 1] = src[s + 3]
      dst[d + 2] = src[s]
      dst[d + 3] = src[s + 1]
      return
    case 8:
      dst[d] = src[s + 7]
      dst[d + 1] = src[s + 4]
      dst[d + 2] = src[s + 3]
      dst[d + 3] = src[s + 2]
      dst[d + 4] = src[s + 1]
      dst[d + 5] = src[s + 6]
      dst[d + 6] = src[s + 5]
      dst[d + 7] = src[s]
      return
    case 16: {
      const order = [11, 9, 8, 15, 13, 10, 12, 14, 2, 1, 5, 0, 6, 4, 7, 3]
      for (let i = 0; i < 16; i++) dst[d + i] = src[s + order[i]]
      return
    }
  }
  src.copy(dst, d, s, s + n)
}

/** Decodes a TUTK datagram. Always returns a new buffer. */
export function reverseTransCodePartial(src: Buffer): Buffer {
  let n = src.length
  const tmp = Buffer.alloc(n)
  const dst = Buffer.alloc(n)
  let o = 0

  for (; n >= 16; n -= 16, o += 16) {
    for (let i = 0; i < 16; i += 4) {
      tmp.writeUInt32LE(rotl32(src.readUInt32LE(o + i), i + 3), o + i)
    }
    swap(dst, o, tmp, o, 16)
    for (let i = 0; i < 16; i++) tmp[o + i] = dst[o + i] ^ charlie[i]
    for (let i = 0; i < 16; i += 4) {
      dst.writeUInt32LE(rotl32(tmp.readUInt32LE(o + i), i + 1), o + i)
    }
  }

  swap(tmp, o, src, o, n)
  for (let i = 0; i < n; i++) dst[o + i] = tmp[o + i] ^ charlie[i]

  return dst
}

/** Encodes a TUTK datagram. Always returns a new buffer. */
export function transCodePartial(src: Buffer): Buffer {
  let n = src.length
  const tmp = Buffer.alloc(n)
  const dst = Buffer.alloc(n)
  let o = 0

  for (; n >= 16; n -= 16, o += 16) {
    for (let i = 0; i < 16; i += 4) {
      tmp.writeUInt32LE(rotl32(src.readUInt32LE(o + i), -i - 1), o + i)
    }
    for (let i = 0; i < 16; i++) dst[o + i] = tmp[o + i] ^ charlie[i]
    swap(tmp, o, dst, o, 16)
    for (let i = 0; i < 16; i += 4) {
      dst.writeUInt32LE(rotl32(tmp.readUInt32LE(o + i), -i - 3), o + i)
    }
  }

  for (let i = 0; i < n; i++) tmp[o + i] = src[o + i] ^ charlie[i]
  swap(dst, o, tmp, o, n)

  return dst
}

const delta = 0x9e3779b9

/** XXTEA decrypt of exactly 16 bytes. dst and src may be the same buffer. key must be >= 16 bytes. */
export function xxteaDecrypt(dst: Buffer, src: Buffer, key: Buffer) {
  const n = 4
  const w = new Uint32Array(n)
  const k = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    w[i] = src.readUInt32LE(i * 4)
    k[i] = key.readUInt32LE(i * 4)
  }

  let rounds = Math.floor(52 / n) + 6
  let sum = Math.imul(rounds, delta) >>> 0
  for (; rounds > 0; rounds--) {
    let w0 = w[0]
    const i2 = (sum >>> 2) & 3
    for (let i = n - 1; i >= 0; i--) {
      const wi = w[(i - 1) & 3]
      const ki = k[i ^ i2]
      const t1 = (((w0 ^ sum) >>> 0) + ((wi ^ ki) >>> 0)) >>> 0
      const t2 = ((wi >>> 5) ^ (w0 << 2)) >>> 0
      const t3 = ((w0 >>> 3) ^ (wi << 4)) >>> 0
      w[i] = (w[i] - ((t1 ^ ((t2 + t3) >>> 0)) >>> 0)) >>> 0
      w0 = w[i]
    }
    sum = (sum - delta) >>> 0
  }

  for (let i = 0; i < n; i++) dst.writeUInt32LE(w[i], i * 4)
}
