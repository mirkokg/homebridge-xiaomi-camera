// Port of go2rtc pkg/xiaomi/cloud.go + the cloud parts of internal/xiaomi.
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Logger } from './types.ts'
import { silentLogger } from './types.ts'

export const APP_XIAOMI_HOME = 'xiaomiio'

const ACCOUNT = 'https://account.xiaomi.com'
const TIMEOUT_MS = 15000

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

export const REGIONS = ['cn', 'de', 'i2', 'in', 'ru', 'sg', 'tw', 'us']

interface HttpResponse {
  status: number
  url: string
  headers: Headers
  cookies: Map<string, string>
  body: Buffer
}

function parseSetCookies(headers: Headers) {
  const cookies = new Map<string, string>()
  for (const line of headers.getSetCookie()) {
    const pair = line.split(';', 1)[0]
    const i = pair.indexOf('=')
    if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim())
  }
  return cookies
}

/** Single HTTP request without following redirects. */
async function httpOnce(
  method: string,
  url: string,
  opts: { body?: string; cookies?: string; headers?: Record<string, string> } = {},
): Promise<HttpResponse> {
  const headers: Record<string, string> = { ...opts.headers }
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }
  if (opts.cookies) headers.Cookie = opts.cookies

  const res = await fetch(url, {
    method,
    headers,
    body: opts.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return {
    status: res.status,
    url,
    headers: res.headers,
    cookies: parseSetCookies(res.headers),
    body: Buffer.from(await res.arrayBuffer()),
  }
}

/**
 * Follows redirects like Go's http.Client (cookies are not forwarded),
 * returning every hop so cookies and headers can be collected from all of them.
 */
async function httpFollow(
  method: string,
  url: string,
  opts: { body?: string; cookies?: string } = {},
): Promise<HttpResponse[]> {
  const hops: HttpResponse[] = []
  let res = await httpOnce(method, url, opts)
  hops.push(res)
  for (let i = 0; i < 10 && res.status >= 300 && res.status < 400; i++) {
    const location = res.headers.get('location')
    if (!location) break
    const next = new URL(location, res.url).toString()
    // Go keeps the Cookie header only for the same domain or subdomains.
    const keepCookies =
      opts.cookies &&
      new URL(next).hostname.endsWith(new URL(url).hostname)
        ? opts.cookies
        : undefined
    res = await httpOnce('GET', next, { cookies: keepCookies })
    hops.push(res)
  }
  return hops
}

function readLoginResponse<T>(body: Buffer): { raw: string; value: T } {
  const text = body.toString()
  const prefix = '&&&START&&&'
  if (!text.startsWith(prefix)) throw new Error(`xiaomi: ${text}`)
  const raw = text.slice(prefix.length)
  return { raw, value: JSON.parse(raw) as T }
}

function form(values: Record<string, string>) {
  return new URLSearchParams(values).toString()
}

function randString(n: number) {
  const chars =
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  const bytes = randomBytes(n)
  let s = ''
  for (let i = 0; i < n; i++) s += chars[bytes[i] % chars.length]
  return s
}

/** RC4 that drops the first 1024 keystream bytes (Xiaomi "rc4_hash" scheme). */
export function rc4(key: Buffer, data: Buffer): Buffer {
  const s = new Uint8Array(256)
  for (let i = 0; i < 256; i++) s[i] = i
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff
    const t = s[i]
    s[i] = s[j]
    s[j] = t
  }
  let i = 0
  let j = 0
  const next = () => {
    i = (i + 1) & 0xff
    j = (j + s[i]) & 0xff
    const t = s[i]
    s[i] = s[j]
    s[j] = t
    return s[(s[i] + s[j]) & 0xff]
  }
  for (let k = 0; k < 1024; k++) next()
  const out = Buffer.alloc(data.length)
  for (let k = 0; k < data.length; k++) out[k] = data[k] ^ next()
  return out
}

export function genNonce(now = Date.now()): Buffer {
  const nonce = Buffer.alloc(12)
  randomBytes(8).copy(nonce)
  nonce.writeUInt32BE(Math.floor(now / 60000) >>> 0, 8)
  return nonce
}

export function genSignedNonce(ssecurity: Buffer, nonce: Buffer): Buffer {
  return createHash('sha256').update(ssecurity).update(nonce).digest()
}

export function genSignature64(
  method: string,
  path: string,
  values: { data: string; rc4_hash__?: string },
  signedNonce: Buffer,
) {
  let s = `${method}&${path}&data=${values.data}`
  if (values.rc4_hash__ !== undefined) s += `&rc4_hash__=${values.rc4_hash__}`
  s += '&' + signedNonce.toString('base64')
  return createHash('sha1').update(s).digest('base64')
}

/** Builds the encrypted form body for an API request (exported for tests). */
export function encodeRequest(
  apiURL: string,
  params: string,
  ssecurity: Buffer,
  nonce = genNonce(),
) {
  const signedNonce = genSignedNonce(ssecurity, nonce)
  const values: { data: string; rc4_hash__?: string } = { data: params }
  values.rc4_hash__ = genSignature64('POST', apiURL, values, signedNonce)
  values.data = rc4(signedNonce, Buffer.from(values.data)).toString('base64')
  values.rc4_hash__ = rc4(signedNonce, Buffer.from(values.rc4_hash__)).toString(
    'base64',
  )
  const signature = genSignature64('POST', apiURL, values, signedNonce)
  return {
    signedNonce,
    body: form({
      data: values.data,
      rc4_hash__: values.rc4_hash__,
      signature,
      _nonce: nonce.toString('base64'),
    }),
  }
}

export function decodeResponse(body: string, signedNonce: Buffer) {
  const plain = rc4(signedNonce, Buffer.from(body.trim(), 'base64'))
  const res = JSON.parse(plain.toString()) as {
    code: number
    message?: string
    result?: unknown
  }
  if (res.code !== 0) throw new Error(`xiaomi: ${res.message ?? res.code}`)
  return res.result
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
    if (res.status !== 200) {
      const err = new Error(`xiaomi: HTTP ${res.status}`) as Error & {
        status?: number
      }
      err.status = res.status
      throw err
    }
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
    try {
      return await this.rawRequest(region, apiURL, data)
    } catch (e: any) {
      if (e?.status !== 401 && e?.status !== 403) throw e
      this.log.debug(`xiaomi: service token expired (${e.status}), re-login`)
      await this.relogin()
      return this.rawRequest(region, apiURL, data)
    }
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
    const res = (await this.request(region, '/v2/home/device_list_page', {})) as {
      list?: {
        did: string
        name: string
        model: string
        mac?: string
        localip?: string
        isOnline?: boolean
        parent_id?: string
      }[]
    }
    // Never log the raw list: it contains each device's local control token.
    this.log.debug(`xiaomi: ${res.list?.length ?? 0} devices in region ${region}`)
    return (res.list ?? []).map((d) => ({
      did: d.did,
      name: d.name,
      model: d.model,
      mac: d.mac ?? '',
      localip: d.localip ?? '',
      isOnline: d.isOnline ?? true,
      region,
      parentId: d.parent_id || undefined,
    }))
  }
}
