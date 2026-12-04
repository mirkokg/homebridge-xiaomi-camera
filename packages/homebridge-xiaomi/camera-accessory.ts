import type { PlatformAccessory } from 'homebridge'
import { connectCamera, isLegacyModel } from 'xiaomi-client-api'
import type { Logger, XiaomiCloud, XiaomiDevice } from 'xiaomi-client-api'
import { CameraSource } from './camera-source.ts'
import type { ResolvedCameraConfig } from './config.ts'
import { hap } from './hap.ts'
import { MotionHold, MotionPoller } from './motion.ts'
import { SessionManager } from './session-manager.ts'
import { SnapshotService } from './snapshot.ts'

export const pluginVersion = '0.1.0'

/** How often the cloud event log is read for a motion sensor. */
const EVENT_LOG_POLL_MS = 10_000
/** The same, once push delivers the camera's events. */
const EVENT_LOG_FALLBACK_POLL_MS = 60_000

export class CameraAccessory {
  readonly manager: SessionManager
  readonly source: CameraSource
  private device: XiaomiDevice
  private name: string
  private log: Logger
  private motion?: MotionPoller
  private motionHold?: MotionHold

  constructor(opts: {
    accessory: PlatformAccessory
    device: XiaomiDevice
    cloud: XiaomiCloud
    cfg: ResolvedCameraConfig
    log: Logger
  }) {
    const { accessory, device, cloud, cfg, log } = opts
    this.device = device
    this.log = log
    const name = (this.name = accessory.displayName)

    this.manager = new SessionManager({
      name,
      log,
      keepConnected: cfg.keepConnected,
      idleTimeoutMs: cfg.idleTimeoutSeconds * 1000,
      connect: () =>
        connectCamera(
          cloud,
          { did: device.did, model: device.model, localip: this.device.localip, region: device.region },
          {
            subtype: cfg.subtype,
            channel: cfg.channel,
            transport: cfg.transport || undefined,
            audio: !cfg.disableAudio,
          },
          log,
        ),
    })

    const snapshots = new SnapshotService({ name, ffmpegPath: cfg.ffmpegPath, manager: this.manager, log })

    this.source = new CameraSource({
      name,
      manager: this.manager,
      snapshots,
      cfg,
      log,
      // The legacy format has no speaker support; miss cameras usually do.
      twoWayAudio: !cfg.disableTalkback && !cfg.disableAudio && !isLegacyModel(device.model),
    })
    accessory.configureController(this.source.controller)

    accessory
      .getService(hap.Service.AccessoryInformation)!
      .setCharacteristic(hap.Characteristic.Manufacturer, 'Xiaomi')
      .setCharacteristic(hap.Characteristic.Model, device.model)
      .setCharacteristic(hap.Characteristic.SerialNumber, device.did)
      .setCharacteristic(hap.Characteristic.FirmwareRevision, pluginVersion)

    if (cfg.motion) {
      const sensor =
        accessory.getService(hap.Service.MotionSensor) ?? accessory.addService(hap.Service.MotionSensor, `${name} Motion`)
      const detected = sensor.getCharacteristic(hap.Characteristic.MotionDetected)
      detected.updateValue(false)
      this.motionHold = new MotionHold((on) => detected.updateValue(on))
      this.motion = new MotionPoller({
        name,
        log,
        intervalMs: EVENT_LOG_POLL_MS,
        fetch: (begin, end) => cloud.getCameraEvents(device.region, device.did, device.model, begin, end),
        onEvent: (event) => this.notifyMotion(event.type || 'event', 'event log'),
      })
      this.motion.start()
    }

    this.manager.start()
  }

  /** The cloud may report a new LAN IP after DHCP renewals. */
  updateDevice(device: XiaomiDevice) {
    this.device = device
  }

  /** True when this camera has a motion sensor in HomeKit. */
  get hasMotionSensor() {
    return this.motionHold !== undefined
  }

  /** Push delivers this camera's events now: the event log becomes a slow fallback. */
  pushStarted() {
    this.motion?.setInterval(EVENT_LOG_FALLBACK_POLL_MS)
  }

  /** Reports motion on the sensor; it clears by itself after a quiet period. */
  notifyMotion(type: string, source: string) {
    if (!this.motionHold) return
    this.log.info(`${this.name}: motion (${type}, from ${source})`)
    this.motionHold.trigger()
  }

  shutdown() {
    this.motion?.stop()
    this.motionHold?.stop()
    this.source.shutdown()
    this.manager.stop()
  }
}
