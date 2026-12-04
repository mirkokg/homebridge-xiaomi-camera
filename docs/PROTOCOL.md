# How the Xiaomi camera protocol works

This page explains everything that happens between pressing play in Apple Home
and seeing video: the Xiaomi cloud, the key exchange, the two P2P transports
(CS2 and TUTK), the `miss` and `legacy` media formats, and how the plugin turns
it all into HomeKit SRTP.

Motion events and push notifications are a separate topic, covered in
[PUSH.md](PUSH.md).

All of it is a port of [go2rtc](https://github.com/AlexxIT/go2rtc)'s Xiaomi
support. File references point to
[`packages/xiaomi-client-api`](../packages/xiaomi-client-api) unless they say
otherwise. Byte offsets are zero based, and "LE"/"BE" mean little/big endian.

- [The big picture](#the-big-picture)
- [1. Xiaomi cloud](#1-xiaomi-cloud)
- [2. Keys and encryption](#2-keys-and-encryption)
- [3. Choosing a protocol](#3-choosing-a-protocol)
- [4. The miss format](#4-the-miss-format)
- [5. CS2 transport](#5-cs2-transport)
- [6. TUTK transport](#6-tutk-transport)
- [7. The legacy format](#7-the-legacy-format)
- [8. From camera frames to Apple Home](#8-from-camera-frames-to-apple-home)
- [9. Other ways to talk to the camera](#9-other-ways-to-talk-to-the-camera)

## The big picture

The protocol stack has three layers. The cloud only hands out keys; all media
travels on the LAN.

```mermaid
flowchart TB
    subgraph Cloud["Xiaomi cloud (HTTPS)"]
        ACC["account.xiaomi.com<br/>login, passToken"]
        API["api.io.mi.com/app<br/>device list, P2P vendor + keys"]
    end

    subgraph Plugin["Homebridge plugin"]
        SM["SessionManager<br/>one shared camera connection"]
        FF["ffmpeg<br/>video copy, audio to Opus"]
        SRTP["SRTP relay<br/>(werift)"]
    end

    subgraph Client["xiaomi-client-api"]
        FMT["Media format<br/>miss  |  legacy"]
        TR["P2P transport<br/>CS2 (UDP/TCP)  |  TUTK (UDP)"]
    end

    CAM["Camera on the LAN"]
    IPH["iPhone / Apple TV / HomePod"]

    ACC --> API
    API -- "keys, vendor, UID" --> FMT
    FMT --- TR
    TR <-- "encrypted commands + media" --> CAM
    FMT -- "H.264/H.265 + audio frames" --> SM
    SM --> FF --> SRTP -- "SRTP" --> IPH
    IPH -- "talkback (SRTP Opus)" --> FF
```

| Layer | Options | Code |
|---|---|---|
| Cloud | login, device list, per-connection keys | `cloud.ts`, `camera.ts` |
| Media format | `miss` (most cameras), `legacy` (a few older models) | `miss/session.ts`, `legacy/` |
| P2P transport | CS2 (vendor 4), TUTK (vendor 1); Agora (3) and MTP (6) are not supported | `cs2/conn.ts`, `tutk/` |

A full connection, start to finish:

```mermaid
sequenceDiagram
    autonumber
    participant P as Plugin
    participant C as Xiaomi cloud
    participant K as Camera (LAN)

    Note over P,C: once, at startup
    P->>C: serviceLogin with userId + passToken
    C-->>P: ssecurity + serviceToken
    P->>C: /v2/home/device_list_page
    C-->>P: did, model, localip per device

    Note over P,K: every time a stream starts
    P->>P: new Curve25519 key pair
    P->>C: /v2/device/miss_get_vendor (did, app_pubkey)
    C-->>P: vendor, device public key, sign, (TUTK UID)
    P->>K: P2P handshake (CS2 or TUTK)
    K-->>P: ready
    P->>K: auth: public_key + sign
    K-->>P: "result":"success"
    P->>K: video start (encrypted)
    loop until stopped
        K-->>P: media packets (encrypted)
    end
    P->>K: video stop, then close
```

## 1. Xiaomi cloud

`cloud.ts`. The cloud is needed for two things: listing devices and getting
fresh keys for every connection. Video never passes through it.

### Login

```mermaid
sequenceDiagram
    participant U as User (settings page)
    participant P as Plugin
    participant A as account.xiaomi.com

    U->>P: username + password (used once, never stored)
    P->>A: serviceLoginAuth2 (user, MD5 of password)
    alt captcha needed
        A-->>P: captcha image
        P-->>U: show captcha
        U->>P: captcha text
    else verification needed
        A-->>P: notification URL
        P->>A: send code by email / SMS
        U->>P: code
    end
    A-->>P: userId, passToken, ssecurity, location
    P->>A: follow location
    A-->>P: serviceToken cookie
    Note over P: config.json keeps only userId + passToken
```

On later starts `loginWithToken` sends the saved `userId` + `passToken` to
`/pass/serviceLogin` and gets a new `ssecurity` and `serviceToken` without a
password. If Xiaomi rotates the `passToken`, the plugin saves the new one.

### Encrypted API calls

API requests go to `https://<region>.api.io.mi.com/app` (`de`, `i2`, `in`,
`ru`, `sg`, `tw`, `us`) or `https://api.io.mi.com/app` (China). Every request
is signed and RC4-encrypted:

```mermaid
flowchart LR
    N["nonce = 8 random bytes<br/>+ minutes since 1970"] --> SN["signedNonce =<br/>SHA-256(ssecurity + nonce)"]
    SN --> SIG1["rc4_hash__ = SHA-1 of<br/>POST&path&data&signedNonce"]
    SN --> RC4["RC4 (drops first 1024 bytes)<br/>encrypts data and rc4_hash__"]
    SIG1 --> RC4
    RC4 --> SIG2["signature = SHA-1 over<br/>encrypted values"]
    SIG2 --> REQ["POST data, rc4_hash__, signature, _nonce<br/>cookies: userId, serviceToken"]
    REQ --> RES["response body:<br/>base64 RC4, same key"]
```

### Endpoints the plugin uses

| Endpoint | Sent | Returned | Used for |
|---|---|---|---|
| `/v2/home/device_list_page` | nothing | `did`, `name`, `model`, `localip`, `isOnline`, local `token` | camera list (the token is never logged) |
| `/v2/device/miss_get_vendor` | `did`, `app_pubkey`, `support_vendors: "TUTK_CS2_MTP"` | `vendor.vendor`, `public_key`, `sign`, `vendor_params.p2p_id` | keys for a `miss` connection |
| `/device/devicepass` | `did`, `toSignAppData` (our public key) | `p2p_id`, `password`, `p2p_dev_public_key`, `signForAppData` | keys for a `legacy` connection |
| `/home/rpc/<did>` `wakeup` | `{"video":"1"}` | | wakes battery cameras (`.cateye.` models) |

## 2. Keys and encryption

`crypto.ts`. A new key pair is made **for every connection**, so keys from an
old session are useless.

```mermaid
flowchart TB
    subgraph Plugin
        KP["nacl.box.keyPair()<br/>client_public, client_private"]
    end
    subgraph Cloud
        V["miss_get_vendor"]
    end
    subgraph Camera
        DK["device key pair"]
    end

    KP -- "client_public" --> V
    V -- "device_public +<br/>sign (cloud's proof for the camera)" --> KP
    V <-. "cloud knows the camera's key" .-> DK

    KP --> SK["shared key =<br/>box.before(device_public, client_private)<br/>X25519 + HSalsa20, 32 bytes"]
    DK --> SK2["same shared key on the camera"]
```

- **Authentication:** the camera trusts us because the `sign` from the cloud
  covers our public key. We send both in the auth command.
- **Encryption:** commands after auth, and every media payload, use
  **ChaCha20** with the shared key. Each message starts with a random 8-byte
  nonce:

```
encrypted message = nonce (8 bytes) | ChaCha20(key, nonce, plaintext)
```

There is no authentication tag (plain ChaCha20, not ChaCha20-Poly1305).

## 3. Choosing a protocol

`camera.ts` `resolveDialParams` and `dial`:

```mermaid
flowchart TD
    S([Stream requested]) --> W{".cateye." model?}
    W -- yes --> WK["cloud wakeup"] --> L
    W -- no --> L{"known legacy-only model?<br/>(Aqara G2, IMILAB A1, Loock V1,<br/>Xiaobai, Xiaofang isc5)"}
    L -- yes --> DP["/device/devicepass"] --> LEG["legacy format over TUTK"]
    L -- no --> MV["/v2/device/miss_get_vendor"]
    MV -- "no available vendor support" --> DP
    MV --> V{vendor}
    V -- "4 = cs2" --> CS2["miss over CS2"]
    V -- "1 = tutk" --> TUTK["miss over TUTK"]
    V -- "3 = agora, 6 = mtp" --> X["not supported"]
```

Roughly: cameras made since about 2020 use CS2. Older ones, and some current
Hualai/Chuangmi models, use TUTK.

## 4. The miss format

`miss/session.ts`. `miss` is Xiaomi's format **on top of** either transport.
The transport delivers two streams, commands and media packets, and `miss`
defines what goes in them.

### Commands

| ID | Name | Payload | Encrypted |
|---|---|---|---|
| `0x100` | auth request | `{"public_key":"…","sign":"…","uuid":"","support_encrypt":0}` | no |
| `0x1001` | encoded wrapper | ChaCha20 of: 4-byte BE command ID + body | yes |
| `0x102` | video start (inside `0x1001`) | `{"videoquality":2,"enableaudio":1}` | |
| `0x103` | video stop (inside `0x1001`) | empty, or `{"…","subdid":"…"}` for hub cameras | |
| `0x106` | speaker start (inside `0x1001`) | empty | |

`videoquality`: `0` auto, `1` SD, `2` HD (`3` for C200/C300, whose quality 2 is
low). With a second lens (`channel` 1) the body is
`{"videoquality":-1,"videoquality2":Q,…}`.

**Dafang and Xiaofang (`isa.camera.df3`, `isa.camera.isc5c1`)** don't take
JSON. They get raw ICAM commands instead, prefixed with `7f ff ff ff` and sent
as hex text: `0xff07d5` (quality: 0 HD, 1 SD) and then `0xff07d8` (audio on or
off). The ICAM layout is in `tutk/helpers.ts`:

```
0   "ICAM"
4   command (uint32 LE)
15  argument count
23  arguments, one byte each
```

### Login and start

```mermaid
sequenceDiagram
    participant P as Plugin (MissClient)
    participant K as Camera

    P->>K: cmd 0x100 {"public_key","sign",...}
    K-->>P: {"result":"success"}
    P->>K: cmd 0x1001 [ChaCha20(0x102 + {"videoquality":2,"enableaudio":1})]
    loop probe (up to 15 s)
        K-->>P: media packets
        Note over P: wait for a video frame with SPS/VPS,<br/>then up to 3 s more for audio
    end
    Note over P: session ready, cached frames<br/>replayed from the keyframe
```

### Media packets

Every media packet is a 32-byte header plus an encrypted payload:

```
off  size  field
0    4     payload size (LE)
4    4     codec ID (LE)
8    4     sequence (LE)
12   4     flags (LE), bits 3-6 != 0 means 16 kHz audio, else 8 kHz
16   8     timestamp in ms (LE), µs on yunlu.door.sd2106
24   8     unused
32   …     nonce (8) + ChaCha20 payload
```

| Codec ID | Codec |
|---|---|
| 4 | H.264 (Annex B) |
| 5 | H.265 (Annex B) |
| 1024 | PCM s16 (speaker only, Dafang/Xiaofang/hlc6) |
| 1026 | G.711 µ-law |
| 1027 | G.711 A-law |
| 1032 | Opus, 48 kHz |

Dafang, Xiaofang and Loock V2 send unusable timestamps, so the client stamps
their frames with local time.

**Talkback** goes the other way in the same format: a 32-byte header (size,
codec, timestamp) plus an encrypted payload, in the camera's own audio codec
(40 ms frames; Opus 20 ms, or 40 ms on the C300).

## 5. CS2 transport

`cs2/conn.ts`. CS2 is a P2P SDK from CS2 Network. On the LAN, the camera
listens on **UDP port 32108**.

### Handshake

```mermaid
sequenceDiagram
    participant P as Plugin
    participant K as Camera (UDP 32108)

    loop every second, 5 s timeout
        P->>K: LanSearch  f1 30 00 00
    end
    K-->>P: PunchPkt  f1 41 … (from the camera's session port)
    loop every second
        P->>K: same PunchPkt echoed back
    end
    alt UDP
        K-->>P: P2PRdy  f1 42 …
        Note over P,K: keep using this UDP socket
    else TCP
        K-->>P: P2PRdy  f1 43 …
        P->>K: TCP connect to the same IP:port
    end
```

### Message layout

Every CS2 message starts with `f1 <type> <size16 BE>`:

| Type | Name | Notes |
|---|---|---|
| `0x30` | LanSearch | handshake |
| `0x41` | PunchPkt | handshake |
| `0x42` / `0x43` | P2PRdy UDP / TCP | handshake result |
| `0xd0` | DRW (data) | carries commands and media |
| `0xd1` | DRW ACK | UDP only |
| `0xe0` / `0xe1` | Ping / Pong | sent every second while data flows |
| `0xf0` / `0xf1` | Close / Close ACK | sent on close, which frees the camera's stream slot at once |

A DRW packet:

```
0   f1 d0        magic + type
2   size16 BE    bytes after this header
4   d1           DRW magic
5   channel      0 commands, 2 media, 3 media/talkback
6   seq16 BE     per-channel sequence
8   …            data
```

The data of a channel is a byte stream of **length-prefixed messages**
(uint32 BE size, then the message). One DRW can carry several messages, or part
of one. Outgoing commands are written as `size32 BE | command ID | body` on
channel 0. Talkback goes out on channel 3.

```mermaid
flowchart LR
    subgraph UDP["CS2 over UDP"]
        R["DRW from camera"] --> ACK["send DRW ACK<br/>f1 d1 0006 d1 ch 0001 seq"]
        R --> RB["reorder buffer<br/>250 packets per media channel"]
        RB --> SPL["split length-prefixed messages"]
    end
    subgraph TCP["CS2 over TCP"]
        F["frame: size16 BE, 0x68, 5 zero bytes,<br/>then the CS2 message"] --> SPL2["split length-prefixed messages"]
    end
    SPL --> Q1["channel 0: command queue"]
    SPL --> Q2["channels 2 + 3: media queue"]
    SPL2 --> Q1
    SPL2 --> Q2
```

- On **UDP**, every DRW is acknowledged, even on unknown channels. Our commands
  are resent every second until the camera acks them (5 tries).
- On **TCP**, TCP itself handles order and delivery, so there are no ACKs or
  resends.

## 6. TUTK transport

`tutk/conn.ts`, `tutk/session.ts`, `tutk/crypto.ts`. TUTK (ThroughTek Kalay)
is a widely used camera P2P SDK. Everything runs over UDP.

### Obfuscation, not encryption

Every TUTK datagram passes through **TransCode** in both directions: a
byte shuffle, 32-bit rotations and an XOR with the string
`"Charlie is the designer of P2P!!"`. It hides the protocol from casual
inspection but has no key. Real confidentiality comes from the `miss` ChaCha20
layer inside.

### Connecting

```mermaid
sequenceDiagram
    participant P as Plugin
    participant K as Camera

    Note over P: random 8-byte session ID (sid)
    loop every second, 5 s timeout
        P->>K: ConnectByUID stage 1 (UID, sid, SDK 3.3.0.6) to IP:32761
    end
    K-->>P: 02 06 12 00 at offset 8 (version info, from the real port)
    P->>K: ConnectByUID stage 2 (direct)
    Note over P: protocol version >= 25 → Session25,<br/>else Session16
    loop every second
        P->>K: client start ch0 + ch1 (username, password)
    end
    K-->>P: client start reply (0x14 or 0x21)
    Note over P,K: connected: IOCTRL commands + media
```

The UID comes from the cloud (`p2p_id`). For `miss`, the username is `Miss`
and the password `client`; the real authentication is the `miss` auth command
that follows. Port 10001 selects a cloud-relayed connection instead, which
the plugin doesn't use.

### Datagram layout

```
off  field
0    04 02      TUTK magic
2    version    0x19 sent; camera's own version in replies
3    stage      0x02 connecting, 0x0a connected
4    size16 LE  length - 16
6    seq16 LE   per-channel send sequence
8    msg type   e.g. 07 04 21 (client request), 08 … (session data)
12   sid16      session ID
14   channel    0 commands + media, 1 talkback, 5 / 0x1c control
28   …          session data
```

The camera's keepalives (`0x28` ping, channel 5) are answered at once.

### Session16 and Session25

The two generations frame commands and media differently:

| | Session16 (older SDKs, e.g. TUTK/18) | Session25 (SDK version 25+) |
|---|---|---|
| Command to camera | `00 70` IOCTRL: 24-byte header + `ctrlType` (uint32 LE) + data | `00 70` with a 28-byte header (command and sequence repeated) |
| Command ACK | `00 71` | `00 71`, or counters in `09 00` |
| Media | `01 03` chunked (frame seq, chunk seq, total size, 32-byte tail), `01 04` single | `03` / `05` / `07` chunks with flags, last chunk flagged |
| Reordering | chunks must arrive in order, else the frame is dropped | 5-packet reorder buffer |
| Receive ACKs | none needed | `09 00` counters after every frame |
| Talkback | `01 03` on channel 1, with an `ODUA` trailer | not supported |
| Channel 1 setup | answer `00 00` exactly, send `00 12`, answer every `00 08` | answer `00 20` with a fixed config |

A media frame, once all chunks are assembled, is:

```
frame data | frame info (32 bytes)
```

For `miss`, the 32-byte frame info **is** the `miss` packet header from
section 4, and the frame data is the encrypted payload.

```mermaid
flowchart LR
    D["UDP datagram"] --> RT["reverse TransCode"]
    RT --> CH{"channel"}
    CH -- "0, type 00 70" --> CMD["IOCTRL command<br/>→ ack 00 71 → command queue"]
    CH -- "0, media" --> ASM["assemble chunks<br/>(reorder on Session25)"]
    ASM --> SPLIT["split: frame data + 32-byte frame info"]
    SPLIT --> PKT["media queue"]
    CH -- "1" --> TB["talkback channel control"]
    CH -- "5 / ping" --> KA["answer keepalive"]
```

## 7. The legacy format

`legacy/client.ts`, `legacy/session.ts`. A few older cameras predate `miss`.
They always use TUTK, with different commands:

| ID | Command |
|---|---|
| `0x01ff` / `0x02ff` | video start / stop |
| `0x0300` / `0x0301` | audio start / stop |
| `0x0320` | stream control (quality) |

Login depends on the model:

```mermaid
flowchart TD
    D["/device/devicepass"] --> S{"signForAppData<br/>returned?"}
    S -- yes --> E["username = JSON with public_key, sign, account admin<br/>payloads ChaCha20 with the shared key<br/>(Aqara G2 video: partial encryption)"]
    S -- no --> M{model}
    M -- "Mijia v2, Xiaobai" --> PW["username admin + cloud password"]
    M -- "Dafang df3, Xiaofang isc5" --> XX["username admin, then challenge:<br/>camera sends 16 bytes, decrypt with XXTEA<br/>(key = cloud password), send back as ICAM 0x0400c0"]
```

Media frames carry their codec in the first byte of the frame info: H.264,
H.265, A-law, PCM or AAC.

## 8. From camera frames to Apple Home

The plugin side, in
[`packages/homebridge-xiaomi`](../packages/homebridge-xiaomi).

```mermaid
flowchart LR
    CAM["Camera session<br/>(frames)"] --> SM["SessionManager<br/>shared, GOP cache"]

    SM -- "H.264 Annex B" --> FV["ffmpeg video<br/>-c:v copy<br/>(H.265 → libx264)"]
    SM -- "A-law / µ-law / PCM / AAC / Opus" --> FA["ffmpeg audio<br/>→ Opus"]
    SM -- "keyframe" --> SNAP["snapshot<br/>ffmpeg → JPEG"]

    FV -- "plain RTP<br/>127.0.0.1" --> RV["relay: SRTP encrypt<br/>(werift)"]
    FA -- "plain RTP<br/>127.0.0.1" --> RA["relay: SRTP encrypt"]

    RV -- "from the advertised video port" --> IP["iPhone"]
    RA -- "from the advertised audio port" --> IP
    KA["RTCP SR every 500 ms"] --> IP

    IP -- "SRTP Opus" --> FS["ffmpeg talkback<br/>→ camera codec"]
    FS --> SPK["session.writeSpeaker()"]
```

- **One connection per camera.** Cameras allow only a few streams at once, so
  live views and snapshots share a single session (`session-manager.ts`). New
  viewers start at the cached keyframe, so the picture appears at once. The
  connection closes 30 s after the last viewer leaves, or stays open with
  `keepConnected`. Dropped connections are retried with 1 to 30 s backoff.
- **Video is passed through.** The camera's H.264 goes to HomeKit unchanged.
  Only H.265 cameras are re-encoded.
- **Sending from the right port.** HomeKit only accepts media from the ports
  the plugin advertised. ffmpeg sends plain RTP to a local relay, and the relay
  encrypts it with the HomeKit SRTP key and sends it from the advertised
  socket, the same approach as homebridge-ring.
- **Keepalive.** Without a sender report from the advertised port, HomeKit
  stops the stream after about 30 s. The plugin sends one every 500 ms.

### Lifecycle of one live view

```mermaid
sequenceDiagram
    participant H as Apple Home
    participant S as CameraSource
    participant M as SessionManager
    participant K as Camera

    H->>S: prepareStream (ports, SRTP keys)
    S-->>H: our ports + keys
    H->>S: startStream (codec, bitrate)
    S->>M: acquire()
    alt no connection yet
        M->>K: cloud keys + P2P connect + video start
    end
    M-->>S: cached GOP, then live frames
    S->>H: SRTP video + audio, SR every 500 ms
    H->>S: stopStream
    S->>M: release()
    Note over M,K: idle 30 s → video stop + close
```

## 9. Other ways to talk to the camera

These aren't used for streaming, but they work and are useful for settings:

- **Cloud RPC:** `/home/rpc/<did>` with a miIO method (`get_prop`, …), and
  `/miotspec/prop/get` / `/miotspec/prop/set` addressed by `siid`/`piid` from
  the model's spec on [miot-spec.org](https://miot-spec.org). The cloud passes
  the request on to the camera.
- **Local miIO, no cloud:** UDP port 54321. A 32-byte "hello" returns the
  device ID and a timestamp. Requests are JSON, AES-128-CBC encrypted with
  `key = MD5(token)` and `iv = MD5(key + token)`, where `token` is the local
  token from the device list. Tested on `isa.camera.isc5c1`: `get_prop`
  answers the same as the cloud.

Which settings exist, and their names, depend on the model. Newer models list
them in their MIoT spec; older ones only accept model-specific miIO names.
