import type { Logging } from 'homebridge'
import type { Logger } from 'xiaomi-client-api'

/** Adapts the Homebridge logger; debug lines go to info when debug is enabled. */
export function toLogger(log: Logging, debug: boolean, prefix = ''): Logger {
  const p = prefix ? `[${prefix}] ` : ''
  return {
    debug: (m) => (debug ? log.info(p + m) : log.debug(p + m)),
    info: (m) => log.info(p + m),
    warn: (m) => log.warn(p + m),
    error: (m) => log.error(p + m),
  }
}
