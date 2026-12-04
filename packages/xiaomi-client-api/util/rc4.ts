/**
 * RC4 keystream XOR (encrypt and decrypt are the same operation).
 *
 * Node's bundled OpenSSL 3 no longer provides RC4, so this cannot come from
 * node:crypto. `drop` discards that many leading keystream bytes: the Mi Home
 * cloud API drops 1024, the MiPush channel drops none.
 */
export function rc4(key: Buffer, data: Buffer, drop = 0): Buffer {
  const s = new Uint8Array(256)
  for (let i = 0; i < 256; i++) s[i] = i
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff
    ;[s[i], s[j]] = [s[j], s[i]]
  }
  let i = 0
  let j = 0
  const next = () => {
    i = (i + 1) & 0xff
    j = (j + s[i]) & 0xff
    ;[s[i], s[j]] = [s[j], s[i]]
    return s[(s[i] + s[j]) & 0xff]
  }
  for (let k = 0; k < drop; k++) next()
  const out = Buffer.allocUnsafe(data.length)
  for (let k = 0; k < data.length; k++) out[k] = data[k] ^ next()
  return out
}
