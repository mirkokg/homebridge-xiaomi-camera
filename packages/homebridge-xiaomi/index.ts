import type { API } from 'homebridge'
import { setHap } from './hap.ts'
import { platformName, pluginName, XiaomiCameraPlatform } from './platform.ts'

export default function (api: API) {
  setHap(api.hap)
  api.registerPlatform(pluginName, platformName, XiaomiCameraPlatform)
}
