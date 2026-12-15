# Workflows

Behaviour over time, written against the dependency interfaces in [types.md](types.md#3-dependencies). "Call `Op`" means `AwsCaller.call` on the service the operation belongs to; "sleep" and "now" mean `Clock.sleep` and `Clock.monotonic`. A service error that the rule doesn't handle propagates as `ServiceError`.

## 1. `EvaluationClient.run`

`run(evaluatorIds, sessionId, agentId?, logGroupName?, traceId?, referenceInputs?, lookBackTime?) → EvaluationResult[]`

1. Choose the log group (V-24).
2. Collect the session's spans with a `CloudWatchAgentSpanCollector` for that log group, `collector.runDefaults`, and the window from now − `lookBackTime` (default `constants.runLookBackSeconds`) to now (V-38).
3. For each evaluator in order: look up its level (V-12), plan its requests (core 2), and call `Evaluate` for each, in order.
4. Return every request's results (V-28), in request order.

### V-24: Where spans come from

**Status:** accepted
**Rule:** An explicit `logGroupName` is used as given. Otherwise the log group is `constants.logGroupTemplate` with `agentId` filled in. With neither, `InvalidArgument` before any call.
**Tests:** C01, C02, C03

### V-25: No spans, no calls

**Status:** accepted
**Rule:** If no spans are collected, `run` returns an empty list without looking up levels or calling `Evaluate`. In the on-demand runner, a scenario with no spans is `COMPLETED` with empty `evaluatorResults`.
**Tests:** C04, R09

### V-12: Level lookup

**Status:** accepted
**Rule:** An evaluator's level is `GetEvaluator(evaluatorId).level`, looked up once per client or runner and then reused. A failed lookup isn't remembered, so a later call looks it up again. Concurrent scenarios may look up the same evaluator more than once.
**Tests:** C10

### V-11: Level lookup failures

**Status:** accepted
**Rule:** A failed lookup is an error, never a fallback to a default level: `run` raises the `ServiceError`; the on-demand runner marks the scenario `FAILED` with the error text.
**Why:** A silent fallback evaluates `TRACE` or `TOOL_CALL` evaluators at the wrong level after one throttled call.
**Tests:** C15, R04

### V-15: Evaluate failures

**Status:** accepted
**Rule:** `run` stops at the first failed `Evaluate` call and raises its `ServiceError`. The on-demand runner instead records `{errorCode: constants.runnerSdkErrorCode, errorMessage: <language-defined>}` in place of that request's results and carries on with the next request.
**Tests:** C17, R03, R08

An `InvalidLevel` (V-13) stops `run` the same way, after the calls already made for earlier evaluators; in the on-demand runner it marks the scenario `FAILED`.

## 2. Span collection

`CloudWatchAgentSpanCollector(logGroupName, region?, maxWaitSeconds?, pollIntervalSeconds?)` implements `SpanCollector` on CloudWatch Logs Insights. Defaults are `collector.defaults`.

### V-35: The query

**Status:** accepted
**Rule:** `collect(sessionId, startTime, endTime)` runs the query `collector.query`, with the escaped session id (V-39) filled in, against `collector.spansLogGroup` and then the configured log group. Each `StartQuery` has `logGroupName`, `startTime` and `endTime + collector.endTimeBufferSeconds` as whole epoch seconds (rounded down), and `queryString`.
**Why:** Logs Insights treats the end time as exclusive and ingestion lags.
**Tests:** K01

### V-36: Query results

**Status:** accepted
**Rule:** Each result row's `@message` field is parsed as JSON; rows that aren't valid JSON are skipped. Spans from both log groups are combined and stably sorted by `endTimeUnixNano`, ascending, with a missing value counted as 0. A `recordsMatched` above `collector.maxQueryResults` is logged.
**Tests:** K01, K02

### V-37: Waiting for one query

**Status:** accepted
**Rule:** After `StartQuery`, call `GetQueryResults` with its `queryId` up to `collector.queryPolling.maxAttempts` times. `Complete` → the rows. `Failed`, `Cancelled` or `Timeout` → no spans from that log group. Any other status → sleep the current backoff, which starts at `initialBackoffSeconds` and doubles after each sleep up to `maxBackoffSeconds`, then call again. Running out of attempts, or a service error from either call, also means no spans from that log group, and is logged, not raised.
**Tests:** K03, K04, K05, K09

### V-38: Waiting for spans to arrive

**Status:** accepted
**Rule:** Record `start = now`. Repeat: query both log groups (V-35); if there are any spans, return them; if `now + pollIntervalSeconds > start + maxWaitSeconds`, return no spans; otherwise sleep `pollIntervalSeconds`.
**Tests:** C01, K06, K07

### V-39: Escaping the session id

**Status:** accepted
**Rule:** In the session id, `\` becomes `\\` and `"` becomes `\"` before it goes into the query.
**Why:** A quote in a session id would otherwise end the string and change the filter.
**Tests:** K08

## 3. Waiters

Each entry in `data.json` at `waiters` is a method on the client named by `client`, taking the `start` operation's parameters and a `WaitConfig`. The statuses and error fields come from the service models.

### V-16: The waiter loop

**Status:** accepted
**Rule:**
1. Call `start` with the caller's parameters and read `id` from the response.
2. Record `t0 = now`. Call `poll` with `{<id>: value}`, plus the parameters the waiter's `then` or `whenParam` entry names.
3. If the status is in `success`, return the poll response. If it is in `failure`, raise `Failed` with the status and, when `errorField` is set, that field's value.
4. If `now − t0 ≥ maxWait`, raise `Timeout` with `waiterMessages.timeout`: `statuses` is the `success` list in data-file order joined by `waiterMessages.statusJoin`, `maxWait` as given.
5. Sleep `pollInterval` and go to the poll in step 2 (without resetting `t0`).
**Tests:** W01, W02, W03, W04, W05, W06, W10, W14, W15, W20, W21, W22, W23, W24

### V-17: Missing status

**Status:** accepted
**Rule:** A poll response without `status` is neither success nor failure; polling continues.
**Tests:** W07

### V-18: Delete waiters

**Status:** accepted
**Rule:** A waiter with `deleted` returns nothing when `poll` fails with that error code. Other service errors propagate. A status in `failure` raises `Failed`; running out of time raises `Timeout` with `waiterMessages.deleteTimeout`.
**Tests:** W08, W09, W17, W19

### V-44: Dataset version waiters

**Status:** accepted
**Rule:** `deleteDatasetAndWait` with a `datasetVersion` deletes only that version, so it uses its `whenParam` entry instead: wait for the dataset to be `ACTIVE` (failing on `UPDATE_FAILED`) and return the poll response. `createDatasetVersionAndWait` waits for `ACTIVE`, then calls `GetDataset` with the dataset id and the new `datasetVersion` from the start response, and returns that response.
**Tests:** W16, W17, W18

### V-22: Wait settings

**Status:** accepted
**Rule:** `maxWait` and `pollInterval` are numbers of at least 1. Anything else is `InvalidConfig`, before any call.
**Tests:** W11

## 4. Datasets from the dataset service

### V-43: DatasetManagementServiceProvider

**Status:** accepted
**Rule:** `DatasetManagementServiceProvider(datasetId, versionId?).getDataset()` calls `GetDataset` with `datasetId`, plus `datasetVersion` when a version is given (without one, the service returns the draft). It fetches the response's `downloadUrl` with `HttpGetter` and parses the body as JSON Lines (V-40 to V-42). A response without `downloadUrl` is `InvalidDataset`, with nothing fetched; a failed fetch is `DownloadFailed`.
**Tests:** D11, D12, D13, D14

## 5. Scenario execution

`runScenario(scenario, invoker) → ScenarioRun` runs one scenario. Both runners use it. Simulated scenarios run only in Python (section 8, V-68).

### V-46: Session ids

**Status:** accepted
**Rule:** Each run gets one new session id, `scenarios.sessionIdTemplate` filled in with `Random.uuid()`, used for every invocation.
**Tests:** S01

### V-47: Predefined scenarios

**Status:** accepted
**Rule:** Read `startTime` from the wall clock. Invoke the agent once per turn, in order, with the turn's `input` as the payload, unchanged. If an invocation raises, stop: later turns aren't sent, and the run is `FAILED` with the error's message. Read `endTime` after the last invocation, whether it succeeded or not.
**Tests:** S01, S02

### V-68: Simulated scenarios outside Python

**Status:** accepted
**Rule:** Simulation is Python only. TypeScript and Rust parse simulated scenarios (core 3) but don't run them: `runScenario` on one, or either runner given a dataset that contains one, is `Unsupported`, before any agent or service call.
**Why:** The simulated actor depends on an LLM agent framework and a Jinja2 prompt; it is supported only in Python.
**Tests:** B26, R10, S19

## 6. On-demand dataset runner

`OnDemandEvaluationDatasetRunner.run(config, dataset, invoker, spanCollector) → RunResult`

1. Run every scenario (section 5), up to `config.maxConcurrentScenarios` at a time.
2. Wait for spans (V-63).
3. For each `COMPLETED` scenario: collect its spans with `spanCollector` for its session id, `startTime` and `endTime`; look up levels and plan its requests (core 2, with turn expected responses as in V-14); call `Evaluate` for each request (V-15).
4. Return one `ScenarioResult` per scenario, in dataset order, with `evaluatorResults` in evaluator order and only for evaluators that had requests (V-27).

### V-30: Agent failures

**Status:** accepted
**Rule:** A scenario whose run is `FAILED` keeps that status and error, has empty `evaluatorResults`, and isn't collected or evaluated. Other scenarios carry on.
**Tests:** R02

### V-63: Waiting for spans

**Status:** accepted
**Rule:** After every scenario has run, sleep `config.evaluationDelaySeconds` once, then collect and evaluate. Skip the sleep when the delay is 0 or every scenario failed.
**Tests:** R06, R07

## 7. Batch evaluation runner

`BatchEvaluationRunner.runDatasetEvaluation(config, dataset, invoker) → BatchEvaluationResult` runs the scenarios locally and has the service evaluate the sessions as one batch evaluation. `fetchEvaluationEvents(result)` reads the per-turn results it wrote.

### V-61: Batch configuration

**Status:** accepted
**Rule:** These are `InvalidConfig`, before any agent or service call: `pollingTimeoutSeconds` not greater than `pollingIntervalSeconds`; `maxConcurrentScenarios` below 1; no evaluator ids; CloudWatch `serviceNames` or `logGroupNames` outside the limits in `batchRunner.cloudWatchSource`; a negative `ingestionDelaySeconds`; an empty `onlineEvaluationConfigArn`.
**Tests:** B16, B17, B18, B19, B20, B21

### V-53: Flow

**Status:** accepted
**Rule:**
1. Run every scenario (section 5), up to `maxConcurrentScenarios` at a time.
2. Failed runs go into `agentInvocationFailures` as `{scenarioId, errorMessage}` and aren't submitted. If every run failed, raise `AllScenariosFailed` without calling the service.
3. For a CloudWatch data source, sleep `ingestionDelaySeconds` once, unless it is 0.
4. Call `StartBatchEvaluation` once (V-54), then poll (V-59).
**Tests:** B01, B03, B04, B05

### V-58: Order of sessions and failures

**Status:** accepted
**Rule:** `sessionMetadata`, `sessionIds` and `agentInvocationFailures` list scenarios in dataset order, whatever order the runs finish in.
**Tests:** B04, B08

### V-59: Polling the batch evaluation

**Status:** accepted
**Rule:** Record `t0 = now` after `StartBatchEvaluation`. Before each `GetBatchEvaluation` call, if `now − t0 > pollingTimeoutSeconds`, raise `Timeout` with `batchRunner.timeoutMessage`. After each call: a status in `batchRunner.terminalStatuses` (including `FAILED`, `STOPPED` and `DELETING`) ends polling and returns the result (V-60); a status in `runningStatuses` sleeps `pollingIntervalSeconds` and polls again; any other status, or none, is `UnknownStatus`.
**Why:** Unlike `startBatchEvaluationAndWait` (V-16), a failed batch is returned rather than raised, so `agentInvocationFailures` and `errorDetails` stay visible together.
**Tests:** B09, B10, B11, B12, B13, B14

### V-62: Per-turn evaluation events

**Status:** accepted
**Rule:** `fetchEvaluationEvents(result)` calls `GetLogEvents` on `result.outputDataConfig`'s log group and stream, first with `startFromHead: true`, then with `nextToken` = the previous response's `nextForwardToken`, until a response's `nextForwardToken` equals the token just sent. Each event's `message` is parsed as JSON; events that aren't valid JSON are skipped. No `outputDataConfig` is `InvalidArgument`; `ResourceNotFoundException` is `NotFound`.
**Tests:** B22, B23, B24

## 8. Simulation (Python only)

`SimulatedScenarioExecutor(invoker, simulation?)` runs simulated scenarios. TypeScript and Rust don't implement this section (V-68).

`ActorModel.respond(systemPrompt, history: Message[], text) → ActorResponse`, where `Message` is `{role: "user" | "assistant", text: string}` and `ActorResponse` has the fields in `scenarios.actorResponseFields`: `reasoning: string`, `stop: bool`, `message?`.

### V-48: Simulated scenarios

**Status:** accepted
**Rule:**
1. Start an actor (V-50) with the scenario's `actorProfile`, `scenarioDescription`, `maxTurns` and, if the scenario has an `input`, that input as text (V-57) as its initial query.
2. The first payload is the scenario's `input` if it has one, otherwise the actor's opening message (which doesn't count as a turn).
3. Repeat: invoke the agent; give its output as text (V-49) to the actor's `act`; stop when the result says stop, or when `maxTurns` payloads have been sent; otherwise the actor's `message` is the next payload.

Any error ends the run `FAILED` with the error's message. `startTime` and `endTime` as in V-47.
**Tests:** S03, S04, S05, S06

### V-50: The simulated actor

**Status:** accepted
**Rule:** The actor keeps a history of `Message`s and calls `ActorModel.respond(systemPrompt, history, text)`, where `systemPrompt` is rendered once (V-51).
- **Start.** With an initial query, the history is a user message with `Random.choice(scenarios.greetings)` then an assistant message with the trimmed query, and there is no opening message. Without one, the opening message is `respond`'s `message` for a random greeting, and the greeting and reply start the history. An opening message that is missing or `null` is `InvalidOutput`.
- **`act(text)`.** Counts a turn, calls `respond` with the trimmed text, and appends both to the history. The result stops with `stopReason` `goal_completed` when the response has `stop: true` or no `message`, and with `max_turns` when this was turn `maxTurns`. A response that doesn't have the fields of `ActorResponse` is `InvalidOutput`.
- **The model.** The production `ActorModel` is a Strands agent on Amazon Bedrock with `SimulationConfig.modelId` (default `scenarios.defaultModelId`) and structured output with the fields in `scenarios.actorResponseFields`; `message` is a string, or `SimulationConfig.input_type` when one is set.
**Tests:** S08, S09, S10, S11, S12
