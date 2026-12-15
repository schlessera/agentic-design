# Publishing Agentic Design

The [Release workflow](../.github/workflows/release.yml) runs manually. A push or tag alone publishes nothing. Keep the root npm package private. Only publish the five generated npm archives.

## Build and test

**A1** Match the version in `package.json`, `package-lock.json`, `Cargo.toml` and `Cargo.lock`. Use a prerelease version such as `0.1.0-rc.1` to target the npm `next` tag and a GitHub prerelease. Stable versions target `latest`.

**A2** In GitHub Actions, run **Release** with the version field blank. The workflow builds Rust natively on Linux and macOS, each on x64 and arm64. WSL2 uses Linux packages. Each platform checks its standalone installation. All four then install the same JavaScript CLI from an isolated npm registry, compare their selected binary with the archive and exercise MCP and Chromium.

**A3** Wait for all four verification jobs before using the `release` artifact. It contains four standalone archives, a source archive, five npm packages and two checksum files. On Linux, check both lists in the extracted artifact directory.

```sh
sha256sum --check SHA256SUMS
sha256sum --check npm-SHA256SUMS
```

These jobs do not validate WSL2 interop, macOS signing or notarization. See the [native checks](README.md#native-macos-release-check).

## First publication

**A4** Confirm publish rights to the npm scope `@schlessera`. Configure a GitHub environment named `release` with a required reviewer and deployment restricted to `main` before using a nonempty version. Environment protection is a repository setting.

**A5** If the package names need an initial manual publication, start the versioned run described below and leave the environment approval pending. Download and verify the **same run's** artifact. An authorized npm maintainer can publish the four native `.tgz` files first, followed by the shared CLI. Use `npm publish ./FILE.tgz --access public --tag TAG` for each, replacing `TAG` with `next` for a prerelease or `latest` for a stable release. Each command makes that package version public immediately. Keep those exact files for any retry.

**A6** Set up [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for the following five packages. Select GitHub Actions, owner `schlessera`, repository `agentic-design`, workflow filename `release.yml`, environment `release` and direct publishing permission. Bindings are per package. Check npm's activation deadline when configuring them. The workflow uses OIDC with provenance and needs no long-lived npm token.

- `@schlessera/agentic-design-linux-x64`
- `@schlessera/agentic-design-linux-arm64`
- `@schlessera/agentic-design-darwin-x64`
- `@schlessera/agentic-design-darwin-arm64`
- `@schlessera/agentic-design`

## Publish or retry

**A7** Run **Release** on `main` and enter the exact version without a leading `v`. Confirm the commit, verification results and checksums before approving the `release` environment. The job checks any existing Git tag, publishes the native packages before the CLI, then creates the GitHub release at that commit with the standalone archives, source and `SHA256SUMS`.

**A8** If publication fails partway, rerun only the failed publish job with its original artifacts. npm versions are immutable. The job skips versions with matching SHA-512 integrity and stops before publishing anything else on a mismatch. Inspect any existing GitHub draft before retrying. An incorrect published version needs a new version.
