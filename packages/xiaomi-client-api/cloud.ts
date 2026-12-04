// Port of go2rtc pkg/xiaomi/cloud.go + the cloud parts of internal/xiaomi.
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Logger } from './types.ts'
import { silentLogger } from './types.ts'
import { form, httpFollow, httpOnce, HttpStatusError } from './cloud-http.ts'
import { decodeResponse, encodeRequest, encodeValues, rc4 } from './cloud-signing.ts'

export * from './cloud-signing.ts'

export const APP_XIAOMI_HOME = 'xiaomiio'

const ACCOUNT = 'https://account.xiaomi.com'

/** Thrown when login needs a captcha image or a verification code. */
export class LoginError extends Error {
  /** PNG/JPEG captcha image to show the user. */
  captcha?: Buffer
  verifyPhone?: string
  verifyEmail?: string

  constructor(fields: {
    captcha?: Buffer
    verifyPhone?: string
    verifyEmail?: string
  }) {
    super(
      fields.captcha
        ? 'xiaomi: captcha required'
        : 'xiaomi: verification code required',
    )
    this.name = 'LoginError'
    this.captcha = fields.captcha
    this.verifyPhone = fields.verifyPhone
    this.verifyEmail = fields.verifyEmail
  }
}

export class MissingServiceTokenError extends Error {
  constructor() {
    super('xiaomi: missing serviceToken')
  }
}

export interface XiaomiDevice {
  did: string
  name: string
  model: string
  mac: string
  localip: string
  isOnline: boolean
  region: string
  pid: number
  /** Parent hub DID for sub-devices, if any. */
  parentId?: string
}

export function isCameraModel(model: string) {
  return (
    model.includes('.camera.') ||
    model.includes('.cateye.') ||
    model.includes('.feeder.')
  )
}

export function getBaseURL(region: string) {
  switch (region) {
    case 'de':
    case 'i2':
    case 'in':
    case 'ru':
    case 'sg':
    case 'tw':
    case 'us':
      return `https://${region}.api.io.mi.com/app`
  }
  return 'https://api.io.mi.com/app'
}

const CAMERA_API = 'https://business.smartcamera.api.io.mi.com'

interface RawCameraEvent {
  createTime?: number
  eventType?: string
  fileId?: string
}

export interface CameraEvent {
  time: number
  type: string
  id: string
}

function toCameraEvent(r: RawCameraEvent): CameraEvent {
  return { time: Number(r.createTime) || 0, type: String(r.eventType ?? ''), id: String(r.fileId ?? r.createTime ?? '') }
}

export const REGIONS = ['cn', 'de', 'i2', 'in', 'ru', 'sg', 'tw', 'us']

function readLoginResponse<T>(body: Buffer): { raw: string; value: T } {
  const text = body.toString()
  const prefix = '&&&START&&&'
  if (!text.startsWith(prefix)) throw new Error(`xiaomi: ${text}`)
  const raw = text.slice(prefix.length)
  return { raw, value: JSON.parse(raw) as T }
}

function randString(n: number) {
  const chars =
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  const bytes = randomBytes(n)
  let s = ''
  for (let i = 0; i < n; i++) s += chars[bytes[i] % chars.length]
  return s
}

interface CloudEvents {
  tokenUpdated: [{ userId: string; passToken: string; oldPassToken: string }]
}

interface AuthState {
  username: string
  password: string
  ick?: string
  captcha_code?: string
  flag?: string
  identity_session?: string
}

export class XiaomiCloud extends EventEmitter<CloudEvents> {
  private sid: string
  private cookies = ''
  private ssecurity = Buffer.alloc(0)
  private _userId = ''
  private _passToken = ''
  private auth?: AuthState
  private log: Logger
  private loginPromise?: Promise<void>

  constructor(sid = APP_XIAOMI_HOME, log: Logger = silentLogger) {
    super()
    this.sid = sid
    this.log = log
  }

  get userId() {
    return this._userId
  }

  get passToken() {
    return this._passToken
  }

  static async fromToken(userId: string, passToken: string, log?: Logger) {
    const cloud = new XiaomiCloud(APP_XIAOMI_HOME, log)
    await cloud.loginWithToken(userId, passToken)
    return cloud
  }

  /** Step 1 of interactive login. Throws LoginError for captcha / 2FA. */
  async login(username: string, password: string): Promise<void> {
    const res1 = await httpOnce(
      'GET',
      `${ACCOUNT}/pass/serviceLogin?_json=true&sid=${this.sid}`,
    )
    const v1 = readLoginResponse<{
      qs: string
      _sign: string
      sid: string
      callback: string
    }>(res1.body).value

    const hash = createHash('md5').update(password).digest('hex').toUpperCase()
    const values: Record<string, string> = {
      _json: 'true',
      hash,
      sid: v1.sid,
      callback: v1.callback,
      _sign: v1._sign,
      qs: v1.qs,
      user: username,
    }
    let cookies = 'deviceId=' + randString(16)

    if (this.auth?.captcha_code) {
      values.captCode = this.auth.captcha_code
      cookies += '; ick=' + (this.auth.ick ?? '')
    }

    const res2 = await httpOnce('POST', `${ACCOUNT}/pass/serviceLoginAuth2`, {
      body: form(values),
      cookies,
    })
    const { raw, value: v2 } = readLoginResponse<{
      ssecurity?: string
      passToken?: string
      location?: string
      captchaURL?: string
      notificationUrl?: string
    }>(res2.body)

    this.auth = { username, password }

    if (v2.captchaURL) return this.getCaptcha(v2.captchaURL)
    if (v2.notificationUrl) return this.authStart(v2.notificationUrl)
    if (!v2.location) throw new Error(`xiaomi: ${raw}`)

    this.auth = undefined
    this.ssecurity = Buffer.from(v2.ssecurity ?? '', 'base64')
    this._passToken = v2.passToken ?? ''
    await this.finishAuth(v2.location, true)
  }

  async loginWithCaptcha(captcha: string): Promise<void> {
    if (!this.auth?.ick) throw new Error('xiaomi: wrong login step')
    this.auth.captcha_code = captcha
    if (this.auth.flag) return this.sendTicket()
    return this.login(this.auth.username, this.auth.password)
  }

  async loginWithVerify(ticket: string): Promise<void> {
    if (!this.auth?.flag) throw new Error('xiaomi: wrong login step')
    const url =
      `${ACCOUNT}/identity/auth/verify${this.verifyName()}?_flag=${this.auth.flag}` +
      `&ticket=${encodeURIComponent(ticket)}&trust=false&_json=true`
    const res = await httpOnce('POST', url, {
      cookies: 'identity_session=' + (this.auth.identity_session ?? ''),
    })
    const { raw, value } = readLoginResponse<{ location?: string }>(res.body)
    if (!value.location) throw new Error(`xiaomi: ${raw}`)

    try {
      await this.finishAuth(value.location, true)
    } catch (e) {
      // Verification may return a pass token without a service token.
      if (e instanceof MissingServiceTokenError) {
        return this.loginWithToken(this._userId, this._passToken)
      }
      throw e
    }
  }

  private async getCaptcha(captchaURL: string): Promise<never> {
    const res = await httpOnce('GET', ACCOUNT + captchaURL)
    this.auth!.ick = res.cookies.get('ick') ?? ''
    throw new LoginError({ captcha: res.body })
  }

  private async authStart(notificationURL: string): Promise<void> {
    const url = notificationURL.replace(
      '/fe/service/identity/authStart',
      '/identity/list',
    )
    // Go follows redirects here and reads cookies from the final response.
    const hops = await httpFollow('GET', url)
    const res = hops[hops.length - 1]
    const v1 = readLoginResponse<{ code: number; flag: number }>(res.body).value

    // Only phone and email verification are supported.
    if (v1.flag !== 4 && v1.flag !== 8) {
      throw new Error(`xiaomi: unsupported verify flag: ${v1.flag}`)
    }

    let session = ''
    for (const hop of hops) {
      session = hop.cookies.get('identity_session') ?? session
    }
    this.auth!.flag = String(v1.flag)
    this.auth!.identity_session = session
    return this.sendTicket()
  }

  private verifyName() {
    switch (this.auth?.flag) {
      case '4':
        return 'Phone'
      case '8':
        return 'Email'
    }
    return ''
  }

  private async sendTicket(): Promise<never> {
    const auth = this.auth!
    const name = this.verifyName()
    let cookies = 'identity_session=' + (auth.identity_session ?? '')

    const res1 = await httpOnce(
      'GET',
      `${ACCOUNT}/identity/auth/verify${name}?_flag=${auth.flag}&_json=true`,
      { cookies },
    )
    const v1 = readLoginResponse<{
      code: number
      maskedPhone?: string
      maskedEmail?: string
    }>(res1.body).value

    const captCode = auth.captcha_code ?? ''
    if (captCode) cookies += '; ick=' + (auth.ick ?? '')

    const res2 = await httpOnce(
      'POST',
      `${ACCOUNT}/identity/auth/send${name}Ticket`,
      { body: form({ _json: 'true', icode: captCode, retry: '0' }), cookies },
    )
    const { raw, value: v2 } = readLoginResponse<{
      code: number
      captchaURL?: string
    }>(res2.body)

    if (v2.captchaURL) return this.getCaptcha(v2.captchaURL)
    if (v2.code !== 0) throw new Error(`xiaomi: ${raw}`)

    throw new LoginError({
      verifyPhone: v1.maskedPhone,
      verifyEmail: v1.maskedEmail,
    })
  }

  private async finishAuth(location: string, followSkip: boolean): Promise<void> {
    const hops = await httpFollow('GET', location)
    const last = hops[hops.length - 1]
    if (last.status !== 200) throw new Error(`xiaomi: HTTP ${last.status}`)

    let cUserId = ''
    let serviceToken = ''
    for (const hop of hops) {
      for (const [name, value] of hop.cookies) {
        switch (name) {
          case 'userId':
            this._userId = value
            break
          case 'cUserId':
            cUserId = value
            break
          case 'serviceToken':
            serviceToken = value
            break
          case 'passToken':
            this._passToken = value
            break
        }
      }
      const pragma = hop.headers.get('extension-pragma')
      if (pragma) {
        const v = JSON.parse(pragma) as { ssecurity?: string }
        if (v.ssecurity) this.ssecurity = Buffer.from(v.ssecurity, 'base64')
      }
    }

    // Xiaomi may stop on a confirmation page containing skipUrl.
    const skipURL = new URL(last.url).searchParams.get('skipUrl')
    if (followSkip && skipURL) {
      return this.finishAuth(new URL(skipURL, last.url).toString(), false)
    }

    if (!this._userId || !this._passToken) {
      throw new Error('xiaomi: missing userId or passToken')
    }
    if (!serviceToken) throw new MissingServiceTokenError()
    if (!this.ssecurity.length) throw new Error('xiaomi: missing ssecurity')

    this.cookies = `userId=${this._userId}; cUserId=${cUserId}; serviceToken=${serviceToken}`
    this.auth = undefined
  }

  async loginWithToken(userId: string, passToken: string): Promise<void> {
    const oldPassToken = passToken
    const res = await httpOnce(
      'GET',
      `${ACCOUNT}/pass/serviceLogin?_json=true&sid=${this.sid}`,
      { cookies: `userId=${userId}; passToken=${passToken}` },
    )
    const { raw, value } = readLoginResponse<{
      ssecurity?: string
      passToken?: string
      location?: string
    }>(res.body)
    if (!value.location) throw new Error(`xiaomi: ${raw}`)

    this._userId = userId
    this.ssecurity = Buffer.from(value.ssecurity ?? '', 'base64')
    // Xiaomi may not return a new pass token.
    this._passToken = value.passToken || passToken

    await this.finishAuth(value.location, true)

    if (this._passToken !== oldPassToken) {
      this.emit('tokenUpdated', {
        userId: this._userId,
        passToken: this._passToken,
        oldPassToken,
      })
    }
  }

  /** userId and passToken to save; enough for loginWithToken later. */
  userToken() {
    return { userId: this._userId, passToken: this._passToken }
  }

  private async rawRequest(region: string, apiURL: string, params: string) {
    const { body, signedNonce } = encodeRequest(apiURL, params, this.ssecurity)
    const res = await httpOnce('POST', getBaseURL(region) + apiURL, {
      body,
      cookies: this.cookies,
    })
    if (res.status !== 200) throw new HttpStatusError(`xiaomi: HTTP ${res.status}`, res.status)
    return decodeResponse(res.body.toString(), signedNonce)
  }

  /**
   * Encrypted Mi Home API call. Re-logs in with the pass token once if the
   * service token has expired (HTTP 401/403).
   */
  async request(
    region: string,
    apiURL: string,
    params: object | string,
  ): Promise<any> {
    const data = typeof params === 'string' ? params : JSON.stringify(params)
    return this.withRelogin(() => this.rawRequest(region, apiURL, data))
  }

  /** Runs an API call, and once more after a re-login if the service token has expired. */
  private async withRelogin<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (e) {
      if (!(e instanceof HttpStatusError) || (e.status !== 401 && e.status !== 403)) throw e
      this.log.debug(`xiaomi: service token expired (${e.status}), re-login`)
      await this.relogin()
      return run()
    }
  }

  async getCameraEvents(
    region: string,
    did: string,
    model: string,
    beginMs: number,
    endMs: number,
    limit = 50,
  ): Promise<CameraEvent[]> {
    const params = JSON.stringify({
      did,
      model,
      doorBell: false,
      eventType: 'Default',
      needMerge: true,
      sortType: 'DESC',
      region: region.toUpperCase(),
      language: 'en',
      beginTime: Math.floor(beginMs),
      endTime: Math.floor(endMs),
      limit,
    })
    return this.withRelogin(async () => {
      const path = '/common/app/get/eventlist'
      const { signedNonce, values } = encodeValues('GET', path, params, this.ssecurity)
      const query = form({ ...values, ssecurity: this.ssecurity.toString('base64') })
      const serviceToken = /serviceToken=([^;]*)/.exec(this.cookies)?.[1] ?? ''
      const res = await httpOnce('GET', `${CAMERA_API}${path}?${query}`, {
        cookies: `userId=${this._userId}; serviceToken=${serviceToken}; yetAnotherServiceToken=${serviceToken}`,
        headers: { 'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4' },
      })
      if (res.status !== 200) throw new HttpStatusError(`xiaomi: camera events HTTP ${res.status}`, res.status)
      const text = res.body.toString().trim()
      let json: { code?: number; description?: string; data?: { thirdPartPlayUnits?: RawCameraEvent[] } }
      try {
        json = JSON.parse(text)
      } catch {
        json = JSON.parse(rc4(signedNonce, Buffer.from(text, 'base64')).toString())
      }
      if (json.code !== 0) throw new Error(`xiaomi: camera events: ${json.description ?? json.code}`)
      return (json.data?.thirdPartPlayUnits ?? []).map(toCameraEvent)
    })
  }

  private relogin() {
    this.loginPromise ??= this.loginWithToken(
      this._userId,
      this._passToken,
    ).finally(() => {
      this.loginPromise = undefined
    })
    return this.loginPromise
  }

  async getDevices(region: string): Promise<XiaomiDevice[]> {
    type Raw = {
      did: string
      name: string
      model: string
      mac?: string
      localip?: string
      isOnline?: boolean
      pid?: number
      parent_id?: string
    }
    const all = new Map<string, Raw>()
    let start = ''
    for (let page = 0; page < 100; page++) {
      const res = (await this.request(region, '/v2/home/device_list_page', {
        start_did: start,
        limit: 200,
      })) as { list?: Raw[]; has_more?: boolean; next_start_did?: string }
      for (const d of res.list ?? []) if (d?.did) all.set(d.did, d)
      const next = res.next_start_did ?? ''
      if (!res.has_more || !next || next === start) break
      start = next
    }
    // Never log the raw list: it contains each device's local control token.
    this.log.debug(`xiaomi: ${all.size} devices in region ${region}`)
    return [...all.values()].map((d) => ({
      did: d.did,
      name: d.name,
      model: d.model,
      mac: d.mac ?? '',
      localip: d.localip ?? '',
      isOnline: d.isOnline ?? true,
      region,
      pid: typeof d.pid === 'number' ? d.pid : 0,
      parentId: d.parent_id || undefined,
    }))
  }

  async startQrLogin(): Promise<{ image: Buffer; timeoutSeconds: number; wait: () => Promise<void> }> {
    const res = await httpOnce(
      'GET',
      `${ACCOUNT}/longPolling/loginUrl?_json=true&_qrsize=240&sid=${this.sid}` +
        `&callback=${encodeURIComponent('https://sts.api.io.mi.com/sts')}`,
    )
    const { raw, value } = readLoginResponse<{ qr?: string; lp?: string; timeout?: number }>(res.body)
    const qrUrl = value.qr && new URL(value.qr)
    const lpUrl = value.lp && new URL(value.lp)
    const xiaomiHost = (u: URL) => u.protocol === 'https:' && /(^|\.)xiaomi\.com$/.test(u.hostname)
    if (!qrUrl || !lpUrl || !xiaomiHost(qrUrl) || !xiaomiHost(lpUrl)) throw new Error(`xiaomi: ${raw}`)

    const img = await httpOnce('GET', qrUrl.toString())
    if (img.status !== 200 || !img.body.length) throw new Error(`xiaomi: QR image HTTP ${img.status}`)
    const timeoutSeconds = value.timeout || 300

    const wait = async () => {
      const lp = await httpOnce('GET', lpUrl.toString(), {}, (timeoutSeconds + 10) * 1000)
      const { raw: lpRaw, value: account } = readLoginResponse<{ userId?: number | string; passToken?: string }>(lp.body)
      if (!account.userId || !account.passToken) throw new Error(`xiaomi: QR login not confirmed: ${lpRaw}`)
      await this.loginWithToken(String(account.userId), account.passToken)
    }
    return { image: img.body, timeoutSeconds, wait }
  }
}
