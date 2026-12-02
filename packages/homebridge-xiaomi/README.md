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
- Settings page in the Homebridge UI: log in to your Mi account (captcha and
  email or SMS verification included), then choose which cameras to show.
  Several accounts are supported.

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
2. **Choose cameras.** Every camera on the account is listed with its model, IP
   and online status. Switch off the ones you don't want in HomeKit (this sets
   `hide: true` for that camera).
3. Restart Homebridge.

The other options are in the standard form under the camera list.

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
  "cameras": [
    { "did": "9876543210", "name": "Front door", "subtype": "3" }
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
| `debug` | `false` | Logs protocol steps and ffmpeg output. |
| `cameras[].did` | – | Device ID, shown on the plugin settings page (or by `npm run devices`). |
| `cameras[].subtype` | `hd` | Quality: `hd`, `sd`, `auto` or `0`–`5`. Some models need `3` for HD (C200, C300, AW200, AW300). |
| `cameras[].channel` | – | `2` selects the second lens of dual cameras. |
| `cameras[].transport` | auto | Forces CS2 `udp` or `tcp`. |
| `cameras[].hide` | `false` | Leaves the camera out of HomeKit. |
| `cameras[].disableAudio` / `disableTalkback` | `false` | Turns off camera audio, or only two-way audio. |
| `cameras[].motion` | `false` | Adds a motion sensor service. Motion events are planned for a later version. |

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

- No HomeKit Secure Video (recording) yet, and the optional motion sensor never
  triggers. Both need motion events, which are planned.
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
