# Contributing

Thanks for helping. Reports of camera models that work or don't are just as
useful as code: use the **Camera support** issue template.

## Setup

```sh
npm install
npm test
npm run typecheck
```

Node.js runs the TypeScript sources directly, so the CLI tools need no build.
The code uses only erasable TypeScript syntax (no enums or parameter
properties).

Start with [docs/PROTOCOL.md](docs/PROTOCOL.md) for an overview of the
protocol and where each part lives in the code.

## Testing with a real camera

Run these on a machine on the same LAN as the camera, in order:

1. `npm run auth`: log in with your Mi account. This saves `userId`,
   `passToken` and the region to `.xiaomi-token.json` (gitignored, file mode
   600). Never commit it or paste it into an issue.
2. `npm run devices` (add `-- --all` to scan every region): lists cameras with
   their DID, model and LAN IP.
3. `npm run probe -- --did <DID> --seconds 10 --out /tmp/cam`: connects
   locally, prints the protocol, codecs, fps and bitrate, and saves the raw
   video, audio and a snapshot. Options: `--subtype hd|sd|0-5`,
   `--transport udp|tcp`, `--channel 2`, `--no-audio`, `--host <ip>`,
   `--debug`.
4. `npm run homebridge`: starts a test Homebridge with the plugin, storage in
   `.homebridge/` (gitignored). The first run creates its config from
   `.xiaomi-token.json`. It also starts the Homebridge UI at
   http://localhost:8581 so you can try the settings page. Pair the bridge in
   the Home app with the setup code it prints.

With `debug` on, the plugin logs a line every 10 seconds per live stream: frames
from the camera, video packets sent, and the iPhone's own receiver reports.

## Differential tests against go2rtc

`tools/go2rtc-diff` wraps go2rtc's original Go code in a small JSON
line-protocol binary. `packages/xiaomi-client-api/test/go-diff.spec.ts` sends
identical inputs to it and to this port and requires identical outputs.

```sh
./tools/go2rtc-diff/setup.sh   # needs Go and git; clones go2rtc unless GO2RTC_SRC points to a checkout
npm test                       # the go-diff tests are skipped when the binary is missing
```

It compares:

- the CS2 data channel with seeded random packet streams (reordered,
  duplicated, lost and split packets) over UDP and TCP
- TUTK `Session16` and `Session25` with fuzzed media fragments, commands and
  control messages: every result code, queued command, assembled frame and
  acknowledgement byte
- TUTK transcode, legacy `DecodeVideo` and `decodePayload`
- miss start and stop commands for every model, channel, quality, audio and
  sub-DID combination, plus media packet parsing
- live: go2rtc's own miss client and this port each connect to the same fake
  camera over UDP and TCP, and the handshake, login, decrypted commands, close
  message and resulting media are compared

When go2rtc changes its Xiaomi code, port the change and keep these tests
passing. CI runs them against the current go2rtc.

## Pull requests

- Keep `npm test` and `npm run typecheck` passing; CI runs them on Node 22, 24
  and 26.
- Add a test for protocol changes. Prefer a go-diff comparison when the
  behaviour comes from go2rtc.
- Never log tokens, passwords or the raw device list (it contains each device's
  local control token).

## Releases

1. Update the version in `packages/homebridge-xiaomi/package.json` (and in
   `packages/xiaomi-client-api/package.json` if it changed) and add a
   `CHANGELOG.md` entry.
2. Commit, then tag and push: `git tag v0.1.1 && git push origin v0.1.1`.
3. The Release workflow runs the tests, builds the plugin package with
   `npm run pack` and publishes it as a GitHub release. `npm run pack` also
   builds the same file locally in `dist/`.

