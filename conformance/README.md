# Shared tests

Tests that every SDK must pass, written once as data. The behaviour they check is defined in [`../spec/`](../spec/):

- `spec/<area>.md`: the rules, as numbered decisions (`V-01`, …) with the reason for each. This is the file to read and review.
- `spec/<area>.data.json`: the values the rules refer to (limits, queries, operation lists, waiter statuses, error kinds, defaults). The test generators read it.

```
spec/
├── evaluation.md                    # Evaluation rules (decisions)
├── evaluation.data.json             # Evaluation values
└── evaluation.simulator-prompt.j2   # the simulated actor's built-in prompt, shipped unchanged by every SDK
conformance/
├── check_spec.py                    # checks that a spec and its tests agree (runs in CI)
├── evaluation/
│   ├── *.vectors.json               #   the tests, one file per suite (see below)
│   ├── check.py                     #   compares an SDK's results with the tests
│   └── tools/                       #   generators, fakes for AWS and the clock, OpenTelemetry fixtures
└── runners/                         # one runner per SDK and area; it feeds the tests to that SDK's public API
    └── python/evaluation.py
```

Every test lists the decisions it checks in `decisions`, and every decision in the Markdown ends with a `**Tests:**` line naming its tests. `python3 conformance/check_spec.py evaluation` fails if a test has no decision, names one that doesn't exist, a decision has no tests, or a `**Tests:**` line is out of date; `--fix-tests` rewrites those lines.

## Evaluation

| Suite | Tests | What it checks | Spec section |
|---|---|---|---|
| `adot` | 22 | Converting agent traces (Strands spans) to ADOT documents | 2 |
| `client` | 23 | `EvaluationClient.run` requests and results; pass-through calls on all three clients | 3, 5 |
| `wait` | 21 | The "…AndWait" helpers of all three clients | 5 |
| `code_evaluator` | 11 | The code-based evaluator's Lambda contract | 6 |
| `runner` | 7 | The on-demand dataset runner | 9 |
| `collector` | 8 | Collecting spans from CloudWatch Logs | 4 |
| `dataset` | 14 | Dataset files and datasets from the dataset service | 7 |
| `scenario` | 17 | Running predefined and simulated scenarios, the simulated actor and its prompt | 8 |
| `batch` | 24 | The batch evaluation runner | 10 |

Run against the Python SDK, from `python-sdk/`:

```bash
uv run python ../conformance/runners/python/evaluation.py > /tmp/evaluation-results.json
uv run python ../conformance/evaluation/check.py "Python SDK" /tmp/evaluation-results.json
```

Today the Python SDK passes 136 of 147. The 11 failures are places where the spec decides differently from current Python:

| Test | Decision | Behaviour today |
|---|---|---|
| C15 | V-11 | A failed evaluator lookup silently falls back to the SESSION level |
| C19 | V-23 | `list_dataset_generations` can't be called |
| W06 | V-16 | The timeout message order varies between runs |
| E11 | V-20 | Success responses include `null` error fields |
| K08 | V-39 | The session id goes into the CloudWatch query unescaped |
| D10 | V-42 | A scenario without `scenario_id` raises `KeyError` |
| S07, B02 | V-57 | Structured values become JSON with spaces and `\u` escapes |
| S16, S17 | V-51 | A custom actor prompt gets `actor_goal`, printed as a Python dict |
| B08 | V-58 | Batch sessions and failures are listed in completion order |

The TypeScript and Rust SDKs have no Evaluation support yet, so they have no runner. When an SDK adds it, add `runners/<lang>/evaluation.*` following the contract below, and run `check.py` with `--lang ts` or `--lang rust`.

## Writing a runner

A runner reads every `evaluation/<suite>.vectors.json`, drives the SDK's **public API** with the fakes described here, and writes one JSON file: `{"<suite>": [{"id": "<test id>", "actual": <output>}, ...], ...}`. Leave out tests whose `langs` list doesn't include your language.

### Test files

`{"suite": "<name>", "vectors": [<test>, ...]}`. Every test has `id`, `decisions`, `why` (a one-line description), optional `langs`, its inputs, and `expect`. The inputs of each suite are the fields used in its generator (`tools/build_*_vectors.py`); the Python runner shows how each maps to the API.

### Neutral form

Outputs are compared in a neutral form, so they don't depend on a language's naming:

- **SDK objects** (results, parsed datasets, parsed Lambda events): camelCase field names as in the spec's API surface, with unset fields left out. A scenario in a dataset has `"type": "predefined"` or `"simulated"`.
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
| Simulated actor (`scenario` tests of kind `simulated`, `batch`) | Replaces the actor: records `{initialQuery, maxTurns}` as `actorInit` and each call as `{"opening": true}` or `{"act": <text>}`; returns `actor.opening` or the next item of `actor.acts`. |
| LLM (`scenario` tests of kind `actor`) | Replaces the actor's model: records the starting history (`[{role, text}]`) and each prompt (`llmPrompts`); returns the next item of `llm` as the structured reply. |
| HTTP download (`dataset` tests) | `downloads[url]` is the body, or `{"status": code}` for an HTTP error. Downloaded URLs are recorded. |

## Rules

- Don't edit a test to make an SDK pass. Change the spec first, with a decision, then the test.
- To change behaviour: edit the decision in `spec/<area>.md` (and the value in `spec/<area>.data.json` if it changes), regenerate the tests with `tools/build_*_vectors.py` from `python-sdk/`, run `check_spec.py --fix-tests`, then each SDK's runner.
- Expected values are written by hand from the spec, except the `adot` suite's, which were recorded from the Python SDK and reviewed against V-01 to V-08 and V-32 to V-33, and the built-in prompt text, which is rendered from the spec's own template.
