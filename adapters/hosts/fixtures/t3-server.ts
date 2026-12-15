import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";

const server = new Server({ name: "test-t3", version: "1.0" }, { capabilities: { tools: {} } });
let payload: string | undefined;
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
  assert.equal(args.environmentId, "env");
  const thread = {
    projectId: "project", threadId: "thread", worktreePath: null, archived: false,
    status: "running", pendingRequestCount: 0, providerInstanceId: "codex",
  };
  let data;
  if (params.name === "t3_project_read") {
    assert.equal(args.projectId, "project");
    data = { id: "project", workspaceRoot: process.cwd() };
  } else if (params.name === "t3_thread_read") {
    assert.equal(args.threadId, "thread");
    const item = { type: "user_message", visibility: "local", sourceThreadId: "thread", status: "completed" };
    data = args.beforePosition === 1
      ? { thread, items: [{ ...item, text: "[agentic-design:marker]" }] }
      : { thread, earlierPosition: 1, items: payload ? [{ ...item, text: payload }] : [] };
  } else {
    assert.equal(params.name, "t3_thread_send");
    assert.equal(args.threadId, "thread");
    assert.equal(args.mode, "queue");
    assert.equal(payload, undefined);
    payload = String(args.message);
    assert.ok(payload.startsWith(`[${args.clientRequestId}]\n`));
    data = { threadId: "thread", delivery: "queued" };
  }
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
});
await server.connect(new StdioServerTransport());
