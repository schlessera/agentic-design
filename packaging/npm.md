# Agentic Design

**A spatial design workspace driven by your coding agent.**  
Compare live UI directions built from your real React or Vue components, refine every state in place, and land one verified Git patch.

<p align="center">
  <img src="https://raw.githubusercontent.com/schlessera/agentic-design/main/assets/readme/hero.png" width="100%" alt="Agentic Design flow: source code and coding agent expand into live numbered UI alternatives (1a to 1d), combine selected parts into a locked direction (2b), and land as a verified Git patch">
</p>

## Requirements

- **Platforms:** macOS (`x64`, `arm64`) and glibc Linux (`x64`, `arm64`), including **WSL2** on Windows
- **Tools:** **Node.js 22.18+** (`24 LTS` recommended), npm, and **Git** (plus **Python 3.9+** for ZIP import/export)
- npm installs a prebuilt native Rust binary via optional dependencies. Keep optional dependencies enabled.

## Quick start in a project

Run the onboarding wizard from the root of a repository where your coding agent works:

```sh
npx @schlessera/agentic-design init
```

Choose your agents (**Codex / T3 Code**, **Claude Code**, **Pi**, or others), built-in skills, review mode, and feedback host, then review the diff before confirming. Reload your agent's instructions and ask it to explore live UI directions.

For automatic canvas feedback in **T3 Code** or **Pi**, run one of these in the same checkout:

```sh
npx @schlessera/agentic-design connect t3
npx @schlessera/agentic-design connect pi
```

## Global install or standalone Studio

For regular use, persistent agent listeners, or a private central workspace, install the `design` CLI globally:

```sh
npm install --global @schlessera/agentic-design
design setup
design studio
```

To try Studio without installing globally or adding project files, run `npx @schlessera/agentic-design setup` once and `npx @schlessera/agentic-design` to print a private link to the project chooser (only build projects you trust; Linux also needs Chromium's system libraries).

**Lifecycle commands:**
- `design doctor` verifies Chromium, skills, and listener status.
- `design connect mcp` prints optional stdio MCP registration details.
- `design update` refreshes managed skills after upgrading (stop listeners and run `design stop` before replacing the CLI).
- `design uninstall` removes managed project setup while keeping tasks intact (add `--global` for personal defaults).

## Private central Studio and hybrid workers

Share one central Studio across laptops and tablets over your own private HTTPS reverse proxy or Tailscale Serve. Share local checkout tasks from developer laptops over outbound worker connections while keeping code, Chromium, agents, and patch approval local, and optionally offload preview builds to Docker on the server per checkout.

Run `design server --help` or see the [private central workspace guide](https://github.com/schlessera/agentic-design/blob/main/packaging/server.md).

---

[Full README and screenshots](https://github.com/schlessera/agentic-design#readme) ·
[Installation and SDK guide](https://github.com/schlessera/agentic-design/blob/main/packaging/README.md) ·
[Connecting an agent](https://github.com/schlessera/agentic-design/blob/main/adapters/hosts/README.md) ·
[Apache-2.0 License](https://github.com/schlessera/agentic-design/blob/main/LICENSE)
