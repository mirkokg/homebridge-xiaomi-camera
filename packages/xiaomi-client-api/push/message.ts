// Incoming push messages, read the way the Mi Home app reads them.

/** One attribute of a device push: an event the camera fired or a property it changed. */
export interface CameraPushEvent {
  did: string
  model: string
  /** The attribute key, for example `event.motion` or `prop.power`. */
  type: string
  /** Milliseconds since the epoch. */
  time: number
  /** The attribute value as the cloud sent it (usually a JSON array in a string). */
  value: unknown
  /** The cloud's id of the push message, the same for all its attributes. */
  msgId: string
}

/** A push message as the cloud sent it, with the device events it carries (if any). */
export interface PushMessage {
  msgId: string
  /** The cloud's message type, for example `device`, `device_batch` or `share`. */
  type: string
  events: CameraPushEvent[]
}

/** The JSON in the `payload` field of an FCM data message. */
interface PushEnvelope {
  msgid?: string | number
  type?: string
  body?: PushBody
  /** Some messages carry the body here instead. */
  data?: PushBody
}

interface PushBody {
  did?: string | number
  model?: string
  /** The app ignores device bodies that have one. */
  subtype?: unknown
  attrs?: PushAttr[]
}

interface PushAttr {
  key?: unknown
  value?: unknown
  /** Seconds or milliseconds since the epoch. */
  time?: unknown
}

/** Only these message types carry device attributes. */
const DEVICE_TYPES = ['device', 'device_batch']

const toMillis = (time: unknown) => {
  const t = Number(time) || 0
  if (t <= 0) return Date.now()
  return t < 1e10 ? t * 1000 : t
}

/**
 * Reads an FCM data message. Returns undefined when it has no readable
 * payload; a message that is not about a device has no events.
 */
export function parsePushMessage(data: Record<string, unknown>): PushMessage | undefined {
  if (typeof data?.payload !== 'string') return undefined
  let envelope: PushEnvelope | null
  try {
    envelope = JSON.parse(data.payload)
  } catch {
    return undefined
  }
  if (!envelope || typeof envelope !== 'object') return undefined

  const msgId = String(envelope.msgid ?? '')
  const type = String(envelope.type ?? '')
  const body = envelope.body ?? envelope.data
  if (!DEVICE_TYPES.includes(type) || !body?.did || body.subtype || !Array.isArray(body.attrs)) {
    return { msgId, type, events: [] }
  }
  const events = body.attrs
    .filter((attr) => typeof attr?.key === 'string')
    .map((attr): CameraPushEvent => ({
      did: String(body.did),
      model: String(body.model ?? ''),
      type: attr.key as string,
      time: toMillis(attr.time),
      value: attr.value,
      msgId,
    }))
  return { msgId, type, events }
}
