# Security

## Report a vulnerability

**Report it in private: [open a private report on GitHub](https://github.com/schlessera/agentic-design/security/advisories/new).** Do not open a public issue or pull request for it.

Include the version (`design --version`), the operating system, the steps, and what an attacker gains. Use a sample project and remove tokens, pairing links and private designs. `design logs` contains no design text, but check its output before you attach it.

## Supported versions

Only the [latest release](https://github.com/schlessera/agentic-design/releases/latest) gets security fixes. Update with `design server upgrade` or a new installation, see [packaging](packaging/README.md#data-directory-and-clean-upgrades).

## What the tool trusts

Agentic Design runs the code of your project. These are the limits that it is meant to keep. A way around one of them is a vulnerability.

| Part | Expected behavior |
| --- | --- |
| Checkout | Work happens in copies. The checkout changes only when the reviewer applies or undoes a patch, or accepts the project setup |
| Local service | It listens on `127.0.0.1` only. Every operation needs a token. A browser session reaches only the operations and the task that it was paired for |
| Previews | Each preview has its own origin and never gets a token. It cannot read Studio or another preview |
| Container builds | Installation, build and checks see only the source copy and the output folder. They run without extra privileges |
| Private server | Only paired devices get access, and only to selected operations. A device can be revoked. A worker applies patches only after confirmation on the worker itself |
| Reviewer decisions | The operations and MCP tools that an agent calls cannot apply a patch or take another decision that is reserved for the reviewer |
| Secrets | `.env` files are not copied into a design. Diagnostic logs contain no user text and no paths |
| Imports | Archives and captured pages are data. They cannot write outside their folder |

These are known properties and not vulnerabilities:

- **A native build runs project code with your permissions.** Open only checkouts that you trust, or select Docker. Docker does not isolate Chromium or your coding agent.
- Other programs of the same user can read the data directory and the service token. This includes a coding agent with a shell, which could also imitate a confirmation in the terminal. Limit what your agent may run if you need more than its cooperation.
- Records for `design ci` are unsigned. They report what a reviewer stated and do not prove it.
- The private server is made for a private network. [Do not publish it on the internet](packaging/server.md#connect-across-a-private-network).
