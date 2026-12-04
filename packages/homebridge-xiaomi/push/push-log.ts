// A small log of push activity (registration, received messages, events,
// errors) kept in the Homebridge storage folder, so the settings page can show
// it. The plugin writes it; the settings page backend only reads it.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type PushLogKind = 'registration' | 'message' | 'event' | 'error'

export interface PushLogEntry {
  /** Milliseconds since the epoch. */
  time: number
  kind: PushLogKind
  text: string
}

const MAX_ENTRIES = 200

export const pushLogPath = (storagePath: string) => join(storagePath, 'xiaomi-camera-push-log.json')

/** The saved entries, oldest first; empty when there is no log yet. */
export function readPushLog(storagePath: string): PushLogEntry[] {
  try {
    const entries = JSON.parse(readFileSync(pushLogPath(storagePath), 'utf8'))
    return Array.isArray(entries) ? entries : []
  } catch {
    return []
  }
}

export class PushLog {
  private entries: PushLogEntry[]
  private path: string
  private now: () => number

  constructor(storagePath: string, now: () => number = Date.now) {
    this.path = pushLogPath(storagePath)
    this.entries = readPushLog(storagePath)
    this.now = now
  }

  add(kind: PushLogKind, text: string): void {
    this.entries.push({ time: this.now(), kind, text })
    if (this.entries.length > MAX_ENTRIES) this.entries = this.entries.slice(-MAX_ENTRIES)
    try {
      writeFileSync(this.path, JSON.stringify(this.entries))
    } catch {
      // The log is a convenience; never let it break push handling.
    }
  }
}

/** Shows only the start of an id or token, so the log never holds a usable secret. */
export const shorten = (value: string | undefined, keep = 8) =>
  !value ? 'none' : value.length <= keep ? value : `${value.slice(0, keep)}…`
