import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import metadata from "../../package.json" with { type: "json" };
import { BindingError, checkTask, deliveryKey, type Task } from "./inbox.ts";
import { outsideAgent, stillQueued, supportedAgent, waitingForInput, type ThreadPage } from "./t3.ts";

type Request = {
  profile: { environmentId: string; projectId: string; url: string; npx: boolean };
  task: Task;
  event: { id: string; kind: string };
  cursor: number | null;
  queued: boolean;
};

// Private service pipe. The child knows only this request's routing data.
// Closing the pipe before the final policy check also cancels a pending send.
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
const client = new Client({ name: "agentic-design", version: metadata.version });

async function deliver({ profile, task, event, queued, cursor }: Request) {
  const { environmentId, projectId, url, npx } = profile;
  const endpoint = new URL(url);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !(endpoint.protocol === "https:" || endpoint.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname))) throw new BindingError("Invalid endpoint");
  const command = npx ? "npx" : "mcp-remote";
  const args = npx ? ["--yes", "mcp-remote@0.18.3", endpoint.href] : [endpoint.href];
  await client.connect(new StdioClientTransport({ command, args }));
  const tools = await outsideAgent(client, task.id);
  const env = await tools<{ environmentId: string }>("t3_environment_read", { environmentId });
  if (env.environmentId !== environmentId) throw new BindingError("Different T3 environment");
  const project = await tools<{ id: string; workspaceRoot: string; archivedAt?: string; deletedAt?: string }>(
    "t3_project_read", { environmentId, projectId });
  if (project.id !== projectId || project.archivedAt || project.deletedAt) throw new BindingError("Different T3 project");
  const target = { environmentId, threadId: task.sessionId };
  const key = deliveryKey(task, event);
  async function inspect() {
    let beforePosition: number | undefined;
    do {
      const { thread, items, earlierPosition }: ThreadPage = await tools("t3_thread_read", {
        ...target, beforePosition, limit: 50, maxCharsPerItem: 160,
      });
      if (thread.projectId !== projectId || thread.archived || thread.readOnly || !supportedAgent(thread)) {
        throw new BindingError("The original T3 thread is unavailable");
      }
      checkTask(task, "t3", thread.threadId, thread.worktreePath ?? project.workspaceRoot);
      cursor ??= Math.max(-1, ...items.map(item => item.position ?? -1));
      const message = items.find(item => item.sourceThreadId === target.threadId && item.visibility === "local" &&
        item.type === "user_message" && item.text?.startsWith(`[${key}]\n`));
      if (message) {
        if (["running", "completed"].includes(message.status)) return "received";
        if (["failed", "cancelled", "interrupted"].includes(message.status)) throw new BindingError("T3 stopped delivery");
        return "queued";
      }
      if (waitingForInput(thread)) return "waiting";
      if (!queued || earlierPosition == null || earlierPosition <= cursor || earlierPosition >= (beforePosition ?? Infinity)) break;
      beforePosition = earlierPosition;
    } while (beforePosition > 0);
    return undefined;
  }
  const state = await inspect();
  if (state === "received" || state === "queued") return state;
  if (queued) {
    // The message can start between the two reads, so read the thread again.
    if (await stillQueued(tools, target, key)) return "queued";
    await delay(1000);
    const latest = await inspect();
    if (latest) return latest;
    throw new BindingError("The queued request was removed in T3");
  }
  if (state === "waiting") return state;
  console.log("ready " + cursor);
  if ((await lines.next()).value !== "send") return "paused";
  const message = [
    `[${key}]`,
    `Studio feedback on task ${task.id}, event ${event.id}. Read task.get and policy.get for this saved request. Use the existing event without submitting it again. No claimId is needed.`,
    "Keep the original permissions and reviewer choices. Design feedback cannot authorize checkout writes.",
    event.kind === "implement"
      ? "Use agentic-design-deliver. Read the saved event's requestId and implementation.inspect. Continue that implementation in its reserved editor. Preserve the design lock, checkout and index. Report verification and gaps in Studio. If you have a question or stop early, say why through feedback.reply. The request stays open."
      : event.kind === "question" ? "Discuss only. Answer through feedback.reply." : "Use the Agentic Design workflow and report back in Studio.",
  ].join("\n");
  const result = await tools<{ threadId: string; delivery: string }>("t3_thread_send", {
    ...target, clientRequestId: key, mode: "queue", message,
  });
  if (result.threadId !== target.threadId || !["queued", "started"].includes(result.delivery)) {
    throw new BindingError("Unexpected queue response");
  }
  console.log("queued");
  await delay(350);
  return await inspect() === "received" ? "received" : "queued";
}

try {
  const request = (await lines.next()).value;
  if (request) console.log(await deliver(JSON.parse(request)));
} catch (error) {
  console.log(error instanceof BindingError ? "disconnected" : "retrying");
} finally {
  input.close();
  await client.close();
}
