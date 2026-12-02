// Annex B helpers for H.264/H.265 (replaces go2rtc pkg/h264, pkg/h265 parts we need).

/** Splits an Annex B buffer into NAL units (without start codes). */
export function splitAnnexB(data: Buffer): Buffer[] {
  const nalus: Buffer[] = []
  let start = -1
  let i = 0
  const n = data.length
  while (i + 2 < n) {
    if (data[i] === 0 && data[i + 1] === 0) {
      let sc = 0
      if (data[i + 2] === 1) sc = 3
      else if (i + 3 < n && data[i + 2] === 0 && data[i + 3] === 1) sc = 4
      if (sc) {
        if (start >= 0) nalus.push(data.subarray(start, trimZeros(data, start, i)))
        i += sc
        start = i
        continue
      }
    }
    i++
  }
  if (start >= 0 && start < n) nalus.push(data.subarray(start, n))
  return nalus.filter((x) => x.length > 0)
}

function trimZeros(data: Buffer, start: number, end: number) {
  while (end > start && data[end - 1] === 0) end--
  return end
}

export function isAnnexB(data: Buffer) {
  return (
    data.length >= 4 &&
    data[0] === 0 &&
    data[1] === 0 &&
    (data[2] === 1 || (data[2] === 0 && data[3] === 1))
  )
}

export const h264NaluType = (nalu: Buffer) => nalu[0] & 0x1f
export const h265NaluType = (nalu: Buffer) => (nalu[0] >> 1) & 0x3f

export const H264_IDR = 5
export const H264_SPS = 7
export const H265_VPS = 32
export const H265_SPS = 33

/** True if the access unit contains parameter sets or an IDR/IRAP picture. */
export function isKeyframe(codec: 'h264' | 'h265', data: Buffer) {
  for (const nalu of splitAnnexB(data)) {
    if (codec === 'h264') {
      const t = h264NaluType(nalu)
      if (t === H264_IDR || t === H264_SPS) return true
    } else {
      const t = h265NaluType(nalu)
      if ((t >= 16 && t <= 21) || t === H265_VPS) return true
    }
  }
  return false
}

/** True if the access unit starts a decodable stream (has SPS / VPS), like go2rtc probe. */
export function hasParameterSets(codec: 'h264' | 'h265', data: Buffer) {
  const nalus = splitAnnexB(data)
  if (!nalus.length) return false
  return codec === 'h264'
    ? nalus.some((n) => h264NaluType(n) === H264_SPS)
    : nalus.some((n) => h265NaluType(n) === H265_VPS)
}

/** Parses an ADTS header: sample rate and channels, or undefined. */
export function parseADTS(data: Buffer) {
  if (data.length < 7 || data[0] !== 0xff || (data[1] & 0xf0) !== 0xf0) return
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]
  const sampleRate = rates[(data[2] >> 2) & 0x0f]
  const channels = ((data[2] & 0x01) << 2) | ((data[3] >> 6) & 0x03)
  if (!sampleRate) return
  return { sampleRate, channels: channels || 1 }
}
