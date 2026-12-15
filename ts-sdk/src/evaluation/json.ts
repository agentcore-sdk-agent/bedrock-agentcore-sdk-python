/**
 * JSON parsing that keeps u64 values exact (spec/evaluation/README.md, Integers).
 */

import { isInteger, isSafeNumber, parse } from 'lossless-json'

import type { Json } from './types.js'

/**
 * Parses JSON text, reading integers beyond `Number.MAX_SAFE_INTEGER` as `bigint` and every other number as a
 * `number`.
 *
 * @param text - JSON text
 * @returns The parsed value
 */
export function parseJson(text: string): Json {
  return parse(text, null, parseNumber) as Json
}

function parseNumber(value: string): number | bigint {
  return isInteger(value) && !isSafeNumber(value) ? BigInt(value) : Number(value)
}
