# Shared tests

Tests that every SDK must pass, written once as data. The behaviour they check is defined in [`../spec/`](../spec/), in two files per area:

- `spec/<area>.md`: the rules, as numbered decisions (`V-01`, …) with the reason for each. This is the file to read and review.
- `spec/<area>.data.json`: the values the rules refer to (limits, event names, operation lists, waiter statuses, error kinds). The test generators read it.

```
spec/
├── evaluation.md               # Evaluation rules (decisions)
└── evaluation.data.json        # Evaluation values
conformance/
├── check_spec.py               # checks that a spec and its tests agree (runs in CI)
├── evaluation/
│   ├── *.vectors.json          #   the tests, in five suites (see below)
│   ├── check.py                #   compares an SDK's results with the tests
│   └── tools/                  #   fakes for AWS and the clock, OpenTelemetry fixtures, generators
└── runners/                    # one runner per SDK and area; it feeds the tests to that SDK's public API
    └── python/evaluation.py
```

Every test lists the decisions it checks in `decisions`, and every decision in the Markdown ends with a `**Tests:**` line naming its tests. `python3 conformance/check_spec.py evaluation` fails if a test has no decision, names one that doesn't exist, a decision has no tests, or a `**Tests:**` line is out of date.

## Evaluation

| Suite | Tests | What it checks |
|---|---|---|
| `adot` | 22 | Converting agent traces (Strands spans) to the ADOT format the service reads |
| `client` | 20 | The AWS requests `EvaluationClient` sends, and what it returns |
| `wait` | 13 | The `*_and_wait` helpers: polling, success, failure and timeout |
| `code_evaluator` | 11 | The input and output contract of a code-based evaluator |
| `runner` | 5 | The on-demand dataset runner: invoke the agent, collect spans, evaluate |

There are 33 decisions. Ids are stable and never renumbered, so they aren't in order in `evaluation.md`.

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
- To change behaviour: edit the decision in `spec/<area>.md` (and the value in `spec/<area>.data.json` if it changes), regenerate the tests with `tools/build_*_vectors.py` from `python-sdk/`, update the `**Tests:**` lines, then run `check_spec.py` and each SDK's runner.
- The `adot` expected outputs are recorded from the Python SDK and reviewed; the others are written by hand from the spec.
- A test asserts only the keys in its `expect`, so SDK-specific extras don't fail it.
