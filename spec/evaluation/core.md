# Core

Pure functions: the same input always gives the same output, with no clock, calls, randomness or logging (a skipped input may be logged by the caller). Types are in [types.md](types.md); conventions in [README.md](README.md#conventions).

## 1. Trace conversion

`convertStrandsToAdot(spans: Span[]) → SpanDocument[]` turns OpenTelemetry spans from a Strands agent into the ADOT documents the `Evaluate` operation reads.

### V-01: Neutral span input

**Status:** accepted
**Rule:** The converter takes `Span` values (types.md 1): hex ids in either case, u64 nanosecond timestamps, and span kind and status code by enum *name* (`INTERNAL`, `ERROR`). Each SDK also exports an adapter from its OpenTelemetry SDK's finished-span type to `Span` (`fromReadableSpan` in TypeScript, converting `[seconds, nanos]` hrtime to u64 with bigint arithmetic); the adapter isn't covered by shared tests.
**Why:** OpenTelemetry SDKs differ: JavaScript uses `[seconds, nanos]` tuples, Python integers and enum objects.
**Tests:** A01, A16

### V-02: Exact 64-bit timestamps

**Status:** accepted
**Rule:** Nanosecond timestamps stay exact unsigned 64-bit integers from input to output, including in JSON (README, Integers).
**Why:** Current timestamps (about 1.77 × 10¹⁸) are above JavaScript's `Number.MAX_SAFE_INTEGER`.
**Tests:** A01, A22, C28, K09

### V-03: Id format

**Status:** accepted
**Rule:** `traceId`, `spanId` and `parentSpanId` are written lowercase, left-padded with zeros to 32, 16 and 16 hex characters. A span without a parent has `parentSpanId: null`. Ids that aren't hex, or are longer than that, are outside the input contract.
**Tests:** A11, A18

### V-04: Spans that can't be converted

**Status:** accepted
**Rule:** A span without `context`, or without either of its two timestamps, produces no documents and is skipped (the caller may log it). A span produces either all its documents or none. Skipping a span doesn't affect the others.
**Tests:** A19, A20, A24

### V-05: Span documents and conversation records

**Status:** accepted
**Rule:** Every span produces a span document with the fields in `adot.spanDocumentFields`: `name` (default `""`), `flags` = `context.traceFlags`, `durationNano` = end − start, `status` = `{code}` (the description isn't copied), `scope` = `{name, version}`, `attributes` = the span's attributes. The span then produces a conversation record if, reading its events in order:
- `gen_ai.user.message` with non-empty `content` → input message `{"role": "user", "content": {"content": <content>}}`;
- `gen_ai.assistant.message` with non-empty `content` → input message `{"role": "assistant", "content": {"content": <content>}}`;
- `gen_ai.choice` with non-empty `message` → output message `{"role": "assistant", "content": {"message": <message>, "finish_reason": <finish_reason>}}`, leaving out `finish_reason` when it is empty or missing;
- other events and empty values add nothing;

there is at least one user input message and at least one output message from a `gen_ai.choice` event (tool results, V-06, don't count). In this section a *non-empty* value is a string of at least one character; anything else (missing, `null`, a number, a list, `""`) is empty. The body is `{"output": {"messages": [...]}, "input": {"messages": [...]}}`. Content strings are copied as they are and never parsed.
**Tests:** A01, A02, A10, A12, A13, A28

### V-06: Tool results on conversation records

**Status:** question
**Rule:** The tool results of a conversation record are, in event order, the non-empty `tool.result` attribute of each `gen_ai.choice` event and the non-empty `content` of each `gen_ai.tool.message` event. The first tool result is added to the first output message as `content["tool.result"]`; then each tool result, including the first, is appended as an output message `{"role": "assistant", "content": <result>}`.
**Question:** The first result appears twice. Confirm with the service team whether the evaluators rely on that.
**Tests:** A03, A04, A05

### V-07: Tool records

**Status:** question
**Rule:** A span whose `gen_ai.operation.name` is `adot.toolOperation` may also produce a tool record. Start with `input = ""`, `output = ""`, `id = ""` and read the events in order:
- `gen_ai.tool.message`: `input` = its `content`, or `"{}"` if it has no `content` key; `id` = its `id`, or `""` if it has none;
- `gen_ai.choice`: `output` = its `message`, or `""` if it has none; then if `id` is `""`, `id` = the choice's `id` (or `""`).

The record is produced when `input` and `output` are both non-empty. Body: `{"output": {"messages": [{"role": "assistant", "content": {"message": <output>, "id": <id>}}]}, "input": {"messages": [{"role": "tool", "content": {"content": <input>, "role": "tool", "id": <id>}}]}}`.
**Question:** The `"{}"` default makes a missing input look like a call with no arguments. Confirm with the service team.
**Tests:** A06, A07, A08, A09, A23

### V-08: Fixed values in log records

**Status:** question
**Rule:** Conversation and tool records have the fields in `adot.logRecordFields`, with `traceId` and `spanId` as in V-03 and `resource` as in the span document: `timeUnixNano` = span end, `observedTimeUnixNano` = span end + `adot.observedTimeOffsetNs`, `severityNumber` = `adot.logSeverityNumber`, `severityText` = `""`, `flags` = `adot.logFlags`, `scope` = `{name}` (no version), `attributes` = `{"event.name": <scope name>}`. A span's documents are ordered span document, conversation record, tool record.
**Question:** `event.name` set to the scope name looks unintended. Confirm with the service team.
**Tests:** A01, A06, A25, A28

### V-32: Values pass through unchanged

**Status:** accepted
**Rule:** Message text and attribute values pass through unchanged: no truncation (even at 64 KiB), no re-encoding, and integer, float, bool and list types kept. Documents come out in input span order.
**Tests:** A14, A15, A21, A22, A26

### V-33: Missing scope or resource

**Status:** accepted
**Rule:** A span without a scope gets `scope: {name: "", version: ""}`, and a scope without a version gets `version: ""`; its log records get `scope: {name}` as usual. A span without a resource gets `resource: {attributes: {}}`.
**Tests:** A17, A27

## 2. Request planning

`planEvaluation(evaluators: {evaluatorId, level}[], spans, sessionId, traceId?, referenceInputs?, turnExpectedResponses?: (string | undefined)[]) → EvaluateRequest[]` builds the `Evaluate` requests for one session. `isToolSpan(span)`, `toolSpanIds(spans, traceId?)` and `traceIds(spans)` are exported helpers.

### V-09: One planner

**Status:** accepted
**Rule:** `EvaluationClient.run` and the on-demand runner both build their requests with this planner, so the same spans and reference inputs give the same requests.
**Tests:** C11, R01

### V-10: Requests and their order

**Status:** accepted
**Rule:** Requests are produced evaluator by evaluator, in the given order (an evaluator listed twice is planned twice). Every request has `evaluatorId` and `evaluationInput: {sessionSpans: <all the session's spans>}`, and `evaluationReferenceInputs` when V-14 gives any. By level:
- `SESSION`: one request, without `evaluationTarget`.
- `TRACE`: `evaluationTarget: {traceIds}` with the session's trace ids, unique, in order of first appearance; spans without a `traceId` add none.
- `TOOL_CALL`: `evaluationTarget: {spanIds}` with the tool spans' ids (V-27), in span order, duplicates kept and empty ids left out.

Targets are split into consecutive requests of at most `constants.maxTargetIdsPerRequest` ids.
**Tests:** C05, C07

### V-26: Restricting to one trace

**Status:** accepted
**Rule:** An empty `traceId` (`""`) counts as not given (an exception to README, Optional values). With `traceId`, a `TRACE` evaluator gets exactly one request targeting `[traceId]`, whether or not any span has that trace, and a `TOOL_CALL` evaluator targets only that trace's tool spans. `SESSION` requests don't change.
**Tests:** C06, C08, C27, C65

### V-27: Tool spans, and evaluators with nothing to evaluate

**Status:** accepted
**Rule:** A span is a tool span if its `attributes` contain any of the key–value pairs in `constants.toolSpanMarkers`. A `TOOL_CALL` evaluator with no tool spans, or a `TRACE` evaluator with no trace ids and no `traceId` argument (V-26), gets no requests.
**Tests:** C07, C09, R05

### V-13: Levels

**Status:** accepted
**Rule:** A level not in `constants.levels` is `InvalidLevel`.
**Tests:** C16, C25, R11

### V-14: Reference inputs

**Status:** accepted
**Rule:** Reference inputs become `evaluationReferenceInputs` entries, each with `context: {spanContext: {sessionId, traceId?}}`, in this order:
1. If `assertions` or `expectedTrajectory` is non-empty: one entry without `traceId`, with `assertions: [{text}]` and `expectedTrajectory: {toolNames}` for each non-empty one. An empty `assertions` list counts as unset because the service requires at least one assertion; an empty `expectedTrajectory` also counts as unset here (V-56 sends it, on purpose). Empty strings are left out: an empty assertion is dropped, and an empty `expectedResponse` adds no entry.
2. `expectedResponse` as a string: one entry `expectedResponse: {text}` for `traceId` if given, otherwise for the last trace id (V-10 order). With neither, no entry.
3. `expectedResponse` as a map: one entry per pair, in map order.
4. `turnExpectedResponses` (passed by the on-demand runner): the *i*-th turn's `expectedResponse` → an entry for the *i*-th trace id (V-10 order). A turn without one adds nothing (later turns keep their own index), and turns beyond the number of traces add nothing.

The same entries go on every request for the session. With no entries the key is left out.
**Tests:** C11, C12, C13, C14, C26, R01, R12

### V-28: Reading Evaluate responses

**Status:** accepted
**Rule:** The results of a request are its response's `evaluationResults` items, unchanged; a response without `evaluationResults` has none.
**Tests:** C18

## 3. Datasets

Dataset files and dataset-service downloads have the same format, with snake_case field names (`datasets.scenarioFields`) in every SDK.

### V-40: Dataset text

**Status:** accepted
**Rule:** `parseDataset(text, jsonLines)` reads either one JSON object `{"scenarios": [...]}` or JSON Lines, one scenario per line, skipping blank lines. `FileDatasetProvider(path)` reads the file as UTF-8 and uses JSON Lines when the path ends in `datasets.jsonlExtension`.
**Tests:** D01, D02

### V-41: Scenario kinds

**Status:** accepted
**Rule:** `null` and a missing field mean the same (README). A scenario's kind comes from its fields: `actor_profile` → simulated; `turns` → predefined; only `input` → predefined with one turn `{input}`. Both `turns` and `actor_profile`, or none of `turns`, `actor_profile` and `input`, is `InvalidDataset`. Fields not in `datasets.scenarioFields` for the scenario's kind are ignored without being checked. `actor_profile` must have `traits` (a map, default `{}`), `context` and `goal` (strings).
**Tests:** D01, D03, D04, D05

### V-42: Dataset validation

**Status:** accepted
**Rule:** These are `InvalidDataset`: text that isn't valid JSON; a JSON object (anywhere in the text or a JSON Lines line) that repeats a key with a different value (repeating it with the same value is accepted, because a lossless parser can't tell `4` from `4.0`); no `scenarios` key, `scenarios` that isn't a list, or no scenarios; a scenario or JSON Lines line that isn't an object; a scenario without a non-empty string `scenario_id`; duplicate `scenario_id`s; `turns` that is empty or not a list; a turn that isn't an object or has no `input`; an `input` that is neither a string nor an object; `expected_response` that isn't a non-empty string; `assertions` or `expected_trajectory` that isn't a list of non-empty strings; a `scenario_description` that isn't a string; `metadata` that isn't an object; `max_turns` that isn't an integer (booleans aren't integers) or is below 1; an `actor_profile` that isn't an object, or whose `context` or `goal` isn't a string or whose `traits` isn't an object. A scenario with both `turns` and `input` uses `turns` and ignores `input`. These checks apply only to the fields of the scenario's kind.
**Why:** A repeated key is almost always an editing mistake; keeping one of the values silently would hide it. The rule matches what `lossless-json` (README, Integers) does.
**Tests:** D06, D07, D08, D09, D10, D15, D16, D17, D18, D19, D20

## 4. Code evaluators

A code evaluator is the caller's function `(EvaluatorInput, context) → EvaluatorOutput`, sync or async, wrapped (a decorator in Python, `codeEvaluatorHandler(fn)` in TypeScript) into a Lambda handler `(event, context) → response` (async in TypeScript). `InvalidEvent` and `InvalidOutput` are thrown from the handler, so Lambda reports a function error; errors thrown by the caller's function propagate unchanged.

### V-19: The Lambda event

**Status:** question
**Rule:** The event must have `evaluationLevel` and `evaluationInput.sessionSpans`, otherwise `InvalidEvent`. `targetTraceId` is the first of `evaluationTarget.traceIds` and `targetSpanId` the first of `evaluationTarget.spanIds`. `schemaVersion` defaults to `codeEvaluator.defaultSchemaVersion`. Each `evaluationReferenceInputs` entry becomes a `ReferenceInput` with `assertions` defaulting to `[]` and other keys kept; the snake_case keys in `codeEvaluator.referenceAliases` are aliases: they are renamed to their camelCase names (not kept twice), and if both are present the camelCase key wins. `null` for `evaluationTarget` or `evaluationReferenceInputs` means none.
**Question:** Only the first target is exposed, so an event with several targets loses the rest. Confirm with the service team whether events can have several.
**Tests:** E01, E02, E03, E04, E05, E06, E07, E12

### V-21: The evaluator's output

**Status:** accepted
**Rule:** An output needs a non-empty `label` unless a non-empty `errorCode` is set; otherwise it is `InvalidOutput`. A return value that isn't an output (in Python, anything but an `EvaluatorOutput`; in TypeScript, anything but a plain object: not `null`, an array or a class instance) is also `InvalidOutput`. Keys other than `codeEvaluator.outputFields` are dropped.
**Tests:** E08, E09, E10

### V-20: The Lambda response

**Status:** accepted
**Rule:** The response is the output's set fields only; unset fields are left out, never `null`.
**Tests:** E01, E02, E03, E04, E05, E09, E11, E12

## 5. Batch requests and results

### V-54: The StartBatchEvaluation request

**Status:** accepted
**Rule:** `batchEvaluationName`; `evaluators: [{evaluatorId}]` in config order; `dataSourceConfig` (V-55); `evaluationMetadata: {sessionMetadata: [{sessionId, testScenarioId, groundTruth?: {inline: <ground truth>}}]}`, one per submitted scenario in dataset order (V-56, V-58); and `description`, `kmsKeyArn` and `tags` only when set (tags only when non-empty).
**Tests:** B01, B06

### V-55: Data sources

**Status:** accepted
**Rule:** The time range runs from the earliest submitted scenario's `startTime` to the latest one's `endTime`.
- CloudWatch → `{cloudWatchLogs: {serviceNames, logGroupNames, filterConfig: {timeRange: {startTime, endTime}, sessionIds}}}`, with `sessionIds` (dataset order) left out if empty.
- Online evaluation config → `{onlineEvaluationConfigSource: {onlineEvaluationConfigArn, timeRange?: {startTime, endTime}}}`, with `timeRange` only when `useInvocationTimeRange` is true.
**Tests:** B01, B07

### V-56: Ground truth

**Status:** accepted
**Rule:** A scenario's inline ground truth has `assertions: [{text}]` when it has at least one assertion, and for predefined scenarios `expectedTrajectory: {toolNames}` when set (even if empty) and `turns: [{input: {prompt}, expectedResponse?: {text}}]`, where `prompt` is the turn's input if it is a string and its JSON text (V-57) otherwise. A scenario with none of these has no `groundTruth`. Unlike V-14, an empty `expectedTrajectory` is sent, because the service allows an empty `toolNames`.
**Tests:** B01, B02, B29

### V-57: JSON text

**Status:** accepted
**Rule:** Wherever the SDK turns a non-string value into text (ground-truth prompts; in Python also agent output for the actor and the actor profile in prompts) it writes JSON text as defined in README (Conventions). Every JSON value is written this way, including lists, numbers, booleans and `null`; a language's own printing of a value is never used.
**Why:** Every SDK then sends byte-identical text.
**Tests:** B02, S07, S18

### V-60: The batch result

**Status:** accepted
**Rule:** `BatchEvaluationResult` has `batchEvaluationId` and `batchEvaluationArn` from the start response; `batchEvaluationName`, `status`, `createdAt`, `updatedAt?`, `description?`, `errorDetails?`, `kmsKeyArn?`, `evaluationResults?` and `insightResults?` from the last poll response; `outputDataConfig?` = `{logGroupName, logStreamName}` from the poll's `outputConfig.cloudWatchConfig`, only when both are present; and `agentInvocationFailures`. `evaluationResults` and `insightResults` are kept as `AwsCaller` returns them; other response members aren't included. Field types are in types.md. A start response without `batchEvaluationId` or `batchEvaluationArn` is `InvalidResponse` before any poll; a final poll response without `batchEvaluationName` or `createdAt` is `InvalidResponse`.
**Tests:** B15, B25, B27

## 6. Text for the simulated actor (Python only)

TypeScript and Rust don't implement this section (V-68).

### V-49: Agent output as text

**Status:** accepted
**Rule:** `agentOutputText(output)`: a string as it is; anything else as JSON text (V-57). With `SimulationConfig.output_type`, text that validates against that model is re-written as JSON text; other text is passed on unchanged.
**Tests:** S07, S18

### V-51: The actor's system prompt

**Status:** accepted
**Rule:** The prompt is `simulator-prompt.j2`, shipped unchanged, or `SimulationConfig.systemPromptTemplate` if set. It is rendered by Jinja2 with autoescaping off and the trailing newline kept, with the variables in `scenarios.promptVariables`:
- `actor_profile`: a map with `traits`, `context` and `goal`; printed directly it gives its JSON text (V-57);
- `scenario_description`: the scenario's description;
- `output_schema`: the JSON Schema of `SimulationConfig.output_type` (the agent's output, V-49), as JSON indented by 2 spaces, or empty when it isn't set.

The built-in template is rendered from the package's file; a custom template is rendered in Jinja2's `ImmutableSandboxedEnvironment`.
**Tests:** S13, S14, S15, S16, S17
