import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultRandom, fetchHttpGetter, systemClock } from '../dependencies.js'

describe('systemClock', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads the wall clock and a monotonic clock in seconds', () => {
    const before = Date.now()
    const now = systemClock.now()
    const start = systemClock.monotonic()

    expect(now.getTime()).toBeGreaterThanOrEqual(before)
    expect(now.getTime()).toBeLessThanOrEqual(Date.now())
    expect(systemClock.monotonic()).toBeGreaterThanOrEqual(start)
    expect(start).toBeCloseTo(globalThis.performance.now() / 1000, 0)
  })

  it('sleeps for the given seconds', async () => {
    vi.useFakeTimers()
    let done = false
    const sleeping = systemClock.sleep(1.5).then(() => (done = true))

    await vi.advanceTimersByTimeAsync(1499)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await sleeping
    expect(done).toBe(true)
  })
})

describe('defaultRandom', () => {
  it('chooses an item of the list', () => {
    const list = ['a', 'b', 'c']
    for (let i = 0; i < 20; i++) expect(list).toContain(defaultRandom.choice(list))
  })

  it('returns distinct v4 UUIDs', () => {
    const uuid = defaultRandom.uuid()

    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(defaultRandom.uuid()).not.toBe(uuid)
  })
})

describe('fetchHttpGetter', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns the body of a 2xx response', async () => {
    const fetch = vi.fn(async () => new Response('{"a":1}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)

    const body = await fetchHttpGetter.get('https://example.com/data.jsonl')

    expect(new globalThis.TextDecoder().decode(body)).toBe('{"a":1}')
    expect(fetch).toHaveBeenCalledWith('https://example.com/data.jsonl', { signal: expect.any(AbortSignal) })
  })

  it('raises on a non-2xx status', async () => {
    vi.stubGlobal('fetch', async () => new Response('denied', { status: 403 }))

    await expect(fetchHttpGetter.get('https://example.com/x')).rejects.toThrow('HTTP GET failed with status 403')
  })

  it('lets transport failures through', async () => {
    const failure = new TypeError('fetch failed')
    vi.stubGlobal('fetch', async () => Promise.reject(failure))

    await expect(fetchHttpGetter.get('https://example.com/x')).rejects.toBe(failure)
  })

  it('aborts after 60 seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const reason = new Error('timed out')
    timeout.mockReturnValue(AbortSignal.abort(reason))
    vi.stubGlobal('fetch', async (_url: string, init: { signal: AbortSignal }) => Promise.reject(init.signal.reason))

    await expect(fetchHttpGetter.get('https://example.com/x')).rejects.toBe(reason)
    expect(timeout).toHaveBeenCalledWith(60_000)
    timeout.mockRestore()
  })
})
