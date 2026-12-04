// HTTP helpers for the Xiaomi account and cloud APIs: manual redirects, so the
// cookies and headers of every hop can be read.
const TIMEOUT_MS = 15000

/** A response with a status the caller did not expect. */
export class HttpStatusError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export interface HttpResponse {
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
export async function httpOnce(
  method: string,
  url: string,
  opts: { body?: string; cookies?: string; headers?: Record<string, string> } = {},
  timeoutMs = TIMEOUT_MS,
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
    signal: AbortSignal.timeout(timeoutMs),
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
export async function httpFollow(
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

export function form(values: Record<string, string>) {
  return new URLSearchParams(values).toString()
}
