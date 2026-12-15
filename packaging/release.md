# Publishing Agentic Design

Maintainer runbook for building, verifying, and publishing releases through the manual [Release workflow](../.github/workflows/release.yml).

> **Safety guard:** A Git push or tag alone publishes nothing. Keep the root `package.json` private and publish only the five generated npm archives.

---

## 1. Build and verify artifacts

1. **Bump versions in lockstep** across `package.json`, `package-lock.json`, `Cargo.toml`, and `Cargo.lock`.
   - Prerelease versions (such as `0.4.0-rc.1`) publish to the npm `next` dist-tag and create a GitHub prerelease.
   - Stable versions target npm `latest`.
2. **Run a dry-run verification build.** In GitHub Actions, trigger **Release** manually with the **version field left blank**. The workflow compiles Rust natively across all four targets (Linux and macOS on `x64` and `arm64`; WSL2 uses Linux packages), checks each standalone archive, installs the shared JS CLI from an isolated npm registry, verifies the selected native binary matches the archive byte for byte, and exercises MCP and Chromium.
3. **Check artifact checksums** after all four verification jobs finish. Download and unpack the `release` artifact (4 standalone archives, 1 source archive, 5 npm `.tgz` packages, and 2 checksum lists), then verify on Linux:

```sh
sha256sum --check SHA256SUMS
sha256sum --check npm-SHA256SUMS
```

> GitHub Actions does not cover WSL2 Windows interop, macOS code signing, or notarization. Run the [native macOS and WSL2 checks](README.md#native-macos-release-check) separately when needed.

---

## 2. One-time publication setup

1. **Repository environment and npm scope.** Confirm publish permissions on the `@schlessera` npm scope and create a GitHub environment named `release` with a required reviewer and deployment restricted to `main` before running any versioned release.
2. **Initial manual bootstrap (if package names do not yet exist on npm).** Start a versioned workflow run and leave the `release` environment approval pending. Download and verify that exact run's artifact, then publish the four native `.tgz` packages first, followed by the shared CLI (`TAG` is `next` or `latest`; keep the exact tarballs for retries):
   ```sh
   npm publish ./FILE.tgz --access public --tag TAG
   ```
3. **Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)** for all five packages below (GitHub Actions, owner `schlessera`, repo `agentic-design`, workflow `release.yml`, environment `release`, direct publishing permission; check npm's activation window). OIDC provenance removes the need for long-lived npm tokens:
   - `@schlessera/agentic-design-linux-x64`
   - `@schlessera/agentic-design-linux-arm64`
   - `@schlessera/agentic-design-darwin-x64`
   - `@schlessera/agentic-design-darwin-arm64`
   - `@schlessera/agentic-design`

---

## 3. Publish and recover

- **Publish:** Run **Release** on `main` and enter the exact version **without** a leading `v`. Verify the commit, test results, and checksums before approving the `release` environment. The workflow validates any existing tag, publishes the four native packages before the CLI, and creates the GitHub release at that commit with standalone archives, source, and `SHA256SUMS`.
- **Recover from a partial failure:** Rerun **only** the failed publish job against its original artifacts. Because npm versions are immutable, the workflow skips packages whose published SHA-512 integrity matches and aborts on any mismatch. Inspect any draft GitHub release before retrying; an incorrect published version requires bumping to a new version number.
