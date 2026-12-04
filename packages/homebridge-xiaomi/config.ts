import { readFileSync, writeFileSync } from 'node:fs'
import type { API } from 'homebridge'

export const regions = ['cn', 'de', 'i2', 'ru', 'sg', 'us', 'in', 'tw'] as const
export type Region = (typeof regions)[number]

export interface AccountConfig {
  userId: string
  passToken: string
  region?: Region | string
}

export interface CameraOverride {
  did: string
  name?: string
  hide?: boolean
  subtype?: string
  channel?: string
  transport?: 'udp' | 'tcp' | string
  disableAudio?: boolean
  disableTalkback?: boolean
  motion?: boolean
}

export type VideoEncoder = 'libx264' | 'h264_videotoolbox' | 'h264_v4l2m2m' | 'copy' | string

export interface XiaomiPlatformConfig {
  platform?: string
  name?: string
  accounts?: AccountConfig[]
  ffmpegPath?: string
  videoEncoder?: VideoEncoder
  /** kbit/s cap applied on top of what HomeKit requests. */
  maxBitrate?: number
  keepConnected?: boolean
  idleTimeoutSeconds?: number
  /** Receive camera events over Xiaomi push instead of only polling the event log. */
  pushEvents?: boolean
  debug?: boolean
  cameras?: CameraOverride[]
}

/** Config for one camera after merging global settings and its override. */
export interface ResolvedCameraConfig {
  did: string
  name?: string
  hide: boolean
  subtype?: string
  channel?: string
  transport?: string
  disableAudio: boolean
  disableTalkback: boolean
  motion: boolean
  ffmpegPath: string
  videoEncoder: VideoEncoder
  maxBitrate?: number
  keepConnected: boolean
  idleTimeoutSeconds: number
  pushEvents: boolean
  debug: boolean
}

export function normalizeConfig(
  config: XiaomiPlatformConfig,
  defaultFfmpegPath: string,
): Required<
  Pick<
    XiaomiPlatformConfig,
    'accounts' | 'cameras' | 'ffmpegPath' | 'videoEncoder' | 'keepConnected' | 'idleTimeoutSeconds' | 'pushEvents' | 'debug'
  >
> &
  XiaomiPlatformConfig {
  return {
    ...config,
    accounts: (config.accounts ?? [])
      .filter((a) => a && a.userId && a.passToken)
      .map((a) => ({ ...a, userId: String(a.userId).trim(), passToken: String(a.passToken).trim(), region: a.region || 'cn' })),
    cameras: (config.cameras ?? []).filter((c) => c && c.did).map((c) => ({ ...c, did: String(c.did) })),
    ffmpegPath: config.ffmpegPath || defaultFfmpegPath,
    // Pass H.264 through untouched by default (as go2rtc does): it plays on
    // iPhones and costs no CPU. H.265 cameras fall back to libx264.
    videoEncoder: config.videoEncoder || 'copy',
    keepConnected: config.keepConnected ?? false,
    idleTimeoutSeconds: config.idleTimeoutSeconds ?? 30,
    pushEvents: config.pushEvents ?? false,
    debug: config.debug ?? false,
  }
}

export function resolveCameraConfig(
  config: ReturnType<typeof normalizeConfig>,
  did: string,
): ResolvedCameraConfig {
  const o = config.cameras.find((c) => c.did === did)
  return {
    did,
    name: o?.name,
    hide: o?.hide ?? false,
    subtype: o?.subtype,
    channel: o?.channel,
    transport: o?.transport,
    disableAudio: o?.disableAudio ?? false,
    disableTalkback: o?.disableTalkback ?? false,
    motion: o?.motion ?? false,
    ffmpegPath: config.ffmpegPath,
    videoEncoder: config.videoEncoder,
    maxBitrate: config.maxBitrate,
    keepConnected: config.keepConnected,
    idleTimeoutSeconds: Math.max(0, config.idleTimeoutSeconds),
    pushEvents: config.pushEvents,
    debug: config.debug,
  }
}

/** Rewrites config.json in place; returns true when something changed. */
export function updateHomebridgeConfig(api: API, update: (config: string) => string) {
  const configPath = api.user.configPath()
  const config = readFileSync(configPath).toString()
  const updated = update(config)
  if (config !== updated) {
    writeFileSync(configPath, updated)
    return true
  }
  return false
}
