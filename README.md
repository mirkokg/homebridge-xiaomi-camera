# homebridge-xiaomi-camera

Xiaomi Mi Home cameras in Apple Home, through Homebridge, streamed directly
over your LAN. No go2rtc, Docker or other helper server.

- Live video in Apple Home, starting in a fraction of a second once connected
- Camera audio and two-way talk
- Snapshots for the Home app tiles
- Optional motion sensor, fed by the camera's cloud event log and, as an
  experimental option, by Xiaomi push notifications
- Settings page in the Homebridge UI: log in with your Mi account (password
  with captcha and email or SMS verification, or a QR code), choose which
  cameras to show and change camera settings
- Several Mi accounts

The camera protocols are a native TypeScript port of
[go2rtc](https://github.com/AlexxIT/go2rtc)'s Xiaomi support, tested
byte-for-byte against go2rtc's own code. Push events follow what the Mi Home
app does.

> Not affiliated with or endorsed by Xiaomi. "Xiaomi", "Mi Home" and "Mijia"
> are trademarks of their owners.

## Install

The plugin is not on npm yet. Install the latest release from GitHub. In the
Homebridge UI, open the menu at the top right, choose **Terminal**, go to the
folder that holds your plugins (usually where the terminal opens) and run:

```sh
npm install https://github.com/mirkokg/homebridge-xiaomi-camera/releases/latest/download/homebridge-xiaomi-camera.tgz
```

This works the same in the Homebridge app for Home Assistant, in Docker and on
a Raspberry Pi. Restart Homebridge, then open the plugin's settings, log in and
pick your cameras. See the
[plugin README](packages/homebridge-xiaomi/README.md) for requirements,
options and troubleshooting.

## How it works

1. The plugin logs in to the Xiaomi cloud once and stores only a token, never
   your password.
2. For each stream it fetches the camera's current encryption keys from the
   cloud, then connects to the camera on your LAN.
3. Video and audio go directly from the camera to Homebridge and on to your
   Apple devices. H.264 video is passed through untouched; ffmpeg converts the
   audio (and H.265 video, if your camera uses it).
4. Motion sensors read the camera's event list from the cloud. With push
   events switched on, the plugin also registers with Xiaomi push and receives
   events as they happen.

| Part | Status |
|------|--------|
| Mi account login, including captcha and email/SMS verification | ported |
| Encrypted Mi Home API (RC4 + signatures), device list | ported |
| Key exchange (NaCl box) and media encryption (ChaCha20) | ported, checked byte-for-byte against go2rtc |
| `miss` format over CS2 (UDP and TCP), used by most cameras made since 2020 | ported, end-to-end test with a fake camera |
| `miss` format over TUTK | ported, verified on a real camera |
| `legacy` format (Aqara G2, IMILAB A1, Xiaobai, Mijia v2, Dafang, Xiaofang) | ported |
| Two-way audio (PCMA, PCM, Opus) | ported (miss only, as in go2rtc), verified on a real camera |
| Camera settings from the MIoT spec (read and change) | implemented, unit tested |
| Motion from the cloud event log | implemented, unit tested |
| Push events (FCM and MiPush registration, event subscription) | experimental: unit tested against fixed byte vectors, delivery not yet confirmed on a real camera |

[docs/PROTOCOL.md](docs/PROTOCOL.md) explains the whole protocol with diagrams:
the cloud, the key exchange, CS2, TUTK, the miss and legacy formats, and the
path to Apple Home. [docs/PUSH.md](docs/PUSH.md) does the same for motion
events and push.

## Repository layout

| Path | What it is |
|---|---|
| [`packages/homebridge-xiaomi`](packages/homebridge-xiaomi) | The Homebridge plugin, published as `homebridge-xiaomi-camera` |
| [`packages/xiaomi-client-api`](packages/xiaomi-client-api) | The camera and cloud client, usable on its own, plus CLI tools |
| [`tools/go2rtc-diff`](tools/go2rtc-diff) | Builds go2rtc's original Go code for differential tests |
| [`docs/PROTOCOL.md`](docs/PROTOCOL.md) | How the protocol works, with diagrams |
| [`docs/PUSH.md`](docs/PUSH.md) | How motion events and push work, with diagrams |

## Development

Requires Node.js 22.19+, 24 or 26.

```sh
npm install
npm test          # unit tests and fake-camera end-to-end tests
npm run typecheck
npm run build
```

[CONTRIBUTING.md](CONTRIBUTING.md) explains testing with a real camera, the
local test Homebridge (`npm run homebridge`) and the differential tests
against go2rtc.

## Credits and license

MIT, see [LICENSE](LICENSE). The protocol code is derived from
[go2rtc](https://github.com/AlexxIT/go2rtc) by Alexey Khit, and the plugin
structure follows [homebridge-ring](https://github.com/dgreif/ring) by Dusty
Greif; both are MIT licensed. Push events use
[@eneris/push-receiver](https://github.com/eneris/push-receiver) for Firebase
Cloud Messaging, as homebridge-ring does. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
