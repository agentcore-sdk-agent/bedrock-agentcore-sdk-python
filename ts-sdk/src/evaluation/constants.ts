/**
 * Values from `spec/evaluation/data.json`, one constant per top-level key (`$comment` keys left out).
 */

/**
 * `data.json` at `constants`.
 */
export const CONSTANTS = {
  maxTargetIdsPerRequest: 10,
  logGroupTemplate: '/aws/bedrock-agentcore/runtimes/{agentId}-DEFAULT',
  levels: ['SESSION', 'TRACE', 'TOOL_CALL'],
  defaultWait: { maxWait: 300, pollInterval: 10 },
  toolSpanMarkers: [
    ['gen_ai.operation.name', 'execute_tool'],
    ['openinference.span.kind', 'TOOL'],
    ['traceloop.span.kind', 'tool'],
  ],
  runnerSdkErrorCode: 'SDKError',
  defaultRegion: 'us-west-2',
  runLookBackSeconds: 604800,
} as const

/**
 * `data.json` at `adot`.
 */
export const ADOT = {
  events: {
    user: 'gen_ai.user.message',
    choice: 'gen_ai.choice',
    assistant: 'gen_ai.assistant.message',
    tool: 'gen_ai.tool.message',
  },
  toolOperation: 'execute_tool',
  logSeverityNumber: 9,
  logFlags: 1,
  observedTimeOffsetNs: 100000,
  spanDocumentFields: [
    'resource',
    'scope',
    'traceId',
    'spanId',
    'parentSpanId',
    'flags',
    'name',
    'kind',
    'startTimeUnixNano',
    'endTimeUnixNano',
    'durationNano',
    'attributes',
    'status',
  ],
  logRecordFields: [
    'resource',
    'scope',
    'timeUnixNano',
    'observedTimeUnixNano',
    'severityNumber',
    'severityText',
    'body',
    'attributes',
    'flags',
    'traceId',
    'spanId',
  ],
} as const

/**
 * `data.json` at `passthrough`.
 */
export const PASSTHROUGH = {
  EvaluationClient: {
    dataPlane: [
      'Evaluate',
      'StartBatchEvaluation',
      'GetBatchEvaluation',
      'ListBatchEvaluations',
      'StopBatchEvaluation',
      'DeleteBatchEvaluation',
      'StartDatasetGeneration',
      'GetDatasetGeneration',
      'ListDatasetGenerations',
      'DeleteDatasetGeneration',
    ],
    controlPlane: [
      'CreateEvaluator',
      'GetEvaluator',
      'ListEvaluators',
      'UpdateEvaluator',
      'DeleteEvaluator',
      'CreateOnlineEvaluationConfig',
      'GetOnlineEvaluationConfig',
      'ListOnlineEvaluationConfigs',
      'UpdateOnlineEvaluationConfig',
      'DeleteOnlineEvaluationConfig',
    ],
  },
  DatasetClient: {
    controlPlane: [
      'CreateDataset',
      'GetDataset',
      'ListDatasets',
      'UpdateDataset',
      'DeleteDataset',
      'CreateDatasetVersion',
      'ListDatasetVersions',
      'AddDatasetExamples',
      'UpdateDatasetExamples',
      'DeleteDatasetExamples',
      'ListDatasetExamples',
    ],
  },
  RecommendationClient: {
    dataPlane: ['StartRecommendation', 'GetRecommendation', 'ListRecommendations', 'DeleteRecommendation'],
  },
} as const

/**
 * `data.json` at `waiters`.
 */
export const WAITERS = [
  {
    name: 'startBatchEvaluationAndWait',
    start: 'StartBatchEvaluation',
    poll: 'GetBatchEvaluation',
    id: 'batchEvaluationId',
    success: ['COMPLETED', 'COMPLETED_WITH_ERRORS'],
    failure: ['FAILED', 'STOPPED', 'DELETING'],
    errorField: 'errorDetails',
    client: 'EvaluationClient',
  },
  {
    name: 'createEvaluatorAndWait',
    start: 'CreateEvaluator',
    poll: 'GetEvaluator',
    id: 'evaluatorId',
    success: ['ACTIVE'],
    failure: ['CREATE_FAILED', 'UPDATE_FAILED'],
    client: 'EvaluationClient',
  },
  {
    name: 'updateEvaluatorAndWait',
    start: 'UpdateEvaluator',
    poll: 'GetEvaluator',
    id: 'evaluatorId',
    success: ['ACTIVE'],
    failure: ['CREATE_FAILED', 'UPDATE_FAILED'],
    client: 'EvaluationClient',
  },
  {
    name: 'createOnlineEvaluationConfigAndWait',
    start: 'CreateOnlineEvaluationConfig',
    poll: 'GetOnlineEvaluationConfig',
    id: 'onlineEvaluationConfigId',
    success: ['ACTIVE'],
    failure: ['CREATE_FAILED', 'UPDATE_FAILED', 'ERROR'],
    errorField: 'failureReason',
    client: 'EvaluationClient',
  },
  {
    name: 'updateOnlineEvaluationConfigAndWait',
    start: 'UpdateOnlineEvaluationConfig',
    poll: 'GetOnlineEvaluationConfig',
    id: 'onlineEvaluationConfigId',
    success: ['ACTIVE'],
    failure: ['CREATE_FAILED', 'UPDATE_FAILED', 'ERROR'],
    errorField: 'failureReason',
    client: 'EvaluationClient',
  },
  {
    name: 'deleteEvaluatorAndWait',
    start: 'DeleteEvaluator',
    poll: 'GetEvaluator',
    id: 'evaluatorId',
    deleted: 'ResourceNotFoundException',
    client: 'EvaluationClient',
  },
  {
    name: 'deleteOnlineEvaluationConfigAndWait',
    start: 'DeleteOnlineEvaluationConfig',
    poll: 'GetOnlineEvaluationConfig',
    id: 'onlineEvaluationConfigId',
    deleted: 'ResourceNotFoundException',
    client: 'EvaluationClient',
  },
  {
    client: 'DatasetClient',
    name: 'createDatasetAndWait',
    start: 'CreateDataset',
    poll: 'GetDataset',
    id: 'datasetId',
    success: ['ACTIVE'],
    failure: ['CREATE_FAILED'],
    errorField: 'failureReason',
  },
  {
    client: 'DatasetClient',
    name: 'createDatasetVersionAndWait',
    start: 'CreateDatasetVersion',
    poll: 'GetDataset',
    id: 'datasetId',
    success: ['ACTIVE'],
    failure: ['UPDATE_FAILED'],
    errorField: 'failureReason',
    then: {
      op: 'GetDataset',
      params: { datasetId: '$id', datasetVersion: '$start.datasetVersion' },
      returns: 'its response',
    },
  },
  {
    client: 'DatasetClient',
    name: 'addExamplesAndWait',
    start: 'AddDatasetExamples',
    poll: 'GetDataset',
    id: 'datasetId',
    success: ['ACTIVE'],
    failure: ['UPDATE_FAILED'],
    errorField: 'failureReason',
  },
  {
    client: 'DatasetClient',
    name: 'updateExamplesAndWait',
    start: 'UpdateDatasetExamples',
    poll: 'GetDataset',
    id: 'datasetId',
    success: ['ACTIVE'],
    failure: ['UPDATE_FAILED'],
    errorField: 'failureReason',
  },
  {
    client: 'DatasetClient',
    name: 'deleteExamplesAndWait',
    start: 'DeleteDatasetExamples',
    poll: 'GetDataset',
    id: 'datasetId',
    success: ['ACTIVE'],
    failure: ['UPDATE_FAILED'],
    errorField: 'failureReason',
  },
  {
    client: 'DatasetClient',
    name: 'deleteDatasetAndWait',
    start: 'DeleteDataset',
    poll: 'GetDataset',
    id: 'datasetId',
    deleted: 'ResourceNotFoundException',
    failure: ['DELETE_FAILED'],
    errorField: 'failureReason',
    whenParam: { datasetVersion: { success: ['ACTIVE'], failure: ['UPDATE_FAILED'], returns: 'poll response' } },
  },
  {
    client: 'RecommendationClient',
    name: 'startRecommendationAndWait',
    start: 'StartRecommendation',
    poll: 'GetRecommendation',
    id: 'recommendationId',
    success: ['COMPLETED'],
    failure: ['FAILED', 'DELETING'],
    errorField: 'recommendationResult',
  },
] as const

/**
 * `data.json` at `codeEvaluator`.
 */
export const CODE_EVALUATOR = {
  outputFields: ['value', 'label', 'explanation', 'errorCode', 'errorMessage'],
  defaultSchemaVersion: '1.0',
  referenceAliases: { expectedResponse: 'expected_response', expectedTrajectory: 'expected_trajectory' },
} as const

/**
 * `data.json` at `errors`.
 */
export const ERRORS = {
  InvalidArgument:
    "bad caller input: missing agentId/logGroupName, malformed parameter name, an operation outside a client's allow-list, no outputDataConfig",
  InvalidLevel: 'evaluator level not in constants.levels',
  InvalidConfig:
    'a configuration value is out of range (WaitConfig, batch run config, on-demand run config, data source)',
  Failed:
    "a waiter reached a failure status; carries status and, when the waiter has an errorField, that field's value as reason",
  Timeout: 'a waiter exceeded maxWait, or the batch runner exceeded pollingTimeoutSeconds',
  'ServiceError:<Code>': 'AWS service error, code preserved',
  InvalidEvent: 'code-evaluator Lambda event missing evaluationLevel or evaluationInput.sessionSpans',
  InvalidOutput:
    'a code evaluator returned something other than an output object, or the simulated actor produced no opening message or an unreadable reply',
  InvalidDataset: 'a dataset file, service dataset or scenario breaks the dataset rules',
  DownloadFailed: "a service dataset's download URL could not be read",
  AllScenariosFailed: 'batch runner: every scenario failed during agent invocation',
  UnknownStatus: 'batch runner: GetBatchEvaluation returned a status that is neither running nor terminal',
  NotFound: 'a CloudWatch log stream to read does not exist (yet)',
  InvalidResponse: 'a service response is missing a field the SDK requires',
  Unsupported: "the SDK doesn't support the requested feature (simulated scenarios outside Python, V-68)",
} as const

/**
 * `data.json` at `waiterMessages`.
 */
export const WAITER_MESSAGES = {
  timeout: 'Did not reach {statuses} within {maxWait} seconds',
  statusJoin: ' or ',
  deleteTimeout: 'Resource was not deleted within {maxWait} seconds',
} as const

/**
 * `data.json` at `collector`.
 */
export const COLLECTOR = {
  spansLogGroup: 'aws/spans',
  query:
    'fields @timestamp, @message\n| filter attributes.session.id = "{sessionId}"\n| filter ispresent(scope.name)\n| filter ispresent(traceId)\n| filter ispresent(spanId)\n| sort @timestamp asc',
  endTimeBufferSeconds: 60,
  defaults: { maxWaitSeconds: 300, pollIntervalSeconds: 30 },
  runDefaults: { maxWaitSeconds: 60, pollIntervalSeconds: 2 },
  queryPolling: { maxAttempts: 30, initialBackoffSeconds: 0.5, maxBackoffSeconds: 5 },
  maxQueryResults: 10000,
} as const

/**
 * `data.json` at `datasets`.
 */
export const DATASETS = {
  jsonlExtension: '.jsonl',
  scenarioFields: {
    predefined: ['scenario_id', 'turns', 'input', 'expected_trajectory', 'assertions', 'metadata'],
    turn: ['input', 'expected_response'],
    simulated: ['scenario_id', 'scenario_description', 'actor_profile', 'input', 'max_turns', 'assertions', 'metadata'],
    actorProfile: ['traits', 'context', 'goal'],
  },
  defaultMaxTurns: 10,
} as const

/**
 * `data.json` at `scenarios`.
 */
export const SCENARIOS = {
  sessionIdTemplate: '{scenarioId}-{uuid4}',
  greetings: [
    'hi! how can I help you today?',
    'hello! what can I assist you with?',
    'hi there! how may I help you?',
    'good day! what can I do for you?',
    'hello! what would you like to know?',
  ],
  actorResponseFields: ['reasoning', 'stop', 'message'],
  builtInPromptFile: 'simulator-prompt.j2',
  promptVariables: ['actor_profile', 'scenario_description', 'output_schema'],
  defaultModelId: 'global.anthropic.claude-sonnet-4-6',
} as const

/**
 * `data.json` at `onDemandRunner`.
 */
export const ON_DEMAND_RUNNER = { defaults: { evaluationDelaySeconds: 180, maxConcurrentScenarios: 5 } } as const

/**
 * `data.json` at `batchRunner`.
 */
export const BATCH_RUNNER = {
  defaults: {
    maxConcurrentScenarios: 5,
    pollingTimeoutSeconds: 1800,
    pollingIntervalSeconds: 30,
    ingestionDelaySeconds: 180,
  },
  runningStatuses: ['PENDING', 'IN_PROGRESS', 'STOPPING'],
  terminalStatuses: ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'STOPPED', 'DELETING'],
  timeoutMessage: 'Polling timeout exceeded ({timeout}s) for batch evaluation {batchEvaluationId}',
  cloudWatchSource: { serviceNames: { min: 1, max: 1 }, logGroupNames: { min: 1, max: 5 } },
} as const

/**
 * `data.json` at `serviceModels`.
 */
export const SERVICE_MODELS = {
  'bedrock-agentcore': '2024-02-28',
  'bedrock-agentcore-control': '2023-06-05',
  note: 'waiter statuses and error fields were checked against these model versions',
  logs: '2014-03-28',
} as const

/**
 * `data.json` at `clients`.
 */
export const CLIENTS = {
  services: { dataPlane: 'bedrock-agentcore', controlPlane: 'bedrock-agentcore-control', logs: 'logs' },
  awsSdkPackages: {
    ts: {
      dataPlane: '@aws-sdk/client-bedrock-agentcore',
      controlPlane: '@aws-sdk/client-bedrock-agentcore-control',
      logs: '@aws-sdk/client-cloudwatch-logs',
    },
  },
  userAgent: {
    format: 'bedrock-agentcore/{sdkVersion}',
    integrationSourceFormat: 'bedrock-agentcore/{sdkVersion} (integration_source={integrationSource})',
    integrationSourceChars: "lowercased; only a-z, 0-9, '-' and '_' kept; nothing appended if the result is empty",
  },
} as const

/**
 * `data.json` at `u64Fields`.
 */
export const U64_FIELDS = [
  'startTimeUnixNano',
  'endTimeUnixNano',
  'durationNano',
  'timeUnixNano',
  'observedTimeUnixNano',
] as const
