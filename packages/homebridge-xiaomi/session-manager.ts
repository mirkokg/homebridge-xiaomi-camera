import type { CameraSession, Logger, MediaFrame, VideoFrame } from 'xiaomi-client-api'

export type ConnectFn = () => Promise<CameraSession>

export interface Consumer {
  /** Video frames start at a keyframe (the cached GOP is replayed first). */
  onFrame(frame: MediaFrame): void
  /** The camera connection dropped; the manager reconnects while consumers remain. */
  onDisconnect?(err?: Error): void
}

export interface SessionManagerOptions {
  name: string
  connect: ConnectFn
  log: Logger
  keepConnected?: boolean
  idleTimeoutMs?: number
  /** Cap on cached frames since the last keyframe (default 600, ~20-40 s). */
  maxGopFrames?: number
  minBackoffMs?: number
  maxBackoffMs?: number
}

export interface Lease {
  readonly session: CameraSession
  release(): void
}

/**
 * Shares one camera connection between live streams and snapshots.
 * Cameras have only a few streaming slots, so every consumer uses the same session.
 */
export class SessionManager {
  private opts: Required<Omit<SessionManagerOptions, 'name' | 'connect' | 'log'>> & SessionManagerOptions
  private session?: CameraSession
  private connecting?: Promise<CameraSession>
  private consumers = new Set<Consumer>()
  private live = new Set<Consumer>()
  private gop: VideoFrame[] = []
  private idleTimer?: NodeJS.Timeout
  private reconnectTimer?: NodeJS.Timeout
  private backoffMs: number
  private stopped = false

  constructor(options: SessionManagerOptions) {
    this.opts = {
      keepConnected: false,
      idleTimeoutMs: 30000,
      maxGopFrames: 600,
      minBackoffMs: 1000,
      maxBackoffMs: 30000,
      ...options,
    }
    this.backoffMs = this.opts.minBackoffMs
  }

  get current() {
    return this.session
  }

  get consumerCount() {
    return this.consumers.size
  }

  get cachedGop(): readonly VideoFrame[] {
    return this.gop
  }

  /** Connects eagerly when keepConnected is set. */
  start() {
    if (this.opts.keepConnected) {
      this.ensureSession().catch(() => this.scheduleReconnect())
    }
  }

  async acquire(consumer: Consumer): Promise<Lease> {
    if (this.stopped) throw new Error('session manager stopped')
    this.consumers.add(consumer)
    this.clearIdle()
    let session: CameraSession
    try {
      session = await this.ensureSession()
    } catch (e) {
      this.consumers.delete(consumer)
      this.maybeIdle()
      throw e
    }
    if (!this.consumers.has(consumer)) {
      // released while connecting
      throw new Error('released before connected')
    }
    // Replay and go live in the same tick, so no frame is lost or duplicated.
    for (const f of this.gop) consumer.onFrame(f)
    this.live.add(consumer)
    let released = false
    return {
      session,
      release: () => {
        if (released) return
        released = true
        this.consumers.delete(consumer)
        this.live.delete(consumer)
        this.maybeIdle()
      },
    }
  }

  stop() {
    this.stopped = true
    this.clearIdle()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.consumers.clear()
    this.live.clear()
    this.closeSession()
  }

  private ensureSession(): Promise<CameraSession> {
    if (this.session && !this.session.closed) return Promise.resolve(this.session)
    if (this.connecting) return this.connecting
    const { log, name } = this.opts
    log.debug(`${name}: connecting`)
    const started = Date.now()
    this.connecting = this.opts
      .connect()
      .then((session) => {
        this.connecting = undefined
        if (this.stopped) {
          session.close()
          throw new Error('session manager stopped')
        }
        this.attach(session)
        this.backoffMs = this.opts.minBackoffMs
        log.info(
          `${name}: connected via ${session.protocol} to ${session.remoteAddress} ` +
            `(${session.info.video.codec}` +
            (session.info.audio ? `, ${session.info.audio.codec}/${session.info.audio.sampleRate}` : '') +
            `) in ${((Date.now() - started) / 1000).toFixed(1)}s`,
        )
        return session
      })
      .catch((e: Error) => {
        this.connecting = undefined
        log.warn(`${name}: connect failed: ${e?.message ?? e}`)
        throw e
      })
    return this.connecting
  }

  private attach(session: CameraSession) {
    this.session = session
    this.gop = []
    session.on('frame', (frame) => this.onFrame(frame))
    session.once('close', (err) => {
      if (this.session !== session) return
      this.session = undefined
      this.gop = []
      if (!this.stopped) {
        this.opts.log.warn(`${this.opts.name}: connection closed${err ? `: ${err.message}` : ''}`)
      }
      for (const c of this.live) c.onDisconnect?.(err)
      if (this.consumers.size || this.opts.keepConnected) this.scheduleReconnect()
    })
    session.start()
  }

  private onFrame(frame: MediaFrame) {
    if (frame.kind === 'video') {
      if (frame.keyframe) {
        this.gop = [frame]
      } else if (this.gop.length) {
        if (this.gop.length >= this.opts.maxGopFrames) this.gop = []
        else this.gop.push(frame)
      }
    }
    for (const c of this.live) {
      try {
        c.onFrame(frame)
      } catch (e) {
        this.opts.log.error(`${this.opts.name}: consumer error: ${(e as Error).message}`)
      }
    }
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const delay = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, this.opts.maxBackoffMs)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.stopped || (!this.consumers.size && !this.opts.keepConnected)) return
      this.ensureSession()
        .then(() => {
          // Consumers that were waiting keep receiving frames from the new session.
        })
        .catch(() => this.scheduleReconnect())
    }, delay)
  }

  private maybeIdle() {
    if (this.consumers.size || this.opts.keepConnected || this.stopped) return
    this.clearIdle()
    if (this.opts.idleTimeoutMs <= 0) {
      this.closeSession()
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (!this.consumers.size && !this.opts.keepConnected) {
        this.opts.log.debug(`${this.opts.name}: idle, disconnecting`)
        this.closeSession()
      }
    }, this.opts.idleTimeoutMs)
  }

  private clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private closeSession() {
    const s = this.session
    this.session = undefined
    this.gop = []
    s?.close()
  }
}
