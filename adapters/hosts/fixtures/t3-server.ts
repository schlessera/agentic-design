import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const server = new Server({ name: "test-t3", version: "1.0" }, { capabilities: { tools: {} } });
let payload: string | undefined;
let reads = 0;
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "t3_thread_send", inputSchema: { type: "object", properties: {
      mode: { type: "string", enum: process.argv[2] === "old" ? ["auto"] : ["auto", "queue"] },
      clientRequestId: { type: "string" },
    } } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const args = params.arguments!;
  const origin = process.argv[2] === "origin" ? process.argv[4] : undefined;
  const messages = origin && existsSync(origin) ? JSON.parse(readFileSync(origin, "utf8")) : [];
  if (params.name !== "t3_environment_read") assert.equal(args.environmentId, "env");
  const project = { id: "project", title: "Test Project", workspaceRoot: process.argv[3] || process.cwd() };
  const thread = {
    projectId: "project", threadId: "thread", worktreePath: process.argv[3] && !origin ? process.cwd() : null, archived: false,
    title: "Chooser", readOnly: process.argv[2] === "readonly",
    status: "running", pendingRequestCount: 0, providerInstanceId: process.argv[2] === "claude" ? "claudeAgent" : "codex",
    pendingQuestionRequestIds: process.argv[2] === "held" && reads > 0 ? ["hold"] : [],
  };
  if (origin && existsSync(origin + ".held")) thread.pendingQuestionRequestIds = ["open"];
  if (origin && existsSync(origin + ".moved")) thread.worktreePath = process.cwd();
  let data;
  if (params.name === "t3_environment_read") {
    data = { environmentId: "env", label: "Test Machine" };
  } else if (params.name === "t3_project_list") {
    data = args.cursor === 0 ? { projects: [{ ...project, id: "old", archivedAt: "yesterday" }], nextCursor: 1 }
      : { projects: [project], nextCursor: null };
  } else if (params.name === "t3_thread_list") {
    assert.equal(args.projectId, "project");
    data = args.cursor === 0
      ? { threads: [{ ...thread, title: "wrong provider", providerInstanceId: "other" }], nextCursor: 1 }
      : { threads: [thread], nextCursor: null };
  } else if (params.name === "t3_project_read") {
    assert.equal(args.projectId, "project");
    data = project;
  } else if (params.name === "t3_thread_read") {
    assert.equal(args.threadId, "thread");
    reads++;
    const item = { type: "user_message", visibility: "local", sourceThreadId: "thread", status: "completed" };
    const marker = process.argv[4] && existsSync(process.argv[4]) ? readFileSync(process.argv[4], "utf8") : "[agentic-design:marker]";
    data = origin ? { thread, items: existsSync(origin + ".defer") ? [] :
      messages.map((message: {message: string}) => ({...item, text: message.message})) }
      : args.beforePosition === 1
      ? { thread, items: [{ ...item, text: marker }] }
      : { thread, earlierPosition: 1, items: [...(payload ? [{ ...item, text: payload }] : []),
        ...(process.argv[2] === "auto" ? [{ ...item, text: marker }] : [])] };
  } else if (params.name === "t3_queue") {
    assert.deepEqual(args, { environmentId: "env", threadId: "thread", action: "list" });
    const waiting = origin && existsSync(origin + ".defer") && !existsSync(origin + ".removed") ? messages : [];
    data = { items: waiting.map(({ message }: { message: string }) => ({ queuedRunId: "run", text: message, truncated: false })), nextCursor: null };
  } else {
    assert.equal(params.name, "t3_thread_send");
    assert.equal(args.threadId, "thread");
    assert.equal(args.mode, "queue");
    const refused = {
      denied: { _tag: "OrchestratorMcpFailure", code: "runtime_mode_escalation_denied", message: "Thread runs above this limit." },
      refused: { _tag: "OrchestratorMcpFailure", code: "invalid_request", message: "The thread\nis being moved." },
    }[process.argv[2]];
    if (refused) return { isError: true, content: [{ type: "text", text: JSON.stringify(refused) }] };
    if (origin) {
      assert.equal(thread.pendingQuestionRequestIds.length, 0);
      assert.ok(String(args.message).startsWith(`[${args.clientRequestId}]\n`));
      writeFileSync(origin, JSON.stringify([...messages, args]));
    } else if (String(args.message).startsWith("[agentic-design:")) {
      writeFileSync(process.argv[4] + ".queue", JSON.stringify(args), { flag: "wx" });
    } else {
      assert.equal(payload, undefined);
      payload = String(args.message);
      assert.ok(payload.startsWith(`[${args.clientRequestId}]\n`));
    }
    data = { threadId: "thread", delivery: "queued" };
  }
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
});
await server.connect(new StdioServerTransport());
