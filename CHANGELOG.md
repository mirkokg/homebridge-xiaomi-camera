# Changelog

## 0.1.0 (unreleased)

First release.

- Native TypeScript port of go2rtc's Xiaomi support: cloud login with captcha
  and email/SMS verification, device list, key exchange, and the miss (CS2 and
  TUTK) and legacy camera protocols.
- Homebridge plugin: live view, camera audio, two-way talk and snapshots in
  Apple Home, with one shared camera connection.
- H.264 video is passed through without re-encoding by default; H.265 cameras
  are converted to H.264.
- Settings page in the Homebridge UI to log in and choose which cameras to show,
  with support for several accounts.
- Verified on `isa.camera.isc5c1` (miss over TUTK).
