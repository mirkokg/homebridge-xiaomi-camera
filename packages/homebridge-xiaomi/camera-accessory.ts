import type { PlatformAccessory } from 'homebridge'
import { connectCamera, isLegacyModel } from 'xiaomi-client-api'
import type { Logger, XiaomiCloud, XiaomiDevice } from 'xiaomi-client-api'
import { CameraSource } from './camera-source.ts'
import type { ResolvedCameraConfig } from './config.ts'
import { hap } from './hap.ts'
import { SessionManager } from './session-manager.ts'
import { SnapshotService } from './snapshot.ts'

export const pluginVersion = '0.1.0'

export class CameraAccessory {
  readonly manager: SessionManager
  readonly source: CameraSource
  private device: XiaomiDevice

  constructor(opts: {
    accessory: PlatformAccessory
    device: XiaomiDevice
    cloud: XiaomiCloud
    cfg: ResolvedCameraConfig
    log: Logger
  }) {
    const { accessory, device, cloud, cfg, log } = opts
    this.device = device
    const name = accessory.displayName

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
      // Placeholder so the sensor can be placed in rooms and automations now;
      // motion events from the camera are added in a later version.
      const motion =
        accessory.getService(hap.Service.MotionSensor) ?? accessory.addService(hap.Service.MotionSensor, `${name} Motion`)
      motion.getCharacteristic(hap.Characteristic.MotionDetected).updateValue(false)
    }

    this.manager.start()
  }

  /** The cloud may report a new LAN IP after DHCP renewals. */
  updateDevice(device: XiaomiDevice) {
    this.device = device
  }

  shutdown() {
    this.source.shutdown()
    this.manager.stop()
  }
}
