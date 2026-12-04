import type { XiaomiCloud } from './cloud.ts'

const SPEC_HOST = 'https://miot-spec.org/miot-spec-v2'
const TIMEOUT_MS = 15000

export interface SettingOption {
  value: number
  label: string
}

export interface CameraSetting {
  key: string
  siid: number
  piid: number
  service: string
  name: string
  kind: 'bool' | 'enum' | 'range'
  options?: SettingOption[]
  min?: number
  max?: number
  step?: number
  unit?: string
}

export interface SettingValue {
  setting: CameraSetting
  supported: boolean
  value?: boolean | number
}

interface SpecProperty {
  iid: number
  type: string
  description: string
  format: string
  access: string[]
  unit?: string
  'value-list'?: { value: number; description: string }[]
  'value-range'?: number[]
}

interface SpecService {
  iid: number
  type: string
  description: string
  properties?: SpecProperty[]
}

export interface MiotSpec {
  type: string
  description: string
  services: SpecService[]
}

const HIDDEN_SERVICES =
  /^(device-information|extra-device-information|p2p-stream|camera-stream-for-.*|camera-ipc-cloud|memory-card-management|self-check|ota|time-zone|hs-extend|other-functions|custom-function)$/

const nameOf = (urn: string) => urn.split(':')[3] ?? urn

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`miot-spec: HTTP ${res.status}`)
  return res.json()
}

let instances: Promise<{ model: string; version: number; type: string; status: string }[]> | undefined
const specs = new Map<string, Promise<MiotSpec | undefined>>()

export function fetchSpec(model: string): Promise<MiotSpec | undefined> {
  let spec = specs.get(model)
  if (!spec) {
    spec = (async () => {
      instances ??= getJson(`${SPEC_HOST}/instances?status=all`).then((j) => j.instances ?? [])
      const all = (await instances).filter((i) => i.model === model)
      if (!all.length) return undefined
      const pick = (list: typeof all) => list.sort((a, b) => b.version - a.version)[0]
      const best = pick(all.filter((i) => i.status === 'released')) ?? pick(all)
      return (await getJson(`${SPEC_HOST}/instance?type=${encodeURIComponent(best.type)}`)) as MiotSpec
    })()
    spec.catch(() => specs.delete(model))
    specs.set(model, spec)
  }
  return spec
}

export function settingsFromSpec(spec: MiotSpec): CameraSetting[] {
  const out: CameraSetting[] = []
  for (const s of spec.services ?? []) {
    const service = nameOf(s.type)
    if (HIDDEN_SERVICES.test(service)) continue
    for (const p of s.properties ?? []) {
      if (!p.access?.includes('read') || !p.access?.includes('write')) continue
      const base = {
        key: `${service}/${nameOf(p.type)}`,
        siid: s.iid,
        piid: p.iid,
        service: s.description,
        name: p.description,
      }
      if (p.format === 'bool') {
        out.push({ ...base, kind: 'bool' })
      } else if (/^u?int\d+$|^float$/.test(p.format)) {
        const list = p['value-list']
        const range = p['value-range']
        if (list?.length) {
          out.push({ ...base, kind: 'enum', options: list.map((v) => ({ value: v.value, label: v.description })) })
        } else if (range?.length === 3) {
          const [min, max, step] = range
          if ((max - min) / (step || 1) <= 4) {
            const options: SettingOption[] = []
            for (let v = min; v <= max; v += step || 1) options.push({ value: v, label: String(v) })
            out.push({ ...base, kind: 'enum', options })
          } else {
            out.push({ ...base, kind: 'range', min, max, step, unit: p.unit && p.unit !== 'none' ? p.unit : undefined })
          }
        }
      }
    }
  }
  return out
}

interface PropResult {
  siid: number
  piid: number
  code: number
  value?: unknown
}

export async function readSettings(
  cloud: XiaomiCloud,
  region: string,
  did: string,
  settings: CameraSetting[],
): Promise<SettingValue[]> {
  if (!settings.length) return []
  const res = (await cloud.request(region, '/miotspec/prop/get', {
    params: settings.map((s) => ({ did, siid: s.siid, piid: s.piid })),
  })) as PropResult[]
  return settings.map((setting) => {
    const r = res?.find((x) => x.siid === setting.siid && x.piid === setting.piid)
    const ok = r?.code === 0 && (typeof r.value === 'boolean' || typeof r.value === 'number')
    return { setting, supported: ok, value: ok ? (r!.value as boolean | number) : undefined }
  })
}

export async function writeSetting(
  cloud: XiaomiCloud,
  region: string,
  did: string,
  setting: CameraSetting,
  value: boolean | number,
): Promise<void> {
  if (setting.kind === 'bool' ? typeof value !== 'boolean' : typeof value !== 'number') {
    throw new Error(`miot: wrong value type for ${setting.key}`)
  }
  if (setting.kind === 'enum' && !setting.options!.some((o) => o.value === value)) {
    throw new Error(`miot: ${value} is not a valid value for ${setting.key}`)
  }
  if (setting.kind === 'range' && ((value as number) < setting.min! || (value as number) > setting.max!)) {
    throw new Error(`miot: ${value} is out of range for ${setting.key}`)
  }
  const res = (await cloud.request(region, '/miotspec/prop/set', {
    params: [{ did, siid: setting.siid, piid: setting.piid, value }],
  })) as PropResult[]
  const code = res?.[0]?.code
  if (code !== 0 && code !== 1) throw new Error(`miot: camera rejected ${setting.key} (code ${code})`)
}

export async function detectSettings(
  cloud: XiaomiCloud,
  region: string,
  did: string,
  model: string,
): Promise<SettingValue[]> {
  const spec = await fetchSpec(model)
  if (!spec) return []
  return readSettings(cloud, region, did, settingsFromSpec(spec))
}
