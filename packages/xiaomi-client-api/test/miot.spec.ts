import { describe, expect, it } from 'vitest'
import { encodeRequest, encodeValues, genSignature64, rc4, XiaomiCloud } from '../cloud.ts'
import type { MiotSpec } from '../miot.ts'
import { readSettings, settingsFromSpec, writeSetting } from '../miot.ts'

const spec: MiotSpec = {
  type: 'urn:miot-spec-v2:device:camera:0000A01C:test:1',
  description: 'Camera',
  services: [
    {
      iid: 1,
      type: 'urn:miot-spec-v2:service:device-information:00007801:test:1',
      description: 'Device Information',
      properties: [{ iid: 1, type: 'urn:miot-spec-v2:property:manufacturer:00000001:test:1', description: 'Manufacturer', format: 'string', access: ['read'] }],
    },
    {
      iid: 2,
      type: 'urn:miot-spec-v2:service:camera-control:0000782F:test:1',
      description: 'Camera Control',
      properties: [
        { iid: 1, type: 'urn:miot-spec-v2:property:on:00000006:test:1', description: 'Switch Status', format: 'bool', access: ['read', 'write', 'notify'] },
        { iid: 2, type: 'urn:miot-spec-v2:property:image-rollover:00000058:test:1', description: 'Image Rollover', format: 'uint16', access: ['read', 'write'], 'value-range': [0, 180, 180] },
        {
          iid: 3,
          type: 'urn:miot-spec-v2:property:night-shot:00000057:test:1',
          description: 'Night Shot',
          format: 'uint8',
          access: ['read', 'write'],
          'value-list': [
            { value: 0, description: 'On' },
            { value: 1, description: 'Off' },
            { value: 2, description: 'Auto' },
          ],
        },
        { iid: 4, type: 'urn:miot-spec-v2:property:alarm-interval:00000063:test:1', description: 'Alarm Interval', format: 'uint8', access: ['read', 'write'], 'value-range': [1, 30, 1], unit: 'minutes' },
        { iid: 5, type: 'urn:miot-spec-v2:property:status:00000007:test:1', description: 'Status', format: 'uint8', access: ['read', 'notify'] },
        { iid: 6, type: 'urn:miot-spec-v2:property:name:00000001:test:1', description: 'Name', format: 'string', access: ['read', 'write'] },
      ],
    },
    {
      iid: 3,
      type: 'urn:miot-spec-v2:service:p2p-stream:00007817:test:1',
      description: 'P2P Stream',
      properties: [{ iid: 1, type: 'urn:miot-spec-v2:property:on:00000006:test:1', description: 'Switch', format: 'bool', access: ['read', 'write'] }],
    },
  ],
}

function fakeCloud(answer: (url: string, params: any) => unknown) {
  const calls: { url: string; params: any }[] = []
  const cloud = {
    request: async (_region: string, url: string, params: any) => {
      calls.push({ url, params })
      return answer(url, params)
    },
  } as unknown as XiaomiCloud
  return { cloud, calls }
}

describe('MIoT settings', () => {
  it('turns a spec into settings, skipping read-only, string and plumbing properties', () => {
    const s = settingsFromSpec(spec)
    expect(s.map((x) => x.key)).toEqual([
      'camera-control/on',
      'camera-control/image-rollover',
      'camera-control/night-shot',
      'camera-control/alarm-interval',
    ])
    expect(s[0]).toMatchObject({ siid: 2, piid: 1, kind: 'bool', name: 'Switch Status', service: 'Camera Control' })
    expect(s[1]).toMatchObject({ kind: 'enum', options: [{ value: 0, label: '0' }, { value: 180, label: '180' }] })
    expect(s[2].options).toEqual([
      { value: 0, label: 'On' },
      { value: 1, label: 'Off' },
      { value: 2, label: 'Auto' },
    ])
    expect(s[3]).toMatchObject({ kind: 'range', min: 1, max: 30, step: 1, unit: 'minutes' })
  })

  it('marks properties the firmware rejects as unsupported', async () => {
    const settings = settingsFromSpec(spec)
    const { cloud, calls } = fakeCloud(() => [
      { did: '1', siid: 2, piid: 1, code: 0, value: true },
      { did: '1', siid: 2, piid: 2, code: 0, value: 180 },
      { did: '1', siid: 2, piid: 3, code: -704030013 },
      { did: '1', siid: 2, piid: 4, code: 0, value: 'oops' },
    ])
    const values = await readSettings(cloud, 'de', '1', settings)
    expect(calls[0]).toEqual({
      url: '/miotspec/prop/get',
      params: { params: settings.map((s) => ({ did: '1', siid: s.siid, piid: s.piid })) },
    })
    expect(values.map((v) => [v.setting.key, v.supported, v.value])).toEqual([
      ['camera-control/on', true, true],
      ['camera-control/image-rollover', true, 180],
      ['camera-control/night-shot', false, undefined],
      ['camera-control/alarm-interval', false, undefined],
    ])
  })

  it('validates values before writing and reports rejections', async () => {
    const [on, rollover, night, interval] = settingsFromSpec(spec)
    const { cloud, calls } = fakeCloud((_url, p) => [{ ...p.params[0], code: p.params[0].value === 2 ? -1 : 0 }])
    await writeSetting(cloud, 'de', '1', on, false)
    expect(calls[0]).toEqual({ url: '/miotspec/prop/set', params: { params: [{ did: '1', siid: 2, piid: 1, value: false }] } })
    await expect(writeSetting(cloud, 'de', '1', on, 1)).rejects.toThrow('wrong value type')
    await expect(writeSetting(cloud, 'de', '1', rollover, 90)).rejects.toThrow('not a valid value')
    await expect(writeSetting(cloud, 'de', '1', interval, 31)).rejects.toThrow('out of range')
    await expect(writeSetting(cloud, 'de', '1', night, 2)).rejects.toThrow('rejected')
    expect(calls).toHaveLength(2)
  })
})

describe('cloud', () => {
  it('reads every page of the device list', async () => {
    const cloud = new XiaomiCloud()
    const pages: Record<string, unknown> = {
      '': { list: [{ did: '1', name: 'a', model: 'x.camera.1' }], has_more: true, next_start_did: '1' },
      '1': { list: [{ did: '2', name: 'b', model: 'x.camera.2' }, { did: '1', name: 'a', model: 'x.camera.1' }], has_more: false, next_start_did: '' },
    }
    const seen: unknown[] = []
    cloud.request = (async (_r: string, _u: string, p: any) => {
      seen.push(p)
      return pages[p.start_did]
    }) as typeof cloud.request
    const devices = await cloud.getDevices('de')
    expect(seen).toEqual([{ start_did: '', limit: 200 }, { start_did: '1', limit: 200 }])
    expect(devices.map((d) => d.did)).toEqual(['1', '2'])
  })

  it('stops paging when the server repeats the cursor', async () => {
    const cloud = new XiaomiCloud()
    let n = 0
    cloud.request = (async () => {
      n++
      return { list: [], has_more: true, next_start_did: 'same' }
    }) as typeof cloud.request
    await cloud.getDevices('de')
    expect(n).toBe(2)
  })

  it('signs GET requests with the method in the signature', () => {
    const ssecurity = Buffer.alloc(16, 7)
    const nonce = Buffer.alloc(12, 1)
    const { values, signedNonce } = encodeValues('GET', '/common/app/get/eventlist', '{"a":1}', ssecurity, nonce)
    expect(rc4(signedNonce, Buffer.from(values.data, 'base64')).toString()).toBe('{"a":1}')
    const expected = genSignature64('GET', '/common/app/get/eventlist', { data: values.data, rc4_hash__: values.rc4_hash__ }, signedNonce)
    expect(values.signature).toBe(expected)
    const post = encodeRequest('/x', '{"a":1}', ssecurity, nonce)
    expect(post.body).toBe(new URLSearchParams(encodeValues('POST', '/x', '{"a":1}', ssecurity, nonce).values).toString())
  })
})
