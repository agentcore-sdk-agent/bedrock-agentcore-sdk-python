/**
 * Dataset files, the dataset service, and dataset parsing (spec/evaluation/core.md 3, workflows.md 4).
 */

import { readFile } from 'node:fs/promises'

import { DatasetClient } from './clients.js'
import { DATASETS } from './constants.js'
import { fetchHttpGetter } from './dependencies.js'
import { EvaluationError, errorText } from './errors.js'
import { parseJson } from './json.js'

import type { HttpGetter } from './dependencies.js'
import type { ActorProfile, Dataset, Json, PredefinedScenario, Scenario, SimulatedScenario, Turn } from './types.js'

type JsonObject = { [key: string]: Json }

/**
 * Parses dataset text: one JSON object `{"scenarios": [...]}`, or JSON Lines with one scenario per line.
 *
 * @param text - The dataset text
 * @param jsonLines - Whether the text is JSON Lines
 * @returns The dataset
 * @throws EvaluationError `InvalidDataset` when the text breaks the dataset rules
 */
export function parseDataset(text: string, jsonLines: boolean): Dataset {
  let items: Json[]
  if (jsonLines) {
    items = text.split('\n').flatMap((line, i) => {
      if (line.trim() === '') return []
      const item = parse(line, `Line ${i + 1}`)
      if (!isObject(item)) invalid(`Line ${i + 1} is not a JSON object`)
      return [item]
    })
  } else {
    const root = parse(text, 'The dataset')
    if (!isObject(root) || root.scenarios == null) invalid('The dataset has no scenarios key')
    if (!Array.isArray(root.scenarios)) invalid('scenarios is not a list')
    items = root.scenarios
  }
  if (items.length === 0) invalid('The dataset has no scenarios')

  const ids = new Set<string>()
  const scenarios = items.map((item, i) => {
    const scenario = parseScenario(item, i)
    if (ids.has(scenario.scenarioId)) invalid(`Duplicate scenario_id ${scenario.scenarioId}`)
    ids.add(scenario.scenarioId)
    return scenario
  })
  return { scenarios }
}

/**
 * A source of a dataset.
 */
export interface DatasetProvider {
  /**
   * Reads the dataset.
   */
  getDataset(): Promise<Dataset>
}

/**
 * Reads a dataset file as UTF-8; a path ending in `.jsonl` is read as JSON Lines.
 *
 * @example
 * ```typescript
 * const dataset = await new FileDatasetProvider('scenarios.jsonl').getDataset()
 * ```
 */
export class FileDatasetProvider implements DatasetProvider {
  private readonly _path: string

  /**
   * @param path - Path of the dataset file
   */
  constructor(path: string) {
    this._path = path
  }

  /**
   * Reads and parses the file.
   *
   * @returns The dataset
   * @throws EvaluationError `InvalidDataset` when the file breaks the dataset rules; a file that can't be read
   *   rejects with the file system error
   */
  async getDataset(): Promise<Dataset> {
    const text = await readFile(this._path, 'utf8')
    return parseDataset(text, this._path.endsWith(DATASETS.jsonlExtension))
  }
}

/**
 * Options for {@link DatasetManagementServiceProvider}.
 */
export interface DatasetManagementServiceProviderOptions {
  /**
   * Dataset to read.
   */
  datasetId: string

  /**
   * Version to read. Defaults to the draft.
   */
  versionId?: string

  /**
   * Client for `GetDataset`. Defaults to a `DatasetClient` with the default region and credentials.
   */
  client?: DatasetClient

  /**
   * Downloads the dataset file. Defaults to an unsigned `fetch` that aborts after 60 seconds.
   */
  httpGetter?: HttpGetter
}

/**
 * Reads a dataset stored in the AgentCore dataset service.
 *
 * @example
 * ```typescript
 * const dataset = await new DatasetManagementServiceProvider({ datasetId: 'ds-1', versionId: '3' }).getDataset()
 * ```
 */
export class DatasetManagementServiceProvider implements DatasetProvider {
  private readonly _datasetId: string
  private readonly _versionId: string | undefined
  private readonly _client: DatasetClient
  private readonly _httpGetter: HttpGetter

  /**
   * @param options - Dataset, version and dependencies
   */
  constructor(options: DatasetManagementServiceProviderOptions) {
    this._datasetId = options.datasetId
    this._versionId = options.versionId
    this._client = options.client ?? new DatasetClient()
    this._httpGetter = options.httpGetter ?? fetchHttpGetter
  }

  /**
   * Calls `GetDataset`, downloads its JSON Lines file and parses it.
   *
   * @returns The dataset
   * @throws EvaluationError `InvalidDataset` for a response without `downloadUrl` or a file that breaks the dataset
   *   rules, `DownloadFailed`, or `ServiceError`
   */
  async getDataset(): Promise<Dataset> {
    const { downloadUrl, status } = await this._client.getDataset({
      datasetId: this._datasetId,
      ...(this._versionId !== undefined ? { datasetVersion: this._versionId } : {}),
    })
    if (!downloadUrl) invalid(`GetDataset response for ${this._datasetId} has no downloadUrl (status ${status})`)
    let body: Uint8Array
    try {
      body = await this._httpGetter.get(downloadUrl)
    } catch (err) {
      throw new EvaluationError('DownloadFailed', `Downloading dataset ${this._datasetId} failed: ${errorText(err)}`, {
        cause: err,
      })
    }
    let text: string
    try {
      text = new globalThis.TextDecoder('utf-8', { fatal: true }).decode(body)
    } catch (err) {
      invalid(`Dataset ${this._datasetId} is not valid UTF-8`, err)
    }
    return parseDataset(text, true)
  }
}

function parseScenario(item: Json, index: number): Scenario {
  if (!isObject(item)) invalid(`Scenario ${index} is not an object`)
  const scenarioId = item.scenario_id
  if (!isNonEmptyString(scenarioId)) invalid(`Scenario ${index} has no scenario_id`)
  const where = `Scenario ${scenarioId}`

  const hasTurns = item.turns != null
  const hasActor = item.actor_profile != null
  if (hasTurns && hasActor) invalid(`${where} has both turns and actor_profile`)
  if (hasActor) return parseSimulated(item, scenarioId, where)
  if (hasTurns || item.input != null) return parsePredefined(item, scenarioId, where)
  return invalid(`${where} has none of turns, actor_profile and input`)
}

function parsePredefined(item: JsonObject, scenarioId: string, where: string): PredefinedScenario {
  let turns: Turn[]
  if (item.turns != null) {
    if (!Array.isArray(item.turns) || item.turns.length === 0) invalid(`${where}: turns must be a non-empty list`)
    turns = item.turns.map((turn, i) => {
      if (!isObject(turn) || turn.input == null) invalid(`${where}: turn ${i} is not an object with an input`)
      const expected = turn.expected_response
      if (expected != null && !isNonEmptyString(expected)) {
        invalid(`${where}: turn ${i} expected_response must be a non-empty string`)
      }
      return { input: parseInput(turn.input, where), ...(expected != null ? { expectedResponse: expected } : {}) }
    })
  } else {
    turns = [{ input: parseInput(item.input, where) }]
  }
  const expectedTrajectory = stringList(item.expected_trajectory, 'expected_trajectory', where)
  return {
    type: 'predefined',
    scenarioId,
    turns,
    ...(expectedTrajectory !== undefined ? { expectedTrajectory } : {}),
    ...common(item, where),
  }
}

function parseSimulated(item: JsonObject, scenarioId: string, where: string): SimulatedScenario {
  const description = item.scenario_description ?? ''
  if (typeof description !== 'string') invalid(`${where}: scenario_description must be a string`)
  const maxTurns = item.max_turns ?? DATASETS.defaultMaxTurns
  const isInteger = typeof maxTurns === 'bigint' || (typeof maxTurns === 'number' && Number.isInteger(maxTurns))
  if (!isInteger || maxTurns < 1) invalid(`${where}: max_turns must be an integer of at least 1`)
  return {
    type: 'simulated',
    scenarioId,
    scenarioDescription: description,
    actorProfile: parseActorProfile(item.actor_profile, where),
    ...(item.input != null ? { input: parseInput(item.input, where) } : {}),
    maxTurns: Number(maxTurns),
    ...common(item, where),
  }
}

function parseActorProfile(value: Json | undefined, where: string): ActorProfile {
  if (!isObject(value)) invalid(`${where}: actor_profile must be an object`)
  const traits = value.traits ?? {}
  if (!isObject(traits)) invalid(`${where}: actor_profile.traits must be an object`)
  if (typeof value.context !== 'string' || typeof value.goal !== 'string') {
    invalid(`${where}: actor_profile.context and actor_profile.goal must be strings`)
  }
  return { traits, context: value.context, goal: value.goal }
}

function common(item: JsonObject, where: string): { assertions?: string[]; metadata?: JsonObject } {
  const assertions = stringList(item.assertions, 'assertions', where)
  const metadata = item.metadata
  if (metadata != null && !isObject(metadata)) invalid(`${where}: metadata must be an object`)
  return { ...(assertions !== undefined ? { assertions } : {}), ...(metadata != null ? { metadata } : {}) }
}

function parseInput(value: Json | undefined, where: string): string | JsonObject {
  if (typeof value !== 'string' && !isObject(value)) invalid(`${where}: input must be a string or an object`)
  return value
}

function stringList(value: Json | undefined, field: string, where: string): string[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
    invalid(`${where}: ${field} must be a list of non-empty strings`)
  }
  return value
}

function parse(text: string, what: string): Json {
  try {
    return parseJson(text)
  } catch (err) {
    return invalid(`${what} is not valid JSON: ${(err as Error).message}`, err)
  }
}

function invalid(message: string, cause?: unknown): never {
  throw new EvaluationError('InvalidDataset', message, cause === undefined ? {} : { cause })
}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: Json | undefined): value is string {
  return typeof value === 'string' && value.length > 0
}
