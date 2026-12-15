# Evaluation spec

How every AgentCore SDK's Evaluation feature behaves. An SDK built from these files, and passing the shared tests in [`conformance/evaluation/`](../../conformance/evaluation/), needs no other reference for the parts in scope. Which SDKs pass which tests today is tracked in [`conformance/README.md`](../../conformance/README.md), not here.

The spec is written against the AgentCore service as it is now (model versions in `data.json` at `serviceModels`). It doesn't depend on service changes.

| File | Contents |
|---|---|
| `README.md` | Scope, layers, conventions every other file relies on, how decisions are written and changed |
| [`types.md`](types.md) | The SDK's types, the error kinds, and the interfaces its dependencies are reached through |
| [`core.md`](core.md) | Pure functions: trace conversion, request planning, datasets, code evaluators, batch requests, prompts |
| [`workflows.md`](workflows.md) | Behaviour over time, through the dependency interfaces: `run`, span collection, waiters, scenarios, the two runners |
| [`api.md`](api.md) | Public classes, pass-through operations, region, endpoints, user agent |
| [`data.json`](data.json) | Every value the rules refer to. `collector.query` in a rule means that path in this file |
| [`simulator-prompt.j2`](simulator-prompt.j2) | The simulated actor's built-in system prompt (Python only) |

## Scope

| Area | In scope | Where |
|---|---|---|
| Trace conversion to ADOT | yes | core 1 |
| `EvaluationClient`: `run`, pass-through operations, waiters | yes | core 2, workflows 1 and 3, api |
| Span collection from CloudWatch Logs | yes | workflows 2 |
| Code-based evaluators (Lambda contract) | yes | core 4 |
| Datasets: files, the dataset service, `DatasetClient` | yes | core 3, workflows 4, api |
| Scenario execution: predefined scenarios | yes | workflows 5 |
| Simulation: simulated scenarios, the simulated actor and its prompt | **Python only** (TypeScript and Rust reject simulated scenarios, V-68) | core 6, workflows 8 |
| On-demand and batch dataset runners | yes | core 5, workflows 6 and 7 |
| `RecommendationClient` | yes | workflows 3, api |
| Ragas, DeepEval and AutoEvals adapters | **no**: Python libraries, so Python-only | |
| Strands Evals integration | **no**: only for SDKs whose language has Strands Evals | |

## Layers

Each SDK is built in three layers, and the spec follows the same split:

1. **Core** (`core.md`): pure functions from values to values. No clock, network, randomness or logging. Most shared tests target this layer, and it is where SDKs can share code if they choose to.
2. **Workflows** (`workflows.md`): loops, waits and calls, written only against the interfaces in `types.md` (Clock, AwsCaller, HttpGetter, AgentInvoker, SpanCollector, Random, and in Python ActorModel). Every workflow takes its dependencies as parameters with a production default, so a test can pass fakes.
3. **API** (`api.md`): the public classes, which wire the production dependencies into the workflows.

## Conventions

These hold everywhere unless a decision says otherwise.

**Names.** The spec uses camelCase. Each SDK re-cases names to its language (`run_dataset_evaluation` in Python and Rust, `runDatasetEvaluation` in TypeScript). Service request and response members keep the service's names in every SDK. Dataset files use snake_case in every SDK, because the files are shared (core 3).

**Optional values.** `x?` means optional. An unset optional is left out of maps and JSON; it is never written as `null` (the one exception is `parentSpanId: null` in ADOT span documents, V-03). Reading a value, a missing key and a `null` value mean the same thing. An empty string or empty list is set, unless a decision says otherwise (V-14).

**JSON text.** When the SDK turns a value into text (V-57) it writes compact JSON: no whitespace between tokens, map keys in insertion order, non-ASCII characters as they are, and `/` unescaped. Numbers: u64 values (below) as their exact digits; every other number as ECMAScript's `Number::toString` writes it (what `JSON.stringify` produces), so `1.0` → `1`, `0.1` → `0.1`, `1e21` → `1e+21`. TypeScript gets this from `JSON.stringify` except for `bigint`, which needs a serializer that writes digits. Python and Rust (`serde_json` writes `1.0`) need to format floats themselves.

**Integers.** The keys in `data.json` at `u64Fields` hold unsigned 64-bit nanosecond values, which are above 2^53. They stay exact everywhere they travel: span input, converted documents, CloudWatch query results, the `Evaluate` request body, and JSON text (V-02). Other numbers are ordinary 64-bit floats or integers within 2^53.

In TypeScript this means:
- At run time a u64 field holds a `number` (at most `Number.MAX_SAFE_INTEGER`) or a `bigint`; SDK types say `number | bigint`. Code converts with `BigInt()` before arithmetic or comparison (such as V-36's sort with a missing value counted as 0) and writes either form as digits.
- JSON that can hold u64 fields (CloudWatch `@message` rows, `GetLogEvents` messages, test files) is parsed with `lossless-json` and this number parser: `s => isInteger(s) && !isSafeNumber(s) ? BigInt(s) : Number(s)`. `lossless-json`'s default (every integer `bigint`) and `json-bigint` (throws on long floats) aren't acceptable. Node 20's `JSON.parse` can't do this.
- Requests: AWS SDK v3 (`@aws-sdk/core` ≥ 3.974) already writes `bigint` inside document members (`Evaluate`'s `sessionSpans`) as exact digits, so no custom serializer is needed. A unit test sends an `EvaluateCommand` through a real client with a capturing `requestHandler` and checks the body holds the 19-digit value.
- Known limit: the Lambda runtime parses a code evaluator's event with `JSON.parse` before the SDK sees it, so u64 values in `sessionSpans` reach a TypeScript code evaluator rounded. This is accepted and documented for users.

**Time.** All time comes from the Clock interface: `Clock.now()` for wall-clock instants (UTC), `Clock.monotonic()` for measuring elapsed time. The SDK reads the wall clock only where a decision says so (workflows 1 step 2, V-47); every other time measurement uses `monotonic`. Durations are seconds as numbers. Service time parameters follow the service model: epoch seconds (rounded down) for CloudWatch Logs `StartQuery`; timestamps for AgentCore, passed to the AWS SDK as its native timestamp type (`Date` in TypeScript).

**Errors.** Each language uses its own error types, but every failure belongs to one of the kinds in `data.json` at `errors` (types.md 2), and tests check the kind. A service error keeps the service's error code. Messages are language-defined unless a decision gives one in `data.json`.

**Logging.** "Logged" means written at warning level through the language's usual logger. Logs aren't part of the contract and aren't tested.

**Python-only parts.** Sections marked *Python only* apply only to the Python SDK; their tests have `"langs": ["python"]`. Everything else applies to every SDK.

**Concurrency.** Where a decision allows work to run concurrently, results are still reported in input order (V-58), and a limit such as `maxConcurrentScenarios` is a maximum, not a guarantee.

## How a decision is written

```markdown
### V-xx: Title
**Status:** accepted
**Rule:** what every SDK does.
**Why:** (optional) the reason, when it isn't obvious.
**Question:** (only when Status is question) what is unresolved, and who decides.
**Tests:** shared test ids, or `none (<reason>)` when a shared test can't check it.
```

- **Status** is `accepted` (decided; SDKs must follow it), `proposed` (written down and tested, but not yet agreed by the SDK owners; SDKs should follow it) or `question` (the rule describes the current behaviour, which may change once the question is answered).
- Ids are never reused or renumbered, so they aren't in order and some numbers are unused. Tests and code comments refer to them.
- A rule says what happens, not why an SDK used to do something else.

## Changing the spec

1. Edit or add the decision, and `data.json` if a value changes. A new decision takes the next unused id.
2. Change the test generators in `conformance/evaluation/tools/`, tag new tests with the decision id, and regenerate.
3. Run `python3 conformance/check_spec.py evaluation --fix-tests` to update the **Tests:** lines, then each SDK's runner.

Never edit a test only to make an SDK pass. If an SDK is right and the spec is wrong, change the spec first.
