// Lists devices (cameras first) of the saved account.
import { isCameraModel, REGIONS, XiaomiCloud } from '../cloud.ts'
import { arg, consoleLogger, flag, loadToken, saveToken } from './common.ts'

/* eslint-disable no-console */
async function main() {
  const token = loadToken()
  const cloud = await XiaomiCloud.fromToken(token.userId, token.passToken, consoleLogger(flag('debug')))
  if (cloud.passToken !== token.passToken) saveToken({ ...token, passToken: cloud.passToken })

  const regions = flag('all') ? REGIONS : [arg('region', token.region ?? 'cn')!]
  for (const region of regions) {
    const devices = await cloud.getDevices(region).catch((e) => {
      console.log(`${region}: ${e.message}`)
      return []
    })
    devices.sort((a, b) => Number(isCameraModel(b.model)) - Number(isCameraModel(a.model)))
    for (const d of devices) {
      const tag = isCameraModel(d.model) ? 'CAMERA' : '      '
      console.log(
        `${tag} ${region} did=${d.did} model=${d.model} ip=${d.localip || '-'} ` +
          `online=${d.isOnline} name="${d.name}"${d.parentId ? ' parent=' + d.parentId : ''}`,
      )
    }
  }
}

main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
