import "./fixtures/home.ts";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import designPi from "./pi.ts";
import type { Call } from "./inbox.ts";

test("Pi retries a crashed terminal's lease once it expires and never displaces a live host", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  type Pi = Parameters<typeof designPi>[0];
  const handlers = new Map<string, Parameters<Pi["on"]>[1]>();
  const task = { id: "task", host: "pi", mode: "persistent" as const, marker: "bound", sessionId: "pi", checkout: process.cwd() };
  const notifications: string[] = [];
  const ctx = {
    sessionManager: {
      getSessionId: () => task.sessionId, getCwd: () => task.checkout,
      getBranch: () => [{ type: "custom", customType: "agentic-design.binding", data: task }],
    },
    isIdle: () => true, hasPendingMessages: () => false,
    ui: { notify: (message: string) => notifications.push(message) },
  };
  const calls: string[] = [];
  let live = true;
  const rpc: Call = async <T>(op: string, input: object) => {
    calls.push(op);
    if (op === "task.get") return { ...task, connected: live } as T;
    if (op === "host.connect") {
      assert.equal(live, false);
      assert.equal((input as { ifDisconnected: boolean }).ifDisconnected, true);
      return { connectionId: "new", claimId: "active-claim" } as T;
    }
    return {} as T;
  };
  designPi({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand() {}, appendEntry() {}, sendUserMessage() {},
  }, rpc);
  const start = () => handlers.get("session_start")!({}, ctx);
  const stop = () => handlers.get("session_shutdown")!({}, ctx);
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  t.after(stop);
  await start();
  for (let i = 0; i < 20; i++) await tick(1500);
  assert.ok(calls.every(op => op === "task.get"));
  live = false;
  await tick(1500);
  assert.deepEqual(calls.slice(-2), ["host.connect", "host.next"]);
  await stop();
  assert.equal(calls.at(-1), "host.disconnect");
  live = true;
  calls.length = 0;
  await start();
  for (let i = 0; i < 25; i++) await tick(1500);
  assert.match(notifications.at(-1)!, /already connected/);
  assert.ok(calls.every(op => op === "task.get"));
  const count = calls.length;
  await tick(60_000);
  assert.equal(calls.length, count);
  await start();
  await stop();
  live = false;
  await tick(60_000);
  assert.equal(calls.length, count + 1);
});

for (const scenario of ["bind", "bind-reported", "bind-verified", "watch", "watch-received", "watch-paused", "resume-paused", "empty"]) {
  test(`offline Pi RPC + extension · ${scenario}`, { timeout: 25_000 }, async t => {
    let executable: string;
    try {
      executable = execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim();
    } catch {
      return t.skip("Pi not installed");
    }
    const cwd = await mkdtemp(join(tmpdir(), "design-pi-"));
    t.after(() => rm(cwd, { force: true, recursive: true }));
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+s5z8AAAAASUVORK5CYII=";
    const bind = scenario.startsWith("bind");
    const resume = scenario === "resume-paused";
    const policy = scenario.split("-")[1];
    if (!bind) {
      const sessionId = randomUUID();
      const timestamp = new Date().toISOString();
      const dir = join(cwd, "sessions");
      await mkdir(dir);
      const task = { id: "task", host: "pi", mode: "persistent", sessionId, marker: randomUUID(), checkout: cwd };
      const status = scenario === "watch-received" ? "received" : "saved";
      await writeFile(join(cwd, "binding.json"), JSON.stringify({ ...task, events: [{ status }] }));
      const history: object[] = [{ type: "session", version: 3, cwd, id: sessionId, timestamp }];
      if (scenario !== "empty") {
        history.push(
          { type: "message", id: "one", parentId: null, timestamp, message: { role: "user", content: "Original task", timestamp: Date.now() } },
          { type: "custom", id: "two", parentId: "one", timestamp, customType: "agentic-design.binding", data: task },
        );
        if (scenario.endsWith("-paused")) {
          history.push({
            type: "custom", id: "three", parentId: "two", timestamp,
            customType: "agentic-design.binding", data: { ...task, paused: true },
          });
        }
      }
      await writeFile(join(dir, `saved_${sessionId}.jsonl`), history.map(row => JSON.stringify(row)).join("\n") + "\n");
    }
    await writeFile(join(cwd, "focused.png"), Buffer.from(png, "base64"));
    await writeFile(join(cwd, "capture.ts"), `
      import { appendFileSync, writeFileSync } from "node:fs";
      export default function(pi) {
        pi.on("input", async (event, ctx) => {
          const binding = ctx.sessionManager.getBranch().findLast(e => e.customType === "agentic-design.binding")?.data;
          appendFileSync("calls", "input\\n");
          writeFileSync("observed.json", JSON.stringify({ ...event, binding, sessionId: ctx.sessionManager.getSessionId() }));
          return {action:"handled"};
        });
      }
    `);
    await writeFile(join(cwd, "pi"), `#!/bin/sh
  exec "$PI_TEST_EXECUTABLE" --offline --no-approve --no-extensions --no-mcp --no-skills --no-themes --no-prompt-templates --no-context-files --no-tools --session-dir "$PWD/sessions" -e "$PWD/capture.ts" "$@"
  `, { mode: 0o700 });
    await writeFile(join(cwd, "design.cjs"), `#!/usr/bin/env node
      const fs = require("node:fs");
      const [, , , op, raw] = process.argv;
      const input = JSON.parse(raw);
      fs.appendFileSync("calls", op + "\\n");
      if (op === "task.bind") fs.writeFileSync("binding.json", JSON.stringify({ ...input, id:"task" }));
      const task = JSON.parse(fs.readFileSync("binding.json", "utf8"));
      const event = {id:"one", claimId:"active-claim", kind:"feedback", text:"Keep the requested footer", imagePath:process.cwd()+"/focused.png"};
      if (op === "host.connect" && task.mode === "persistent" && input.ifDisconnected !== ${!resume}) process.exit(1);
      const responses = {
        "task.bind":task, "task.get":task, "host.connect":{connectionId:"connection", claimId:"active-claim"},
        "host.next":{event}, "host.disconnect":{}
      };
      console.log(JSON.stringify(responses[op]));
    `, { mode: 0o700 });
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./pi-rpc.ts", import.meta.url)),
      ...(bind ? ["bind", "temporary", "--trust", ...(policy ? [policy] : [])] : [resume ? "resume" : "watch", "task"]),
    ], {
      cwd,
      env: {
        HOME: process.env.HOME, PATH: cwd + ":" + process.env.PATH,
        PI_TEST_EXECUTABLE: executable, PI_CODING_AGENT_DIR: join(cwd, "pi-home"),
        PI_OFFLINE: "1", DESIGN_BIN: join(cwd, "design.cjs"),
      },
    });
    let diagnostics = "";
    child.stderr.setEncoding("utf8").on("data", chunk => diagnostics += chunk);
    const closed = once(child, "close");
    try {
      for (let i = 0; i < 140; i++) {
        if (child.exitCode != null) break;
        const observed = await readFile(join(cwd, "observed.json"), "utf8").catch(() => undefined);
        if (observed) {
          assert.notEqual(scenario, "empty");
          assert.notEqual(scenario, "watch-paused");
          const input = JSON.parse(observed);
          const binding = JSON.parse(await readFile(join(cwd, "binding.json"), "utf8"));
          if (bind) assert.equal(binding.policy, policy ?? "reported");
          assert.equal(input.source, "extension");
          assert.equal(input.sessionId, binding.sessionId);
          if (resume) {
            assert.equal(input.binding.marker, binding.marker);
            assert.equal(input.binding.paused, false);
            // Return the same saved event on every poll. Observe one full retry before stopping.
            const calls = await readFile(join(cwd, "calls"), "utf8");
            const afterInput = calls.slice(calls.indexOf("input\n"));
            if ((afterInput.match(/^host\.next$/gm)?.length ?? 0) < 2) {
              await delay(100);
              continue;
            }
          }
          assert.equal(input.images[0].data, png);
          assert.equal(input.images[0].mimeType, "image/png");
          assert.match(input.text, /Keep the requested footer/);
          assert.match(input.text, /round.reserve .*"claimId":"active-claim"/);
          return;
        }
        await delay(100);
      }
      if (scenario === "empty" || scenario === "watch-paused") {
        assert.equal(child.exitCode, 1, diagnostics);
        assert.match(diagnostics, /binding|session|disconnected/i);
        assert.doesNotMatch(await readFile(join(cwd, "calls"), "utf8"), /host\.connect|input/);
        return;
      }
      assert.fail(`Missing Pi input. ${diagnostics}`);
    } finally {
      child.kill("SIGTERM");
      await closed;
      const calls = await readFile(join(cwd, "calls"), "utf8").catch(() => "");
      if (calls.includes("host.connect")) {
        if (resume) assert.equal(calls.match(/^input$/gm)?.length, 1);
        assert.match(calls, /host.disconnect/, diagnostics);
        assert.doesNotMatch(calls, /host.received/, "A handled input is not a recorded user message");
      }
    }
  });
}

test("Pi disconnect pauses automatic delivery but permits an explicit reconnect to the same branch", async t => {
  type Pi = Parameters<typeof designPi>[0];
  const handlers = new Map<string, Parameters<Pi["on"]>[1]>();
  const commands = new Map<string, Parameters<Pi["registerCommand"]>[1]["handler"]>();
  const task = { id: "picker", sessionId: "first", marker: "marker", mode: "persistent" as const, host: "pi", checkout: process.cwd() };
  type Context = Parameters<Parameters<Pi["on"]>[1]>[1];
  const branch: ReturnType<Context["sessionManager"]["getBranch"]> = [];
  const ctx = {
    sessionManager: { getSessionId: () => task.sessionId, getCwd: () => task.checkout, getBranch: () => branch },
    isIdle: () => true, hasPendingMessages: () => false, ui: { notify() {} },
  };
  const calls: string[] = [];
  const api: Pi = {
    on(name, fn) { handlers.set(name, fn); },
    registerCommand(name, cmd) { commands.set(name, cmd.handler); },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data: data ?? undefined }); },
    sendUserMessage() { assert.fail("No messages expected"); },
  };
  const rpc: Call = async <T>(op: string) => {
    calls.push(op);
    if (op === "task.get") return task as T;
    if (op === "host.connect") return { connectionId: "current", claimId: "claim" } as T;
    return {} as T;
  };
  api.appendEntry("agentic-design.binding", task);
  designPi(api, rpc);
  const reopen = () => handlers.get("session_start")!({}, ctx);
  const close = () => handlers.get("session_shutdown")!({}, ctx);
  t.after(close);
  await reopen();
  await commands.get("design-disconnect")!("", ctx);
  assert.deepEqual(calls, ["task.get", "host.connect", "host.next", "host.disconnect"]);
  calls.length = 0;
  await reopen();
  assert.deepEqual(calls, []);
  await assert.rejects(commands.get("design-connect")!("unrelated", ctx), /bound/);
  await commands.get("design-connect")!("picker", ctx);
  assert.deepEqual(calls, ["task.get", "host.connect", "host.next"]);
  await close();
  calls.length = 0;
  await reopen();
  assert.deepEqual(calls, ["task.get", "host.connect", "host.next"]);
});
