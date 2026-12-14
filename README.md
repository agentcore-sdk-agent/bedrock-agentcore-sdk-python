# Amazon Bedrock AgentCore SDKs

This repository holds the AgentCore SDKs for Python, TypeScript and Rust side by side, each with its full git history.

| Folder | SDK | Package | Imported from |
|---|---|---|---|
| [`python-sdk/`](python-sdk/) | Python | [`bedrock-agentcore`](https://pypi.org/project/bedrock-agentcore/) on PyPI | [`aws/bedrock-agentcore-sdk-python`](https://github.com/aws/bedrock-agentcore-sdk-python) at v1.30.0 |
| [`ts-sdk/`](ts-sdk/) | TypeScript | [`bedrock-agentcore`](https://www.npmjs.com/package/bedrock-agentcore) on npm | [`aws/bedrock-agentcore-sdk-typescript`](https://github.com/aws/bedrock-agentcore-sdk-typescript) at v0.6.0 |
| [`rust-sdk/`](rust-sdk/) | Rust | [`bedrock-agentcore`](https://crates.io/crates/bedrock-agentcore) on crates.io | [`aws/bedrock-agentcore-sdk-rust`](https://github.com/aws/bedrock-agentcore-sdk-rust) at v0.1.0 |

Each folder is a complete SDK, with its own README, build files, tests and contributing guide. Run each SDK's commands from inside its folder.

## History

- **All three histories are kept.** `git log --follow <file>` and `git blame -C <file>` reach each file's original commits.
- **Tags are prefixed by language:** `ts/v0.6.0` and `rust/v0.1.0`.
- **The Python files moved into `python-sdk/`** in a single commit, so the Python commits before it are unchanged.

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs each SDK's lint and unit tests, but only when a pull request or push changes that SDK's folder. The workflows inside each folder's own `.github/` are kept for reference; GitHub doesn't run them from there.

## Keeping up with the original repositories

Merge each one's changes into its folder:

```bash
git remote add upstream-python https://github.com/aws/bedrock-agentcore-sdk-python.git
git fetch upstream-python
git merge -X subtree=python-sdk upstream-python/main
```

Use the same commands with `ts-sdk` and `rust-sdk` and their repositories.

## Contributing

Read [`AGENTS.md`](AGENTS.md) first, then the `CONTRIBUTING.md` in the SDK you're changing.

## License

Apache License 2.0. See [`LICENSE`](LICENSE).
