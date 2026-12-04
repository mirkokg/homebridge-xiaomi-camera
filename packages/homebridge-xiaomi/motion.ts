import type { CameraEvent, Logger } from 'xiaomi-client-api'

/**
 * Turns single motion reports into a sensor state: detected right away, and
 * cleared once nothing new was reported for the hold time.
 */
export class MotionHold {
  private timer?: NodeJS.Timeout
  private onMotion: (detected: boolean) => void
  private holdMs: number

  constructor(onMotion: (detected: boolean) => void, holdMs = 30000) {
    this.onMotion = onMotion
    this.holdMs = holdMs
  }

  trigger() {
    this.onMotion(true)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.onMotion(false), this.holdMs)
  }

  stop() {
    clearTimeout(this.timer)
  }
}

export interface MotionPollerOptions {
  name: string
  fetch: (beginMs: number, endMs: number) => Promise<CameraEvent[]>
  /** Called with the newest event when the cloud event log has new entries. */
  onEvent: (event: CameraEvent) => void
  log: Logger
  intervalMs?: number
  lookbackMs?: number
  now?: () => number
}

/** Watches the camera's cloud event log for new entries. */
export class MotionPoller {
  private opts: Required<Omit<MotionPollerOptions, 'name' | 'fetch' | 'onEvent' | 'log'>> & MotionPollerOptions
  private seen = new Set<string>()
  private timer?: NodeJS.Timeout
  private primed = false
  private failures = 0
  private stopped = false

  constructor(options: MotionPollerOptions) {
    this.opts = { intervalMs: 10000, lookbackMs: 10 * 60000, now: Date.now, ...options }
  }

  start() {
    void this.poll()
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }

  /** Takes effect from the next poll. */
  setInterval(intervalMs: number) {
    this.opts.intervalMs = intervalMs
  }

  async poll(): Promise<CameraEvent[]> {
    if (this.stopped) return []
    const now = this.opts.now()
    let fresh: CameraEvent[] = []
    try {
      const events = await this.opts.fetch(now - this.opts.lookbackMs, now)
      fresh = events.filter((e) => e.id && !this.seen.has(e.id))
      for (const e of fresh) this.seen.add(e.id)
      this.trimSeen()
      if (!this.primed) {
        this.primed = true
        fresh = []
      }
      if (this.failures) this.opts.log.info(`${this.opts.name}: motion events available again`)
      this.failures = 0
      if (fresh.length) this.opts.onEvent(fresh[0])
    } catch (e) {
      this.failures++
      const msg = `${this.opts.name}: could not read motion events: ${(e as Error).message}`
      if (this.failures === 3) this.opts.log.warn(msg)
      else this.opts.log.debug(msg)
    }
    if (!this.stopped) {
      const delay = this.opts.intervalMs * Math.min(2 ** Math.max(0, this.failures - 2), 30)
      this.timer = setTimeout(() => void this.poll(), delay)
    }
    return fresh
  }

  private trimSeen() {
    if (this.seen.size <= 500) return
    const keep = [...this.seen].slice(-250)
    this.seen = new Set(keep)
  }
}
