import { EvaluationError } from '../errors.js'

import type { AwsCaller, AwsService, Clock } from '../dependencies.js'

type Reply = Record<string, unknown> | Error

/** An AwsCaller answering each operation from a list of replies (the last one repeats) and recording every call. */
export class FakeCaller implements AwsCaller {
  readonly calls: { service: AwsService; operation: string; params: Record<string, unknown> }[] = []
  private readonly _seen: Record<string, number> = {}

  constructor(private readonly _replies: Record<string, Reply[]>) {}

  async call(
    service: AwsService,
    operation: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    this.calls.push({ service, operation, params })
    const replies = this._replies[operation]
    if (!replies) throw new Error(`unexpected call ${operation}`)
    const index = this._seen[operation] ?? 0
    this._seen[operation] = index + 1
    const reply = replies[Math.min(index, replies.length - 1)]!
    if (reply instanceof Error) throw reply
    return globalThis.structuredClone(reply)
  }

  operations(): string[] {
    return this.calls.map((call) => call.operation)
  }
}

/** A ServiceError as an AwsCaller raises it. */
export function serviceError(code: string): EvaluationError {
  return new EvaluationError('ServiceError', `fake ${code}`, { code })
}

/** A clock whose monotonic time advances only by sleeping. */
export class FakeClock implements Clock {
  readonly sleeps: number[] = []
  private _elapsed = 0

  now(): Date {
    return new Date('2026-01-01T00:10:00Z')
  }

  monotonic(): number {
    return 1000 + this._elapsed
  }

  async sleep(seconds: number): Promise<void> {
    this.sleeps.push(seconds)
    this._elapsed += seconds
  }
}
