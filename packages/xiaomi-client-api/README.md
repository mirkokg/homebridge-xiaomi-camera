# xiaomi-client-api

Native TypeScript client for Xiaomi Mi Home cameras: cloud login, device list,
key exchange, and local streaming over the miss (CS2 and TUTK) and legacy
protocols. A port of [go2rtc](https://github.com/AlexxIT/go2rtc)'s Xiaomi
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

Not affiliated with Xiaomi. MIT licensed; see THIRD_PARTY_NOTICES.md for
go2rtc's license.
