# Agent Development Guide - Amazon Bedrock AgentCore SDKs

This document guides AI agents working in the AgentCore SDK monorepo. It is organized by task. Each SDK also has its own
`AGENTS.md`, which takes precedence for anything specific to that SDK.

## Context

### Monorepo layout

```
├── python-sdk/         # Python SDK (uv) — see python-sdk/AGENTS.md
├── ts-sdk/             # TypeScript SDK (npm) — see ts-sdk/AGENTS.md
├── rust-sdk/           # Rust SDK (cargo) — see rust-sdk/AGENTS.md
├── spec/               # Shared behaviour specs, one folder per feature area (spec/<area>/)
├── conformance/        # Shared tests generated from the specs, and a runner per SDK
└── .github/workflows/  # CI (ci.yml is the merge gate)
```

Determine which SDK you're working in and follow its conventions. Each folder is a complete project: its build files,
lock file, tests and contributing guide live inside it, not at the root.

## Writing code

- **Code conventions:** follow the SDK's own `AGENTS.md` and `CONTRIBUTING.md`. They define the style, patterns and
  layout for that language.
- **Run commands from inside the SDK's folder,** never from the repo root.
- **Change only the folders the task needs.** A change to one SDK doesn't touch the others unless the task calls for it.
- **Branching:** `git checkout -b agent-tasks/{ISSUE_NUMBER}`
- **Commits:** use [conventional commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `refactor:`,
  `docs:`, and so on), with the SDK as the scope when the change is SDK-specific, for example `fix(python): ...`.
- **CI:** the `ci.yml` merge gate detects which SDK folders changed and runs only their checks.

### Cross-SDK conventions

The SDKs aim for parity in _concepts, names and behaviour_, not identical code.

- **Names match, re-cased to the language's idiom:** `snake_case` in Python and Rust, `camelCase` in TypeScript, with
  type names in `PascalCase` everywhere.
- **Wire formats are shared.** Field names exchanged with the AgentCore service keep their wire form in every SDK, and
  data one SDK writes must be readable by the others.
- **Customer-visible behaviour matches:** HTTP status codes and response shapes, environment variable names, defaults
  and error kinds. Where an SDK deliberately differs, say so in the PR and record it in that SDK's docs.
- **A change to shared behaviour covers every SDK that has the feature,** in the same PR where practical. If it can't,
  open an issue for each SDK left behind and link it from the PR.

### Features with a spec

Some feature areas have a spec in `spec/<area>/` (Markdown rules with decision ids `V-xx`, plus `data.json`) and shared
tests in `conformance/<area>/`. For those:

- **The spec is the source of truth, not the Python code.** Implement from the spec. Python differs from the spec in
  places; `conformance/README.md` lists them. Don't copy those differences, and don't port Python's tests as the
  reference.
- **Don't edit `spec/` or `conformance/` in an implementation PR.** That includes the test runners and fakes. If a rule
  looks wrong, two rules conflict, or a test seems impossible to pass, stop and comment on the issue, citing the
  decision id. Spec changes go in their own PR.
- **Report the shared tests in every PR.** Run the SDK's runner and `conformance/<area>/check.py --lang <sdk>` (see
  `conformance/README.md`), and paste the summary line, with the ids of any tests still failing.

## Testing

Follow the SDK's own testing guide. Run its checks from inside its folder before every commit:

| SDK | Commands |
|---|---|
| Python | `uv sync --dev`, then `uv run ruff check .`, `uv run ruff format --check .`, `uv run pytest tests/` |
| TypeScript | `npm ci`, then `npm run lint`, `npm run type-check:all`, `npm test` |
| Rust | `just build test check` |

For a feature with a spec, also run its shared tests (see [Features with a spec](#features-with-a-spec)).

Don't open a PR with known lint, type or test failures. Shared tests for parts of a feature that a later issue covers
may still fail; list them in the PR.

## Creating PRs

The person who asked for the change is accountable for everything submitted on their behalf. A small, focused change
they fully understand is the best predictor of a fast review.

- **Understand before you submit.** Be able to explain why every line works. If you produced code you can't explain
  plainly, simplify it before opening the PR.
- **Keep it small and focused.** One logical change per PR. Don't pad the change with drive-by reformatting, unrelated
  refactors or speculative abstractions.
- **Open an issue first for anything significant,** so maintainers can agree on the approach before time is invested.
- **Verify before opening.** Run the checks for every SDK you changed (see [Testing](#testing)).
- **Exercise the change, don't just rely on the gate.** Automated checks confirm the code is valid, not that the feature
  works. Run the behaviour end to end, with a script, a REPL snippet or an example, including edge cases. If you can't
  exercise it (for example, it needs AWS resources), say so in the PR rather than implying it was tested.
- **Describe the change:** what changed, why, and how you tested it, including the commands you ran and their results.
- **Self-review the diff** as if you were the reviewer.
- **Never merge.** A maintainer reviews and merges every PR.
