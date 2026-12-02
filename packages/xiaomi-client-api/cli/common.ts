import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Logger } from '../types.ts'

// Monorepo root (works from cli/ sources and lib/cli/ output).
const here = dirname(fileURLToPath(import.meta.url))
export const tokenFile =
  process.env.XIAOMI_TOKEN_FILE ??
  join(here, here.includes('/lib/') ? '../../../..' : '../../..', '.xiaomi-token.json')

export interface SavedToken {
  userId: string
  passToken: string
  region?: string
}

export function loadToken(): SavedToken {
  if (process.env.XIAOMI_USER_ID && process.env.XIAOMI_PASS_TOKEN) {
    return {
      userId: process.env.XIAOMI_USER_ID,
      passToken: process.env.XIAOMI_PASS_TOKEN,
      region: process.env.XIAOMI_REGION,
    }
  }
  if (!existsSync(tokenFile)) {
    throw new Error(`No token. Run "npm run auth" first (expected ${tokenFile})`)
  }
  return JSON.parse(readFileSync(tokenFile, 'utf8')) as SavedToken
}

export function saveToken(token: SavedToken) {
  writeFileSync(tokenFile, JSON.stringify(token, null, 2) + '\n', { mode: 0o600 })
}

export function consoleLogger(verbose: boolean): Logger {
  /* eslint-disable no-console */
  return {
    debug: (m) => verbose && console.error('[debug]', m),
    info: (m) => console.error('[info]', m),
    warn: (m) => console.error('[warn]', m),
    error: (m) => console.error('[error]', m),
  }
}

export function arg(name: string, def?: string) {
  const i = process.argv.indexOf('--' + name)
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) {
    return process.argv[i + 1]
  }
  return def
}

export const flag = (name: string) => process.argv.includes('--' + name)
