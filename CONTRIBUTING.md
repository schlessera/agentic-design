# Contributing to Agentic Design

[Setup](#setup) · [Run your build](#run-your-build) · [Tests](#tests) · [Where code belongs](#where-code-belongs) · [Pull requests](#pull-requests)

Read the [architecture](docs/architecture.md) first if you want to change the service. Report a vulnerability [in private](SECURITY.md) and everything else as an [issue](https://github.com/schlessera/agentic-design/issues).

## Setup

You need Linux, macOS or WSL2 with:

- Node.js 22.18 or later with npm. CI uses Node.js 24.
- Git
- Stable Rust with `rustfmt` and `clippy`, and a C compiler
- Python 3.9 or later, for ZIP imports and exports

```sh
npm ci
npx playwright install chromium
cargo build --locked
npm run build
```

`cargo build` creates `target/debug/design`. `npm run build` creates Studio in `web/dist`. Repeat it after a change in `web/` or `sdk/`. The scripts and adapters are TypeScript that Node runs as it is, so they need no build.

## Run your build

Use a data directory of its own, so that your build does not meet the designs or the running service of your installed version:

```sh
export DESIGN_HOME="$(mktemp -d)"
target/debug/design open /path/to/a/trusted/project --trust
target/debug/design stop
```

Stop the service before you rebuild. A running service keeps the old code.

## Tests

**CI runs all of these for every pull request.** The job "All checks" passes only if every suite passed.

| Suite | Command | Also needs |
| --- | --- | --- |
| Format, lint, types | `cargo fmt --check`<br>`cargo clippy --locked --all-targets -- -D warnings`<br>`npm run typecheck` | |
| Rust | `cargo test --locked` | |
| Default | `npm test` | Chromium, the debug build |
| Explorers | `DESIGN_EXPLORER_TESTS=1 node scripts/test.ts --test-concurrency=2 tests/explorers*.test.ts tests/preview-warm.test.ts tests/scoped-design.test.ts` | Bun 1.4.4, network access |
| Containers | `DESIGN_CONTAINER_TESTS=1 node scripts/test.ts --test-concurrency=2 tests/container.test.ts tests/delivery-container.test.ts tests/network-build.test.ts tests/network-image.test.ts tests/remote-runner.test.ts` | Docker and the [preview image](packaging/README.md#optional-docker-build-isolation) |
| Packaged SDK | `DESIGN_REACT_EMBED_TESTS=1 node scripts/test.ts tests/embed-react.test.ts` | `npm run package`, which needs the Rust component `rust-docs`. Also a filled npm cache, see [the workflow](.github/workflows/checks.yml) |

`scripts/test.ts` runs the tests with a disposable home folder. It names the missing step if the build, Studio, the image or the package is not there. It fails if a test writes to your own design data.

```sh
# One file, or tests with a name
node scripts/test.ts tests/storage.test.ts
node scripts/test.ts --test-name-pattern="AC30"

# Half of the default suite, to run both halves next to each other
node scripts/test.ts --test-shard=1/2
```

Do not run `cargo build` while the tests run, because they use the binary that it replaces. A busy machine can make browser tests time out. Lower `--test-concurrency` before you look for another cause.

These checks are not part of a pull request:

| Check | Command | When |
| --- | --- | --- |
| Clean installation of the archive and the npm packages | `npm run package`, then `npm run package:npm:smoke` | Packaging changes. The release workflow runs them for four platforms |
| Brain Kit pilots | `npm run pilot -- CHECKOUT --trust`<br>`npm run pilot:v1 -- CHECKOUT --trust`<br>`npm run pilot:pi -- CHECKOUT --trust` | Changes of the complete workflow, of builds in large repositories, or of the Pi connection. They need Bun and a disposable checkout of [Brain Kit](https://github.com/schlessera/brain-kit) at `211bacc269cc864a5d32c57a52d5d903e2f08c66`. The agent is scripted, so they use no paid model access |
| macOS and WSL2 | [`scripts/mac-check.sh`](packaging/README.md#native-macos-release-check), [`scripts/wsl-check.cjs`](packaging/README.md#native-wsl2-release-check) | Before a release |

## Where code belongs

- **A new operation** is a handler and one row in the module for its area in [`src/api/`](src/api). It is closed to Studio until the row opens it. Add it to the MCP server in [`scripts/mcp.ts`](scripts/mcp.ts) if agents need it as a tool of its own.
- **Rust modules** have two layers without cycles. `tests/modules.test.ts` tells you which line breaks the rule.
- **A time limit** that two processes must agree on goes into [`scripts/limits.json`](scripts/limits.json).
- **A rule for one project** does not belong in the code. Use the [`preview` settings](packaging/README.md#preview-settings-for-a-project) of that project.
- **A status** is part of the saved format. Add it to [`src/status.rs`](src/status.rs) and never change the text of an existing one.
- **Stored data** must open in the release before yours. Workers and servers update one after another, and a person can go back to the older release.
- **The Docker image** is built by the updater of the release before yours. That updater accepts only a fixed list of files, so do not add new kinds of files to [`packaging/container/Dockerfile`](packaging/container/Dockerfile) without a plan for it.

## Pull requests

- Explain the problem and how you checked the solution. Keep one subject per pull request.
- Add a test that fails without the change. If the change meets an acceptance check of the [specification](docs/product-spec.md), put its number in the test name, such as `AC30 · …`.
- Add a line under **Unreleased** in the [changelog](CHANGELOG.md) if users can notice the change.
- Update the documentation in the same pull request.
- Keep private data out of issues, tests and screenshots, such as customer designs, tokens or local paths.

Contributions are licensed under the [Apache License 2.0](LICENSE). Maintainers publish releases with the [release runbook](packaging/release.md).
