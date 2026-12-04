# xiaomi-client-api

Native TypeScript client for Xiaomi Mi Home cameras: cloud login, device list,
key exchange, local streaming over the miss (CS2 and TUTK) and legacy
protocols, camera settings, and camera events (cloud event list and,
experimentally, Xiaomi push). The streaming part is a port of [go2rtc](https://github.com/AlexxIT/go2rtc)'s Xiaomi
support, used by
[homebridge-xiaomi-camera](https://www.npmjs.com/package/homebridge-xiaomi-camera).

```ts
import { XiaomiCloud, connectCamera } from 'xiaomi-client-api'

const cloud = await XiaomiCloud.fromToken(userId, passToken)
const [device] = (await cloud.getDevices('de')).filter((d) => d.model.includes('.camera.'))
const session = await connectCamera(cloud, device)

session.on('frame', (frame) => {
  // frame.kind is 'video' (H.264/H.265 Annex B) or 'audio'
})
session.start()
```

Get `userId` and `passToken` once with the `xiaomi-auth` CLI, which handles
captcha and verification codes.

Camera events:

```ts
import { XiaomiPush } from 'xiaomi-client-api'

// The cloud event list (what Mi Home shows as recordings).
const events = await cloud.getCameraEvents('de', device.did, device.model, Date.now() - 600_000, Date.now())

// Experimental: events as they happen, through Xiaomi push (FCM).
let state = {} // load what saveState stored last time
const push = new XiaomiPush({
  cloud,
  region: 'de',
  cameras: [device],
  state,
  saveState: (s) => (state = s), // persist this: it holds the push credentials
})
push.on('event', (e) => console.log(e.did, e.type, e.value))
push.on('message', (m) => console.log('push message', m.type, m.events.length))
await push.start()
```

Camera settings from the device's MIoT spec are read with `detectSettings` and
changed with `writeSetting`. [docs/PUSH.md](https://github.com/mirkokg/homebridge-xiaomi-camera/blob/main/docs/PUSH.md)
explains events and push with diagrams.

Not affiliated with Xiaomi. MIT licensed; see THIRD_PARTY_NOTICES.md for
go2rtc's license.
