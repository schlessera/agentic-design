# Agentic Design

Use your coding agent to explore real UI alternatives, compare them on a local canvas and turn a chosen direction into a reviewable patch.

Use Node.js 22.18+ (24 LTS recommended), npm and Git on macOS or glibc Linux, including WSL2. Supported architectures are x64 and arm64. npm selects a prebuilt Rust binary through optional dependencies. Keep optional dependencies enabled.

```sh
npx @schlessera/agentic-design setup
npx @schlessera/agentic-design
```

Open the private link printed in the terminal. Choose **Start from scratch** or **Open checkout**. Only run builds from projects you trust. Setup installs Playwright Chromium for previews and captures. Linux also needs the browser system libraries. ZIP import and export need Python 3.9+.

For regular use or a persistent agent connection, install the CLI on your PATH.

```sh
npm install --global @schlessera/agentic-design
design setup
design studio
```

Run `design --help` for commands and `design runtime` to locate the SDK and agent adapters. The npm adapters use the `.js` extension. For local stdio MCP use `design mcp`. Stop listeners and run `design stop` before updating.

[Usage and examples](https://github.com/schlessera/agentic-design#readme) · [Installation](https://github.com/schlessera/agentic-design/blob/main/packaging/README.md)
