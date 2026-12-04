# homebridge-xiaomi-camera

Homebridge plugin for Xiaomi Mi Home cameras. It streams video from the camera
over your LAN to Apple Home, with no go2rtc or other helper process. The camera
protocols (cloud key exchange, "miss" over CS2 or TUTK, and the older "legacy"
format) are implemented natively in the bundled `xiaomi-client-api` package,
ported from go2rtc.

Features:

- Live view in Apple Home. H.265 cameras are converted to H.264 with ffmpeg.
- Camera audio in Apple Home.
- Two-way audio (talk through the camera speaker) on "miss" cameras.
- Snapshots on demand, taken from the live stream. Mains-powered cameras are
  always on, so a snapshot is fresh whenever Apple Home asks for one.
- One shared camera connection for all viewers and snapshots. Cameras allow only
  a few simultaneous streams.
- Optional permanent connection (`keepConnected`) for instant start.
- Optional motion sensor per camera, from the camera's cloud event log.
  Experimental: events through Xiaomi push notifications, for a faster sensor.
- Settings page in the Homebridge UI: log in to your Mi account (password with
  captcha and email or SMS verification, or a QR code), choose which cameras to
  show, and change camera settings. Several accounts are supported.

## Install

The plugin is not on npm yet. In the Homebridge UI's **Terminal** (menu at the
top right), in the folder that holds your plugins, run:

```sh
npm install https://github.com/mirkokg/homebridge-xiaomi-camera/releases/latest/download/homebridge-xiaomi-camera.tgz
```

Then restart Homebridge. To update, run the same command again.

## Requirements

- Node.js 22.19+, 24 or 26, and Homebridge 1.8+ or 2.x.
- ffmpeg with `libx264` and `libopus` (or the `ffmpeg-for-homebridge` package).
  H.264 video is passed through without re-encoding; ffmpeg handles audio,
  snapshots and H.265 cameras. For H.265 you can use `h264_videotoolbox` on
  macOS or `h264_v4l2m2m` on a Raspberry Pi for hardware encoding.
- Homebridge and the camera must be on the same LAN. The camera connects back to
  Homebridge over UDP, so a firewall on the Homebridge host must allow incoming
  UDP from the camera.
- Internet access each time a connection starts: the encryption keys come from
  the Xiaomi cloud. The video itself stays local.

## Setup in the Homebridge UI

Open the plugin's **Settings** in the Homebridge UI:

1. **Log in** with your Mi account (email, phone or Xiaomi ID) and password.
   If Xiaomi asks for a captcha, the image is shown on the page. If it sends a
   verification code by email or SMS, you enter that. The password is used once
   and never saved; the plugin stores only `userId` and a `passToken`.
   Or choose **Log in with QR code** and scan the code with the Mi Home app.
2. **Choose cameras.** Every camera on the account is listed with its model, IP
   and online status. Switch off the ones you don't want in HomeKit (this sets
   `hide: true` for that camera).
3. **Features and settings** (optional), under each camera:
   - **Motion sensor** adds a HomeKit motion sensor for that camera. The page
     shows how many events the camera recorded in the last 7 days; if there
     are none, switch on motion detection for it in Mi Home.
   - **Camera settings** lists what the camera publishes as adjustable in its
     MIoT spec. Changes apply to the camera immediately, like in Mi Home.
4. Restart Homebridge.

The other options are in the standard form under the camera list.

## Motion sensor and push events

With `motion` on, the plugin reads the camera's event list from the Xiaomi
cloud every 10 seconds and reports new entries as motion. The sensor clears
after 30 seconds without a new event.

**Push events** (`pushEvents`, experimental, off by default) makes the plugin
register with Xiaomi push the way the Mi Home app does, and subscribe to the
events of every camera that has a motion sensor. Events then arrive as they
happen, and the event list is only checked every 60 seconds as a fallback. If
push cannot start, a warning is logged and the sensors keep working from the
event list.

Things to know before switching it on:

- It registers this Homebridge as a device with Xiaomi push and with Google's
  Firebase Cloud Messaging, using the Mi Home app's public app identity.
- It needs outgoing connections to `mtalk.google.com` (TCP 5228) and to
  Xiaomi's push servers.
- It saves push credentials in the Homebridge storage folder
  (`xiaomi-camera-push-<userId>.json`, readable by its owner only).
- Whether Xiaomi sends a particular camera's motion this way is not confirmed
  for every model. The **Push events log** on the settings page shows the
  registration, every push message received and every camera event, so you can
  see what your camera sends.

[docs/PUSH.md](../../docs/PUSH.md) explains the whole flow with diagrams.

### Without the Homebridge UI

In the monorepo, `npm run auth` does the same login in a terminal and prints
`userId`, `passToken` and the region for `config.json`. To list cameras with
their `did`, model and IP: `npm run devices -- --region de`.

## Configuration

```json
{
  "platform": "XiaomiCamera",
  "name": "Xiaomi Camera",
  "accounts": [
    { "userId": "1234567890", "passToken": "V1:...", "region": "de" }
  ],
  "videoEncoder": "copy",
  "keepConnected": false,
  "idleTimeoutSeconds": 30,
  "pushEvents": false,
  "cameras": [
    { "did": "9876543210", "name": "Front door", "subtype": "3", "motion": true }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `accounts[].region` | `cn` | Mi Home server: `cn`, `de`, `i2`, `ru`, `sg`, `us`, `in`, `tw`. Use the one your Mi Home app uses. |
| `ffmpegPath` | ffmpeg-for-homebridge, else `ffmpeg` | Path to ffmpeg. |
| `videoEncoder` | `copy` | `copy` passes the camera's H.264 through (H.265 cameras are transcoded with libx264). `libx264`, `h264_videotoolbox` or `h264_v4l2m2m` re-encode every stream. |
| `maxBitrate` | – | Caps the bitrate HomeKit asks for, in kbit/s. |
| `keepConnected` | `false` | Keeps the camera connected all the time for instant snapshots and streams. This uses one camera streaming slot and LAN bandwidth continuously. |
| `idleTimeoutSeconds` | `30` | How long to keep the connection open after the last viewer leaves. |
| `pushEvents` | `false` | Experimental. Receives camera events through Xiaomi push for cameras with `motion` on. See [Motion sensor and push events](#motion-sensor-and-push-events). |
| `debug` | `false` | Logs protocol steps and ffmpeg output. |
| `cameras[].did` | – | Device ID, shown on the plugin settings page (or by `npm run devices`). |
| `cameras[].subtype` | `hd` | Quality: `hd`, `sd`, `auto` or `0`–`5`. Some models need `3` for HD (C200, C300, AW200, AW300). |
| `cameras[].channel` | – | `2` selects the second lens of dual cameras. |
| `cameras[].transport` | auto | Forces CS2 `udp` or `tcp`. |
| `cameras[].hide` | `false` | Leaves the camera out of HomeKit. |
| `cameras[].disableAudio` / `disableTalkback` | `false` | Turns off camera audio, or only two-way audio. |
| `cameras[].motion` | `false` | Adds a motion sensor that reports the camera's motion events. Motion detection must be on for the camera in Mi Home. |

Each camera is published as its own accessory, so it does not appear with the
bridge. In the Home app, choose **Add Accessory → More options** and enter the
Homebridge setup code.

## Supported cameras

Most cameras made since 2020 use the "miss" format over CS2 and work well. The
list of tested models is in go2rtc's
[DEVICES.md](https://github.com/AlexxIT/go2rtc/blob/master/internal/xiaomi/DEVICES.md).
TUTK and legacy cameras are supported, but less reliably.

Tested with this plugin:

| Model | Protocol | Video, audio, talkback |
|---|---|---|
| `isa.camera.isc5c1` | miss over TUTK (UDP) | 1080p H.264, PCMA audio, talkback: all work |

Please report other models with the **Camera support** issue template.

## Limitations

- No HomeKit Secure Video (recording) yet.
- The motion sensor depends on the Xiaomi cloud: it reports what the camera
  records in its event list, up to 10 seconds late. Push events are
  experimental.
- Battery cameras that sleep (`.cateye.` models) are woken through the cloud
  first, which makes their streams slower to start.
- Matter: Homebridge's Matter support has no camera device type yet, so cameras
  are published over HomeKit (HAP), which Apple Home fully supports.

## Troubleshooting

- **Connect timeout:** check that Homebridge and the camera are on the same
  subnet and that the host firewall allows UDP from the camera (CS2 uses port
  32108 on the camera side). Try `"transport": "tcp"`.
- **`auth` or `sign` errors:** the cloud token expired. Choose **Log in again** in the plugin settings (or run `npm run auth`).
  The plugin saves refreshed tokens to config.json by itself.
- **Green or garbled first frames, or low resolution:** try a different
  `subtype` (`3` on many newer models).
- **No stream when the Mi Home app is open:** cameras allow only a few
  simultaneous viewers. Close other viewers, or lower `idleTimeoutSeconds`.
- **High CPU:** H.265 to H.264 conversion is required by HomeKit. Use a hardware
  encoder or `maxBitrate`.
- **Motion sensor never triggers:** open **Features and settings** for the
  camera on the settings page. If it shows no events in the last 7 days, switch
  on motion detection for the camera in Mi Home.
- **Push events show a registration but no messages:** Xiaomi is not sending
  that camera's events over push. The sensor still works from the event list.
  If there is no registration entry either, check the Homebridge log for the
  reason and that the connections listed above are not blocked.
