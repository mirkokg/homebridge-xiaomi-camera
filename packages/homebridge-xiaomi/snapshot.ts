import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Logger, MediaFrame, VideoCodec } from 'xiaomi-client-api'
import { FfmpegProcess } from './ffmpeg.ts'
import { hasIdrSlice } from './nal.ts'
import type { Lease, SessionManager } from './session-manager.ts'

const mediaDirectory = path.join(new URL('.', import.meta.url).pathname.replace(/\/lib\/?$/, ''), 'media')
export const cameraOfflinePath = path.join(mediaDirectory, 'camera-offline.jpg')

export interface SnapshotOptions {
  name: string
  ffmpegPath: string
  manager: SessionManager
  log: Logger
  cacheMs?: number
  timeoutMs?: number
}

export function snapshotArgs(codec: VideoCodec, width?: number) {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-probesize',
    '32768',
    '-analyzeduration',
    '0',
    '-f',
    codec === 'h265' ? 'hevc' : 'h264',
    '-i',
    'pipe:0',
    '-frames:v',
    '1',
    ...(width ? ['-vf', `scale=${width}:-2`] : []),
    '-f',
    'image2',
    '-c:v',
    'mjpeg',
    '-q:v',
    '3',
    'pipe:1',
  ]
}

export class SnapshotService {
  private opts: Required<SnapshotOptions>
  private cached?: { image: Buffer; at: number }
  private inflight?: Promise<Buffer>
  private offline?: Buffer

  constructor(options: SnapshotOptions) {
    this.opts = { cacheMs: 10000, timeoutMs: 10000, ...options }
  }

  /** Fresh (or <10 s old) snapshot; falls back to the last good one, then a placeholder. */
  async get(width?: number): Promise<Buffer> {
    if (this.cached && Date.now() - this.cached.at < this.opts.cacheMs) return this.cached.image
    if (!this.inflight) {
      this.inflight = this.capture(width).finally(() => (this.inflight = undefined))
    }
    try {
      const image = await this.inflight
      this.cached = { image, at: Date.now() }
      return image
    } catch (e) {
      this.opts.log.warn(`${this.opts.name}: snapshot failed: ${(e as Error).message}`)
      if (this.cached) return this.cached.image
      this.offline ??= await readFile(cameraOfflinePath)
      return this.offline
    }
  }

  private async capture(width?: number): Promise<Buffer> {
    const { manager, log, name, ffmpegPath, timeoutMs } = this.opts
    const started = Date.now()
    let proc: FfmpegProcess | undefined
    let lease: Lease | undefined
    let timer: NodeJS.Timeout | undefined
    let gotKeyframe = false
    let done = false
    const pendingFrames: MediaFrame[] = []
    // Writes frames from a keyframe up to the first IDR picture, then closes
    // stdin so ffmpeg decodes exactly one picture and exits without probing more.
    const write = (frame: MediaFrame & { kind: 'video' }) => {
      if (done || !proc) return
      proc.write(frame.data)
      if (hasIdrSlice(frame.codec, frame.data)) {
        done = true
        proc.endInput()
      }
    }

    try {
      return await new Promise<Buffer>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs / 1000}s`)), timeoutMs)
        const feed = (frame: MediaFrame) => {
          if (frame.kind !== 'video') return
          if (!gotKeyframe) {
            if (!frame.keyframe) return
            gotKeyframe = true
          }
          if (proc) write(frame)
          else pendingFrames.push(frame)
        }
        manager
          .acquire({
            onFrame: feed,
            onDisconnect: (err) => reject(err ?? new Error('camera disconnected')),
          })
          .then((l) => {
            lease = l
            proc = new FfmpegProcess(ffmpegPath, snapshotArgs(l.session.info.video.codec, width), log, `${name} snapshot`)
            const chunks: Buffer[] = []
            proc.child.stdout.on('data', (c: Buffer) => chunks.push(c))
            proc.exited.then(() => {
              const image = Buffer.concat(chunks)
              if (image.length) resolve(image)
              else reject(new Error('ffmpeg produced no image'))
            }, reject)
            for (const f of pendingFrames.splice(0)) if (f.kind === 'video') write(f)
          }, reject)
      })
    } finally {
      if (timer) clearTimeout(timer)
      lease?.release()
      proc?.stop()
      log.debug(`${name}: snapshot took ${((Date.now() - started) / 1000).toFixed(1)}s`)
    }
  }
}
