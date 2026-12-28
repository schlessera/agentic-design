// Import first to give this test process, and every host it starts, its own
// data folder. Deliberate failures then stay out of the developer's diagnostics.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = process.env.DESIGN_HOME = mkdtempSync(join(tmpdir(), "design-hosts-"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
