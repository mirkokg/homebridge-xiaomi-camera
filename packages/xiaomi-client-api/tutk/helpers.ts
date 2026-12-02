// Port of go2rtc pkg/tutk/helpers.go (ICAM and session id only).

export function genSessionId(): Buffer {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(process.hrtime.bigint() + BigInt(Date.now()) * 1000000n)
  return b
}

export function icam(cmd: number, ...args: number[]): Buffer {
  // 0   4943414d  ICAM
  // 4   d807ff00  command
  // 8   00000000000000
  // 15  02        args count
  // 16  00000000000000
  // 23  0101      args
  const n = args.length
  const b = Buffer.alloc(23 + n)
  b.write('ICAM', 0, 'latin1')
  b.writeUInt32LE(cmd >>> 0, 4)
  b[15] = n & 0xff
  for (let i = 0; i < n; i++) b[23 + i] = args[i] & 0xff
  return b
}
