import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PushReceiver } from '@eneris/push-receiver'
import type { Types as PushTypes } from '@eneris/push-receiver/dist/client.js'
import type { XiaomiCloud, XiaomiDevice } from '../cloud.ts'
import type { Logger } from '../types.ts'
import { silentLogger } from '../types.ts'
import { type CameraPushEvent, type PushMessage, parsePushMessage } from './message.ts'
import {
  MI_HOME_APP_VER,
  MI_HOME_FCM,
  MI_HOME_MIPUSH,
  MI_HOME_OS,
  MIPUSH_CLIENT_ATTRS,
  MIPUSH_CLOUD_ATTRS,
  PUSH_TYPE_FCM,
  PUSH_TYPE_MIPUSH,
  pushRegion,
  pushRegionName,
} from './mi-home.ts'
import { MiPushChannel } from './mipush/channel.ts'

/** Lifetime of an event subscription in seconds; the Mi Home app never asks for more than 180. */
const SUBSCRIPTION_EXPIRE_S = 180
/** Subscriptions are renewed before they expire. */
const SUBSCRIPTION_RENEW_MS = 150 * 1000
/** The app uploads its push ids again after 24 hours; this renews well before that. */
const REGISTRATION_RENEW_MS = 12 * 3600 * 1000
/** How many message ids are remembered to drop repeated deliveries. */
const RECENT_MESSAGES = 50

const randomHex = (bytes: number) => randomBytes(bytes).toString('hex')

export interface MiPushDevice {
  userId: string
  token: string
  ssecurity: string
  devId: string
}

export interface PushState {
  fcm?: PushTypes.Credentials
  device?: MiPushDevice
  regId?: string
  persistentIds?: string[]
}

export type RegIdProvider = (device: MiPushDevice, log: Logger) => Promise<string>

/** Obtains a MiPush regId for the device over the MiPush channel. */
export const miPushChannelRegIdProvider: RegIdProvider = async (device, log) => {
  const ch = new MiPushChannel({ deviceId: device.devId, log, timeoutMs: 20000 })
  const session = { chid: '5', userId: device.userId, security: device.ssecurity, resource: 'a' + randomHex(3) }
  try {
    await ch.connect()
    await ch.bind({ ...session, token: device.token, clientAttrs: MIPUSH_CLIENT_ATTRS, cloudAttrs: MIPUSH_CLOUD_ATTRS })
    return await ch.register({ ...session, ...MI_HOME_MIPUSH, regSecret: randomHex(3), appVersion: '0' })
  } finally {
    ch.close()
  }
}

export type PushCamera = Pick<XiaomiDevice, 'did' | 'region'> & {
  pid?: number
  /** Event methods to subscribe; all events by default. */
  methods?: string[]
}

export interface XiaomiPushOptions {
  cloud: XiaomiCloud
  region: string
  cameras: PushCamera[]
  state?: PushState
  saveState?: (state: PushState) => void
  obtainRegId?: RegIdProvider
  log?: Logger
}

interface PushEvents {
  /** One attribute of a device message. */
  event: [CameraPushEvent]
  /** Every push message received, also those without device events. */
  message: [PushMessage]
  ready: []
  error: [Error]
}

export class XiaomiPush extends EventEmitter<PushEvents> {
  private opts: XiaomiPushOptions
  private obtainRegId: RegIdProvider
  private log: Logger
  private receiver?: PushReceiver
  private state: PushState
  private timers: NodeJS.Timeout[] = []
  private recentMessages: string[] = []
  private failedCameras = new Set<string>()
  private started = false
  private stopped = false

  constructor(options: XiaomiPushOptions) {
    super()
    this.opts = options
    this.obtainRegId = options.obtainRegId ?? miPushChannelRegIdProvider
    this.log = options.log ?? silentLogger
    this.state = options.state ?? {}
  }

  get fcmToken(): string | undefined {
    return this.receiver?.fcmToken
  }

  get regId(): string | undefined {
    return this.state.regId
  }

  /** The MiPush device id this installation registered with. */
  get deviceId(): string | undefined {
    return this.state.device?.devId
  }

  async start(): Promise<void> {
    this.receiver = new PushReceiver({
      firebase: { ...MI_HOME_FCM },
      credentials: this.state.fcm,
      persistentIds: this.state.persistentIds ?? [],
    })

    this.receiver.onCredentialsChanged(({ newCredentials }: PushTypes.EventChangeCredentials) => {
      this.state.fcm = newCredentials
      this.persist()
      // A new FCM token has to be registered again; before the first
      // registration start() does that itself.
      if (this.started) this.renew('registration', () => this.register())
    })
    this.receiver.onNotification(({ message, persistentId }: PushTypes.MessageEnvelope) => {
      this.remember(persistentId)
      this.receive((message.data ?? {}) as Record<string, unknown>)
    })

    await this.receiver.connect()
    this.log.debug('xiaomi push: FCM registered')
    await this.register()
    this.started = true
    this.log.info(`xiaomi push: listening for events on ${this.opts.cameras.length} camera(s)`)
    this.every(REGISTRATION_RENEW_MS, 'registration', () => this.register())
    this.every(SUBSCRIPTION_RENEW_MS, 'subscription', () => this.subscribeCameras())
    this.emit('ready')
  }

  stop(): void {
    this.stopped = true
    this.timers.forEach(clearInterval)
    this.receiver?.destroy()
  }

  /** Handles one FCM data message: drops repeats, then reports it and its events. */
  private receive(data: Record<string, unknown>): void {
    const message = parsePushMessage(data)
    if (!message) {
      this.log.debug(`xiaomi push: message without a readable payload (fields: ${Object.keys(data).join(', ')})`)
      return
    }
    if (message.msgId) {
      if (this.recentMessages.includes(message.msgId)) return
      this.recentMessages.push(message.msgId)
      if (this.recentMessages.length > RECENT_MESSAGES) this.recentMessages.shift()
    }
    this.emit('message', message)
    for (const event of message.events) this.emit('event', event)
  }

  private every(ms: number, what: string, run: () => Promise<void>): void {
    const timer = setInterval(() => this.renew(what, run), ms)
    timer.unref()
    this.timers.push(timer)
  }

  private renew(what: string, run: () => Promise<void>): void {
    if (this.stopped) return
    run().catch((e: Error) => {
      this.log.warn(`xiaomi push: could not renew the ${what}: ${e.message}`)
      this.emit('error', e)
    })
  }

  /** Registers both push ids with the cloud, then subscribes the cameras. */
  private async register(): Promise<void> {
    const fcmToken = this.receiver?.fcmToken
    if (!fcmToken) throw new Error('xiaomi push: FCM registration returned no token')
    const device = (this.state.device ??= await this.registerDevice())
    const regId = (this.state.regId ??= await this.obtainRegId(device, this.log))
    this.persist()
    for (const region of new Set(this.opts.cameras.map((c) => c.region))) {
      await this.registerPushIds(region, device, regId, fcmToken)
    }
    await this.subscribeCameras()
  }

  /** Creates the MiPush device identity (token + ssecurity) the channel binds with. */
  async registerDevice(): Promise<MiPushDevice> {
    const devId = randomHex(16)
    const body = new URLSearchParams({
      devid: devId,
      appid: MI_HOME_MIPUSH.appId,
      apptoken: MI_HOME_MIPUSH.appKey,
      appversion: '0',
      sdkversion: '50003',
      packagename: MI_HOME_MIPUSH.packageName,
      model: 'homebridge',
      os: 'homebridge',
    })
    const res = await fetch(`https://${pushRegion(this.opts.region).registerHost}/pass/v2/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    })
    const json = (await res.json()) as { code?: number; description?: string; data?: { token?: string; ssecurity?: string; userId?: string } }
    if (res.status !== 200 || json.code !== 0 || !json.data?.token) {
      throw new Error(`xiaomi push: device registration failed (code ${json.code}${json.description ? ': ' + json.description : ''})`)
    }
    return {
      userId: String(json.data.userId ?? ''),
      token: json.data.token,
      ssecurity: json.data.ssecurity ?? '',
      devId,
    }
  }

  /**
   * The Mi Home app registers once per transport: the MiPush regId with
   * pushType 0, and the FCM token itself as the push id with pushType 3.
   */
  private async registerPushIds(region: string, device: MiPushDevice, regId: string, fcmToken: string): Promise<void> {
    const ids = [
      { pushid: regId, pushType: PUSH_TYPE_MIPUSH },
      { pushid: fcmToken, pushType: PUSH_TYPE_FCM },
    ]
    for (const { pushid, pushType } of ids) {
      await this.opts.cloud.request(region, '/mipush/reg', {
        pushid,
        deviceid: device.devId,
        ac_deviceid: device.devId,
        region: pushRegionName(region),
        app_ver: MI_HOME_APP_VER,
        os: MI_HOME_OS,
        pushType,
      })
    }
  }

  /** Subscribes (or renews) every camera's events; a camera that fails does not stop the others. */
  private async subscribeCameras(): Promise<void> {
    const fcmToken = this.receiver?.fcmToken
    const regId = this.state.regId
    if (!fcmToken || !regId) return
    for (const cam of this.opts.cameras) {
      try {
        await this.opts.cloud.request(cam.region, '/mipush/eventsub', {
          did: cam.did,
          pid: cam.pid ?? 0,
          method: cam.methods ?? ['event.*'],
          supportUpinfo: true,
          pushid: regId,
          fcmToken,
          expire: SUBSCRIPTION_EXPIRE_S,
        })
        if (this.failedCameras.delete(cam.did)) this.log.info(`xiaomi push: subscribed ${cam.did} again`)
      } catch (e) {
        // Renewals run every few minutes: report a failing camera once, not every time.
        if (!this.failedCameras.has(cam.did)) {
          this.log.warn(`xiaomi push: could not subscribe ${cam.did} (${cam.region}): ${(e as Error).message}`)
        }
        this.failedCameras.add(cam.did)
      }
    }
  }

  private remember(persistentId: string): void {
    const ids = (this.state.persistentIds ??= [])
    ids.push(persistentId)
    if (ids.length > 100) this.state.persistentIds = ids.slice(-50)
    this.persist()
  }

  private persist(): void {
    if (!this.stopped) this.opts.saveState?.(this.state)
  }
}
