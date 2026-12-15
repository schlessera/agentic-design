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
const args = process.argv.slice(2);
if (args.join(" ") === "--offline --list-models") {
  console.log("provider  model            context\nfixture   default          1M\nfixture   chosen           1M");
  process.exit(0);
}
const sessions = process.env.DESIGN_PI_SESSION_DIR!;
assert.ok(sessions && existsSync(sessions), "The service creates a private transcript folder");
assert.deepEqual(args.slice(0, 6), ["--mode", "rpc", "--extension", extension, "--session-dir", sessions]);
const model = args[6] === "--model" ? args[7] : "fixture/default";
assert.equal(args.length, args[6] === "--model" ? 8 : 6);
const dir = process.env.DESIGN_HOME!;
const pid = process.pid;
const sessionId = randomUUID();
const behavior = join(dir, "test-behavior");
const mode = existsSync(behavior) ? readFileSync(behavior, "utf8") : "";
writeFileSync(join(dir, "launch"), JSON.stringify({ pid, sessionId, model, checkout: process.cwd(), bin: process.env.DESIGN_BIN }));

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
    // Report a short run the way Pi's RPC stream does, including a tool call
    // that carries the listener's private claim.
    const text = content.find(part => part.type === "text")?.text ?? "";
    const claim = text.match(/"claimId":"([a-f0-9]+)"/)?.[1] ?? "none";
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "message_end", message: { role: "user", content } });
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Reading\u2028the brief" } });
    emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash",
      args: { command: `design call round.reserve '{"claimId":"${claim}"}'` } });
    emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: {}, isError: false, durationMs: 42 });
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Reserved a draft." }],
      usage: { totalTokens: 1200, cost: { total: 0.01 } } } });
    emit({ type: "agent_settled", aborted: false });
  },
});

for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message } = JSON.parse(line);
  const reply = (data: object) => emit({ type: "response", id, success: true, data });
  if (type === "get_state") {
    const [provider, id] = model.split("/");
    reply({ sessionId: mode === "mismatch" ? randomUUID() : sessionId, model: { provider, id },
      sessionFile: join(sessions, `${sessionId}.jsonl`) });
  }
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
