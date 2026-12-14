# Evaluation spec

How every AgentCore SDK's Evaluation feature must behave. This file holds the rules. The values the rules refer to (limits, event names, operation lists, waiter statuses, error kinds) are in [`evaluation.data.json`](evaluation.data.json). The shared tests that check both are in [`../conformance/evaluation/`](../conformance/evaluation/).

## What Evaluation does in an SDK

1. **Trace conversion.** Turns an agent's OpenTelemetry spans into the ADOT documents the Evaluation service reads.
2. **Request planning.** Works out which session, traces or tool calls each evaluator scores, and which reference inputs (expected answers) go with them.
3. **Service calls.** Exposes the service operations directly, plus "…AndWait" helpers that poll until a resource is ready.
4. **Code evaluators.** Lets a customer write an evaluator as a Lambda function: parses the event, formats the response.
5. **Dataset runner.** Invokes the agent for each scenario, collects its spans and evaluates them.

## How to read a decision

Each decision has a stable id (`V-xx`) that tests and code comments refer to. Ids are never reused or renumbered, so they aren't in order on this page.

- **Rule**: what every SDK must do.
- **Why**: given when the rule differs from what an SDK did before, or isn't obvious.
- **Source**: `characterisation` means the rule records existing Python behaviour unchanged.
- **Python today**: where the current Python SDK breaks the rule. The matching tests fail until it's fixed.
- **Open question**: behaviour that looks wrong but is kept until the service team confirms.
- **Tests**: the shared tests that check the rule. `conformance/check_spec.py` fails if this list doesn't match the tests.

Names are re-cased per language (`list_dataset_generations` in Python and Rust, `listDatasetGenerations` in TypeScript). Error kinds are the categories in `errors` in the data file; each language uses its own error types for them.

## Changing the spec

1. Edit or add the decision here, and the data file if a value changes.
2. Regenerate the tests (`conformance/evaluation/tools/`), tagging new tests with the decision id.
3. Run `python3 conformance/check_spec.py evaluation`, then each SDK's runner.

Never edit a test only to make it pass.

---

## 1. Trace conversion

### V-01: Neutral span input

**Rule:** The converter's input is a neutral span JSON: hex ids in any case, integer nanosecond timestamps, and span kind and status by enum *name* (`INTERNAL`, `ERROR`). Each language adapts its own OpenTelemetry span type to this form.
**Why:** The OpenTelemetry SDKs differ. JS uses `[seconds, nanos]` tuples and `Number`; Python uses integers and `Enum` objects.
**Tests:** A01, A16

### V-02: Exact 64-bit timestamps

**Rule:** Nanosecond timestamps stay exact unsigned 64-bit integers from input to output, including in JSON.
**Why:** Current timestamps (about 1.765 × 10¹⁸ ns) are larger than JavaScript's `Number.MAX_SAFE_INTEGER`. A naive TypeScript port would silently corrupt every timestamp.
**Tests:** A01, A22

### V-03: Id format

**Rule:** `traceId` and `spanId` are emitted lowercase and zero-padded to 32 and 16 hex characters. A root span has `parentSpanId: null`.
**Source:** characterisation
**Tests:** A11, A18

### V-04: Bad spans are skipped

**Rule:** A span without a context or without timestamps produces no documents and is logged. It doesn't stop the rest of the batch.
**Source:** characterisation
**Tests:** A19, A20

### V-05: When a conversation record is emitted

**Rule:** Every span produces a span document with the fields in `adot.spanDocumentFields`. A conversation log record is added only when the span has at least one non-empty user input and at least one choice with a non-empty message. Messages keep the order they arrived in.
**Source:** characterisation
**Tests:** A01, A02, A10, A12, A13

### V-06: Tool results on LLM spans

**Rule:** Tool results are attached to the *first* output message as `content["tool.result"]` and are also appended as separate assistant messages.
**Source:** characterisation
**Open question:** This looks like duplication. Needs confirmation from the service team.
**Tests:** A03, A04, A05

### V-07: Tool spans

**Rule:** An `execute_tool` span produces a tool log record when it has both an input (tool message) and an output (choice). The tool-call id comes from the tool message, or from the choice if the message has none. A tool message without content gives input `"{}"`.
**Source:** characterisation
**Open question:** The `"{}"` default makes a missing input look the same as a call with empty arguments.
**Tests:** A06, A07, A08, A09

### V-08: Log record fixed values

**Rule:** Log records have the fields in `adot.logRecordFields`, with `observedTimeUnixNano` = span end + `adot.observedTimeOffsetNs`, `severityNumber` = `adot.logSeverityNumber`, `flags` = `adot.logFlags`, and `attributes["event.name"]` = the instrumentation scope name.
**Source:** characterisation
**Open question:** Setting `event.name` to the scope name looks unintended.
**Tests:** A01, A06

### V-32: Content passes through unchanged

**Rule:** Message text and attribute values pass through unchanged: no truncation (even at 64 KiB), no re-encoding of Unicode, and int, float, bool and list types preserved. Documents come out in input span order.
**Source:** characterisation
**Tests:** A14, A15, A21, A22

### V-33: Missing scope or resource

**Rule:** A span without an instrumentation scope gets `scope: {name: "", version: ""}`; a span without a resource gets `resource: {attributes: {}}`.
**Source:** characterisation
**Tests:** A17

## 2. Request planning (`EvaluationClient.run` and the dataset runner)

### V-09: One planner

**Rule:** `EvaluationClient.run` and the dataset runner build their `Evaluate` requests with the same planner, so the same spans and reference inputs give the same requests.
**Why:** Python has two copies (`client.py` and `on_demand_runner.py`) with different trace filtering, reference mapping and error handling.
**Tests:** C11, R01

### V-24: Where spans come from

**Rule:** An explicit `logGroupName` is used as given. Otherwise the log group is `constants.logGroupTemplate` filled in with `agentId`. If neither is given, raise `InvalidArgument` before any call.
**Source:** characterisation
**Tests:** C01, C02, C03

### V-25: No spans, no calls

**Rule:** If no spans are collected, `run` returns an empty result and makes no service calls, not even the level lookup.
**Source:** characterisation
**Tests:** C04

### V-10: Targets and batching

**Rule:** Each `Evaluate` call has at most `constants.maxTargetIdsPerRequest` target ids. Trace ids are unique, in order of first appearance. Tool span ids are in span order; duplicates are kept and empty ids skipped.
**Source:** characterisation
**Tests:** C05, C07

### V-26: Restricting to one trace

**Rule:** If `traceId` is given, `TRACE` evaluators target only that trace, and `TOOL_CALL` evaluators only that trace's tool spans.
**Source:** characterisation
**Tests:** C06, C08

### V-27: Tool spans and empty tool evaluations

**Rule:** A span is a tool span if it has any attribute pair in `constants.toolSpanMarkers` (OpenTelemetry GenAI, OpenInference and Traceloop conventions). A `TOOL_CALL` evaluator with no tool spans is skipped: no `Evaluate` call, and no entry in the results.
**Source:** characterisation
**Tests:** C07, C09, R05

### V-11: Level lookup failures are errors

**Rule:** If an evaluator's level can't be looked up, fail: `run` raises `ServiceError`, and the dataset runner marks the scenario `FAILED`. Never fall back to `SESSION`.
**Why:** A silent fallback means one throttled `GetEvaluator` call makes a `TRACE` or `TOOL_CALL` evaluator run at the wrong level for the client's lifetime, because the fallback is cached. The dataset runner already raises.
**Python today:** `EvaluationClient` falls back to `SESSION` and caches it.
**Tests:** C15, R04

### V-12: Level cache

**Rule:** Level lookups are cached per client or runner, so the same evaluator is looked up once. Failed lookups are never cached.
**Tests:** C10

### V-13: Unknown levels

**Rule:** A level not in `constants.levels` raises `InvalidLevel`.
**Tests:** C16

### V-14: Reference inputs

**Rule:** Reference inputs become `evaluationReferenceInputs` entries:
- `assertions` and `expectedTrajectory` → one session-scoped entry.
- `expectedResponse` as a string → one entry for `traceId` if given, otherwise for the last trace.
- `expectedResponse` as a map of trace id → text → one entry per pair, in map order.
- In the dataset runner, turn *i*'s `expectedResponse` → trace *i*.

If there are no entries, leave the key out of the request.
**Tests:** C11, C12, C13, C14, R01

### V-15: Evaluate errors

**Rule:** If `Evaluate` fails, `run` raises. The dataset runner instead records `{errorCode: constants.runnerSdkErrorCode, errorMessage: <language-defined>}` for that evaluator and carries on with the others.
**Tests:** C17, R03

### V-28: Empty Evaluate responses

**Rule:** An `Evaluate` response without `evaluationResults` counts as no results, not an error.
**Source:** characterisation
**Tests:** C18

### V-30: Agent failures in the dataset runner

**Rule:** If invoking the agent fails on a turn, that scenario stops (later turns aren't sent), is marked `FAILED` with the error text, and isn't evaluated. Other scenarios carry on.
**Source:** characterisation
**Tests:** R02

## 3. Service calls

### V-23: Pass-through allow-list matches the service

**Rule:** The client exposes exactly the operations in `passthrough`, and the list is checked against the service model when the SDK is built or generated.
**Why:** Python's allow-list has the typo `list_dataset_generation`, so `EvaluationClient.list_dataset_generations` raises `AttributeError`. Its unit test asserts the same typo, so it passes.
**Python today:** `evaluation/client.py` has the typo.
**Tests:** C19

### V-29: Operations outside the allow-list

**Rule:** Calling an operation that isn't in `passthrough` raises `InvalidArgument` and makes no call.
**Source:** characterisation
**Tests:** C20

### V-16: Waiter loop

**Rule:** Each waiter in `waiters` calls its `start` operation, then polls its `poll` operation immediately and then every `pollInterval` seconds. After each poll:
- a status in `success` → return the poll response;
- a status in `failure` → raise `Failed` with the status (the reason is in `errorField`);
- elapsed time ≥ `maxWait` → raise `Timeout` with the message `Did not reach A or B within N seconds`, listing the `success` statuses in data-file order.

**Why:** Python formats the success statuses as a set, so the order in the message changes from run to run.
**Python today:** `_utils/polling.py` prints a set.
**Tests:** W01, W02, W03, W04, W05, W06, W10

### V-17: Missing status

**Rule:** A poll response without a status keeps polling.
**Tests:** W07

### V-18: Delete waiters

**Rule:** A delete waiter finishes when the poll fails with its `deleted` error code (`ResourceNotFoundException`). Any other error propagates as `ServiceError`.
**Tests:** W08, W09

### V-22: Wait settings

**Rule:** `maxWait` and `pollInterval` must each be at least 1. Invalid settings raise `InvalidConfig` before any call. Defaults are in `constants.defaultWait`.
**Tests:** W11

### V-31: Python keyword arguments

**Rule:** Python only: the "…AndWait" helpers take snake_case keyword arguments and convert them to the service's camelCase names. A name that can't be converted (such as `evaluator__name`) raises `InvalidArgument`. Other languages use their own idioms, so these tests run only for Python.
**Source:** characterisation
**Tests:** W12, W13

## 4. Code evaluators

### V-19: Lambda event parsing

**Rule:** The event must have `evaluationLevel` and `evaluationInput.sessionSpans`, otherwise raise `InvalidEvent`. The target is the *first* `traceId` or `spanId` in `evaluationTarget`. `schemaVersion` defaults to `codeEvaluator.defaultSchemaVersion`. Reference inputs accept the names in `codeEvaluator.referenceAliases`, and unknown keys are kept.
**Open question:** Only the first target is exposed, so events with several targets lose data.
**Tests:** E01, E02, E03, E04, E05, E06, E07

### V-21: Evaluator output

**Rule:** The evaluator returns an output object with the fields in `codeEvaluator.outputFields`. `label` is required unless `errorCode` is set. Returning anything else (such as a plain map) raises `InvalidOutput`.
**Tests:** E08, E09, E10

### V-20: Unset fields are left out

**Rule:** The Lambda response leaves out fields that aren't set. It never sends them as `null`.
**Why:** The output model says `errorCode` and `errorMessage` should be left out on success, but the Python decorator returns `model_dump()`, which sends them as `null`.
**Python today:** `custom_code_based_evaluators/decorator.py` sends `null`.
**Tests:** E11
