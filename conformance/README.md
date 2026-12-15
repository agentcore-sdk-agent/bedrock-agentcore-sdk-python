# Shared tests

Tests that every SDK must pass, written once as data. The behaviour they check is defined in [`../spec/`](../spec/):

- `spec/<area>/*.md`: the rules, as numbered decisions (`V-01`, …), each with a status. Start with `spec/<area>/README.md`.
- `spec/<area>/data.json`: the values the rules refer to (limits, queries, operation lists, waiter statuses, error kinds, defaults). The test generators read it.

```
spec/evaluation/
├── README.md            # scope, layers, conventions, decision format
├── types.md             # types, error kinds, dependency interfaces
├── core.md              # pure functions
├── workflows.md         # loops, waits and calls over the dependency interfaces
├── api.md               # public classes, pass-through operations, region, endpoints, user agent
├── data.json            # values
└── simulator-prompt.j2  # the simulated actor's built-in prompt (Python only)
conformance/
├── check_spec.py                    # checks that a spec and its tests agree (runs in CI)
├── evaluation/
│   ├── *.vectors.json               #   the tests, one file per suite (see below)
│   ├── check.py                     #   compares an SDK's results with the tests
│   └── tools/                       #   generators, fakes for AWS and the clock, OpenTelemetry fixtures
└── runners/                         # one runner per SDK and area; it feeds the tests to that SDK's public API
    └── python/evaluation.py
```

Every test lists the decisions it checks in `decisions`, and every decision in the Markdown ends with a `**Tests:**` line naming its tests. `python3 conformance/check_spec.py evaluation` fails if a test has no decision, names one that doesn't exist, a decision has no status or no tests (unless it says `none (<reason>)`), or a `**Tests:**` line is out of date; `--fix-tests` rewrites those lines.

## Evaluation

| Suite | Tests | What it checks | Spec |
|---|---|---|---|
| `adot` | 23 | Converting agent traces (Strands spans) to ADOT documents | core 1 |
| `client` | 23 | `EvaluationClient.run` requests and results; pass-through calls on all three clients | core 2, workflows 1, api |
| `wait` | 24 | The "…AndWait" helpers of all three clients | workflows 3 |
| `code_evaluator` | 11 | The code-based evaluator's Lambda contract | core 4 |
| `runner` | 10 | The on-demand dataset runner | workflows 6 |
| `collector` | 9 | Collecting spans from CloudWatch Logs | workflows 2 |
| `dataset` | 18 | Dataset files and datasets from the dataset service | core 3, workflows 4 |
| `scenario` | 19 | Running predefined scenarios; simulated scenarios, the actor and its prompt (Python only) | core 6, workflows 5 and 8 |
| `batch` | 26 | The batch evaluation runner | core 5, workflows 7 |

Run against the Python SDK, from `python-sdk/`:

```bash
uv run python ../conformance/runners/python/evaluation.py > /tmp/evaluation-results.json
uv run python ../conformance/evaluation/check.py "Python SDK" /tmp/evaluation-results.json
```

## SDK status

The spec says what every SDK must do; this section says where each SDK is today. A failing test is a place where that SDK differs from the spec, and is fixed in the SDK, not in the test.

| SDK | Result |
|---|---|
| Python | 140 of 160 pass |
| TypeScript | no Evaluation support yet; will run the shared tests and V-68's, not the Python-only ones |
| Rust | no Evaluation support yet; same as TypeScript |

Simulation (simulated scenarios, the actor, its prompt) is Python only; those tests have `"langs": ["python"]`, and TypeScript and Rust instead get V-68's tests (`"langs": ["ts", "rust"]`), which expect `Unsupported`.

Python's 20 failures:

| Tests | Decision | Python today |
|---|---|---|
| C15 | V-11 | A failed evaluator lookup silently falls back to the SESSION level, and the fallback is cached |
| C19 | V-23 | The allow-list has the typo `list_dataset_generation`, so `list_dataset_generations` can't be called |
| W06 | V-16 | A multi-status timeout message prints a set, so its order varies between runs |
| W22 | V-16 | Online evaluation config waiters don't treat `ERROR` as a failure, so they wait until the timeout |
| W23, W24 | V-16 | Batch evaluation and recommendation waiters don't treat `DELETING` as a failure |
| E11 | V-20 | Success responses include `null` error fields (`model_dump()`) |
| R09 | V-25 | The on-demand runner calls `Evaluate` with no spans when a scenario's collector returns none |
| K08 | V-39 | The session id goes into the CloudWatch query unescaped |
| K09 | V-37 | `Cancelled` and `Timeout` query statuses keep being polled until attempts run out |
| D10, D16, D17, D18 | V-42 | A missing `scenario_id`, a missing `scenarios` key, `turns: null` and a turn without `input` raise `KeyError` or `TypeError` |
| S07, S18, B02 | V-57 | Structured values become JSON with spaces and `\u` escapes; lists, numbers, booleans and `null` are printed with `str()` |
| S16, S17 | V-51 | A custom actor prompt gets `actor_goal` instead of `goal`, printed as a Python dict |
| B08 | V-58 | Batch sessions and failures are listed in completion order |

Decisions with status `question` (V-06, V-07, V-08, V-19) record the current behaviour pending answers from the service team; their tests may change when those are answered.

The TypeScript and Rust SDKs have no Evaluation support yet, so they have no runner. When an SDK adds it, add `runners/<lang>/evaluation.*` following the contract below, and run `check.py` with `--lang ts` or `--lang rust`.

## Writing a runner

A runner reads every `evaluation/<suite>.vectors.json`, drives the SDK's **public API** with the fakes described here, and writes one JSON file: `{"<suite>": [{"id": "<test id>", "actual": <output>}, ...], ...}`. Leave out tests whose `langs` list doesn't include your language.

### Test files

`{"suite": "<name>", "vectors": [<test>, ...]}`. Every test has `id`, `decisions`, `why` (a one-line description), optional `langs`, its inputs, and `expect`. The inputs of each suite are the fields used in its generator (`tools/build_*_vectors.py`); the Python runner shows how each maps to the API.

### Neutral form

Outputs are compared in a neutral form, so they don't depend on a language's naming:

- **SDK objects** (results, parsed datasets, parsed Lambda events): camelCase field names as in `spec/evaluation/types.md`, with unset fields left out. A scenario in a dataset has `"type": "predefined"` or `"simulated"`.
- **Service calls**: `{"op": "<Operation>", "params": {<request, wire names>}}`, in call order. Timestamps in requests are ISO-8601 UTC strings (`2026-01-01T00:00:03Z`), except CloudWatch Logs `startTime`/`endTime`, which are epoch seconds.
- **Generated session ids** (`<scenarioId>-<uuid4>`) are written as `{session:<scenarioId>}` everywhere they appear.
- **Errors**: `{"error": "<kind>"}` with a kind from `errors` in the data file; `ServiceError:<Code>` for AWS errors; `Timeout` adds `message`; `Failed` adds `status`.
- **Sleeps**: the list of every sleep the SDK asked for, in seconds, in order.

### Comparison

`check.py` asserts only the top-level keys in `expect`; inside them, values must match exactly (numbers compare by value). `"$any"` matches anything; `"$greeting"` matches any string in `scenarios.greetings`. In the `runner` suite, `evaluateCalls` compare as a multiset, since scenarios run concurrently. In `code_evaluator`, `null` fields in a response are ignored unless the test sets `strictNulls` (V-20).

### Fakes

| Fake | Behaviour |
|---|---|
| AWS services | One fake stands in for every client (data plane, control plane, CloudWatch Logs) and records each call. `GetEvaluator` returns `{"level": levels[id]}`, or raises if the entry is `{"error": code}`. `Evaluate` returns `{"evaluationResults": [{"evaluatorId", "targets": <traceIds, spanIds or "SESSION">}]}`, or `{}` when `evaluateMode` is `"empty"`; `evaluateErrors` raises by 0-based `Evaluate` call index or by evaluator id. Every other operation returns the next item of `responses[op]` (the last item repeats); an item `{"error": code}` raises an AWS error with that code. An operation not in `responses` is a test failure. |
| Clock | Monotonic time starts at an arbitrary value; each sleep advances it and is recorded instead of waiting. Wall-clock time: the *k*-th reading (from 0) is `2026-01-01T00:00:00Z` + *k* seconds. Sleeps from the invoker's `invokeDelays` are real, so concurrency is real. |
| Agent invoker | Records `{payload, sessionId}` per call. A payload of `"FAIL"` raises an error with the text `agent failed on FAIL`. Otherwise it returns the next item of `agentReplies`, or `"ok"`. It waits `invokeDelays[scenarioId]` real seconds first. |
| Simulated actor, Python only (`scenario` tests of kind `simulated`, `batch`) | Replaces the actor: records `{initialQuery, maxTurns}` as `actorInit` and each call as `{"opening": true}` or `{"act": <text>}`; returns `actor.opening` or the next item of `actor.acts`. |
| LLM, Python only (`scenario` tests of kind `actor`) | Replaces the actor's model: records the starting history (`[{role, text}]`) and each prompt (`llmPrompts`); returns the next item of `llm` as the structured reply. |
| HTTP download (`dataset` tests) | `downloads[url]` is the body, or `{"status": code}` for an HTTP error. Downloaded URLs are recorded. |

## Rules

- Don't edit a test to make an SDK pass. Change the spec first, with a decision, then the test.
- To change behaviour: edit the decision in `spec/<area>/*.md` (and the value in `spec/<area>/data.json` if it changes), regenerate the tests with `tools/build_*_vectors.py` from `python-sdk/`, run `check_spec.py --fix-tests`, then each SDK's runner.
- Expected values are written by hand from the spec, except the `adot` suite's, which were recorded from the Python SDK and reviewed against core.md section 1, and the built-in prompt text, which is rendered from the spec's own template.
