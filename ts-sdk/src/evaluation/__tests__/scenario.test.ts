import { describe, expect, it } from 'vitest'

import { PredefinedScenarioExecutor } from '../scenario.js'

import type { AgentInvoker, Clock, Random } from '../dependencies.js'
import type { Scenario } from '../types.js'

class TickingClock implements Clock {
  private _seconds = 0
  now(): Date {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, this._seconds++))
  }
  monotonic(): number {
    return 0
  }
  async sleep(): Promise<void> {}
}

const random: Random = { choice: (list) => list[0]!, uuid: () => 'u-1' }

function recordingInvoker(fail?: unknown) {
  const calls: Parameters<AgentInvoker>[0][] = []
  const invoker: AgentInvoker = async (input) => {
    calls.push(input)
    if (input.payload === 'FAIL') throw fail
    return { agentOutput: 'ok' }
  }
  return { calls, invoker }
}

const predefined = (...inputs: (string | Record<string, string>)[]): Scenario => ({
  type: 'predefined',
  scenarioId: 'sc',
  turns: inputs.map((input) => ({ input })),
})

describe('PredefinedScenarioExecutor', () => {
  it('sends every turn unchanged in one new session (V-46, V-47)', async () => {
    const { calls, invoker } = recordingInvoker()
    const executor = new PredefinedScenarioExecutor(invoker, { clock: new TickingClock(), random })

    const run = await executor.runScenario(predefined('hi', { city: 'Paris' }))

    expect(calls).toStrictEqual([
      { payload: 'hi', sessionId: 'sc-u-1' },
      { payload: { city: 'Paris' }, sessionId: 'sc-u-1' },
    ])
    expect(run).toStrictEqual({
      scenarioId: 'sc',
      sessionId: 'sc-u-1',
      status: 'COMPLETED',
      startTime: new Date('2026-01-01T00:00:00Z'),
      endTime: new Date('2026-01-01T00:00:01Z'),
    })
  })

  it.each([
    [new Error('boom'), 'boom'],
    ['plain string', 'plain string'],
  ])('stops at the first failing turn, FAILED with its text (%s)', async (fail, error) => {
    const { calls, invoker } = recordingInvoker(fail)
    const executor = new PredefinedScenarioExecutor(invoker, { clock: new TickingClock(), random })

    const run = await executor.runScenario(predefined('ok', 'FAIL', 'never'))

    expect(calls.map((call) => call.payload)).toStrictEqual(['ok', 'FAIL'])
    expect(run).toMatchObject({ status: 'FAILED', error, endTime: new Date('2026-01-01T00:00:01Z') })
  })

  it('rejects a simulated scenario with Unsupported, without invoking the agent (V-68)', async () => {
    const { calls, invoker } = recordingInvoker()
    const scenario: Scenario = {
      type: 'simulated',
      scenarioId: 'sim',
      scenarioDescription: '',
      actorProfile: { traits: {}, context: 'c', goal: 'g' },
      maxTurns: 1,
    }

    await expect(new PredefinedScenarioExecutor(invoker).runScenario(scenario)).rejects.toMatchObject({
      kind: 'Unsupported',
    })
    expect(calls).toStrictEqual([])
  })

  it('makes a fresh UUID session id by default', async () => {
    const { invoker } = recordingInvoker()

    const run = await new PredefinedScenarioExecutor(invoker).runScenario(predefined('hi'))

    expect(run.sessionId).toMatch(/^sc-[0-9a-f-]{36}$/)
  })
})
