import { EventEmitter } from 'node:events'
import type { AudioCodec, MediaFrame, MediaInfo } from './types.ts'

/** Parameters resolved from the Xiaomi cloud (the query of a go2rtc xiaomi:// URL). */
export interface DialParams {
  /** Camera (or hub) LAN IP, optionally with :port. */
  host: string
  did: string
  model: string
  /** miss: "cs2" | "tutk" | other (unsupported). Absent => legacy format. */
  vendor?: string
  uid?: string
  client_public?: string
  client_private?: string
  device_public?: string
  sign?: string
  password?: string
  /** Camera DID behind a hub. */
  subdid?: string
}

export interface SpeakerInfo {
  codec: AudioCodec
  sampleRate: number
  channels: number
  /** Bytes (pcm) or ms (opus) per packet the camera expects. */
  frameMs: number
}

export interface SessionEvents {
  frame: [MediaFrame]
  close: [Error | undefined]
}

/**
 * A live media session with one camera. Emits 'frame' for every video/audio
 * frame and 'close' once when the connection ends.
 */
export abstract class CameraSession extends EventEmitter<SessionEvents> {
  abstract readonly format: 'xiaomi/miss' | 'xiaomi/legacy'
  abstract readonly info: MediaInfo
  abstract readonly protocol: string
  abstract readonly remoteAddress: string
  abstract readonly userAgent: string
  /** Undefined when the camera has no two-way audio support in this format. */
  abstract readonly speaker?: SpeakerInfo

  private closedFlag = false
  get closed() {
    return this.closedFlag
  }

  /** Opens the camera speaker. Call once before writeSpeaker(). */
  abstract startSpeaker(): Promise<void>
  /** One frame in speaker.codec (A-law 40 ms, s16le 40 ms, or one 40 ms Opus packet). */
  abstract writeSpeaker(data: Buffer): Promise<void>

  /** Stops media and closes the transport. Safe to call more than once. */
  close(err?: Error) {
    if (this.closedFlag) return
    this.closedFlag = true
    try {
      this.onClose()
    } finally {
      this.emit('close', err)
    }
  }

  protected abstract onClose(): void

  /** Frames read during probing, replayed by start(). */
  protected pending: MediaFrame[] = []

  /** Begins delivering frames. Call after attaching listeners. */
  abstract start(): void
}
