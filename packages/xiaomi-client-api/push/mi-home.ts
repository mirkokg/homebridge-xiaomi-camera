// What identifies this client as the Mi Home app to Google's and Xiaomi's push
// services: the app's public keys, version strings and region names.
import { PUSH_SDK_VERSION_CODE, PUSH_SDK_VERSION_NAME } from './mipush/codec.ts'

export const MI_HOME_FCM = {
  projectId: 'mihome-83ec0',
  appId: '1:306021116245:android:3c24cb6489e0c78334a7dc',
  apiKey: 'AIzaSyCMPQ-X4NCK8muulm4naOxkh-CTT-Nz1rU',
  messagingSenderId: '306021116245',
} as const

/** The Mi Home app's MiPush identity (international build). */
export const MI_HOME_MIPUSH = {
  appId: '2882303761517233197',
  appKey: '5541723310197',
  packageName: 'com.xiaomi.smarthome',
} as const

export const MI_HOME_APP_VER = '11.10.702'
export const MI_HOME_OS = '30-0'

/** `pushType` of `/mipush/reg`: which transport a push id belongs to. */
export const PUSH_TYPE_MIPUSH = 0
export const PUSH_TYPE_FCM = 3

/**
 * Attributes sent when binding the MiPush channel, in the SDK's own format:
 * `key:value` pairs joined by commas.
 */
export const MIPUSH_CLIENT_ATTRS =
  `sdk_ver:48,cpvn:${PUSH_SDK_VERSION_NAME},cpvc:${PUSH_SDK_VERSION_CODE},country_code:US,region:US,` +
  'miui_vn:,miui_vc:0,xmsf_vc:0,android_ver:30,n_belong_to_app:false,systemui_vc:0'
export const MIPUSH_CLOUD_ATTRS = `appid:${MI_HOME_MIPUSH.appId},locale:en_US,sync:1`

/**
 * Per cloud server region: the MiPush registration host, and the region name
 * the Mi Home app sends when it registers a push id (not the server code).
 */
const PUSH_REGIONS: Record<string, { registerHost: string; name: string }> = {
  de: { registerHost: 'fr.register.xmpush.global.xiaomi.com', name: 'Europe' },
  i2: { registerHost: 'fr.register.xmpush.global.xiaomi.com', name: 'India' },
  in: { registerHost: 'idmb.register.xmpush.global.xiaomi.com', name: 'Global' },
  ru: { registerHost: 'ru.register.xmpush.global.xiaomi.com', name: 'Russia' },
  sg: { registerHost: 'register.xmpush.global.xiaomi.com', name: 'Singapore' },
}
const DEFAULT_PUSH_REGION = { registerHost: 'register.xmpush.global.xiaomi.com', name: 'Global' }

export const pushRegion = (region: string) => PUSH_REGIONS[region.toLowerCase()] ?? DEFAULT_PUSH_REGION

export const pushRegionName = (region: string) => pushRegion(region).name
