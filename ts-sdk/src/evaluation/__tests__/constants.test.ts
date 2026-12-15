import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import * as constants from '../constants.js'

const DATA_JSON = fileURLToPath(new URL('../../../../spec/evaluation/data.json', import.meta.url))

/** `data.json` key → constant name, as `constants.ts` names them. */
const constantName = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()

const withoutComments = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutComments)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== '$comment')
        .map(([key, v]) => [key, withoutComments(v)])
    )
  }
  return value
}

describe.skipIf(!existsSync(DATA_JSON))('constants', () => {
  it('equal spec/evaluation/data.json', () => {
    const data = withoutComments(JSON.parse(readFileSync(DATA_JSON, 'utf8'))) as Record<string, unknown>
    const expected = Object.fromEntries(Object.entries(data).map(([key, value]) => [constantName(key), value]))

    expect({ ...constants }).toEqual(expected)
  })
})
