// Connects to one camera, prints codecs and frame stats, optionally records
// raw video/audio and a snapshot.
//   npm run probe -- --did 123 [--seconds 10] [--subtype sd] [--transport tcp]
//                    [--out /tmp/cam] [--host 192.168.1.5] [--debug]
import { createWriteStream } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { XiaomiCloud } from '../cloud.ts'
import { connectCamera } from '../camera.ts'
import type { MediaFrame } from '../types.ts'
import { arg, consoleLogger, flag, loadToken, saveToken } from './common.ts'

/* eslint-disable no-console */
async function main() {
  const did = arg('did')
  if (!did) throw new Error('--did is required (see npm run devices)')
  const token = loadToken()
  const log = consoleLogger(flag('debug'))
  const cloud = await XiaomiCloud.fromToken(token.userId, token.passToken, log)
  if (cloud.passToken !== token.passToken) saveToken({ ...token, passToken: cloud.passToken })

  const region = arg('region', token.region ?? 'cn')!
  const device = (await cloud.getDevices(region)).find((d) => d.did === did)
  if (!device) throw new Error(`device ${did} not found in region ${region}`)
  const host = arg('host', device.localip)!
  console.log(`Camera "${device.name}" ${device.model} at ${host}`)

  const t0 = Date.now()
  const session = await connectCamera(
    cloud,
    { did, model: device.model, localip: host, region, subdid: arg('subdid') },
    {
      subtype: arg('subtype'),
      channel: arg('channel'),
      transport: arg('transport'),
      audio: !flag('no-audio'),
    },
    log,
  )
  console.log(
    `Connected in ${Date.now() - t0} ms: ${session.format} ${session.protocol} ` +
      `${session.userAgent} remote=${session.remoteAddress}`,
  )
  console.log('Media:', JSON.stringify(session.info), 'speaker:', JSON.stringify(session.speaker))

  const out = arg('out')
  const vext = session.info.video.codec === 'h265' ? 'h265' : 'h264'
  const vfile = out ? createWriteStream(`${out}.${vext}`) : undefined
  const afile = out && session.info.audio ? createWriteStream(`${out}.${session.info.audio.codec}`) : undefined

  const stats = { video: 0, keyframes: 0, audio: 0, bytes: 0, firstMs: 0 }
  session.on('frame', (f: MediaFrame) => {
    if (!stats.firstMs) stats.firstMs = Date.now() - t0
    stats.bytes += f.data.length
    if (f.kind === 'video') {
      stats.video++
      if (f.keyframe) stats.keyframes++
      vfile?.write(f.data)
    } else {
      stats.audio++
      afile?.write(f.data)
    }
  })
  session.on('close', (err) => err && console.log('Session closed:', err.message))
  session.start()

  const seconds = Number(arg('seconds', '10'))
  await new Promise((r) => setTimeout(r, seconds * 1000))
  session.close()
  vfile?.end()
  afile?.end()

  console.log(
    `${seconds}s: video ${stats.video} frames (${(stats.video / seconds).toFixed(1)} fps, ` +
      `${stats.keyframes} keyframes), audio ${stats.audio} frames, ` +
      `${Math.round((stats.bytes * 8) / seconds / 1000)} kbit/s`,
  )

  if (out) {
    console.log(`Saved ${out}.${vext}${afile ? ` and ${out}.${session.info.audio!.codec}` : ''}`)
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', vext === 'h265' ? 'hevc' : 'h264',
      '-i', `${out}.${vext}`, '-frames:v', '1', `${out}.jpg`])
    if (r.status === 0) console.log(`Snapshot ${out}.jpg`)
  }
  setTimeout(() => process.exit(0), 300)
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
