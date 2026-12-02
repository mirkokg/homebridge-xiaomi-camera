import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Logger } from 'xiaomi-client-api'

/** Upper bound for unwritten stdin data; above it frames are dropped instead of buffered. */
const maxPendingBytes = 8 * 1024 * 1024

export class FfmpegProcess {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<number | null>
  private stopped = false
  private dropping = false
  readonly label: string
  private log: Logger

  constructor(ffmpegPath: string, args: string[], log: Logger, label: string) {
    this.label = label
    this.log = log
    log.debug(`${label}: ${ffmpegPath} ${args.join(' ')}`)
    this.child = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    this.exited = new Promise((resolve) => {
      this.child.on('exit', (code, signal) => {
        if (!this.stopped && code !== 0 && code !== 255) {
          log.warn(`${label}: ffmpeg exited with code ${code}${signal ? ` (${signal})` : ''}`)
        } else {
          log.debug(`${label}: ffmpeg exited (${code ?? signal})`)
        }
        this.stopped = true
        resolve(code)
      })
      this.child.on('error', (e) => {
        log.error(`${label}: failed to start ffmpeg (${ffmpegPath}): ${e.message}`)
        this.stopped = true
        resolve(null)
      })
    })
    this.child.stdin.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EPIPE' && e.code !== 'ERR_STREAM_DESTROYED') {
        log.debug(`${label}: stdin error ${e.message}`)
      }
    })
    let stderrTail = ''
    this.child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000)
      // Progress lines end with \r; split on both so frame counts reach the log.
      const lines = stderrTail.split(/[\r\n]/)
      stderrTail = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) log.debug(`${label}: ${line.trim()}`)
      }
    })
  }

  get running() {
    return !this.stopped
  }

  /** Writes to stdin; drops data while the pipe is congested. */
  write(data: Buffer) {
    if (this.stopped || this.child.stdin.destroyed || !this.child.stdin.writable) return false
    if (this.child.stdin.writableLength > maxPendingBytes) {
      if (!this.dropping) {
        this.dropping = true
        this.log.warn(`${this.label}: ffmpeg is not keeping up, dropping input`)
      }
      return false
    }
    this.dropping = false
    this.child.stdin.write(data)
    return true
  }

  endInput() {
    if (!this.child.stdin.destroyed) this.child.stdin.end()
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    try {
      this.child.stdin.destroy()
    } catch {
      // ignore
    }
    this.child.kill('SIGKILL')
  }
}
