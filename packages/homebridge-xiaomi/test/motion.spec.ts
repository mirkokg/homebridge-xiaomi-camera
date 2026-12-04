import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { silentLogger } from 'xiaomi-client-api'
import type { CameraEvent } from 'xiaomi-client-api'
import { MotionHold, MotionPoller } from '../motion.ts'

const ev = (id: string, time = 0, type = 'Default'): CameraEvent => ({ id, time, type })

describe('MotionPoller', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup(responses: (CameraEvent[] | Error)[]) {
    const motion: boolean[] = []
    const windows: [number, number][] = []
    let i = 0
    const hold = new MotionHold((on) => motion.push(on), 5000)
    const poller = new MotionPoller({
      name: 'cam',
      log: silentLogger,
      intervalMs: 1000,
      lookbackMs: 60000,
      now: () => 100000,
      fetch: async (begin, end) => {
        windows.push([begin, end])
        const r = responses[Math.min(i++, responses.length - 1)]
        if (r instanceof Error) throw r
        return r
      },
      onEvent: () => hold.trigger(),
    })
    return { poller, motion, windows }
  }

  it('ignores events from before the start and reports new ones once', async () => {
    const { poller, motion, windows } = setup([[ev('old')], [ev('new'), ev('old')], [ev('new'), ev('old')]])
    expect(await poller.poll()).toEqual([])
    expect((await poller.poll()).map((e) => e.id)).toEqual(['new'])
    expect(await poller.poll()).toEqual([])
    expect(motion).toEqual([true])
    expect(windows[0]).toEqual([40000, 100000])
    poller.stop()
  })

  it('clears motion after the hold time, extended by further events', async () => {
    const { poller, motion } = setup([[], [ev('a')], [ev('b'), ev('a')]])
    await poller.poll()
    await poller.poll()
    vi.advanceTimersByTime(3000)
    await poller.poll()
    vi.advanceTimersByTime(3000)
    expect(motion).toEqual([true, true])
    vi.advanceTimersByTime(2000)
    expect(motion).toEqual([true, true, false])
    poller.stop()
  })

  it('keeps going after errors without reporting old events as new', async () => {
    const { poller, motion } = setup([new Error('offline'), [ev('x')], [ev('x')], [ev('y'), ev('x')]])
    await poller.poll()
    await poller.poll()
    await poller.poll()
    expect(motion).toEqual([])
    await poller.poll()
    expect(motion).toEqual([true])
    poller.stop()
  })

  it('stops polling when stopped', async () => {
    const fetch = vi.fn(async () => [])
    const poller = new MotionPoller({ name: 'c', log: silentLogger, intervalMs: 1000, fetch, onEvent: () => {} })
    poller.start()
    await vi.advanceTimersByTimeAsync(3500)
    const calls = fetch.mock.calls.length
    poller.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetch.mock.calls.length).toBe(calls)
    expect(calls).toBeGreaterThanOrEqual(3)
  })

  it('polls at the new interval after setInterval', async () => {
    const fetch = vi.fn(async () => [])
    const poller = new MotionPoller({ name: 'c', log: silentLogger, intervalMs: 1000, fetch, onEvent: () => {} })
    poller.start()
    await vi.advanceTimersByTimeAsync(2500)
    expect(fetch).toHaveBeenCalledTimes(3)
    poller.setInterval(10000)
    // The poll already scheduled still runs after 1 s; the next one waits 10 s.
    await vi.advanceTimersByTimeAsync(9500)
    expect(fetch).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(2000)
    expect(fetch).toHaveBeenCalledTimes(5)
    poller.stop()
  })
})
