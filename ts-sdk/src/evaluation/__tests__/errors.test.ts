import { describe, expect, expectTypeOf, it } from 'vitest'

import { ERRORS } from '../constants.js'
import { EvaluationError } from '../errors.js'
import type { ErrorKind } from '../errors.js'

describe('EvaluationError', () => {
  it('carries its kind, message, fields and cause', () => {
    const cause = new Error('boom')
    const error = new EvaluationError('ServiceError', 'service failed', { code: 'ThrottlingException', cause })

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ name: 'EvaluationError', kind: 'ServiceError', message: 'service failed' })
    expect(error.code).toBe('ThrottlingException')
    expect(error.cause).toBe(cause)
  })

  it('carries status and reason for Failed', () => {
    const error = new EvaluationError('Failed', 'waiter failed', { status: 'FAILED', reason: 'bad input' })

    expect(error).toMatchObject({ kind: 'Failed', status: 'FAILED', reason: 'bad input' })
  })

  it('leaves out fields that are not given', () => {
    const error = new EvaluationError('Timeout', 'too slow')

    for (const field of ['code', 'status', 'reason', 'cause']) expect(error).not.toHaveProperty(field)
  })

  it('has a kind for every data.json error, ServiceError without its code suffix', () => {
    const kinds = Object.keys(ERRORS).map((key) => key.split(':')[0])

    expectTypeOf<ErrorKind>().toEqualTypeOf<
      | 'AllScenariosFailed'
      | 'DownloadFailed'
      | 'Failed'
      | 'InvalidArgument'
      | 'InvalidConfig'
      | 'InvalidDataset'
      | 'InvalidEvent'
      | 'InvalidLevel'
      | 'InvalidOutput'
      | 'InvalidResponse'
      | 'NotFound'
      | 'ServiceError'
      | 'Timeout'
      | 'UnknownStatus'
      | 'Unsupported'
    >()
    expect(kinds).toContain('ServiceError')
    expect(kinds).toHaveLength(15)
  })
})
