import "./fixtures/home.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { connect, deliveryKey, marker, message } from "./inbox.ts";
import type { Call, Notice, Task } from "./inbox.ts";
import { piDestination } from "./pi.ts";
import { observePi } from "./telemetry.ts";
import { outsideAgent, t3Destination } from "./t3.ts";
import type { Tools } from "./t3.ts";

const task: Task = {
  id: "task", host: "t3", mode: "persistent",
  checkout: process.cwd(), sessionId: "thread", marker: "marker",
};
const event: Notice = {
  id: "event", kind: "feedback", revisionId: "rev", observationId: "focus",
  text: "Keep the footer of 1a and shorten the heading. Show me one more variation.",
};

test("Pi logs provider timings, usage and safe command metadata only during injected design work", async () => {
  const handlers = new Map<string, (event: unknown) => Promise<void>>();
  const rows: object[] = [];
  const telemetry = observePi({ on: (name, handler) => handlers.set(name, handler) },
    (event, fields) => { rows.push({ event, ...fields }); });
  const message = (role: string, extra: object = {}) => handlers.get("message_end")!({ message: { role, ...extra } });
  telemetry.queued("private-key", "task", "event");
  await message("assistant");
  await message("user", { content: "private conversation" });
  await message("assistant");
  assert.equal(rows.length, 0);
  await message("user", { content: [{ type: "text", text: "[private-key]\nprivate request" }] });
  await handlers.get("before_provider_request")!({ payload: "private body" });
  await handlers.get("after_provider_response")!({ status: 429, headers: { authorization: "private token" } });
  await handlers.get("after_provider_response")!({ status: 200 });
  await handlers.get("message_update")!({ assistantMessageEvent: { type: "text_delta", delta: "private token" } });
  await message("assistant", { stopReason: "toolUse", content: "private answer", provider: "anthropic",
    model: "claude-sonnet-4-5", usage: { input: 24, output: 13, cacheRead: 10, cacheWrite: 2 } });
  await handlers.get("tool_execution_start")!({ toolName: "bash", toolCallId: "private",
    args: { command: "/private/ssh -i private.pem -p 2222 me@private --token=private" } });
  await handlers.get("tool_execution_end")!({ toolCallId: "private", isError: true, result: "private response" });
  await message("assistant", { stopReason: "error", provider: "private", model: "private", errorMessage: "private" });
  await handlers.get("agent_end")!({});
  await message("assistant");
  assert.equal(rows.length, 4);
  const timing = rows[1] as { responseMs: number; firstOutputMs: number; durationMs: number };
  assert.ok(timing.responseMs >= 0 && timing.responseMs <= timing.firstOutputMs && timing.firstOutputMs <= timing.durationMs);
  assert.partialDeepStrictEqual(rows, [
    { event: "provider.response", status: 429, outcome: "error" },
    { event: "provider.turn", status: 200, provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 24, outputTokens: 13 },
    { event: "shell.exit", command: "ssh", flags: ["-i", "-p"], outcome: "error" },
    { event: "provider.turn", provider: "other", model: "other", outcome: "error" },
  ]);
  for (const row of rows) {
    assert.partialDeepStrictEqual(row, { taskId: "task", eventId: "event" });
    assert.ok("durationMs" in row && Number(row.durationMs) >= 0);
  }
  // Fractional timings can contain the digits of the test port by chance.
  const metadata = JSON.stringify(rows, (key, value) =>
    key.endsWith("Ms") && typeof value === "number" ? undefined : value);
  assert.doesNotMatch(metadata, /private|2222/);
});

test("T3 outside-agent MCP queues by stable ID and acknowledges only the observed message", async t => {
  for (const version of ["new", "old"]) {
    const client = new Client({ name: "test", version: "1.0" });
    t.after(async () => { await client.close(); });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/t3-server.ts", import.meta.url)), version],
    }));
    if (version === "old") {
      await assert.rejects(outsideAgent(client), /explicit queue/);
    } else {
      const host = t3Destination(task, "env", "project", await outsideAgent(client));
      await host.check();
      assert.equal(await host.deliver(event), false);
      assert.equal(await host.deliver(event), true);
    }
  }
});

test("T3 holds waiting requests, refuses a different task or checkout, retries a lost reply using one key", async () => {
  const thread = {
    threadId: "thread", projectId: "project", providerInstanceId: "codex",
    status: "running", pendingRequestCount: 1, worktreePath: process.cwd(),
  };
  const item = { sourceThreadId: "thread", type: "user_message", visibility: "local", text: marker(task) };
  const keys: string[] = [];
  const tools: Tools = async <T>(name: string, input: object) => {
    if (name === "t3_project_read") return { id: "project" } as T;
    if (name === "t3_thread_read") return { thread, items: [item] } as T;
    const args = input as { clientRequestId: string; mode: string };
    assert.equal(args.mode, "queue");
    keys.push(args.clientRequestId);
    if (keys.length === 1) throw new Error("lost reply");
    return { delivery: "started", threadId: "thread" } as T;
  };
  const host = t3Destination(task, "env", "project", tools);
  assert.equal(await host.deliver(event), false);
  thread.pendingRequestCount = 0;
  thread.status = "waiting";
  assert.equal(await host.deliver(event), false);
  thread.status = "completed";
  item.visibility = "inherited";
  await assert.rejects(host.deliver(event), /marker/);
  item.visibility = "local";
  thread.worktreePath = "/";
  await assert.rejects(host.deliver(event), /checkout/);
  assert.equal(keys.length, 0);
  thread.worktreePath = process.cwd();
  await assert.rejects(host.deliver(event), /lost reply/);
  assert.equal(await host.deliver(event), false);
  assert.equal(await host.deliver(event), false);
  assert.deepEqual(keys, [deliveryKey(task, event), deliveryKey(task, event)]);
});

test("Pi injects once into the exact branch, follows up when busy and survives lost receipt", async () => {
  const piTask = { ...task, host: "pi" as const };
  for (const idle of [true, false]) {
    type Ctx = Parameters<typeof piDestination>[2];
    let entries: ReturnType<Ctx["sessionManager"]["getBranch"]> = [];
    let pending = true;
    const ctx: Ctx = {
      sessionManager: {
        getBranch: () => entries, getSessionId: () => task.sessionId, getCwd: () => task.checkout,
      },
      ui: { notify: () => {} }, isIdle: () => idle, hasPendingMessages: () => pending,
    };
    let injected = 0;
    const dest = piDestination(piTask, {
      sendUserMessage(parts, options) {
        injected++;
        assert.deepEqual(parts, [{ type: "text", text: message(piTask, event) }]);
        assert.equal(options?.deliverAs, idle ? undefined : "followUp");
      },
    }, ctx, () => true);
    await assert.rejects(dest.check(), /branch/);
    entries = [{ type: "custom", customType: "agentic-design.binding", data: piTask }];
    let acks = 0;
    let connections = 0;
    const fake: Call = async <T>(operation: string) => {
      if (operation === "host.connect") return { connectionId: String(++connections) } as T;
      if (operation === "host.next") {
        if (connections === 1) throw new Error("Service restarted");
        return { event } as T;
      }
      if (operation === "host.received" && ++acks === 1) throw new Error("lost reply");
      return {} as T;
    };
    const inbox = await connect(piTask, dest, fake);
    await inbox.poll();
    assert.equal(connections, 2);
    await inbox.poll();
    assert.equal(injected, 0);
    pending = false;
    await inbox.poll();
    await inbox.poll();
    assert.equal(acks, 0);
    entries.push({ type: "message", message: { role: "user", content: message(piTask, event) } });
    await assert.rejects(inbox.poll(), /lost reply/);
    await inbox.poll();
    assert.equal(injected, 1);
    assert.equal(acks, 2);
    entries = [];
    await assert.rejects(inbox.poll(), /branch/);
    await inbox.close();
    await inbox.poll();
    assert.equal(acks, 2);
  }
});

test("Pi includes the primary capture followed by each distinct available visual reference", async t => {
  const checkout = await mkdtemp(join(tmpdir(), "design-images-"));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  const primary = join(checkout, "first.png"), secondary = join(checkout, "second.png");
  await writeFile(primary, "first");
  await writeFile(secondary, "second");
  const piTask = { ...task, checkout, host: "pi" as const };
  const context = {
    sessionManager: {
      getSessionId: () => task.sessionId, getCwd: () => checkout,
      getBranch: () => [{ type: "custom", customType: "agentic-design.binding", data: piTask }],
    },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify() {} },
  };
  const input = {
    ...event, imagePath: primary,
    references: [
      { imagePath: primary, evidenceKind: "capture" },
      { imagePath: secondary, evidenceKind: "render" },
      { imagePath: join(checkout, "missing.png"), evidenceKind: "unavailable" },
      { imagePath: secondary, evidenceKind: "render" },
    ],
  };
  let delivered = 0;
  const destination = piDestination(piTask, {
    sendUserMessage(parts) {
      delivered++;
      assert.deepEqual(parts.slice(1), ["first", "second"].map(value => ({
        type: "image", mimeType: "image/png", data: Buffer.from(value).toString("base64"),
      })));
    },
  }, context, () => true);
  await destination.deliver(input, async () => false);
  assert.equal(delivered, 0);
  await destination.deliver(input, async () => true);
  assert.equal(delivered, 1);
});

test("T3 offers a removed queued message once more under a new ID, then leaves it saved", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const thread = {
    threadId: "thread", projectId: "project", providerInstanceId: "codex",
    status: "running", pendingRequestCount: 0, worktreePath: process.cwd(),
  };
  const items = [{ sourceThreadId: "thread", type: "user_message", visibility: "local", status: "completed", text: marker(task) }];
  const queue = Array.from({ length: 3 }, (_, i) => ({ text: "Something else " + i }));
  const keys: string[] = [];
  let access = true;
  const tools: Tools = async <T>(name: string, input: object) => {
    if (name === "t3_project_read") return { id: "project" } as T;
    if (name === "t3_thread_read") return { thread, items } as T;
    const args = input as { clientRequestId: string; message: string; cursor?: number };
    if (name === "t3_queue") {
      if (!access) throw new Error("No permission");
      const start = args.cursor ?? 0;
      return { items: queue.slice(start, start + 2), nextCursor: start + 2 < queue.length ? start + 2 : null } as T;
    }
    keys.push(args.clientRequestId);
    queue.push({ text: args.message.slice(0, 1000) });
    return { delivery: "queued", threadId: "thread" } as T;
  };
  const rpc: Call = async <T>(name: string) => (name === "host.connect" ? { connectionId: "a" } : { event }) as T;
  const inbox = await connect(task, t3Destination(task, "env", "project", tools), rpc);
  const key = deliveryKey(task, event);
  await inbox.poll();
  t.mock.timers.tick(3_600_000);
  await inbox.poll();
  assert.deepEqual(keys, [key], "A long wait in the queue is not a removal");
  queue.pop();
  await inbox.poll();
  t.mock.timers.tick(29_999);
  await inbox.poll();
  assert.equal(keys.length, 1);
  access = false;
  t.mock.timers.tick(1);
  await inbox.poll();
  assert.equal(keys.length, 1, "Without queue access the message may still be waiting");
  access = true;
  await inbox.poll();
  t.mock.timers.tick(30_000);
  await inbox.poll();
  assert.deepEqual(keys, [key, key + "-2"]);
  queue.pop();
  await inbox.poll();
  t.mock.timers.tick(30_000);
  await assert.rejects(inbox.poll(), /removed from the queue twice/);
  await assert.rejects(inbox.poll(), /removed from the queue twice/);
  assert.equal(keys.length, 2);
  assert.equal(inbox.closed, false);
});

test("Pi offers a message again after Escape emptied the queue, but not while the agent works", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const piTask = { ...task, host: "pi" as const };
  let idle = false;
  let pending = false;
  let injected = 0;
  const ctx: Parameters<typeof piDestination>[2] = {
    sessionManager: {
      getBranch: () => [{ type: "custom", customType: "agentic-design.binding", data: piTask }],
      getSessionId: () => task.sessionId, getCwd: () => task.checkout,
    },
    ui: { notify: () => {} }, isIdle: () => idle, hasPendingMessages: () => pending,
  };
  const dest = piDestination(piTask, { sendUserMessage() { injected++; pending = true; } }, ctx, () => true);
  const phases: string[] = [];
  const poll = async (ms = 0) => {
    t.mock.timers.tick(ms);
    assert.equal(await dest.deliver(event, undefined, phase => phases.push(phase)), false);
    return injected;
  };
  assert.equal(await poll(), 1);
  assert.equal(await poll(60_000), 1);
  pending = false;
  assert.equal(await poll(60_000), 1, "The agent may have just taken the message");
  idle = true;
  assert.equal(await poll(), 1);
  assert.equal(await poll(30_000), 2);
  pending = false;
  await poll();
  assert.equal(await poll(30_000), 2);
  assert.deepEqual(phases, ["queued", "queued", "removed"]);
});

test("T3 never queues after disconnect or takeover during a history read", async () => {
  for (const reason of ["closed", "superseded"]) {
    let entered!: () => void, release!: () => void;
    const pending = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let delayed = false, active = true;
    const calls: string[] = [];
    const tools: Tools = async <T>(name: string) => {
      if (name === "t3_project_read") return { id: "p", workspaceRoot: task.checkout } as T;
      assert.equal(name, "t3_thread_read", "A disconnected listener must never send");
      if (delayed) {
        entered();
        await resume;
      }
      return {
        thread: { threadId: task.sessionId, projectId: "p", providerInstanceId: "codex", pendingRequestCount: 0 },
        items: [{ type: "user_message", text: marker(task), visibility: "local", sourceThreadId: task.sessionId }],
      } as T;
    };
    const rpc: Call = async <T>(name: string) => {
      calls.push(name);
      if (name === "host.connect") return { connectionId: "a" } as T;
      if (name === "host.disconnect") return {} as T;
      assert.equal(name, "host.next");
      if (!active) throw new Error("Inactive host connection");
      return { event } as T;
    };
    const inbox = await connect(task, t3Destination(task, "env", "p", tools), rpc);
    delayed = true;
    const polling = inbox.poll();
    await pending;
    if (reason === "closed") await inbox.close();
    active = false;
    release();
    if (reason === "closed") await polling;
    else await assert.rejects(polling, /Inactive host/);
    await inbox.poll();
    assert.equal(inbox.closed, true);
    assert.deepEqual(calls, ["host.connect", "host.next", reason === "closed" ? "host.disconnect" : "host.next"]);
  }
});

test("T3 releases a continuously unreadable thread after one lease, but keeps a waiting thread", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  let readable = true;
  const tools: Tools = async <T>(name: string) => {
    if (name === "t3_project_read") return { id: "p", workspaceRoot: task.checkout } as T;
    assert.equal(name, "t3_thread_read", "A pending question must not receive a new turn");
    if (!readable) throw new Error("Cannot read thread");
    return {
      thread: { threadId: task.sessionId, projectId: "p", providerInstanceId: "codex", pendingRequestCount: 1 },
      items: [{ type: "user_message", text: marker(task), visibility: "local", sourceThreadId: task.sessionId }],
    } as T;
  };
  let disconnects = 0;
  const rpc: Call = async <T>(name: string) => {
    if (name === "host.connect") return { connectionId: "a" } as T;
    if (name === "host.next") return { event } as T;
    assert.equal(name, "host.disconnect", "Unread feedback must stay saved");
    disconnects++;
    return {} as T;
  };
  const inbox = await connect(task, t3Destination(task, "env", "p", tools), rpc);
  readable = false;
  await assert.rejects(inbox.poll(), /Cannot read/);
  t.mock.timers.tick(10_000);
  readable = true;
  await inbox.poll();
  t.mock.timers.tick(60_000);
  await inbox.poll();
  readable = false;
  await assert.rejects(inbox.poll(), /Cannot read/);
  t.mock.timers.tick(29_999);
  await assert.rejects(inbox.poll(), /Cannot read/);
  assert.equal(inbox.closed, false);
  assert.equal(disconnects, 0);
  t.mock.timers.tick(1);
  await assert.rejects(inbox.poll(), /Cannot read/);
  assert.equal(inbox.closed, true);
  await inbox.poll();
  assert.equal(disconnects, 1);
});

test("Restart recovery retries transport failures and stops on a rejected listener", async () => {
  for (const reason of ["Inactive host connection", "Another host connection is active", "Host binding mismatch"]) {
    let attaches = 0;
    const rpc: Call = async <T>(name: string, input: object) => {
      if (name === "host.next") throw new Error("Service restarted");
      assert.equal(name, "host.connect", "Never disconnect a superseding listener");
      if (++attaches === 1) return { connectionId: "old", claimId: "previous" } as T;
      assert.partialDeepStrictEqual(input, { ifDisconnected: true, resumeClaimId: "previous" });
      if (attaches === 2) throw new Error("Transport unavailable");
      throw new Error(reason);
    };
    const inbox = await connect(task, {
      async check() {},
      async deliver() { return assert.fail("Unexpected dispatch during recovery"); },
    }, rpc);
    await assert.rejects(inbox.poll(), /Transport unavailable/);
    assert.equal(inbox.closed, false);
    await assert.rejects(inbox.poll(), new RegExp(reason));
    assert.equal(inbox.closed, true);
    await inbox.poll();
    assert.equal(attaches, 3);
  }
});

test('Routine inspection, requested alternatives and state work get distinct instructions', () => {
  const ordinary = message(task, {id:'check',kind:'brief',text:'Inspect the new provider label.'})
  assert.match(ordinary, /policy\.inspect/)
  assert.match(ordinary, /remaining budget/)
  assert.match(ordinary, /Trace the real caller/)
  assert.doesNotMatch(message(task, {...event,count:1}), /policy\.inspect/)
  assert.doesNotMatch(message(task, {...event,caseId:'unavailable'}), /policy\.inspect/)
  const verification = message(task, {...event,kind:'verify'})
  assert.doesNotMatch(verification, /round\.reserve/)
  assert.match(verification, /story-only props, mark the affected case failed/)
  assert.doesNotMatch(verification, /patch\.prepare|patch\.verify/)
  assert.match(verification, /call feedback\.reply .*The request stays open/)
  assert.doesNotMatch(ordinary, /update the app, relevant stories and tests/)
  const implementation = message(task, {...event,kind:'implement',taskId:'saved',requestId:'request',claimId:'active'})
  assert.match(implementation, /call implementation\.inspect '\{"taskId":"saved","requestId":"request"\}'/)
  assert.match(implementation, /call implementation\.reserve '\{"taskId":"saved","requestId":"request","claimId":"active"\}'/)
  assert.match(implementation, /verification\.plan/)
  assert.match(implementation, /Stop at the patch for review-only tasks/)
  assert.match(implementation, /call feedback\.reply .*The request stays open/)
  assert.doesNotMatch(implementation, /round\.reserve|direction\.lock/)
})
