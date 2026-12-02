/** Bounded async FIFO with timeouts, replacing Go channels. */
export class AsyncQueue<T> {
  private items: T[] = []
  private waiters: {
    resolve: (v: T) => void
    reject: (e: Error) => void
    timer?: NodeJS.Timeout
  }[] = []
  private error?: Error
  readonly capacity: number

  /** capacity <= 0 means unbounded. When full, push() drops and returns false. */
  constructor(capacity = 0) {
    this.capacity = capacity
  }

  get length() {
    return this.items.length
  }

  get closed() {
    return this.error !== undefined
  }

  push(item: T): boolean {
    if (this.error) return false
    const waiter = this.waiters.shift()
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.resolve(item)
      return true
    }
    if (this.capacity > 0 && this.items.length >= this.capacity) return false
    this.items.push(item)
    return true
  }

  pop(timeoutMs?: number): Promise<T> {
    if (this.items.length) return Promise.resolve(this.items.shift()!)
    if (this.error) return Promise.reject(this.error)
    return new Promise<T>((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = { resolve, reject }
      if (timeoutMs !== undefined && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const i = this.waiters.indexOf(waiter)
          if (i >= 0) this.waiters.splice(i, 1)
          reject(new TimeoutError())
        }, timeoutMs)
      }
      this.waiters.push(waiter)
    })
  }

  /** Items already queued stay readable; then pop() rejects with err. */
  close(err: Error = new ClosedError()) {
    if (this.error) return
    this.error = err
    for (const w of this.waiters.splice(0)) {
      if (w.timer) clearTimeout(w.timer)
      w.reject(err)
    }
  }
}

export class TimeoutError extends Error {
  constructor(message = 'timeout') {
    super(message)
    this.name = 'TimeoutError'
  }
}

export class ClosedError extends Error {
  constructor(message = 'closed') {
    super(message)
    this.name = 'ClosedError'
  }
}

export function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms))
}
