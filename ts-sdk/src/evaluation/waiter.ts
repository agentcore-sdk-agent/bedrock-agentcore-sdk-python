/**
 * The waiter loop shared by the service clients (spec/evaluation/workflows.md 3).
 */

import { CONSTANTS, WAITER_MESSAGES } from './constants.js'
import { EvaluationError } from './errors.js'

import type { Clock } from './dependencies.js'
import type { Json, WaitConfig } from './types.js'

/**
 * A `data.json` `waiters` entry.
 */
export interface WaiterSpec {
  name: string
  start: string
  poll: string
  id: string
  success?: readonly string[]
  failure?: readonly string[]
  errorField?: string
  deleted?: string
  then?: { op: string; params: Readonly<Record<string, string>> }
  whenParam?: Readonly<Record<string, { success: readonly string[]; failure: readonly string[] }>>
}

type Call = (operation: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>

/**
 * Runs a waiter: the start call, then polls until a success or failure status, a deletion, or a timeout.
 *
 * @param waiter - The waiter's `data.json` entry
 * @param params - The start operation's parameters
 * @param waitConfig - Longest wait and time between polls, in seconds
 * @param call - Calls a service operation
 * @param clock - Clock for timing and sleeping
 * @returns The poll response or the `then` call's response; nothing once a deleted resource is gone
 * @throws EvaluationError `InvalidConfig`, `InvalidResponse`, `Failed`, `Timeout` or `ServiceError`
 */
export async function runWaiter(
  waiter: WaiterSpec,
  params: Record<string, unknown>,
  waitConfig: WaitConfig,
  call: Call,
  clock: Clock
): Promise<Record<string, unknown> | undefined> {
  const maxWait = waitSetting('maxWait', waitConfig.maxWait)
  const pollInterval = waitSetting('pollInterval', waitConfig.pollInterval)
  const variant = Object.entries(waiter.whenParam ?? {}).find(([name]) => params[name] !== undefined)?.[1]
  const success = variant?.success ?? waiter.success ?? []
  const failure = variant?.failure ?? waiter.failure ?? []
  const deleted = variant ? undefined : waiter.deleted

  const started = await call(waiter.start, params)
  const id = started[waiter.id]
  if (id === undefined) {
    throw new EvaluationError('InvalidResponse', `${waiter.start} response has no ${waiter.id}`)
  }

  const t0 = clock.monotonic()
  for (;;) {
    let response: Record<string, unknown>
    try {
      response = await call(waiter.poll, { [waiter.id]: id })
    } catch (err) {
      if (
        deleted !== undefined &&
        (err as EvaluationError).kind === 'ServiceError' &&
        (err as EvaluationError).code === deleted
      ) {
        return undefined
      }
      throw err
    }
    const status = response.status as string | undefined
    if (status !== undefined && success.includes(status)) {
      return waiter.then ? call(waiter.then.op, thenParams(waiter.then.params, id, started)) : response
    }
    if (status !== undefined && failure.includes(status)) {
      const reason = waiter.errorField !== undefined ? (response[waiter.errorField] as Json | undefined) : undefined
      throw new EvaluationError('Failed', `${waiter.name} reached ${status}`, {
        status,
        ...(reason !== undefined && { reason }),
      })
    }
    if (clock.monotonic() - t0 >= maxWait) {
      const message = deleted !== undefined ? WAITER_MESSAGES.deleteTimeout : WAITER_MESSAGES.timeout
      throw new EvaluationError(
        'Timeout',
        message
          .replace('{statuses}', () => success.join(WAITER_MESSAGES.statusJoin))
          .replace('{maxWait}', () => JSON.stringify(maxWait))
      )
    }
    await clock.sleep(pollInterval)
  }
}

function waitSetting(name: keyof WaitConfig, value: unknown): number {
  const setting = value ?? CONSTANTS.defaultWait[name]
  if (typeof setting !== 'number' || !Number.isFinite(setting) || setting < 1) {
    throw new EvaluationError('InvalidConfig', `${name} must be a finite number of at least 1, got ${String(setting)}`)
  }
  return setting
}

function thenParams(
  template: Readonly<Record<string, string>>,
  id: unknown,
  started: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(template).map(([name, value]) => [
      name,
      value === '$id' ? id : value.startsWith('$start.') ? started[value.slice('$start.'.length)] : value,
    ])
  )
}
