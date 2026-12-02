import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CameraSession, silentLogger } from 'xiaomi-client-api'
import type { MediaFrame, MediaInfo, VideoFrame } from 'xiaomi-client-api'
import { SessionManager } from '../session-manager.ts'

class FakeSession extends CameraSession {
  readonly format = 'xiaomi/miss' as const
  readonly info: MediaInfo = { video: { codec: 'h265' } }
  readonly protocol = 'cs2+udp'
  readonly remoteAddress = '192.168.1.2:32108'
  readonly userAgent = 'fake'
  readonly speaker = undefined
  startedCount = 0
  closedCount = 0
  async startSpeaker() {}
  async writeSpeaker() {}
  start() {
    this.startedCount++
  }
  protected onClose() {
    this.closedCount++
  }
  push(frame: MediaFrame) {
    this.emit('frame', frame)
  }
}

const video = (n: number, keyframe = false): VideoFrame => ({
  kind: 'video',
  codec: 'h265',
  data: Buffer.from([n]),
  timestamp: n,
  keyframe,
})

describe('SessionManager', () => {
  let sessions: FakeSession[]
  let connect: ReturnType<typeof vi.fn<() => Promise<CameraSession>>>

  beforeEach(() => {
    vi.useFakeTimers()
    sessions = []
    connect = vi.fn(async () => {
      const s = new FakeSession()
      sessions.push(s)
      return s
    })
  })
  afterEach(() => vi.useRealTimers())

  const make = (opts: Partial<ConstructorParameters<typeof SessionManager>[0]> = {}) =>
    new SessionManager({ name: 'cam', log: silentLogger, connect, idleTimeoutMs: 30000, ...opts })

  it('shares one connection between concurrent consumers', async () => {
    const m = make()
    const a: MediaFrame[] = []
    const b: MediaFrame[] = []
    const [la, lb] = await Promise.all([m.acquire({ onFrame: (f) => a.push(f) }), m.acquire({ onFrame: (f) => b.push(f) })])
    expect(connect).toHaveBeenCalledTimes(1)
    expect(la.session).toBe(lb.session)
    expect(sessions[0].startedCount).toBe(1)
    sessions[0].push(video(1, true))
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(1)
  })

  it('closes the session after the idle timeout once the last consumer leaves', async () => {
    const m = make()
    const l1 = await m.acquire({ onFrame() {} })
    const l2 = await m.acquire({ onFrame() {} })
    l1.release()
    vi.advanceTimersByTime(60000)
    expect(sessions[0].closed).toBe(false)
    l2.release()
    l2.release() // idempotent
    vi.advanceTimersByTime(29999)
    expect(sessions[0].closed).toBe(false)
    vi.advanceTimersByTime(1)
    expect(sessions[0].closed).toBe(true)
  })

  it('cancels the idle close when a new consumer arrives', async () => {
    const m = make()
    ;(await m.acquire({ onFrame() {} })).release()
    vi.advanceTimersByTime(10000)
    await m.acquire({ onFrame() {} })
    vi.advanceTimersByTime(60000)
    expect(sessions[0].closed).toBe(false)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('never idles out with keepConnected', async () => {
    const m = make({ keepConnected: true })
    m.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(connect).toHaveBeenCalledTimes(1)
    ;(await m.acquire({ onFrame() {} })).release()
    vi.advanceTimersByTime(600000)
    expect(sessions[0].closed).toBe(false)
  })

  it('replays the GOP from the last keyframe to new consumers', async () => {
    const m = make({ maxGopFrames: 3 })
    const l = await m.acquire({ onFrame() {} })
    const s = sessions[0]
    s.push(video(1)) // before any keyframe: not cached
    s.push(video(2, true))
    s.push(video(3))
    s.push({ kind: 'audio', codec: 'pcma', sampleRate: 8000, channels: 1, data: Buffer.alloc(1), timestamp: 3 })
    const got: MediaFrame[] = []
    await m.acquire({ onFrame: (f) => got.push(f) })
    expect(got.map((f) => f.timestamp)).toEqual([2, 3])
    s.push(video(4))
    expect(got.map((f) => f.timestamp)).toEqual([2, 3, 4])
    // cap reached: cache dropped until the next keyframe
    s.push(video(5))
    expect(m.cachedGop).toHaveLength(0)
    s.push(video(6, true))
    expect(m.cachedGop.map((f) => f.timestamp)).toEqual([6])
    l.release()
  })

  it('reconnects with backoff while consumers remain', async () => {
    const m = make({ minBackoffMs: 1000 })
    const disconnects: unknown[] = []
    await m.acquire({ onFrame() {}, onDisconnect: (e) => disconnects.push(e) })
    sessions[0].close(new Error('boom'))
    expect(disconnects).toHaveLength(1)
    expect(m.current).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1000)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(m.current).toBe(sessions[1])
  })

  it('does not reconnect when nobody is watching', async () => {
    const m = make({ idleTimeoutMs: 0 })
    const l = await m.acquire({ onFrame() {} })
    l.release()
    expect(sessions[0].closed).toBe(true)
    await vi.advanceTimersByTimeAsync(60000)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('removes the consumer when connecting fails', async () => {
    connect.mockRejectedValueOnce(new Error('offline'))
    const m = make()
    await expect(m.acquire({ onFrame() {} })).rejects.toThrow('offline')
    expect(m.consumerCount).toBe(0)
  })
})
