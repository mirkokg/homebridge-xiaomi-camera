// Port of go2rtc internal/xiaomi getCameraURL / getMissURL / getLegacyURL + pkg/xiaomi Dial.
import { generateKey } from './crypto.ts'
import type { XiaomiCloud } from './cloud.ts'
import { dialLegacy } from './legacy/session.ts'
import { isLegacyModel } from './legacy/client.ts'
import { dialMiss } from './miss/session.ts'
import type { CameraSession, DialParams } from './session.ts'
import type { Logger, StreamOptions } from './types.ts'
import { silentLogger } from './types.ts'

export interface CameraTarget {
  did: string
  model: string
  /** LAN IP of the camera (or of the hub for battery cameras). */
  localip: string
  region: string
  /** Camera DID behind a hub (mxiang.camera.mwc10). */
  subdid?: string
}

export function vendorName(id: number) {
  switch (id) {
    case 1:
      return 'tutk'
    case 3:
      return 'agora'
    case 4:
      return 'cs2'
    case 6:
      return 'mtp'
  }
  return String(id)
}

async function getLegacyParams(
  cloud: XiaomiCloud,
  target: CameraTarget,
): Promise<DialParams> {
  const { publicKey, privateKey } = generateKey()
  const res = (await cloud.request(target.region, '/device/devicepass', {
    did: target.did,
    toSignAppData: publicKey.toString('hex'),
  })) as {
    p2p_id: string
    password: string
    p2p_dev_public_key: string
    signForAppData: string
  }

  const params: DialParams = {
    host: target.localip,
    did: target.did,
    model: target.model,
    uid: res.p2p_id,
    subdid: target.subdid,
  }
  if (res.signForAppData) {
    params.client_public = publicKey.toString('hex')
    params.client_private = privateKey.toString('hex')
    params.device_public = res.p2p_dev_public_key
    params.sign = res.signForAppData
  } else {
    params.password = res.password
  }
  return params
}

async function getMissParams(
  cloud: XiaomiCloud,
  target: CameraTarget,
): Promise<DialParams> {
  const { publicKey, privateKey } = generateKey()
  let res: {
    vendor: { vendor: number; vendor_params?: { p2p_id?: string } }
    public_key: string
    sign: string
  }
  try {
    res = await cloud.request(target.region, '/v2/device/miss_get_vendor', {
      app_pubkey: publicKey.toString('hex'),
      did: target.did,
      support_vendors: 'TUTK_CS2_MTP',
    })
  } catch (e: any) {
    if (String(e?.message).includes('no available vendor support')) {
      return getLegacyParams(cloud, target)
    }
    throw e
  }

  const params: DialParams = {
    host: target.localip,
    did: target.did,
    model: target.model,
    vendor: vendorName(res.vendor.vendor),
    client_public: publicKey.toString('hex'),
    client_private: privateKey.toString('hex'),
    device_public: res.public_key,
    sign: res.sign,
    subdid: target.subdid,
  }
  if (res.vendor.vendor === 1) params.uid = res.vendor.vendor_params?.p2p_id
  return params
}

async function wakeUpCamera(cloud: XiaomiCloud, target: CameraTarget) {
  await cloud.request(target.region, `/home/rpc/${target.did}`, {
    id: 1,
    method: 'wakeup',
    params: { video: '1' },
  })
}

/** Gets fresh keys from the cloud (needed for every connection). */
export async function resolveDialParams(
  cloud: XiaomiCloud,
  target: CameraTarget,
): Promise<DialParams> {
  // Unknown which models need waking; probably doorbells and battery cameras.
  if (target.model.includes('.cateye.')) {
    await wakeUpCamera(cloud, target).catch(() => {})
  }
  // getMissParams falls back to legacy, but known models save one request.
  return isLegacyModel(target.model)
    ? getLegacyParams(cloud, target)
    : getMissParams(cloud, target)
}

/** Dials with already resolved parameters ("vendor" present => miss format). */
export function dial(
  params: DialParams,
  options: StreamOptions = {},
  log: Logger = silentLogger,
): Promise<CameraSession> {
  return params.vendor
    ? dialMiss(params, options, log)
    : dialLegacy(params, options, log)
}

/** Resolves keys through the cloud and opens a local media session. */
export async function connectCamera(
  cloud: XiaomiCloud,
  target: CameraTarget,
  options: StreamOptions = {},
  log: Logger = silentLogger,
): Promise<CameraSession> {
  if (!target.localip) {
    throw new Error(`xiaomi: camera ${target.did} has no local IP`)
  }
  const params = await resolveDialParams(cloud, target)
  log.debug(
    `xiaomi: dial ${target.model} at ${params.host} ` +
      `(${params.vendor ? 'miss/' + params.vendor : 'legacy'})`,
  )
  return dial(params, options, log)
}
