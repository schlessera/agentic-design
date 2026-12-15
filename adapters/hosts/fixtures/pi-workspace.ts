// A local RPC peer for service tests. Load the production extension but never
// run a Pi executable, subscribe to a model, or execute a received message.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import designPi from "../pi.ts";

const extension = fileURLToPath(new URL("../pi.ts", import.meta.url));
assert.deepEqual(process.argv.slice(2), ["--mode", "rpc", "--extension", extension, "--no-session"]);
const dir = process.env.DESIGN_HOME!;
const pid = process.pid;
const sessionId = randomUUID();
const behavior = join(dir, "test-behavior");
const mode = existsSync(behavior) ? readFileSync(behavior, "utf8") : "";
writeFileSync(join(dir, "launch"), JSON.stringify({ pid, sessionId, checkout: process.cwd(), bin: process.env.DESIGN_BIN }));

type Pi = Parameters<typeof designPi>[0];
type Handler = Parameters<Pi["registerCommand"]>[1]["handler"];
type Context = Parameters<Handler>[1];
const branch: ReturnType<Context["sessionManager"]["getBranch"]> = [];
const commands = new Map<string, Handler>();
const emit = (data: object) => console.log(JSON.stringify(data));
const ctx: Context = {
  sessionManager: {
    getCwd: process.cwd, getSessionId: () => sessionId, getBranch: () => branch,
  },
  ui: { notify(message, notifyType) { emit({ type: "extension_ui_request", method: "notify", message, notifyType }); } },
  isIdle: () => true, hasPendingMessages: () => false,
};

designPi({
  on() {},
  appendEntry(customType, data) {
    branch.push({ type: "custom", customType, data: data ?? undefined });
  },
  registerCommand(name, { handler }) { commands.set(name, handler); },
  sendUserMessage(content) {
    appendFileSync(join(dir, "messages"), JSON.stringify(content) + "\n");
    branch.push({ type: "message", message: { role: "user", content } });
  },
});

for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message } = JSON.parse(line);
  const reply = (data: object) => emit({ type: "response", id, success: true, data });
  if (type === "get_state") reply({ sessionId: mode === "mismatch" ? randomUUID() : sessionId });
  else if (type === "get_commands") {
    reply({ commands: [...commands.keys()].map(name => ({
      name, source: mode === "shadow" ? "prompt" : "extension", sourceInfo: { path: extension },
    })) });
  } else {
    assert.equal(type, "prompt");
    assert.match(message, /^\/design-attach [0-9a-f]{32}$/);
    await commands.get("design-attach")!(message.split(" ")[1], ctx);
    if (mode === "fail" || mode === "mismatch") await delay(150);
    if (mode === "fail") {
      emit({ type: "response", id, success: false, error: "Pi fixture rejected attachment" });
    } else {
      reply({ disposition: "handled" });
    }
  }
}
process.exit(0);
