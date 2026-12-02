import { describe, expect, it } from 'vitest'
import { normalizeConfig, resolveCameraConfig } from '../config.ts'

describe('config', () => {
  it('applies defaults and drops incomplete entries', () => {
    const c = normalizeConfig(
      {
        accounts: [{ userId: ' 123 ', passToken: 'V1:abc ' }, { userId: '', passToken: 'x' }],
        cameras: [{ did: '' }, { did: '42', subtype: '3' }],
      },
      '/usr/bin/ffmpeg',
    )
    expect(c.accounts).toEqual([{ userId: '123', passToken: 'V1:abc', region: 'cn' }])
    expect(c.cameras).toHaveLength(1)
    expect(c.ffmpegPath).toBe('/usr/bin/ffmpeg')
    expect(c.videoEncoder).toBe('copy')
    expect(c.keepConnected).toBe(false)
    expect(c.idleTimeoutSeconds).toBe(30)
  })

  it('merges per-camera overrides with global settings', () => {
    const c = normalizeConfig(
      {
        ffmpegPath: 'ff',
        videoEncoder: 'h264_videotoolbox',
        keepConnected: true,
        maxBitrate: 800,
        cameras: [{ did: '42', name: 'Door', subtype: '3', disableTalkback: true, motion: true }],
      },
      'default',
    )
    const cam = resolveCameraConfig(c, '42')
    expect(cam).toMatchObject({
      did: '42',
      name: 'Door',
      subtype: '3',
      disableTalkback: true,
      disableAudio: false,
      motion: true,
      ffmpegPath: 'ff',
      videoEncoder: 'h264_videotoolbox',
      keepConnected: true,
      maxBitrate: 800,
    })
    const other = resolveCameraConfig(c, '7')
    expect(other.name).toBeUndefined()
    expect(other.hide).toBe(false)
    expect(other.keepConnected).toBe(true)
  })

  it('accepts a numeric did from JSON config', () => {
    const c = normalizeConfig({ cameras: [{ did: 12345 as unknown as string, hide: true }] }, 'ff')
    expect(resolveCameraConfig(c, '12345').hide).toBe(true)
  })
})
