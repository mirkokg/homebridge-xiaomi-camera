// Backend of the plugin's settings page in the Homebridge UI: Mi account login
// (with captcha and email/SMS verification) and the camera list.
//
// The password only lives in memory for the duration of a login; the page
// stores userId + passToken in config.json, like `npm run auth` does.
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils'
import { isCameraModel, LoginError, REGIONS, XiaomiCloud, type XiaomiDevice } from 'xiaomi-client-api'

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

class XiaomiUiServer extends HomebridgePluginUiServer {
  private cloud?: XiaomiCloud

  constructor() {
    super()
    this.onRequest('/login', this.login)
    this.onRequest('/captcha', this.captcha)
    this.onRequest('/verify', this.verify)
    this.onRequest('/cameras', this.cameras)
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

  /** Cameras of a saved account; also returns a refreshed passToken if Xiaomi issued one. */
  cameras = async ({ userId, passToken, region }: { userId: string; passToken: string; region?: string }) => {
    try {
      const cloud = await XiaomiCloud.fromToken(String(userId), String(passToken))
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
