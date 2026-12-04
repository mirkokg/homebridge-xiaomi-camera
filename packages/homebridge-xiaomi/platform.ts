import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge'
import { defaultFfmpegPath } from '@homebridge/camera-utils'
import { isCameraModel, XiaomiCloud } from 'xiaomi-client-api'
import type { XiaomiDevice, XiaomiPush } from 'xiaomi-client-api'
import { CameraAccessory } from './camera-accessory.ts'
import type { AccountConfig, XiaomiPlatformConfig } from './config.ts'
import { normalizeConfig, resolveCameraConfig, updateHomebridgeConfig } from './config.ts'
import { hap } from './hap.ts'
import { toLogger } from './log.ts'
import { startPushEvents } from './push/events.ts'
import { PushLog } from './push/log.ts'

export const platformName = 'XiaomiCamera'
export const pluginName = 'homebridge-xiaomi-camera'

const minRetryMs = 30000
const maxRetryMs = 30 * 60000

export class XiaomiCameraPlatform implements DynamicPlatformPlugin {
  private cameras = new Map<string, CameraAccessory>()
  private config: ReturnType<typeof normalizeConfig>
  private log: Logging
  private api: API
  private pushes: XiaomiPush[] = []
  private pushLog?: PushLog
  private stopped = false

  constructor(log: Logging, config: PlatformConfig & XiaomiPlatformConfig, api: API) {
    this.log = log
    this.api = api
    this.config = normalizeConfig(config ?? {}, defaultFfmpegPath)

    if (!this.config.accounts.length) {
      log.warn('No Xiaomi account configured. Open the plugin settings in the Homebridge UI and log in.')
      return
    }

    api.on('didFinishLaunching', () => {
      for (const account of this.config.accounts) {
        this.startAccount(account).catch((e) => log.error(`Account ${account.userId}: ${e?.message ?? e}`))
      }
    })
    api.on('shutdown', () => {
      this.stopped = true
      for (const c of this.cameras.values()) c.shutdown()
      for (const p of this.pushes) p.stop()
    })
  }

  // Cameras are external accessories; nothing is cached on the bridge.
  configureAccessory(accessory: PlatformAccessory) {
    this.log.debug(`Ignoring cached accessory ${accessory.displayName}`)
  }

  private async startAccount(account: AccountConfig) {
    const region = account.region || 'cn'
    const log = toLogger(this.log, this.config.debug)
    let retryMs = minRetryMs

    for (;;) {
      if (this.stopped) return
      try {
        const cloud = await XiaomiCloud.fromToken(account.userId, account.passToken, log)
        cloud.on('tokenUpdated', ({ oldPassToken, passToken }) => this.persistToken(account, oldPassToken, passToken))
        if (cloud.passToken && cloud.passToken !== account.passToken) {
          this.persistToken(account, account.passToken, cloud.passToken)
        }
        const devices = await cloud.getDevices(region)
        this.publishCameras(cloud, devices, region)
        if (this.config.pushEvents) await this.startPush(account, cloud, devices, region)
        return
      } catch (e) {
        this.log.error(
          `Xiaomi login failed for account ${account.userId} (${region}): ${(e as Error)?.message ?? e}. ` +
            `Retrying in ${Math.round(retryMs / 1000)}s. If this keeps failing, create a new token with \`npm run auth\`.`,
        )
        await new Promise((r) => setTimeout(r, retryMs))
        retryMs = Math.min(retryMs * 2, maxRetryMs)
      }
    }
  }

  /**
   * Push is optional and best effort: if it cannot start, the motion sensors
   * keep working from the event log.
   */
  private async startPush(account: AccountConfig, cloud: XiaomiCloud, devices: XiaomiDevice[], region: string) {
    const withSensor = devices.filter((d) => this.cameras.get(d.did)?.hasMotionSensor)
    if (!withSensor.length) {
      this.log.info(`Push events: no camera of account ${account.userId} has a motion sensor; not connecting`)
      return
    }
    const storagePath = this.api.user.storagePath()
    this.pushLog ??= new PushLog(storagePath)
    try {
      const push = await startPushEvents({
        userId: account.userId,
        region,
        cloud,
        devices: withSensor,
        storagePath,
        log: toLogger(this.log, this.config.debug, 'push'),
        pushLog: this.pushLog,
        // Properties also arrive here; only events count as motion.
        onEvent: (event) => {
          if (event.type.startsWith('event.')) this.cameras.get(event.did)?.notifyMotion(event.type, 'push')
        },
      })
      if (this.stopped) return push.stop()
      this.pushes.push(push)
      for (const d of withSensor) this.cameras.get(d.did)?.pushStarted()
      this.log.info(`Push events: listening for ${withSensor.length} camera(s) of account ${account.userId}`)
    } catch (e) {
      this.log.warn(`Push events could not start for account ${account.userId}: ${(e as Error)?.message ?? e}. Using the event log instead.`)
    }
  }

  private persistToken(account: AccountConfig, oldToken: string, newToken: string) {
    if (!oldToken || !newToken || oldToken === newToken) return
    account.passToken = newToken
    try {
      if (updateHomebridgeConfig(this.api, (c) => c.split(oldToken).join(newToken))) {
        this.log.info(`Saved refreshed pass token for account ${account.userId} to config.json`)
      }
    } catch (e) {
      this.log.warn(`Could not save refreshed pass token: ${(e as Error).message}`)
    }
  }

  private publishCameras(cloud: XiaomiCloud, devices: XiaomiDevice[], region: string) {
    const cams = devices.filter((d) => isCameraModel(d.model))
    const external: PlatformAccessory[] = []

    for (const device of cams) {
      const cfg = resolveCameraConfig(this.config, device.did)
      const name = cfg.name || device.name || device.model
      if (cfg.hide) {
        this.log.info(`Hidden camera ${name} (did ${device.did}, ${device.model})`)
        continue
      }
      const existing = this.cameras.get(device.did)
      if (existing) {
        existing.updateDevice(device)
        continue
      }
      if (!device.localip) {
        this.log.warn(`Camera ${name} (did ${device.did}) has no local IP in the cloud; skipping`)
        continue
      }
      if (!device.isOnline) {
        this.log.warn(`Camera ${name} (did ${device.did}) is reported offline; publishing anyway`)
      }

      const uuid = hap.uuid.generate(`xiaomi-camera-${device.did}`)
      const accessory = new this.api.platformAccessory(name, uuid, hap.Categories.CAMERA)
      const camera = new CameraAccessory({
        accessory,
        device: { ...device, region: device.region || region },
        cloud,
        cfg,
        log: toLogger(this.log, cfg.debug),
      })
      this.cameras.set(device.did, camera)
      external.push(accessory)
      this.log.info(`Camera ${name} (${device.model}, did ${device.did}, ${device.localip}) ready to pair in Apple Home`)
    }

    this.log.info(`Found ${cams.length} Xiaomi camera(s) in region ${region}; ${external.length} published`)
    if (external.length) this.api.publishExternalAccessories(pluginName, external)
  }
}
