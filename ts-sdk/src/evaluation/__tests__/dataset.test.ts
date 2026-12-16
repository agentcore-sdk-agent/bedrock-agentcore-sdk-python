import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { DatasetClient } from '../clients.js'
import { DatasetManagementServiceProvider, FileDatasetProvider, parseDataset } from '../dataset.js'
import { FakeCaller, serviceError } from './fakes.js'

import type { HttpGetter } from '../dependencies.js'

import type { EvaluationError } from '../errors.js'

const ACTOR = { traits: { tone: 'terse' }, context: 'frequent flyer', goal: 'rebook' }

const json = (...scenarios: unknown[]): string => JSON.stringify({ scenarios })

function kindOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (err) {
    return (err as EvaluationError).kind
  }
  return undefined
}

describe('parseDataset', () => {
  it('infers scenario kinds, maps fields to camelCase and ignores unknown fields (V-41)', () => {
    const dataset = parseDataset(
      json(
        {
          scenario_id: 'weather',
          turns: [{ input: 'hi', expected_response: 'hello', note: 1 }, { input: { city: 'Paris' } }],
          input: 'ignored',
          expected_trajectory: ['get_weather'],
          assertions: ['polite'],
          metadata: { owner: 'qa' },
          max_turns: 'not checked for predefined',
          future_field: 1,
        },
        { scenario_id: 'one-shot', input: 'what time is it?', turns: null },
        {
          scenario_id: 'flyer',
          actor_profile: ACTOR,
          scenario_description: 'rebooking',
          input: { msg: 'change' },
          max_turns: 4,
          assertions: ['resolves'],
          metadata: {},
          expected_trajectory: 'not checked for simulated',
        },
        { scenario_id: 'defaults', actor_profile: { context: 'c', goal: 'g' } }
      ),
      false
    )

    expect(dataset).toStrictEqual({
      scenarios: [
        {
          type: 'predefined',
          scenarioId: 'weather',
          turns: [{ input: 'hi', expectedResponse: 'hello' }, { input: { city: 'Paris' } }],
          expectedTrajectory: ['get_weather'],
          assertions: ['polite'],
          metadata: { owner: 'qa' },
        },
        { type: 'predefined', scenarioId: 'one-shot', turns: [{ input: 'what time is it?' }] },
        {
          type: 'simulated',
          scenarioId: 'flyer',
          scenarioDescription: 'rebooking',
          actorProfile: ACTOR,
          input: { msg: 'change' },
          maxTurns: 4,
          assertions: ['resolves'],
          metadata: {},
        },
        {
          type: 'simulated',
          scenarioId: 'defaults',
          scenarioDescription: '',
          actorProfile: { traits: {}, context: 'c', goal: 'g' },
          maxTurns: 10,
        },
      ],
    })
  })

  it('reads JSON Lines, skipping blank lines (V-40)', () => {
    const text = '{"scenario_id": "a", "input": "x"}\r\n\n   \n{"scenario_id": "b", "input": "y"}\n'

    expect(parseDataset(text, true).scenarios.map((s) => s.scenarioId)).toStrictEqual(['a', 'b'])
  })

  it('names the physical line in JSON Lines errors', () => {
    expect(() => parseDataset('\n\n{"scenario_id": "a", "input": "x"}\n7\n', true)).toThrow(
      'Line 4 is not a JSON object'
    )
    expect(() => parseDataset('\n{', true)).toThrow(/^Line 2 is not valid JSON/)
  })

  it('reads integers beyond 2^53 in metadata exactly', () => {
    const dataset = parseDataset(
      '{"scenarios": [{"scenario_id": "a", "input": "x", "metadata": {"t": 1765000000123456789}}]}',
      false
    )

    expect(dataset.scenarios[0]!.metadata).toStrictEqual({ t: 1765000000123456789n })
  })

  it.each([
    ['text that is not JSON', '{"scenarios": [', false],
    ['a JSON Lines line that is not JSON', '{"scenario_id": "a", "input": "x"}\n{', true],
    ['a JSON Lines line that is not an object', '[]', true],
    ['empty JSON Lines', '\n\n', true],
    ['a root that is not an object', '[]', false],
    ['no scenarios key', '{}', false],
    ['scenarios that is not a list', '{"scenarios": {}}', false],
    ['no scenarios', json(), false],
    ['a scenario that is not an object', json('x'), false],
    ['no scenario_id', json({ input: 'x' }), false],
    ['an empty scenario_id', json({ scenario_id: '', input: 'x' }), false],
    ['duplicate scenario ids', json({ scenario_id: 'a', input: 'x' }, { scenario_id: 'a', input: 'y' }), false],
    ['both turns and actor_profile', json({ scenario_id: 'a', turns: [{ input: 'x' }], actor_profile: ACTOR }), false],
    ['none of turns, actor_profile and input', json({ scenario_id: 'a', turns: null }), false],
    ['empty turns', json({ scenario_id: 'a', turns: [] }), false],
    ['turns that is not a list', json({ scenario_id: 'a', turns: { input: 'x' } }), false],
    ['a turn that is not an object', json({ scenario_id: 'a', turns: ['x'] }), false],
    ['a turn without input', json({ scenario_id: 'a', turns: [{ expected_response: 'y' }] }), false],
    ['an input that is a list', json({ scenario_id: 'a', input: ['x'] }), false],
    ['a turn input that is a number', json({ scenario_id: 'a', turns: [{ input: 1 }] }), false],
    ['an empty expected_response', json({ scenario_id: 'a', turns: [{ input: 'x', expected_response: '' }] }), false],
    ['assertions with an empty string', json({ scenario_id: 'a', input: 'x', assertions: [''] }), false],
    ['expected_trajectory that is not a list', json({ scenario_id: 'a', input: 'x', expected_trajectory: 't' }), false],
    ['metadata that is not an object', json({ scenario_id: 'a', input: 'x', metadata: [] }), false],
    [
      'a scenario_description that is not a string',
      json({ scenario_id: 'a', actor_profile: ACTOR, scenario_description: 1 }),
      false,
    ],
    ['max_turns below 1', json({ scenario_id: 'a', actor_profile: ACTOR, max_turns: 0 }), false],
    ['max_turns that is a float', json({ scenario_id: 'a', actor_profile: ACTOR, max_turns: 2.5 }), false],
    ['max_turns that is a boolean', json({ scenario_id: 'a', actor_profile: ACTOR, max_turns: true }), false],
    ['an actor_profile that is not an object', json({ scenario_id: 'a', actor_profile: 'x' }), false],
    [
      'actor_profile traits that is not an object',
      json({ scenario_id: 'a', actor_profile: { ...ACTOR, traits: [] } }),
      false,
    ],
    ['actor_profile without goal', json({ scenario_id: 'a', actor_profile: { context: 'c' } }), false],
    ['a simulated input that is a number', json({ scenario_id: 'a', actor_profile: ACTOR, input: 1 }), false],
  ])('rejects %s with InvalidDataset (V-42)', (_, text, jsonLines) => {
    expect(kindOf(() => parseDataset(text, jsonLines))).toBe('InvalidDataset')
  })
})

describe('FileDatasetProvider', () => {
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'eval-dataset-'))
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reads .jsonl files as JSON Lines and other files as one JSON object', async () => {
    const jsonl = join(dir, 'd.jsonl')
    const other = join(dir, 'd.json')
    await writeFile(jsonl, '{"scenario_id": "café", "input": "x"}\n', 'utf8')
    await writeFile(other, json({ scenario_id: 'b', input: 'y' }), 'utf8')

    expect((await new FileDatasetProvider(jsonl).getDataset()).scenarios[0]!.scenarioId).toBe('café')
    expect((await new FileDatasetProvider(other).getDataset()).scenarios[0]!.scenarioId).toBe('b')
  })
})

describe('DatasetManagementServiceProvider (V-43)', () => {
  const URL = 'https://bucket.s3.amazonaws.com/ds.jsonl'

  function provider(reply: Record<string, unknown> | Error, body: Uint8Array | Error, versionId?: string) {
    const caller = new FakeCaller({ GetDataset: [reply] })
    const downloads: string[] = []
    const httpGetter: HttpGetter = {
      get: async (url) => {
        downloads.push(url)
        if (body instanceof Error) throw body
        return body
      },
    }
    const client = new DatasetClient({ awsCaller: caller })
    const options = { datasetId: 'ds', client, httpGetter, ...(versionId ? { versionId } : {}) }
    return { provider: new DatasetManagementServiceProvider(options), caller, downloads }
  }
  const text = (value: string): Uint8Array => new globalThis.TextEncoder().encode(value)

  it('reads the draft as JSON Lines from the download URL', async () => {
    const {
      provider: p,
      caller,
      downloads,
    } = provider({ downloadUrl: URL }, text('{"scenario_id": "a", "input": "hi"}\n'))

    await expect(p.getDataset()).resolves.toStrictEqual({
      scenarios: [{ type: 'predefined', scenarioId: 'a', turns: [{ input: 'hi' }] }],
    })
    expect(caller.calls.map((call) => call.params)).toStrictEqual([{ datasetId: 'ds' }])
    expect(downloads).toStrictEqual([URL])
  })

  it('asks for the given version', async () => {
    const { provider: p, caller } = provider({ downloadUrl: URL }, text('{"scenario_id": "a", "input": "hi"}'), '3')

    await p.getDataset()
    expect(caller.calls[0]!.params).toStrictEqual({ datasetId: 'ds', datasetVersion: '3' })
  })

  it('raises InvalidDataset without a download URL, fetching nothing', async () => {
    const { provider: p, downloads } = provider({ status: 'CREATING' }, text(''))

    await expect(p.getDataset()).rejects.toMatchObject({ kind: 'InvalidDataset' })
    expect(downloads).toStrictEqual([])
  })

  it('raises DownloadFailed for any download error, keeping it as the cause', async () => {
    const cause = new Error('HTTP 403')
    const { provider: p } = provider({ downloadUrl: URL }, cause)

    await expect(p.getDataset()).rejects.toMatchObject({ kind: 'DownloadFailed', cause })
  })

  it('raises InvalidDataset for a body that is not UTF-8 or breaks the dataset rules', async () => {
    await expect(provider({ downloadUrl: URL }, new Uint8Array([0xff])).provider.getDataset()).rejects.toMatchObject({
      kind: 'InvalidDataset',
    })
    await expect(provider({ downloadUrl: URL }, text('{"input": "hi"}')).provider.getDataset()).rejects.toMatchObject({
      kind: 'InvalidDataset',
    })
  })

  it('propagates a GetDataset service error', async () => {
    const { provider: p } = provider(serviceError('ResourceNotFoundException'), text(''))

    await expect(p.getDataset()).rejects.toMatchObject({ kind: 'ServiceError', code: 'ResourceNotFoundException' })
  })

  it('downloads with fetch by default', async () => {
    const fetch = vi.fn(async () => new Response('{"scenario_id": "a", "input": "hi"}'))
    vi.stubGlobal('fetch', fetch)
    try {
      const client = new DatasetClient({ awsCaller: new FakeCaller({ GetDataset: [{ downloadUrl: URL }] }) })
      const dataset = await new DatasetManagementServiceProvider({ datasetId: 'ds', client }).getDataset()

      expect(dataset.scenarios.map((scenario) => scenario.scenarioId)).toStrictEqual(['a'])
      expect(fetch).toHaveBeenCalledWith(URL, expect.anything())
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
