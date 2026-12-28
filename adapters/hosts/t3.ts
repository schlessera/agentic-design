import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import metadata from "../../package.json" with { type: "json" };
import { failure, record } from "../../scripts/network-logs.ts";
import { hostProcess } from "./telemetry.ts";
import { BindingError, call, checkTask, connect, deliveryKey, marker, message, offers } from "./inbox.ts";
import type { Destination, Task } from "./inbox.ts";

export type ThreadPage = {
  thread: {
    title?: string;
    threadId: string;
    projectId: string;
    providerInstanceId: string;
    worktreePath: string | null;
    readOnly?: true;
    archived: boolean;
    pendingRequestCount: number;
    pendingQuestionRequestIds?: string[];
    status: string;
  };
  earlierPosition?: number | null;
  items: Array<{
    position?: number;
    sourceThreadId: string;
    visibility: string;
    status: string;
    type: string;
    text: string | null;
  }>;
};

export type Tools = <T>(name: string, input: object, signal?: AbortSignal) => Promise<T>;

// T3 provider instances whose threads accept queued design requests.
const agents = new Set(["codex", "claudeAgent"]);
export function supportedAgent(thread: Pick<ThreadPage["thread"], "providerInstanceId">) {
  return agents.has(thread.providerInstanceId);
}

export function waitingForInput(thread: ThreadPage["thread"]) {
  return thread.status === "waiting" || thread.pendingRequestCount !== 0 ||
    !!thread.pendingQuestionRequestIds?.length;
}

export type DesignTask = Omit<Task, "host"> & {
  host: Task["host"] | "cli";
  originCheckout?: string;
  name?: string;
  options?: { archive?: unknown };
  events?: { text: string; status: string }[];
};

const methods = new Set(["tools/list", "t3_environment_read", "t3_project_list", "t3_project_read",
  "t3_thread_list", "t3_thread_read", "t3_thread_send", "t3_queue"]);
const argumentNames = ["environmentId", "projectId", "threadId", "cursor", "beforePosition", "limit", "maxCharsPerItem",
  "clientRequestId", "mode", "message", "action"];

// Why T3 refused a call. The text comes from the user's own T3 server.
function rejection(name: string, content: unknown) {
  const text: unknown = Array.isArray(content) ? content.find(block => block?.type === "text")?.text : undefined;
  let reason: { code?: unknown; message?: unknown } = {};
  try { reason = JSON.parse(String(text)) ?? {}; } catch { /* Older T3 versions send plain text. */ }
  // The sign-in was approved for a lower permission mode than the thread
  // uses. Every later request would fail in the same way.
  if (reason.code === "runtime_mode_escalation_denied") {
    return new BindingError("This T3 thread has a higher permission mode than your T3 sign-in allows. " +
      "Use a thread with a lower mode. Or remove the sign-in in T3 under Settings → Sharing & access, connect again and approve more access.");
  }
  const detail = String(reason.message ?? text ?? "").replace(/\p{C}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return new Error(`T3 rejected ${name}. ${detail || "Check the binding and host permissions."}`);
}

export async function outsideAgent(client: Client, taskId?: string): Promise<Tools> {
  async function observe<T>(name: string, input: object, request: () => Promise<T>) {
    const started = performance.now();
    const context = { source: "mcp", host: "t3", taskId, phase: "outbound",
      op: methods.has(name) ? name : "unknown", args: argumentNames.filter(key => Object.hasOwn(input, key)) };
    try {
      const result = await request();
      record("mcp.request", { ...context, durationMs: performance.now() - started, outcome: "ok" });
      return result;
    } catch (error) {
      record("mcp.request", { ...context, durationMs: performance.now() - started, outcome: "error", reason: failure(error) });
      throw error;
    }
  }
  // A generic CLI send can race a new question and answer it. The MCP queue
  // operation instead explicitly requests a new turn, even for an idle thread.
  let cursor: string | undefined;
  let supported = false;
  do {
    const page = await observe("tools/list", cursor ? { cursor } : {}, () => client.listTools({ cursor }));
    const send = page.tools.find(tool => tool.name === "t3_thread_send");
    const fields = send?.inputSchema.properties;
    if (fields?.clientRequestId && JSON.stringify(fields.mode ?? {}).includes('"queue"')) {
      supported = true;
      break;
    }
    cursor = page.nextCursor;
  } while (cursor);
  if (!supported) throw new Error("T3 outside-agent connection needs explicit queue and clientRequestId");
  return <T>(name: string, input: object, signal?: AbortSignal): Promise<T> => observe(name, input, async () => {
    const result = await client.callTool({ name, arguments: { ...input } }, undefined, { signal });
    if (result.isError) throw rejection(name, result.content);
    if (result.structuredContent) return result.structuredContent as T;
    const block = Array.isArray(result.content) ? result.content[0] : undefined;
    if (block?.type !== "text") throw new Error(`Missing response from ${name}`);
    return JSON.parse(block.text);
  });
}

// Whether T3 still holds this message in the thread's queue. A T3 version or
// permission without queue access cannot tell us, so assume that it does.
export async function stillQueued(tools: Tools, target: { environmentId: string; threadId: string }, key: string) {
  try {
    let cursor: number | null | undefined;
    do {
      const page: { items: { text: string }[]; nextCursor: number | null } = await tools("t3_queue", {
        ...target, action: "list", ...(cursor ? { cursor } : {}),
      });
      if (page.items.some(item => item.text.startsWith(`[${key}]\n`))) return true;
      if (page.nextCursor !== null && page.nextCursor <= (cursor ?? 0)) return true;
      cursor = page.nextCursor;
    } while (cursor !== null);
    return false;
  } catch {
    return true;
  }
}

export function t3Destination(task: Task, environmentId: string, projectId: string, tools: Tools): Destination {
  const threadId = task.sessionId;
  const target = { environmentId, threadId };
  const offer = offers();
  let provider: string | undefined;

  async function inspect(key?: string) {
    const project = await tools<{ id: string; workspaceRoot: string }>("t3_project_read", { environmentId, projectId });
    if (project.id !== projectId) throw new BindingError("Different T3 project");
    let beforePosition: number | undefined;
    let received = false;
    let waiting = false;
    do {
      const page: ThreadPage = await tools("t3_thread_read", {
        ...target, beforePosition, limit: 100, maxCharsPerItem: 4000,
      });
      const { thread } = page;
      if (thread.projectId !== projectId || thread.archived || thread.readOnly || !supportedAgent(thread)) {
        throw new BindingError("Expected a writable Codex or Claude thread in the selected T3 project");
      }
      checkTask(task, "t3", thread.threadId, thread.worktreePath ?? project.workspaceRoot);
      provider = thread.providerInstanceId;
      waiting ||= waitingForInput(thread);
      let matched = false;
      for (const item of page.items) {
        if (item.sourceThreadId !== threadId || item.visibility !== "local" || !item.text) continue;
        if (item.type === "user_message" && key && item.text.startsWith(`[${key}]\n`)) {
          received ||= item.status === "completed" || item.status === "running";
        }
        if (["user_message", "assistant_message"].includes(item.type) &&
          item.text.split(/\r?\n/).includes(marker(task))) matched = true;
      }
      if (matched) return { received, waiting };
      if (page.earlierPosition == null || page.earlierPosition >= (beforePosition ?? Infinity)) break;
      beforePosition = page.earlierPosition;
    } while (beforePosition > 0);
    throw new BindingError("Missing design marker in the bound T3 thread");
  }

  return {
    get provider() { return provider; },
    async check() { await inspect(); },
    async deliver(event, canSend, progress) {
      const key = deliveryKey(task, event);
      const { received, waiting } = await inspect(key);
      if (received) return true;
      if (waiting) {
        progress?.("waiting");
        return false;
      }
      const next = await offer.next(key, () => stillQueued(tools, target, key));
      if (typeof next === "string") {
        if (next === "removed") progress?.("removed");
        return false;
      }
      if (canSend && !await canSend()) return false;
      const result = await tools<{ threadId: string; delivery: string }>("t3_thread_send", {
        // T3 answers a repeated ID with its first result, even after a removal.
        ...target, clientRequestId: next === 1 ? key : `${key}-${next}`, mode: "queue", message: message(task, event),
      });
      if (result.threadId !== threadId || !["queued", "started"].includes(result.delivery)) {
        throw new Error("Unexpected T3 queue response. Check the original thread.");
      }
      offer.sent(key);
      progress?.("queued");
      return false;
    },
  };
}

async function main(argv: string[]) {
  const attach = argv[0] === "attach";
  if (attach) argv.shift();
  const separator = argv.indexOf("--");
  const [taskId, environmentId, projectId, sessionId, marker, mode = "temporary"] = argv.slice(0, separator);
  const [command, ...args] = argv.slice(separator + 1);
  if (!taskId || !environmentId || !projectId || !command ||
    (attach ? ![5, 6].includes(separator) || !sessionId || !marker || !["temporary", "persistent"].includes(mode) : separator !== 3)) {
    throw new Error("Usage: node adapters/hosts/t3.ts TASK ENVIRONMENT PROJECT -- PROXY [ARGS...] OR attach TASK ENVIRONMENT PROJECT THREAD MARKER [temporary|persistent] -- PROXY [ARGS...]");
  }
  const task = await call<DesignTask>("task.get", { taskId });
  if (task.transferred) throw new Error("The reviewer selected another session for this task.");
  if (task.id !== taskId || task.host !== (attach ? "cli" : "t3")) {
    throw new Error(attach ? "Expected an unbound task" : "Expected a T3 task");
  }
  await listenT3(task, [command, ...args], async () => ({
    environmentId, projectId,
    sessionId: attach ? sessionId : task.sessionId,
    marker: attach ? marker : task.marker,
    mode: attach ? mode as Task["mode"] : task.mode,
  }));
}

type Selection = Pick<Task, "sessionId" | "marker" | "mode"> & { environmentId: string; projectId: string };

// Keep discovery and delivery on the same authenticated MCP connection.
export async function listenT3(
  task: DesignTask, [command, ...args]: string[],
  select: (tools: Tools, signal: AbortSignal) => Promise<Selection>,
) {
  const client = new Client({ name: "agentic-design", version: metadata.version });
  const ac = new AbortController();
  const finish = hostProcess("t3", task.id, command, args);
  const stop = () => ac.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  client.onclose = () => {
    if (!ac.signal.aborted) finish("error", "disconnected");
    stop();
  };
  try {
    // The proxy may have to finish an interactive OAuth sign-in before it
    // forwards the first MCP response. Ctrl+C still cancels it immediately.
    await client.connect(new StdioClientTransport({ command, args }), { timeout: 180_000, signal: ac.signal });
    const tools = await outsideAgent(client, task.id);
    const { environmentId, projectId, sessionId, marker, mode } = await select(tools, ac.signal);
    if (ac.signal.aborted) return;
    const attach = task.host === "cli";
    if (!attach && (task.host !== "t3" || task.sessionId !== sessionId || task.marker !== marker || task.mode !== mode)) {
      throw new BindingError("Reconnect the original T3 thread");
    }
    const checkout = task.originCheckout && task.originCheckout === realpathSync(process.cwd())
      ? task.originCheckout : task.checkout;
    const target: Task = { ...task, checkout, host: "t3", mode, sessionId, marker };
    const destination = t3Destination(target, environmentId, projectId, tools);
    if (attach) {
      checkTask(target, "t3", sessionId, process.cwd());
      // Check the marker in the selected writable thread before changing the
      // saved task. connect() checks the thread again before taking its lease.
      await destination.check();
      if (ac.signal.aborted) return;
      await call("host.attach", { taskId: task.id, checkout: process.cwd(), host: "t3", mode, sessionId, marker });
    }
    const inbox = await connect(target, destination, call, true);
    try {
      if (ac.signal.aborted) return;
      console.error("Connected to the bound T3 coding task. Ctrl+C disconnects.");
      inbox.start(error => {
        console.error(error);
        if (inbox.closed) stop();
      });
      await new Promise(resolve => ac.signal.addEventListener("abort", resolve, { once: true }));
    } finally {
      await inbox.close();
    }
  } catch (error) {
    finish(ac.signal.aborted ? "cancelled" : "error", failure(error));
    throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    finish("ok");
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
