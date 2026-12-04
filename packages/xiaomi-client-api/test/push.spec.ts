import { afterEach, describe, expect, it, vi } from 'vitest'

// Stands in for the FCM connection; `receiver.notify` delivers a data message.
const receiver = vi.hoisted(() => ({ notify: (_data: Record<string, unknown>) => {} }))
vi.mock('@eneris/push-receiver', () => ({
  PushReceiver: class {
    fcmToken = 'FCM-TOKEN'
    onCredentialsChanged() {}
    onNotification(handler: (envelope: { message: { data: Record<string, unknown> }; persistentId: string }) => void) {
      let n = 0
      receiver.notify = (data) => handler({ message: { data }, persistentId: `p${n++}` })
    }
    async connect() {}
    destroy() {}
  },
}))

import type { XiaomiCloud } from '../cloud.ts'
import { parsePushMessage } from '../push/message.ts'
import { MIPUSH_CLIENT_ATTRS, MIPUSH_CLOUD_ATTRS, pushRegionName } from '../push/mi-home.ts'
import { XiaomiPush, type PushState } from '../push/xiaomi-push.ts'
import { CLIENT_ATTRS, CLOUD_ATTRS } from './mipush-fixtures.ts'

const eventsOf = (data: Record<string, unknown>) => parsePushMessage(data)?.events ?? []

afterEach(() => vi.unstubAllGlobals())

function fakeCloud() {
  const calls: { region: string; url: string; params: any }[] = []
  const cloud = {
    request: async (region: string, url: string, params: any) => {
      calls.push({ region, url, params })
      return {}
    },
  } as unknown as XiaomiCloud
  return { cloud, calls }
}

const DEVICE = { userId: '1', token: 't', ssecurity: 's', devId: 'dev1' }

describe('xiaomi push', () => {
  it('binds with the attributes the SDK test vectors were made with', () => {
    expect(MIPUSH_CLIENT_ATTRS).toBe(CLIENT_ATTRS)
    expect(MIPUSH_CLOUD_ATTRS).toBe(CLOUD_ATTRS)
  })

  it('pushRegionName maps server codes to the names the app sends', () => {
    expect(['de', 'i2', 'ru', 'sg', 'us', 'cn'].map(pushRegionName)).toEqual([
      'Europe',
      'India',
      'Russia',
      'Singapore',
      'Global',
      'Global',
    ])
  })

  it('registers the regId (pushType 0) and the FCM token (pushType 3), then subscribes', async () => {
    const { cloud, calls } = fakeCloud()
    const saved: PushState[] = []
    const push = new XiaomiPush({
      cloud,
      region: 'de',
      cameras: [{ did: '100', region: 'de', pid: 7 }],
      state: { device: DEVICE },
      saveState: (s) => saved.push(structuredClone(s)),
      obtainRegId: async () => 'REGID',
    })
    await push.start()
    push.stop()

    const base = { deviceid: 'dev1', ac_deviceid: 'dev1', region: 'Europe' }
    expect(calls.map((c) => c.url)).toEqual(['/mipush/reg', '/mipush/reg', '/mipush/eventsub'])
    expect(calls.every((c) => c.region === 'de')).toBe(true)
    expect(calls[0].params).toMatchObject({ pushid: 'REGID', pushType: 0, ...base })
    expect(calls[1].params).toMatchObject({ pushid: 'FCM-TOKEN', pushType: 3, ...base })
    expect(calls[2].params).toEqual({
      did: '100',
      pid: 7,
      method: ['event.*'],
      supportUpinfo: true,
      pushid: 'REGID',
      fcmToken: 'FCM-TOKEN',
      expire: 180,
    })
    expect(saved.at(-1)).toMatchObject({ regId: 'REGID', device: DEVICE })
  })

  it('reuses a saved device and regId instead of registering again', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const obtainRegId = vi.fn(async () => 'NEW')
    const { cloud, calls } = fakeCloud()
    const push = new XiaomiPush({
      cloud,
      region: 'sg',
      cameras: [{ did: '1', region: 'sg' }],
      state: { device: DEVICE, regId: 'SAVED' },
      obtainRegId,
    })
    await push.start()
    push.stop()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(obtainRegId).not.toHaveBeenCalled()
    expect(calls[0].params.pushid).toBe('SAVED')
  })

  it('renews subscriptions every 150 seconds and the registration every 12 hours', async () => {
    vi.useFakeTimers()
    try {
      const { cloud, calls } = fakeCloud()
      const push = new XiaomiPush({
        cloud,
        region: 'de',
        cameras: [{ did: '1', region: 'de' }],
        state: { device: DEVICE, regId: 'R' },
      })
      await push.start()
      expect(calls.map((c) => c.url)).toEqual(['/mipush/reg', '/mipush/reg', '/mipush/eventsub'])
      await vi.advanceTimersByTimeAsync(150 * 1000)
      expect(calls.map((c) => c.url).slice(3)).toEqual(['/mipush/eventsub'])
      calls.length = 0
      await vi.advanceTimersByTimeAsync(12 * 3600 * 1000 - 150 * 1000)
      expect(calls.filter((c) => c.url === '/mipush/reg')).toHaveLength(2)
      push.stop()
      calls.length = 0
      await vi.advanceTimersByTimeAsync(12 * 3600 * 1000)
      expect(calls).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports each message once, with its events, and drops repeated deliveries', async () => {
    const { cloud } = fakeCloud()
    const push = new XiaomiPush({ cloud, region: 'de', cameras: [], state: { device: DEVICE, regId: 'R' } })
    await push.start()
    const messages: string[] = []
    const events: string[] = []
    push.on('message', (m) => messages.push(`${m.type}:${m.events.length}`))
    push.on('event', (e) => events.push(`${e.did}:${e.type}`))
    const device = { payload: JSON.stringify({ msgid: 'a', type: 'device', body: { did: '9', model: 'm', attrs: [{ key: 'event.motion' }] } }) }
    receiver.notify(device)
    receiver.notify(device)
    receiver.notify({ payload: JSON.stringify({ msgid: 'b', type: 'share', body: {} }) })
    receiver.notify({ other: 'field' })
    push.stop()
    expect(messages).toEqual(['device:1', 'share:0'])
    expect(events).toEqual(['9:event.motion'])
  })

  it('parsePushMessage reads device attributes out of the payload envelope', () => {
    const payload = JSON.stringify({
      msgid: 'm1',
      type: 'device',
      body: {
        did: 42,
        model: 'isa.camera.hlc7',
        attrs: [
          { key: 'event.motion', value: '["x"]', time: 1700000000 },
          { key: 'prop.power', value: '["on"]', time: 1700000000123 },
        ],
      },
    })
    expect(eventsOf({ 'mi.message_id': 'x', payload })).toEqual([
      { did: '42', model: 'isa.camera.hlc7', type: 'event.motion', time: 1700000000000, value: '["x"]', msgId: 'm1' },
      { did: '42', model: 'isa.camera.hlc7', type: 'prop.power', time: 1700000000123, value: '["on"]', msgId: 'm1' },
    ])
  })

  it('parsePushMessage falls back to "data" and ignores other message types', () => {
    const batch = JSON.stringify({ type: 'device_batch', data: { did: '7', attrs: [{ key: 'event.x', time: 1700000000 }] } })
    expect(eventsOf({ payload: batch })).toMatchObject([{ did: '7', type: 'event.x' }])
    expect(eventsOf({ payload: JSON.stringify({ type: 'share', body: { did: '7', attrs: [{ key: 'a' }] } }) })).toEqual([])
    expect(eventsOf({ payload: JSON.stringify({ type: 'device', body: { did: '7' } }) })).toEqual([])
    // The app ignores device bodies that carry a subtype.
    const routed = { type: 'device', body: { did: '7', subtype: 'routerChanged', attrs: [{ key: 'event.x' }] } }
    expect(eventsOf({ payload: JSON.stringify(routed) })).toEqual([])
    expect(eventsOf({ payload: 'not json' })).toEqual([])
    expect(eventsOf({ foo: 'bar' })).toEqual([])
  })
})
