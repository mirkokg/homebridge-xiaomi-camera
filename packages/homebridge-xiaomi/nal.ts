/** NAL unit types in an Annex B access unit. */
export function nalTypes(codec: 'h264' | 'h265', data: Buffer): number[] {
  const types: number[] = []
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      const b = data[i + 3]
      types.push(codec === 'h264' ? b & 0x1f : (b >> 1) & 0x3f)
      i += 3
    }
  }
  return types
}

/** True if the access unit contains an IDR/IRAP picture slice. */
export function hasIdrSlice(codec: 'h264' | 'h265', data: Buffer) {
  return nalTypes(codec, data).some((t) => (codec === 'h264' ? t === 5 : t >= 16 && t <= 21))
}
