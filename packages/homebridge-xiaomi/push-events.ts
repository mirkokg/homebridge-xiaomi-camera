// Camera events over Xiaomi push (FCM), as an alternative to polling the
// cloud event log. One push connection per account; events are routed to the
// cameras by device id.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { XiaomiPush } from 'xiaomi-client-api'
import type { CameraPushEvent, Logger, PushState, XiaomiCloud, XiaomiDevice } from 'xiaomi-client-api'
import { type PushLog, shorten } from './push-log.ts'

export interface PushEventsOptions {
  userId: string
  region: string
  cloud: XiaomiCloud
  /** The cameras to subscribe. */
  devices: XiaomiDevice[]
  storagePath: string
  log: Logger
  pushLog: PushLog
  onEvent: (event: CameraPushEvent) => void
}

/** FCM credentials, the MiPush device identity and the regId; secrets, so the file is private. */
const statePath = (storagePath: string, userId: string) => join(storagePath, `xiaomi-camera-push-${userId}.json`)

function loadState(path: string): PushState {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PushState
  } catch {
    return {}
  }
}

const describeValue = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/** Connects push for one account. Rejects if the connection or registration fails. */
export async function startPushEvents(opts: PushEventsOptions): Promise<XiaomiPush> {
  const { userId, region, cloud, devices, storagePath, log, pushLog } = opts
  const path = statePath(storagePath, userId)
  const names = new Map(devices.map((d) => [d.did, d.name || d.model]))

  const push = new XiaomiPush({
    cloud,
    region,
    cameras: devices.map((d) => ({ did: d.did, region: d.region || region, pid: d.pid })),
    state: loadState(path),
    saveState: (state) => {
      try {
        writeFileSync(path, JSON.stringify(state), { mode: 0o600 })
      } catch (e) {
        log.warn(`Could not save push state: ${(e as Error).message}`)
      }
    },
    log,
  })

  push.on('message', (m) => {
    pushLog.add('message', `Message ${shorten(m.msgId, 16)}: type "${m.type || 'unknown'}", ${m.events.length} event(s)`)
  })
  push.on('event', (event) => {
    const name = names.get(event.did) ?? `did ${event.did}`
    pushLog.add('event', `${name}: ${event.type} = ${describeValue(event.value)}`)
    opts.onEvent(event)
  })
  push.on('error', (e) => pushLog.add('error', e.message))

  try {
    await push.start()
  } catch (e) {
    push.stop()
    pushLog.add('error', `Account ${userId}: push did not start: ${(e as Error).message}`)
    throw e
  }
  pushLog.add(
    'registration',
    `Account ${userId} (${region}): registered. FCM token ${shorten(push.fcmToken)}, ` +
      `MiPush regId ${shorten(push.regId)}, device ${shorten(push.deviceId)}. ` +
      `Subscribed ${devices.length} camera(s): ${[...names.values()].join(', ') || 'none'}`,
  )
  return push
}
