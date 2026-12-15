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
  if (params.name !== "t3_environment_read") assert.equal(args.environmentId, "env");
  const project = { id: "project", title: "Test Project", workspaceRoot: process.argv[3] || process.cwd() };
  const thread = {
    projectId: "project", threadId: "thread", worktreePath: process.argv[3] ? process.cwd() : null, archived: false,
    title: "Chooser", readOnly: process.argv[2] === "readonly",
    status: "running", pendingRequestCount: 0, providerInstanceId: process.argv[2] === "claude" ? "claudeAgent" : "codex",
    pendingQuestionRequestIds: process.argv[2] === "held" && reads > 0 ? ["hold"] : [],
  };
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
    data = args.beforePosition === 1
      ? { thread, items: [{ ...item, text: marker }] }
      : { thread, earlierPosition: 1, items: [...(payload ? [{ ...item, text: payload }] : []),
        ...(process.argv[2] === "auto" ? [{ ...item, text: marker }] : [])] };
  } else {
    assert.equal(params.name, "t3_thread_send");
    assert.equal(args.threadId, "thread");
    assert.equal(args.mode, "queue");
    if (String(args.message).startsWith("[agentic-design:")) {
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
