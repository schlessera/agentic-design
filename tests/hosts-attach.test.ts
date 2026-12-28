import "../adapters/hosts/fixtures/home.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import designPi from "../adapters/hosts/pi.ts";
import { DesignClient } from "../sdk/client.ts";
import { pilot } from "./fixture.ts";

function fixture(t: TestContext) {
  const p = pilot();
  t.after(() => p.cleanup());
  // No real Pi or MCP proxy is reachable through this service's PATH.
  symlinkSync(process.execPath, join(p.state, "node"));
  symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(p.state, "git"));
  writeFileSync(join(p.state, "pi"), `#!/bin/sh
exec node "${resolve("adapters/hosts/fixtures/pi-workspace.ts")}" "$@"
`, { mode: 0o700 });
  Object.assign(p.env, { PATH: p.state });
  const file = (name: string) => join(p.env.DESIGN_HOME, name);
  return { ...p, file };
}

async function pair(url: string) {
  const { origin, hash } = new URL(url);
  const code = new URLSearchParams(hash.slice(1)).get("pair");
  const { token } = await new DesignClient(origin, "unpaired").call<{ token: string }>("workspace.pair", { code });
  return new DesignClient(origin, token);
}

async function until(condition: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await condition()) return;
    await delay(50);
  }
  assert.fail("Timed out waiting for the fixture");
}

test("Pi attaches an existing task only in its original checkout and preserves delegated work", async t => {
  const p = fixture(t);
  const { id: taskId, url, events } = await p.call("task.bind", {
    checkout: p.checkout, trusted: true, baseline: false, brief: "Two options", policy: "verified",
  });
  const sdk = await pair(url);
  await sdk.decide(taskId, "agent");
  const draft = await p.call("round.reserve", { taskId, eventId: events[0].id });
  const identity = { host: "pi", sessionId: "terminal", marker: "manual", checkout: p.checkout };
  await assert.rejects(sdk.call("host.attach", { taskId, ...identity }), /coding session/);
  await assert.rejects(p.call("host.attach", { taskId, ...identity, workspace: true }), /expired/);
  type Pi = Parameters<typeof designPi>[0];
  type Command = Parameters<Pi["registerCommand"]>[1]["handler"];
  type Context = Parameters<Command>[1];
  const commands = new Map<string, Command>();
  const entries: ReturnType<Context["sessionManager"]["getBranch"]> = [];
  let checkout = p.state;
  const ctx: Context = {
    sessionManager: { getCwd: () => checkout, getSessionId: () => "terminal", getBranch: () => entries },
    ui: { notify() {} }, isIdle: () => true, hasPendingMessages: () => true,
  };
  designPi({
    registerCommand(name, { handler }) { commands.set(name, handler); },
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data: data ?? undefined }); },
    on() {}, sendUserMessage() { assert.fail("Terminal has pending messages"); },
  }, p.call);
  const attach = () => commands.get("design-attach")!(taskId, ctx);
  await assert.rejects(attach(), /original checkout/);
  assert.equal(entries.length, 0);
  checkout = p.checkout;
  await attach();
  try {
    const bound = await p.call("task.get", { taskId });
    assert.partialDeepStrictEqual(bound, {
      host: "pi", sessionId: "terminal", mode: "temporary", policy: "verified", connected: true,
      decision: "agent", delegation: "user", automation: { usage: { rounds: 1, alternatives: 2 } },
    });
    assert.equal(bound.marker, entries[0].data?.marker);
    assert.equal(bound.events[0].id, events[0].id);
    assert.equal(bound.events[0].resultId, draft.id);
    assert.equal((await p.call("task.list")).length, 1);
    await assert.rejects(p.call("host.attach", { taskId, ...identity }), /already has/);
    await assert.rejects(sdk.call("host.launchPi", { taskId, confirm: true }), /already has/);
    assert.equal(existsSync(p.file("launch")), false);
  } finally {
    await commands.get("design-disconnect")!("", ctx);
  }
});

test("T3 attachment verifies the writable thread and marker before binding, then uses the existing queue", async t => {
  const p = fixture(t);
  const { id: taskId } = await p.call("task.bind", {
    checkout: p.checkout, trusted: true, baseline: false, brief: "Keep it compact",
  });
  const args = (marker: string) => [resolve("adapters/hosts/t3.ts"), "attach", taskId,
    "env", "project", "thread", marker, "--", process.execPath, resolve("adapters/hosts/fixtures/t3-server.ts")];
  const options = { cwd: p.checkout, env: p.env };
  await assert.rejects(promisify(execFile)(process.execPath, args("missing"), options), /Missing design marker/);
  assert.equal((await p.call("task.get", { taskId })).host, "cli");
  const child = spawn(process.execPath, args("marker"), options);
  const exit = once(child, "exit");
  try {
    await until(async () => (await p.call("task.get", { taskId })).events[0].status === "received");
    assert.partialDeepStrictEqual(await p.call("task.get", { taskId }), {
      host: "t3", marker: "marker", sessionId: "thread", connected: true, mode: "temporary",
    });
  } finally {
    child.kill("SIGINT");
    await exit;
  }
  assert.equal((await p.call("task.get", { taskId })).connected, false);
});

test("Workspace Pi requires human start, owns its lease, releases pending work on stop and ends on service shutdown", async t => {
  const p = fixture(t);
  const sdk = await pair((await p.call("studio.url")).url);
  const { id: taskId, checkout, events } = await sdk.call<{ id: string; checkout: string; events: { id: string }[] }>(
    "project.create", { trusted: true, starter: "static", brief: "Try a narrower layout", policy: "verified" });
  await sdk.decide(taskId, "agent");
  const launch = () => sdk.call("host.launchPi", { taskId, confirm: true });
  assert.deepEqual(await sdk.call("host.piModels", { taskId }), { models: ["fixture/default", "fixture/chosen"] });
  await assert.rejects(p.call("host.piModels", { taskId }), /workspace/);
  await assert.rejects(p.call("host.launchPi", { taskId, confirm: true }), /workspace/);
  await assert.rejects(sdk.call("host.launchPi", { taskId }), /Confirm/);
  assert.equal(existsSync(p.file("launch")), false);
  const result = await launch();
  const first = JSON.parse(readFileSync(p.file("launch"), "utf8"));
  assert.equal(first.bin, p.env.DESIGN_BIN);
  assert.equal(first.checkout, checkout);
  assert.partialDeepStrictEqual(result, {
    id: taskId, connected: true, host: "pi", workspacePi: true, mode: "temporary", sessionId: first.sessionId,
    decision: "agent", delegation: "user", policy: "verified",
  });
  assert.equal("marker" in (result as object), false);
  await assert.rejects(launch(), /already running/);
  await until(async () => (await sdk.get(taskId)).events[0].status === "received");
  const messages = readFileSync(p.file("messages"), "utf8").trim().split("\n");
  assert.equal(messages.length, 1);
  const message = JSON.parse(messages[0])[0].text;
  assert.ok(message.includes(events[0].id) && message.includes("Try a narrower layout"));
  const claimId = message.match(/"claimId":"([a-f0-9]+)"/)[1];
  // Studio sees what Pi is doing, with which model, but never the claim.
  const activity = async () => (await sdk.call<{ piActivity?: any }>("task.get", { taskId })).piActivity;
  await until(async () => (await activity())?.state === "idle");
  const piActivity = await activity();
  assert.partialDeepStrictEqual(piActivity, {
    model: { provider: "fixture", id: "default" }, turns: 1, tokens: 1200, cost: 0.01,
    transcript: join(p.env.DESIGN_HOME, "tasks", taskId, "pi", `${first.sessionId}.jsonl`),
  });
  assert.deepEqual(piActivity.steps.map((s: { kind: string }) => s.kind), ["request", "tool", "reply", "idle"]);
  assert.partialDeepStrictEqual(piActivity.steps[1], { ok: true, ms: 42 });
  assert.match(piActivity.steps[1].text, /^\$ design call round\.reserve/);
  assert.doesNotMatch(JSON.stringify(piActivity), new RegExp(claimId));
  const reservation = { taskId, claimId, eventId: events[0].id };
  const draft = await p.call("round.reserve", reservation);
  const stopped = await sdk.call("host.stopPi", { taskId, confirm: true });
  assert.partialDeepStrictEqual(stopped, { host: "cli", connected: false, workspacePi: false, decision: "agent", delegation: "user" });
  assert.throws(() => process.kill(first.pid, 0), { code: "ESRCH" });
  await assert.rejects(p.call("round.reserve", reservation), /expired host claim/i);
  assert.equal((await sdk.get(taskId)).events[0].status, "saved");
  assert.equal((await p.call("round.reserve", { taskId, eventId: events[0].id })).id, draft.id);
  // The last summary stays readable after Pi stops.
  assert.equal((await activity()).state, "stopped");
  await assert.rejects(sdk.call("host.launchPi", { taskId, confirm: true, model: "--api-key=x" }), /Invalid Pi model/);
  await sdk.call("host.launchPi", { taskId, confirm: true, model: "fixture/chosen:high" });
  const second = JSON.parse(readFileSync(p.file("launch"), "utf8"));
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(second.model, "fixture/chosen:high");
  p.stop();
  assert.throws(() => process.kill(second.pid, 0), { code: "ESRCH" });
  await assert.rejects(promisify(execFile)(p.env.DESIGN_BIN, ["call", "service.status", "{}"], {
    env: { ...p.env, DESIGN_PI_MANAGED: "workspace" },
  }), /workspace Pi service stopped/);
  assert.equal(existsSync(p.file("service.json")), false);
  const after = await p.call("task.get", { taskId });
  assert.partialDeepStrictEqual(after, { connected: false, host: "cli", automation: { usage: { rounds: 1 } } });
  assert.equal(after.events[0].id, events[0].id);
  assert.equal(after.events[0].resultId, draft.id);
});

test("Workspace Pi refuses capped tasks, reports failed starts and recovers after an unexpected exit", async t => {
  const p = fixture(t);
  for (const [limits, reason] of [[{ ceilingCents: 500 }, /Paid work paused/], [{ alternatives: 1 }, /Alternative limit/]] as const) {
    const { id: taskId, url } = await p.call("task.bind", {
      checkout: p.checkout, baseline: false, trusted: true, limits, brief: "Two options",
    });
    const sdk = await pair(url);
    await sdk.decide(taskId, "agent");
    await assert.rejects(sdk.call("host.launchPi", { taskId, confirm: true }), reason);
    assert.equal((await sdk.get(taskId)).events[0].status, "saved");
  }
  assert.equal(existsSync(p.file("launch")), false);
  const { id: taskId, url, events } = await p.call("task.bind", {
    checkout: p.checkout, baseline: false, trusted: true, brief: "Make the heading compact",
  });
  const sdk = await pair(url);
  const launch = () => sdk.call("host.launchPi", { taskId, confirm: true });
  for (const [mode, reason] of [
    ["shadow", /load the Agentic Design extension/],
    ["fail", /fixture rejected attachment/],
    ["mismatch", /did not connect/],
  ] as const) {
    writeFileSync(p.file("test-behavior"), mode);
    await assert.rejects(launch(), reason);
    assert.partialDeepStrictEqual(await sdk.get(taskId), { connected: false, host: "cli" });
    assert.equal(existsSync(p.file("messages")), false, "No model input before the handshake succeeds");
  }
  writeFileSync(p.file("test-behavior"), "");
  await launch();
  await until(async () => existsSync(p.file("messages")));
  const { pid } = JSON.parse(readFileSync(p.file("launch"), "utf8"));
  process.kill(pid, "SIGKILL");
  await until(async () => (await sdk.get(taskId)).host === "cli");
  const status = await sdk.call<{ running: boolean; error: string }>("host.status", { taskId });
  assert.equal(status.running, false);
  assert.match(status.error, /stopped unexpectedly/);
  const recovered = await p.call("round.reserve", { taskId, eventId: events[0].id });
  assert.equal(recovered.label, "1a");
  unlinkSync(join(p.state, "pi"));
  await assert.rejects(launch(), /Pi is unavailable/);
  assert.equal((await sdk.get(taskId)).host, "cli");
});

test("A delegated limit still holds if feedback arrives after Pi connects", async t => {
  const p = fixture(t);
  const { id: taskId, url } = await p.call("task.bind", {
    checkout: p.checkout, baseline: false, trusted: true, limits: { alternatives: 1 },
  });
  const sdk = await pair(url);
  await sdk.decide(taskId, "agent");
  await sdk.call("host.launchPi", { taskId, confirm: true });
  await sdk.submit(taskId, { requestId: "two", text: "Two options" });
  await until(async () => (await sdk.get(taskId)).host === "cli");
  assert.equal(existsSync(p.file("messages")), false);
  assert.equal((await sdk.get(taskId)).events[0].status, "saved");
  const status = await sdk.call<{ error: string }>("host.status", { taskId });
  assert.match(status.error, /Alternative limit/);
  assert.doesNotMatch(status.error, /connectionId/);
});

test("Losing the service ends its ephemeral Pi and never resumes it on restart", async t => {
  const p = fixture(t);
  const { id: taskId, url } = await p.call("task.bind", {
    checkout: p.checkout, baseline: false, trusted: true, brief: "A compact picker",
  });
  const sdk = await pair(url);
  await sdk.call("host.launchPi", { taskId, confirm: true });
  await until(async () => (await sdk.get(taskId)).events[0].status === "received");
  const { pid, sessionId } = JSON.parse(readFileSync(p.file("launch"), "utf8"));
  const service = await p.call("service.status");
  process.kill(service.pid, "SIGKILL");
  await until(async () => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  });
  const task = await p.call("task.get", { taskId });
  assert.partialDeepStrictEqual(task, { host: "cli", connected: false, workspacePi: false });
  assert.equal(task.events[0].status, "saved");
  assert.notEqual(task.sessionId, sessionId);
  assert.equal((await p.call("host.status", { taskId })).running, false);
  assert.equal(readFileSync(p.file("messages"), "utf8").trim().split("\n").length, 1);
});
