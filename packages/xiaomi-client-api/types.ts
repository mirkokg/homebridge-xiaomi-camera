// Shared types for every Xiaomi transport and media format.

/** Low-level P2P transport (CS2 or TUTK). Mirrors go2rtc `miss.Conn`. */
export interface Transport {
  readonly protocol: string // e.g. "cs2+udp", "cs2+tcp", "tutk+udp"
  readonly version: string // e.g. "CS2", "TUTK/25 SDK 3.3.0.6"
  readonly remoteAddress: string

  /** Next command from the camera. Rejects on close or timeout. */
  readCommand(timeoutMs?: number): Promise<{ cmd: number; data: Buffer }>
  /** Sends a command; resolves after ACK (UDP) or after write (TCP). */
  writeCommand(cmd: number, data: Buffer): Promise<void>
  /** Next media packet. Rejects on close or timeout. */
  readPacket(timeoutMs?: number): Promise<{ hdr: Buffer; payload: Buffer }>
  writePacket(hdr: Buffer, payload: Buffer): Promise<void>
  close(): void
  readonly closed: boolean
}

export type VideoCodec = 'h264' | 'h265'
export type AudioCodec = 'pcma' | 'pcmu' | 'pcml' | 'opus' | 'aac'

export interface VideoFrame {
  kind: 'video'
  codec: VideoCodec
  /** Annex B (00 00 00 01 start codes) access unit. */
  data: Buffer
  /** Milliseconds, monotonic within one session. */
  timestamp: number
  keyframe: boolean
}

export interface AudioFrame {
  kind: 'audio'
  codec: AudioCodec
  sampleRate: number
  channels: number
  /** Raw frame: A-law bytes, s16le PCM, one Opus packet, or ADTS AAC. */
  data: Buffer
  timestamp: number
}

export type MediaFrame = VideoFrame | AudioFrame

export interface MediaInfo {
  video: { codec: VideoCodec }
  audio?: { codec: AudioCodec; sampleRate: number; channels: number }
}

export interface StreamOptions {
  /** hd | sd | auto | 0-5 (miss) or fhd | hd | sd | auto (legacy). */
  subtype?: string
  /** Second lens of dual cameras: "2". */
  channel?: string
  /** false disables audio from the camera. */
  audio?: boolean
  /** Force CS2 transport: "udp" | "tcp". */
  transport?: string
  /** Probe timeout in ms (default 15000). */
  probeTimeoutMs?: number
}

export interface Logger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}
