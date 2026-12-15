# Agentic Design

Use your coding agent to explore real UI alternatives, compare them on a local canvas and turn a chosen direction into a reviewable patch.

Use Node.js 22.18+ (24 LTS recommended), npm and Git on macOS or glibc Linux, including WSL2. Supported architectures are x64 and arm64. npm selects a prebuilt Rust binary through optional dependencies. Keep optional dependencies enabled.

```sh
npx @schlessera/agentic-design init
```

Run the wizard from your checkout. Choose agents, project or personal skills, visual review settings and feedback. Review the diff before applying. Reload the agent's instructions, then ask it to explore a design. For automatic feedback, run `npx @schlessera/agentic-design connect t3` or `npx @schlessera/agentic-design connect pi` in the same checkout.

To try Studio without project setup, run `npx @schlessera/agentic-design setup` and then `npx @schlessera/agentic-design`. Open the private link and choose **Start from scratch** or **Open checkout**. Only run builds from projects you trust. Setup installs Playwright Chromium for previews and captures. Linux also needs the browser system libraries. ZIP import and export need Python 3.9+.

For regular use or a persistent agent connection, install the CLI on your PATH.

```sh
npm install --global @schlessera/agentic-design
design init
design doctor
```

Run `design studio` for the canvas and `design connect mcp` for optional MCP registration. Stop listeners and run `design stop` before upgrading the CLI. Use `design update` to refresh the selected skills and `design uninstall` to remove managed project setup. Add `--global` for the personal scope.

For a central workspace, run `design server --help`. The [private server guide](https://github.com/schlessera/agentic-design/blob/main/packaging/server.md) covers pairing, HTTPS, Linux user services and updates initiated by the server or a worker.

[Usage and examples](https://github.com/schlessera/agentic-design#readme) · [Installation](https://github.com/schlessera/agentic-design/blob/main/packaging/README.md)
