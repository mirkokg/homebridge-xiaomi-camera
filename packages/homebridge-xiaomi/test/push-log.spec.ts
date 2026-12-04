import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PushLog, pushLogPath, readPushLog, shorten } from '../push/push-log.ts'

describe('PushLog', () => {
  let dir: string
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'xc-push-log-'))))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('saves entries so another process can read them, and continues an existing log', () => {
    let now = 1000
    const log = new PushLog(dir, () => now)
    log.add('registration', 'registered')
    now = 2000
    log.add('event', 'cam: event.motion')
    expect(readPushLog(dir)).toEqual([
      { time: 1000, kind: 'registration', text: 'registered' },
      { time: 2000, kind: 'event', text: 'cam: event.motion' },
    ])
    new PushLog(dir, () => 3000).add('error', 'offline')
    expect(readPushLog(dir).map((e) => e.kind)).toEqual(['registration', 'event', 'error'])
  })

  it('keeps only the newest 200 entries', () => {
    const log = new PushLog(dir)
    for (let i = 0; i < 205; i++) log.add('message', `m${i}`)
    const entries = readPushLog(dir)
    expect(entries).toHaveLength(200)
    expect(entries[0].text).toBe('m5')
    expect(entries.at(-1)!.text).toBe('m204')
  })

  it('reads a missing or damaged log as empty', () => {
    expect(readPushLog(dir)).toEqual([])
    writeFileSync(pushLogPath(dir), 'not json')
    expect(readPushLog(dir)).toEqual([])
  })

  it('shorten never shows a whole token', () => {
    expect(shorten('abcdefghijklmnop')).toBe('abcdefgh…')
    expect(shorten('short')).toBe('short')
    expect(shorten(undefined)).toBe('none')
  })
})
