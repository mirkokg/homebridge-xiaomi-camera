# Security

## What the plugin stores

- **Your Mi account password is never stored.** The settings page and
  `npm run auth` use it once to log in, then keep only your `userId` and a
  `passToken` in Homebridge's `config.json` (or `.xiaomi-token.json` for the
  CLI tools).
- The `passToken` gives access to your Mi account's devices. Treat
  `config.json` and Homebridge backups as secrets. When Xiaomi issues a
  refreshed token, the plugin writes it to `config.json` itself.
- The plugin does not log tokens or the raw device list.

## Network

- Video, audio and talkback travel only between the camera, Homebridge and your
  Apple devices on your LAN.
- The Xiaomi cloud is contacted to log in, list devices and fetch each camera's
  encryption keys when a connection starts.

## Reporting a vulnerability

Please don't open a public issue. Use GitHub's **Report a vulnerability**
button on the Security tab of this repository.
