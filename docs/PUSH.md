# How camera events and push work

This page explains how the plugin learns that a camera saw something, so the
HomeKit motion sensor can react. There are two sources:

- the **cloud event log**, which the plugin polls (always available), and
- **Xiaomi push**, which delivers events as they happen (optional,
  experimental, switched on with `pushEvents`).

Unlike the camera protocols in [PROTOCOL.md](PROTOCOL.md), the push part is not
a port of go2rtc. It follows what the Mi Home Android app does, and the way
[homebridge-ring](https://github.com/dgreif/ring) receives push notifications
through Firebase Cloud Messaging (FCM). File references point to
[`packages/xiaomi-client-api`](../packages/xiaomi-client-api) unless they say
otherwise. Multi-byte numbers are big endian.

All push code lives in its own folders, apart from the code that talks to the
camera: `push/` in `xiaomi-client-api` (the push client and the MiPush channel)
and `push/` in the plugin (wiring and the log).

> **Status.** Registration and subscription are implemented and covered by unit
> tests with fixed byte vectors. Whether the cloud delivers a given camera's
> motion over this channel has to be confirmed per camera; the
> [push events log](#the-push-events-log) on the settings page shows exactly
> what arrives. Until then the event log stays active as a fallback.

- [The big picture](#the-big-picture)
- [1. The motion sensor](#1-the-motion-sensor)
- [2. The cloud event log](#2-the-cloud-event-log)
- [3. Push: who talks to whom](#3-push-who-talks-to-whom)
- [4. Registration](#4-registration)
- [5. The MiPush channel](#5-the-mipush-channel)
- [6. Subscribing and renewing](#6-subscribing-and-renewing)
- [7. Incoming messages](#7-incoming-messages)
- [8. In the plugin](#8-in-the-plugin)
- [9. What is not known yet](#9-what-is-not-known-yet)

## The big picture

```mermaid
flowchart TB
    CAM["Camera"]

    subgraph Xiaomi["Xiaomi cloud"]
        LOG["Event log<br/>business.smartcamera.api.io.mi.com"]
        API["Mi Home API<br/>/mipush/reg, /mipush/eventsub"]
        MIPUSH["MiPush<br/>register host + channel"]
    end

    FCM["Google FCM<br/>mtalk.google.com"]

    subgraph Plugin["Homebridge plugin"]
        POLL["MotionPoller<br/>every 10 s (60 s once push runs)"]
        PUSH["XiaomiPush<br/>one per account"]
        HOLD["MotionHold<br/>on now, off after 30 s quiet"]
        SENSOR["HomeKit motion sensor"]
    end

    CAM -- "event" --> LOG
    CAM -- "event" --> API
    LOG -- "poll (HTTPS)" --> POLL
    PUSH -- "register regId" --> MIPUSH
    PUSH -- "register + subscribe" --> API
    API -- "event message" --> FCM
    FCM -- "data message" --> PUSH
    POLL --> HOLD
    PUSH --> HOLD
    HOLD --> SENSOR
```

| Source | Delay | Needs | Code |
|---|---|---|---|
| Event log | up to the poll interval (10 s) | nothing extra | `cloud.ts` `getCameraEvents`, plugin `motion.ts` |
| Push | as it happens | `pushEvents: true`, outgoing TCP to Google and Xiaomi | `push/`, plugin `push/` |

## 1. The motion sensor

Plugin: [`camera-accessory.ts`](../packages/homebridge-xiaomi/camera-accessory.ts),
[`motion.ts`](../packages/homebridge-xiaomi/motion.ts).

A camera gets a motion sensor when `cameras[].motion` is on. Both sources end
in the same call, `notifyMotion`, which feeds a `MotionHold`: the sensor turns
on immediately and turns off once nothing new was reported for 30 seconds.

```mermaid
stateDiagram-v2
    [*] --> Clear
    Clear --> Detected: event (log or push)
    Detected --> Detected: another event restarts the timer
    Detected --> Clear: 30 s without events
```

Motion detection itself happens in the camera, and must be switched on for it
in the Mi Home app.

## 2. The cloud event log

`cloud.ts` `getCameraEvents`. This is the list of recordings you see in the Mi
Home app. The request is a signed, RC4-encrypted `GET` (the same scheme as the
API calls in [PROTOCOL.md](PROTOCOL.md#encrypted-api-calls)) to
`https://business.smartcamera.api.io.mi.com/common/app/get/eventlist`, with the
camera's `did` and `model` and a time window.

`MotionPoller` asks for the last ten minutes on every poll and remembers the
ids it has seen:

```mermaid
flowchart LR
    T["every 10 s"] --> F["fetch events of the<br/>last 10 minutes"]
    F --> N{"ids not seen<br/>before?"}
    N -- "first poll" --> P["remember them,<br/>report nothing"]
    N -- "yes" --> R["report motion"]
    N -- "no" --> T
    F -- "error" --> B["back off<br/>(up to 30x the interval)"]
    B --> T
```

The first poll only primes the list, so events from before Homebridge started
are not reported as new. After repeated errors the interval grows, and one
warning is logged.

## 3. Push: who talks to whom

The Mi Home app has two push transports and registers both with the cloud:
Xiaomi's own **MiPush**, and Google's **FCM**. The plugin receives messages
only over FCM, but the cloud's event subscription also wants a MiPush
registration id (`regId`), so the plugin obtains one once.

```mermaid
flowchart LR
    P["Plugin"]

    subgraph Google
        FB["Firebase<br/>(registration)"]
        MT["mtalk.google.com:5228<br/>(messages)"]
    end

    subgraph Xiaomi
        REG["register.xmpush.global.xiaomi.com<br/>HTTPS: device identity"]
        CH["app.chat.global.xiaomi.net:443<br/>MiPush channel: regId"]
        API["api.io.mi.com/app<br/>/mipush/reg, /mipush/eventsub"]
    end

    P -- "step 1: FCM token" --> FB
    P -- "step 2: token, ssecurity" --> REG
    P -- "step 3: regId (once)" --> CH
    P -- "step 4: both ids, subscriptions" --> API
    MT -- "step 5: messages (kept open)" --> P
```

| Identity | Where it comes from | Used for |
|---|---|---|
| FCM token | Firebase, with the Mi Home app's project keys (`@eneris/push-receiver`) | the address the cloud sends messages to |
| MiPush device (`userId`, `token`, `ssecurity`, `devId`) | `POST /pass/v2/register` on the MiPush register host | logging in to the MiPush channel |
| MiPush `regId` | registration over the MiPush channel | `pushid` of `/mipush/reg` and `/mipush/eventsub` |

All three are saved (see [In the plugin](#8-in-the-plugin)) and reused after a
restart, so the registration steps normally run only once.

## 4. Registration

`push/xiaomi-push.ts` `XiaomiPush.start()`; the app's keys, version strings and
region names are in `push/mi-home.ts`.

```mermaid
sequenceDiagram
    participant P as XiaomiPush
    participant G as Google FCM
    participant R as MiPush register host
    participant C as MiPush channel
    participant A as Mi Home API

    P->>G: register (Mi Home project keys)
    G-->>P: FCM token
    Note over P,G: connection stays open for messages

    opt no saved device
        P->>R: POST /pass/v2/register (devid, appid, apptoken)
        R-->>P: userId, token, ssecurity
    end

    opt no saved regId
        P->>C: CONN
        C-->>P: challenge
        P->>C: BIND (signed with ssecurity)
        C-->>P: bind result
        P->>C: SECMSG registration
        C-->>P: regId
        Note over P,C: channel is closed again
    end

    P->>A: /mipush/reg (pushid = regId, pushType 0)
    P->>A: /mipush/reg (pushid = FCM token, pushType 3)
    loop each camera with a motion sensor
        P->>A: /mipush/eventsub (did, pushid = regId, fcmToken, expire 180)
    end
```

`/mipush/reg` is called twice because that is what the app does: once per
transport. With `pushType: 3` the `pushid` is the FCM token itself. The
`region` field of these calls is not the server code but a name:

| Server | `region` sent | MiPush register host |
|---|---|---|
| `de` | `Europe` | `fr.register.xmpush.global.xiaomi.com` |
| `i2` | `India` | `fr.register.xmpush.global.xiaomi.com` |
| `ru` | `Russia` | `ru.register.xmpush.global.xiaomi.com` |
| `sg` | `Singapore` | `register.xmpush.global.xiaomi.com` |
| `in` | `Global` | `idmb.register.xmpush.global.xiaomi.com` |
| others | `Global` | `register.xmpush.global.xiaomi.com` |

## 5. The MiPush channel

`push/mipush/codec.ts` (wire format) and `push/mipush/channel.ts` (socket). This is the
binary protocol the app's push SDK speaks. The plugin uses it for one thing:
getting a `regId`. It is a plain TCP connection (not TLS) to port 443.

### Frames and blobs

```mermaid
flowchart LR
    subgraph Frame
        direction LR
        M["magic<br/>0xC2FE<br/>2 bytes"] --- V["version<br/>5<br/>2 bytes"] --- L["blob length<br/>4 bytes"] --- B["blob<br/>(RC4 after CONN)"] --- S["Adler-32<br/>of all before<br/>4 bytes"]
    end
```

```mermaid
flowchart LR
    subgraph Blob
        direction LR
        T["type<br/>2 bytes"] --- HL["header length<br/>2 bytes"] --- PL["payload length<br/>4 bytes"] --- H["header<br/>(protobuf)"] --- P["payload"]
    end
```

The header is a protobuf message with the channel id (`chid`), the sender
(`userId`, `xiaomi.com`, a random resource), the command (`cmd`) and a packet
`id`. It is encoded with `protobufjs`. A frame whose blob is shorter than 8
bytes carries no blob and is skipped.

| `cmd` | Direction | Payload | Purpose |
|---|---|---|---|
| `CONN` | both | protobuf | open the connection; the reply carries the `challenge` |
| `BIND` | both | protobuf | log in as the MiPush device on channel 5 |
| `SECMSG` | both | Thrift, RC4-encrypted | the registration request and its result |

### Keys

```mermaid
flowchart TB
    CH["challenge (from CONN reply)"] --> CK["channel key =<br/>RC4(key: challenge,<br/>data: 2nd half of challenge + 2nd half of devId)"]
    CK --> ENC["every later blob:<br/>RC4 with the channel key"]

    SS["ssecurity (from /pass/v2/register)"] --> SIG["BIND signature =<br/>SHA-1(method & sorted params & ssecurity)"]
    SS --> MK["message key =<br/>ssecurity + '_' + packet id"]
    MK --> SEC["SECMSG payload:<br/>RC4 with the message key"]
```

RC4 here uses the whole keystream; the cloud API's RC4 drops the first 1024
bytes. Both use `util/rc4.ts`, because Node's OpenSSL no longer ships RC4.

### Getting the regId

```mermaid
sequenceDiagram
    participant P as MiPushChannel
    participant S as app.chat.global.xiaomi.net

    P->>S: CONN (device id), unencrypted
    S-->>P: CONN (challenge)
    Note over P,S: all blobs RC4-encrypted from here
    P->>S: BIND (token, method XMPUSH-PASS, signature)
    S-->>P: BIND (ok or error)
    P->>S: SECMSG (container: registration, app id, app key, package)
    S-->>P: SECMSG (container: regId or error code)
    P-xS: close
```

The registration is a Thrift struct (binary protocol) wrapped in a container
struct that also names the app and the sender. A reply may be wrapped as
`PUSH` + gzip, which `unwrapPushFrame` removes. Each step has a timeout and
fails at once if the socket closes.

`BIND` also carries two attribute strings in the SDK's format, `key:value`
pairs joined by commas: `client_attrs` (SDK and Android versions) and
`cloud_attrs` (`appid:…,locale:en_US,sync:1`).

### How the encoding is checked

The expected bytes in `test/mipush-codec.spec.ts` were not produced by this
code. They come from the push SDK's own classes, decompiled from the Mi Home
app and run on a desktop JVM with fixed, made-up inputs
(`test/mipush-fixtures.ts`). `node test/mipush-dump.ts` prints the same eight
values from this code, so the two outputs can be compared line by line.

## 6. Subscribing and renewing

`/mipush/eventsub` subscribes one camera:

| Field | Value |
|---|---|
| `did`, `pid` | the camera, from the device list |
| `method` | `["event.*"]` (all events) |
| `pushid` | the MiPush `regId` |
| `fcmToken` | the FCM token |
| `expire` | `180` seconds |
| `supportUpinfo` | `true` |

The Mi Home app never asks for more than 180 seconds, so the plugin does the
same and renews before a subscription runs out.

```mermaid
flowchart TB
    START["start()"] --> REG["register both push ids"]
    REG --> SUB["subscribe every camera"]
    SUB --> W{"timer"}
    W -- "every 150 s" --> SUB
    W -- "every 12 h" --> REG
    TOK["FCM token changed"] --> REG
    SUB -- "a camera fails" --> ONCE["warn once for that camera,<br/>keep the others, retry next round"]
```

The app uploads its push ids again when they are more than 24 hours old; the
plugin does it every 12 hours.

## 7. Incoming messages

`push/message.ts` `parsePushMessage` and `push/xiaomi-push.ts`
`XiaomiPush.receive`. An FCM data message has
two fields the app reads: `mi.message_id` and `payload`. The payload is a JSON
envelope:

```json
{
  "msgid": "…",
  "type": "device",
  "body": {
    "did": "123456789",
    "model": "isa.camera.hlc7",
    "attrs": [
      { "key": "event.…", "value": "[…]", "time": 1700000000 }
    ]
  }
}
```

```mermaid
flowchart TB
    IN["FCM data message"] --> PL{"payload is JSON?"}
    PL -- "no" --> DROP1["ignore (debug log)"]
    PL -- "yes" --> DUP{"msgid seen<br/>recently?"}
    DUP -- "yes" --> DROP2["drop the repeat"]
    DUP -- "no" --> MSG["emit 'message'<br/>(type, msgid, events)"]
    MSG --> TY{"type is device<br/>or device_batch?"}
    TY -- "no" --> NONE["no events"]
    TY -- "yes" --> BODY{"body (or data) has a did,<br/>attrs and no subtype?"}
    BODY -- "no" --> NONE
    BODY -- "yes" --> EV["emit 'event' for each attr:<br/>did, model, key, value, time"]
```

- `body` is used when present, otherwise `data`.
- A device body with a `subtype` is something else (the app uses it for router
  changes) and is ignored.
- `time` may be in seconds or milliseconds; values below 10,000,000,000 are
  seconds.
- Other message types (`share`, `device_bind`, `adv` and about twenty more) are
  reported as messages but carry no camera events.
- Repeats are dropped twice: by FCM's own persistent ids, which survive a
  restart, and by `msgid`.

## 8. In the plugin

[`platform.ts`](../packages/homebridge-xiaomi/platform.ts),
[`push/events.ts`](../packages/homebridge-xiaomi/push/events.ts),
[`push/log.ts`](../packages/homebridge-xiaomi/push/log.ts).

```mermaid
sequenceDiagram
    participant PL as Platform
    participant PE as push/events
    participant XP as XiaomiPush
    participant CA as CameraAccessory
    participant UI as Settings page

    PL->>PL: publish cameras
    alt pushEvents on and a camera has a motion sensor
        PL->>PE: startPushEvents(account, cameras)
        PE->>XP: start()
        alt started
            XP-->>PE: ready
            PE->>PE: log "registration"
            PL->>CA: pushStarted (event log every 60 s)
        else failed
            XP-->>PE: error
            PE->>PE: log "error"
            Note over PL,CA: sensors keep using the event log
        end
    end

    XP-->>PE: message
    PE->>PE: log "message"
    XP-->>PE: event
    PE->>PE: log "event"
    PE->>PL: onEvent
    PL->>CA: notifyMotion (only for keys starting with "event.")

    UI->>UI: read the log file, newest first
```

Push is best effort: one connection per account, started after the cameras are
published, and only if at least one camera of that account has a motion sensor.
If it cannot start, a warning is logged and nothing else changes. Once push
runs for a camera, its event log is still polled, every 60 seconds instead of
every 10.

Two files are written to the Homebridge storage folder:

| File | Contents |
|---|---|
| `xiaomi-camera-push-<userId>.json` | FCM credentials, the MiPush device identity, the `regId` and FCM's message ids. These are secrets; the file is readable by its owner only. |
| `xiaomi-camera-push-log.json` | The last 200 log entries. Tokens and ids are cut to their first 8 characters. |

### The push events log

The settings page shows the log, newest first:

| Kind | Example |
|---|---|
| `registration` | `Account 1234 (de): registered. FCM token abcd1234…, MiPush regId efgh5678…, device 0a1b2c3d…. Subscribed 2 camera(s): Hall, Garden` |
| `message` | `Message 1700000000123: type "device", 1 event(s)` |
| `event` | `Hall: event.… = […]` |
| `error` | `Account 1234: push did not start: …` |

Seeing a `registration` entry but no `message` entries when the camera detects
motion means the cloud is not sending that camera's events over this channel.

## 9. What is not known yet

- **Whether camera events arrive at all.** Registration and subscription are
  accepted by Xiaomi. But in listening runs made while this was developed
  (two cameras on the `cn` server, from a few minutes up to nine hours, with
  an earlier version of the registration calls) no message was received. The
  calls now match the app more closely; that has not been tried against a
  moving camera yet.
- **Which events a camera sends.** The app hands the `attrs` to per-device
  plugins, so the key a given camera uses for motion is not fixed. The plugin
  treats every `event.*` attribute as motion; the log shows the real keys.
- **Whether event subscriptions are meant for the background.** The 180-second
  limit suggests the app uses them while a device page is open. The
  notifications the app shows for camera motion may travel as another message
  type.
- **Whether the cloud needs the `regId`** when an FCM token is present. The app
  always sends both, so the plugin does too.
- **China (`cn`).** Only the international MiPush app identity is used.
