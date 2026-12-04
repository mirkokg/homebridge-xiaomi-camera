// Backend of the plugin's settings page in the Homebridge UI: Mi account login
// (with captcha and email/SMS verification) and the camera list.
//
// The password only lives in memory for the duration of a login; the page
// stores userId + passToken in config.json, like `npm run auth` does.
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils'
import {
  detectSettings,
  isCameraModel,
  LoginError,
  REGIONS,
  XiaomiCloud,
  fetchSpec,
  settingsFromSpec,
  writeSetting,
  type CameraSetting,
  type SettingValue,
  type XiaomiDevice,
} from 'xiaomi-client-api'
import { readPushLog } from '../push/push-log.ts'

export interface CameraInfo {
  did: string
  name: string
  model: string
  isOnline: boolean
  localip: string
}

/** What a login step returns to the page. */
export type LoginStep =
  | { captcha: string } // base64 image
  | { verify: string } // where the code was sent
  | { account: { userId: string; passToken: string; region: string }; cameras: CameraInfo[] }

const toCamera = (d: XiaomiDevice): CameraInfo => ({
  did: d.did,
  name: d.name,
  model: d.model,
  isOnline: d.isOnline,
  localip: d.localip,
})

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^xiaomi: /, '')

/** The region with the most cameras (accounts are usually in exactly one). */
async function scanRegions(cloud: XiaomiCloud) {
  const results = await Promise.allSettled(REGIONS.map((r) => cloud.getDevices(r)))
  let region = 'cn'
  let cameras: CameraInfo[] = []
  results.forEach((res, i) => {
    if (res.status !== 'fulfilled') return
    const cams = res.value.filter((d) => isCameraModel(d.model)).map(toCamera)
    if (cams.length > cameras.length) {
      region = REGIONS[i]
      cameras = cams
    }
  })
  return { region, cameras }
}

interface Account {
  userId: string
  passToken: string
  region?: string
}

/** A camera setting as the page sees it: no MIoT ids, plus the current value. */
export type FeatureSetting = Omit<CameraSetting, 'siid' | 'piid'> & { value: boolean | number }

const toFeature = ({ setting: { siid, piid, ...shown }, value }: SettingValue): FeatureSetting => ({ ...shown, value: value! })

const EVENT_WINDOW_MS = 7 * 24 * 3600 * 1000

class XiaomiUiServer extends HomebridgePluginUiServer {
  private cloud?: XiaomiCloud
  private qrWait?: () => Promise<void>
  private clients = new Map<string, Promise<XiaomiCloud>>()

  constructor() {
    super()
    this.onRequest('/login', this.login)
    this.onRequest('/captcha', this.captcha)
    this.onRequest('/verify', this.verify)
    this.onRequest('/cameras', this.cameras)
    this.onRequest('/qr/start', this.qrStart)
    this.onRequest('/qr/wait', this.qrPoll)
    this.onRequest('/features', this.features)
    this.onRequest('/setting', this.setting)
    this.onRequest('/push/log', this.pushLog)
    this.ready()
  }

  private async step(run: (cloud: XiaomiCloud) => Promise<void>): Promise<LoginStep> {
    const cloud = this.cloud
    if (!cloud) throw new RequestError('Login session expired, please start again', {})
    try {
      await run(cloud)
    } catch (e) {
      if (e instanceof LoginError) {
        if (e.captcha) return { captcha: e.captcha.toString('base64') }
        return { verify: e.verifyEmail || e.verifyPhone || 'your phone or email' }
      }
      throw new RequestError(message(e), {})
    }
    this.cloud = undefined
    const { userId, passToken } = cloud.userToken()
    const { region, cameras } = await scanRegions(cloud)
    return { account: { userId, passToken, region }, cameras }
  }

  login = async ({ username, password }: { username: string; password: string }) => {
    if (!username || !password) throw new RequestError('Enter the account and password', {})
    this.cloud = new XiaomiCloud()
    return this.step((c) => c.login(String(username).trim(), String(password)))
  }

  captcha = async ({ code }: { code: string }) => this.step((c) => c.loginWithCaptcha(String(code).trim()))

  verify = async ({ code }: { code: string }) => this.step((c) => c.loginWithVerify(String(code).trim()))

  qrStart = async () => {
    const cloud = new XiaomiCloud()
    try {
      const { image, timeoutSeconds, wait } = await cloud.startQrLogin()
      this.cloud = cloud
      this.qrWait = wait
      return { image: image.toString('base64'), timeoutSeconds }
    } catch (e) {
      throw new RequestError(`Could not get a QR code: ${message(e)}`, {})
    }
  }

  qrPoll = async () => {
    const wait = this.qrWait
    this.qrWait = undefined
    if (!wait) throw new RequestError('QR login expired, please start again', {})
    return this.step(() => wait())
  }

  private client(account: Account) {
    const key = `${account.userId}:${account.passToken}`
    let c = this.clients.get(key)
    if (!c) {
      c = XiaomiCloud.fromToken(String(account.userId), String(account.passToken))
      c.catch(() => this.clients.delete(key))
      this.clients.set(key, c)
    }
    return c
  }

  features = async ({ account, did, model }: { account: Account; did: string; model: string }) => {
    try {
      const cloud = await this.client(account)
      const region = account.region || 'cn'
      const [settings, events] = await Promise.allSettled([
        detectSettings(cloud, region, String(did), String(model)),
        cloud.getCameraEvents(region, String(did), String(model), Date.now() - EVENT_WINDOW_MS, Date.now()),
      ])
      return {
        settings: settings.status === 'fulfilled' ? settings.value.filter((v) => v.supported).map(toFeature) : [],
        settingsError: settings.status === 'rejected' ? message(settings.reason) : undefined,
        events: events.status === 'fulfilled' ? { count: events.value.length } : { error: message(events.reason) },
      }
    } catch (e) {
      throw new RequestError(`Could not read camera features: ${message(e)}`, {})
    }
  }

  setting = async ({ account, did, model, key, value }: { account: Account; did: string; model: string; key: string; value: boolean | number }) => {
    try {
      const spec = await fetchSpec(String(model))
      const setting = spec && settingsFromSpec(spec).find((s) => s.key === key)
      if (!setting) throw new Error(`unknown setting ${key}`)
      await writeSetting(await this.client(account), account.region || 'cn', String(did), setting, value)
      return { ok: true }
    } catch (e) {
      throw new RequestError(`Could not change the setting: ${message(e)}`, {})
    }
  }

  /** The plugin's push activity log, newest first. */
  pushLog = async () => ({ entries: readPushLog(this.homebridgeStoragePath ?? '').reverse() })

  /** Cameras of a saved account; also returns a refreshed passToken if Xiaomi issued one. */
  cameras = async ({ userId, passToken, region }: { userId: string; passToken: string; region?: string }) => {
    try {
      const cloud = await this.client({ userId, passToken })
      const devices = await cloud.getDevices(region || 'cn')
      return {
        cameras: devices.filter((d) => isCameraModel(d.model)).map(toCamera),
        passToken: cloud.passToken && cloud.passToken !== passToken ? cloud.passToken : undefined,
      }
    } catch (e) {
      throw new RequestError(`Could not load cameras: ${message(e)}. Try logging in again.`, {})
    }
  }
}

new XiaomiUiServer()
