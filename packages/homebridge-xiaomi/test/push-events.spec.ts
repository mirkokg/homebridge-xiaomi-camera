import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Stands in for the real push client: no network, and the test drives it.
const fake = vi.hoisted(() => ({ instance: undefined as any, failStart: false }))
vi.mock('xiaomi-client-api', async (original) => {
  const { EventEmitter } = await import('node:events')
  class FakePush extends EventEmitter {
    fcmToken = 'FCMTOKEN-secret-value'
    regId = 'REGID-secret-value'
    deviceId = 'DEVICE-secret-value'
    stopped = false
    options: any
    constructor(options: any) {
      super()
      this.options = options
      fake.instance = this
    }
    async start() {
      if (fake.failStart) throw new Error('no network')
      this.options.saveState({ regId: this.regId })
    }
    stop() {
      this.stopped = true
    }
  }
  return { ...(await original<typeof import('xiaomi-client-api')>()), XiaomiPush: FakePush }
})

import { silentLogger } from 'xiaomi-client-api'
import type { CameraPushEvent, XiaomiCloud, XiaomiDevice } from 'xiaomi-client-api'
import { startPushEvents } from '../push/push-events.ts'
import { PushLog, readPushLog } from '../push/push-log.ts'

const camera: XiaomiDevice = { did: '100', name: 'Hall', model: 'isa.camera.x', mac: '', localip: '10.0.0.2', isOnline: true, region: 'de', pid: 3 }

describe('startPushEvents', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'xc-push-'))
    fake.failStart = false
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const start = (onEvent: (e: CameraPushEvent) => void = () => {}) =>
    startPushEvents({
      userId: '42',
      region: 'de',
      cloud: {} as XiaomiCloud,
      devices: [camera],
      storagePath: dir,
      log: silentLogger,
      pushLog: new PushLog(dir),
      onEvent,
    })

  it('subscribes the cameras, saves the state privately and logs the registration without whole tokens', async () => {
    await start()
    expect(fake.instance.options.cameras).toEqual([{ did: '100', region: 'de', pid: 3 }])
    const stateFile = join(dir, 'xiaomi-camera-push-42.json')
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({ regId: 'REGID-secret-value' })
    expect(statSync(stateFile).mode & 0o777).toBe(0o600)
    const [entry] = readPushLog(dir)
    expect(entry.kind).toBe('registration')
    expect(entry.text).toContain('Hall')
    expect(entry.text).toContain('FCMTOKEN…')
    expect(entry.text).not.toContain('secret-value')
  })

  it('logs received messages and events and passes events on', async () => {
    const events: CameraPushEvent[] = []
    await start((e) => events.push(e))
    const event: CameraPushEvent = { did: '100', model: 'isa.camera.x', type: 'event.motion', time: 1, value: '["a"]', msgId: 'm1' }
    ;(fake.instance as EventEmitter).emit('message', { msgId: 'm1', type: 'device', events: [event] })
    ;(fake.instance as EventEmitter).emit('event', event)
    expect(events).toEqual([event])
    const log = readPushLog(dir)
    expect(log.map((e) => e.kind)).toEqual(['registration', 'message', 'event'])
    expect(log[1].text).toContain('type "device", 1 event(s)')
    expect(log[2].text).toBe('Hall: event.motion = ["a"]')
  })

  it('stops the client and logs the error when push cannot start', async () => {
    fake.failStart = true
    await expect(start()).rejects.toThrow('no network')
    expect(fake.instance.stopped).toBe(true)
    expect(readPushLog(dir).map((e) => e.kind)).toEqual(['error'])
  })
})
