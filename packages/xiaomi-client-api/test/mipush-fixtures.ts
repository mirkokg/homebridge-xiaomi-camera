// Fixed inputs shared by the codec tests and mipush-dump.ts.
export const APP_ID = '2882303761517233197'
export const APP_KEY = '5541723310197'
export const PKG = 'com.xiaomi.smarthome'
export const UUID = '0123456789abcdef'
export const CHALLENGE = '5398360000'
export const SSECURITY = 'MDEyMzQ1Njc4OWFiY2RlZg=='
export const USERID = '153142475497'
export const TOKEN = 'FIXEDTOKENabcdefghij'
export const RESOURCE = 'a705eb0'
export const BINDID = 'BIND0000000000000000000000000001'
export const SECID = 'SEC00000000000000000000000000001'
export const REGINFOID = 'REGINFO000000000000000000000000A'
export const REGSECRET = 'DDDDDD'

export const CLIENT_ATTRS =
  'sdk_ver:48,cpvn:5_0_0-C,cpvc:50003,country_code:US,region:US,miui_vn:,miui_vc:0,xmsf_vc:0,android_ver:30,n_belong_to_app:false,systemui_vc:0'
export const CLOUD_ATTRS = 'appid:' + APP_ID + ',locale:en_US,sync:1'

export const REGISTRATION = {
  id: REGINFOID,
  appId: APP_ID,
  appVersion: '0',
  packageName: PKG,
  token: APP_KEY,
  deviceId: REGSECRET,
  pushSdkVersionName: '5_0_0-C',
  pushSdkVersionCode: 50003,
  appVersionCode: 1,
  reason: 2,
}
