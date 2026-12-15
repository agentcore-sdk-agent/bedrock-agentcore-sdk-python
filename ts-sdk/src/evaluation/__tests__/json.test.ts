import { describe, expect, it } from 'vitest'

import { parseJson } from '../json.js'

describe('parseJson', () => {
  it('reads unsafe integers as bigint and every other number as number', () => {
    expect(
      parseJson(
        '{"startTimeUnixNano":1767225600123456789,"safe":9007199254740991,"float":0.1,"long":3.14159265358979323846}'
      )
    ).toEqual({
      startTimeUnixNano: 1767225600123456789n,
      safe: 9007199254740991,
      float: 0.1,
      long: 3.141592653589793,
    })
  })

  it('reads a negative unsafe integer as bigint', () => {
    expect(parseJson('[-9007199254740993]')).toEqual([-9007199254740993n])
  })

  it('reads other JSON values as JSON.parse does', () => {
    const text = '{"a":[true,null,"x",{"b":-1.5e3}]}'

    expect(parseJson(text)).toEqual(JSON.parse(text))
  })
})
