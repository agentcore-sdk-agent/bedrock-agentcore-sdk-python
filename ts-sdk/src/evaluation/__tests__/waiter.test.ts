import { describe, expect, it } from 'vitest'

import { WAITERS } from '../constants.js'
import { runWaiter } from '../waiter.js'
import { FakeCaller, FakeClock, serviceError } from './fakes.js'

import type { WaitConfig } from '../types.js'

const waiter = (name: string) => WAITERS.find((entry) => entry.name === name)!

function wait(
  name: string,
  replies: ConstructorParameters<typeof FakeCaller>[0],
  params = {},
  config: WaitConfig = {}
) {
  const caller = new FakeCaller(replies)
  const clock = new FakeClock()
  const run = runWaiter(waiter(name), params, config, (op, input) => caller.call('controlPlane', op, input), clock)
  return { run, caller, clock }
}

describe('runWaiter', () => {
  it('polls with the id only until a success status and returns the poll response (V-16)', async () => {
    const { run, caller, clock } = wait(
      'createEvaluatorAndWait',
      {
        CreateEvaluator: [{ evaluatorId: 'e1', evaluatorArn: 'arn' }],
        GetEvaluator: [{ status: 'CREATING' }, { status: 'ACTIVE', level: 'TRACE' }],
      },
      { evaluatorName: 'n' },
      { pollInterval: 2 }
    )

    await expect(run).resolves.toStrictEqual({ status: 'ACTIVE', level: 'TRACE' })
    expect(caller.calls.map(({ operation, params }) => [operation, params])).toStrictEqual([
      ['CreateEvaluator', { evaluatorName: 'n' }],
      ['GetEvaluator', { evaluatorId: 'e1' }],
      ['GetEvaluator', { evaluatorId: 'e1' }],
    ])
    expect(clock.sleeps).toStrictEqual([2])
  })

  it('keeps polling a response without status (V-17)', async () => {
    const { run, caller } = wait('createEvaluatorAndWait', {
      CreateEvaluator: [{ evaluatorId: 'e1' }],
      GetEvaluator: [{}, { status: 'ACTIVE' }],
    })

    await expect(run).resolves.toStrictEqual({ status: 'ACTIVE' })
    expect(caller.operations()).toStrictEqual(['CreateEvaluator', 'GetEvaluator', 'GetEvaluator'])
  })

  it('raises Failed with the status and the error field unchanged', async () => {
    const details = [{ code: 'X', message: 'bad' }]
    const { run } = wait('startBatchEvaluationAndWait', {
      StartBatchEvaluation: [{ batchEvaluationId: 'b1' }],
      GetBatchEvaluation: [{ status: 'FAILED', errorDetails: details }],
    })

    await expect(run).rejects.toMatchObject({ kind: 'Failed', status: 'FAILED', reason: details })
  })

  it('raises Failed without a reason when the response lacks the error field', async () => {
    const { run } = wait('createEvaluatorAndWait', {
      CreateEvaluator: [{ evaluatorId: 'e1' }],
      GetEvaluator: [{ status: 'CREATE_FAILED' }],
    })

    const error = await run.catch((err: unknown) => err)
    expect(error).toMatchObject({ kind: 'Failed', status: 'CREATE_FAILED' })
    expect(error).not.toHaveProperty('reason')
  })

  it('raises Timeout naming the success statuses once maxWait has passed', async () => {
    const { run, caller, clock } = wait(
      'startBatchEvaluationAndWait',
      { StartBatchEvaluation: [{ batchEvaluationId: 'b1' }], GetBatchEvaluation: [{ status: 'IN_PROGRESS' }] },
      {},
      { maxWait: 2.5, pollInterval: 1 }
    )

    await expect(run).rejects.toMatchObject({
      kind: 'Timeout',
      message: 'Did not reach COMPLETED or COMPLETED_WITH_ERRORS within 2.5 seconds',
    })
    expect(clock.sleeps).toStrictEqual([1, 1, 1])
    expect(caller.operations().filter((op) => op === 'GetBatchEvaluation')).toHaveLength(4)
  })

  it('makes the then call with the id and a start response member', async () => {
    const { run, caller } = wait('createDatasetVersionAndWait', {
      CreateDatasetVersion: [{ datasetId: 'd1', datasetVersion: '3' }],
      GetDataset: [{ status: 'ACTIVE' }, { status: 'ACTIVE', datasetVersion: '3' }],
    })

    await expect(run).resolves.toStrictEqual({ status: 'ACTIVE', datasetVersion: '3' })
    expect(caller.calls.at(-1)!.params).toStrictEqual({ datasetId: 'd1', datasetVersion: '3' })
  })

  it('raises InvalidResponse without polling when the start response has no id', async () => {
    const { run, caller } = wait('createEvaluatorAndWait', { CreateEvaluator: [{}] })

    await expect(run).rejects.toMatchObject({ kind: 'InvalidResponse' })
    expect(caller.operations()).toStrictEqual(['CreateEvaluator'])
  })

  it.each([0, 0.5, Number.NaN, Number.POSITIVE_INFINITY, '30'])(
    'rejects %s as a wait setting before any call (V-22)',
    async (value) => {
      for (const config of [{ maxWait: value }, { pollInterval: value }]) {
        const { run, caller } = wait('createEvaluatorAndWait', {}, {}, config as WaitConfig)

        await expect(run).rejects.toMatchObject({ kind: 'InvalidConfig' })
        expect(caller.calls).toStrictEqual([])
      }
    }
  )

  describe('delete waiters (V-18)', () => {
    it('return nothing once the poll reports the deleted error code', async () => {
      const { run } = wait('deleteEvaluatorAndWait', {
        DeleteEvaluator: [{ evaluatorId: 'e1', status: 'DELETING' }],
        GetEvaluator: [{ status: 'DELETING' }, serviceError('ResourceNotFoundException')],
      })

      await expect(run).resolves.toBeUndefined()
    })

    it('let other service errors through', async () => {
      const { run } = wait('deleteEvaluatorAndWait', {
        DeleteEvaluator: [{ evaluatorId: 'e1' }],
        GetEvaluator: [serviceError('ThrottlingException')],
      })

      await expect(run).rejects.toMatchObject({ kind: 'ServiceError', code: 'ThrottlingException' })
    })

    it('raise Failed on a failure status and Timeout with the delete message', async () => {
      const failed = wait('deleteDatasetAndWait', {
        DeleteDataset: [{ datasetId: 'd1' }],
        GetDataset: [{ status: 'DELETE_FAILED', failureReason: 'in use' }],
      })
      await expect(failed.run).rejects.toMatchObject({ kind: 'Failed', status: 'DELETE_FAILED', reason: 'in use' })

      const slow = wait(
        'deleteDatasetAndWait',
        { DeleteDataset: [{ datasetId: 'd1' }], GetDataset: [{ status: 'DELETING' }] },
        {},
        { maxWait: 30, pollInterval: 10 }
      )
      await expect(slow.run).rejects.toMatchObject({
        kind: 'Timeout',
        message: 'Resource was not deleted within 30 seconds',
      })
    })
  })

  describe('deleteDatasetAndWait with a datasetVersion (V-44)', () => {
    it('waits for ACTIVE and returns the poll response', async () => {
      const { run, caller } = wait(
        'deleteDatasetAndWait',
        { DeleteDataset: [{ datasetId: 'd1' }], GetDataset: [{ status: 'UPDATING' }, { status: 'ACTIVE' }] },
        { datasetId: 'd1', datasetVersion: '2' }
      )

      await expect(run).resolves.toStrictEqual({ status: 'ACTIVE' })
      expect(caller.calls[1]!.params).toStrictEqual({ datasetId: 'd1' })
    })

    it('lets ResourceNotFoundException through and times out with the ordinary message', async () => {
      const missing = wait(
        'deleteDatasetAndWait',
        { DeleteDataset: [{ datasetId: 'd1' }], GetDataset: [serviceError('ResourceNotFoundException')] },
        { datasetVersion: '2' }
      )
      await expect(missing.run).rejects.toMatchObject({ kind: 'ServiceError', code: 'ResourceNotFoundException' })

      const slow = wait(
        'deleteDatasetAndWait',
        { DeleteDataset: [{ datasetId: 'd1' }], GetDataset: [{ status: 'UPDATING' }] },
        { datasetVersion: '2' },
        { maxWait: 1, pollInterval: 1 }
      )
      await expect(slow.run).rejects.toMatchObject({
        kind: 'Timeout',
        message: 'Did not reach ACTIVE within 1 seconds',
      })
    })
  })
})
