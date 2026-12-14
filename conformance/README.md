# Shared tests

Tests that every SDK must pass, written once as data. The behaviour they check is defined in [`../spec/`](../spec/).

```
conformance/
├── evaluation/                 # Evaluation: spec/evaluation.spec.json
│   ├── *.vectors.json          #   the tests, in five suites (see below)
│   ├── check.py                #   compares an SDK's results with the tests
│   └── tools/                  #   fakes for AWS and the clock, OpenTelemetry fixtures, generators
└── runners/                    # one runner per SDK and area; it feeds the tests to that SDK's public API
    └── python/evaluation.py
```

## Evaluation

| Suite | Tests | What it checks |
|---|---|---|
| `adot` | 22 | Converting agent traces (Strands spans) to the ADOT format the service reads |
| `client` | 20 | The AWS requests `EvaluationClient` sends, and what it returns |
| `wait` | 13 | The `*_and_wait` helpers: polling, success, failure and timeout |
| `code_evaluator` | 11 | The input and output contract of a code-based evaluator |
| `runner` | 5 | The on-demand dataset runner: invoke the agent, collect spans, evaluate |

Each test names the spec decision it checks (`V-01` … `V-23`).

Run against the Python SDK, from `python-sdk/`:

```bash
uv run python ../conformance/runners/python/evaluation.py > /tmp/evaluation-results.json
uv run python ../conformance/evaluation/check.py "Python SDK" /tmp/evaluation-results.json
```

Today the Python SDK passes 67 of 71. The four failures are Python bugs the spec decides differently:

| Test | Decision | Behaviour today |
|---|---|---|
| C15 | V-11 | A failed evaluator lookup silently falls back to the SESSION level |
| C19 | V-23 | `list_dataset_generations` can't be called |
| W06 | V-16 | The timeout message order varies between runs |
| E11 | V-20 | Success responses include `null` error fields |

The TypeScript and Rust SDKs have no Evaluation support yet, so they have no runner. When an SDK adds it, add `runners/<lang>/evaluation.*` that writes the same results format, and run `check.py` with `--lang ts` or `--lang rust`.

## Rules

- Don't edit a test to make an SDK pass. Change the spec first, with a decision, then the test.
- A test asserts only the keys in its `expect`, so SDK-specific extras don't fail it.
