import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { pilot } from "./fixture.ts";

const binary = resolve("target/debug/design");
const fixture = resolve("adapters/hosts/fixtures/t3-server.ts");
const proxy = ["--", process.execPath, fixture];
const exec = promisify(execFile);

function setup(t: TestContext) {
  const p = pilot();
  t.after(() => p.cleanup());
  // Tests may run inside a T3 Code terminal. Only the T3 test below sets these.
  const env: Record<string, string | undefined> = { ...p.env, PATH: p.state + ":" + process.env.PATH,
    T3_MCP_URL: undefined, T3CODE_HOST: undefined, T3CODE_PORT: undefined, T3CODE_THREAD_ID: undefined };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const open = async (checkout = p.checkout) =>
    (await p.call("task.bind", { trusted: true, checkout, baseline: false, brief: "Picker" })).id as string;
  function launch(args: string[], cwd = p.checkout) {
    const child = spawn(binary, ["connect", ...args], { cwd, env });
    const close = once(child, "close");
    let log = "";
    child.stderr.setEncoding("utf8").on("data", text => log += text);
    child.stdout.setEncoding("utf8").on("data", text => log += text);
    const stop = async () => {
      if (child.exitCode == null && child.signalCode == null) child.kill("SIGTERM");
      return (await close)[0];
    };
    t.after(async () => { await stop(); });
    async function waitFor(re: RegExp) {
      for (let i = 0; i < 250 && child.exitCode == null; i++) {
        if (re.test(log)) return log;
        await delay(50);
      }
      assert.fail(`Missing ${re} in ${log}`);
    }
    return { child, stop, waitFor, close, log: () => log };
  }
  return { ...p, env, open, launch };
}

test("T3 walks project and thread pages, verifies a pasted marker in a worktree, then resumes without IDs", { timeout: 35_000 }, async t => {
  const p = setup(t);
  const checkout = join(p.state, "test worktree");
  execFileSync("git", ["worktree", "add", "--quiet", "--detach", checkout], { cwd: p.checkout });
  await p.open(); // A second task belongs to the project root and must stay hidden.
  const taskId = await p.open(checkout);
  const marker = join(p.state, "message");
  const args = ["t3", ...proxy, "new", realpathSync(p.checkout), marker];
  const listener = p.launch(args, checkout);
  const choices = await listener.waitFor(/Enter a number/);
  assert.match(choices, /2\. Start a new design/);
  listener.child.stdin.write("1\n");
  const threads = await listener.waitFor(/1\. Chooser/);
  assert.match(threads, /Test Machine/);
  assert.doesNotMatch(threads, /wrong provider/);
  listener.child.stdin.write("1\n");
  await listener.waitFor(/Type yes to queue/);
  listener.child.stdin.write("\n");
  const prompt = await listener.waitFor(/Press Enter after/);
  const line = prompt.match(/^\[agentic-design:[a-f0-9-]{36}\]$/m)?.[0];
  assert.ok(line);
  assert.match(prompt, /Test Project/);
  assert.equal((await p.call("task.get", { taskId })).host, "cli");
  writeFileSync(marker, line);
  listener.child.stdin.write("\n");
  await listener.waitFor(/Connected to the bound T3/);
  for (let i = 0; i < 100; i++) {
    if ((await p.call("task.get", { taskId })).events[0].status === "received") break;
    await delay(50);
  }
  assert.equal((await p.call("task.get", { taskId })).events[0].status, "received");
  assert.equal(await listener.stop(), 0);
  assert.equal(existsSync(marker + ".queue"), false);
  assert.equal((await p.call("task.get", { taskId })).connected, false);
  const next = p.launch(args, checkout);
  await next.waitFor(/Enter a number/);
  next.child.stdin.write("1\n");
  await next.waitFor(/Connected to the bound T3/);
  assert.doesNotMatch(next.log(), /Press Enter after/);
  assert.equal(await next.stop(), 0);
});

test("T3 queues one approved pairing, waits for local message history and only then delivers pending feedback", { timeout: 25_000 }, async t => {
  const p = setup(t);
  const taskId = await p.open();
  const message = join(p.state, "pair");
  const listener = p.launch(["t3", "--task", taskId, "--thread", "thread", ...proxy, "auto", p.checkout, message]);
  await listener.waitFor(/Type yes to queue/);
  assert.equal(existsSync(message + ".queue"), false);
  listener.child.stdin.write("yes\n");
  await listener.waitFor(/Waiting for T3/);
  const sent = JSON.parse(readFileSync(message + ".queue", "utf8"));
  assert.partialDeepStrictEqual(sent, { threadId: "thread", mode: "queue", environmentId: "env" });
  assert.match(sent.clientRequestId, /^design-pair-[a-f0-9]{64}$/);
  assert.equal((await p.call("task.get", { taskId })).host, "cli");
  writeFileSync(message, sent.message);
  await listener.waitFor(/Connected to the bound T3/);
  for (let i = 0; i < 100; i++) {
    if ((await p.call("task.get", { taskId })).events[0].status === "received") break;
    await delay(50);
  }
  const task = await p.call("task.get", { taskId });
  assert.equal(task.events[0].status, "received");
  assert.equal(sent.message.split("\n")[0], `[agentic-design:${task.marker}]`);
  assert.equal(await listener.stop(), 0);
});

test("T3 sends nothing if approval is declined or a question appears during pairing", { timeout: 20_000 }, async t => {
  const p = setup(t);
  const taskId = await p.open();
  const message = join(p.state, "pair");
  for (const [scenario, answer] of [["auto", "q"], ["held", "yes"]]) {
    const listener = p.launch(["t3", "--task", taskId, "--thread", "thread", ...proxy, scenario, p.checkout, message]);
    await listener.waitFor(/Type yes to queue/);
    listener.child.stdin.end(answer + "\n");
    assert.equal((await listener.close)[0], 1);
    assert.match(listener.log(), scenario === "held" ? /waiting for input/ : /Canceled/);
    assert.equal(existsSync(message + ".queue"), false);
    assert.equal((await p.call("task.get", { taskId })).host, "cli");
  }
});

test("A capped task or newly exhausted delegated budget blocks a paid pairing before send", { timeout: 20_000 }, async t => {
  const p = setup(t);
  const bind = (limits: object) => p.call("task.bind", {
    checkout: p.checkout, trusted: true, baseline: false, brief: "Two chooser variants", count: 2, limits,
  });
  const message = join(p.state, "pair");
  const args = (taskId: string) => ["t3", "--task", taskId, "--thread", "thread", ...proxy, "auto", p.checkout, message];
  const capped = await bind({ ceilingCents: 500 });
  const blocked = p.launch(args(capped.id));
  blocked.child.stdin.end("yes\n");
  assert.equal((await blocked.close)[0], 1);
  assert.match(blocked.log(), /Paid work paused/);
  assert.doesNotMatch(blocked.log(), /Type yes to queue/);
  const { id: taskId } = await bind({ alternatives: 1 });
  const listener = p.launch(args(taskId));
  await listener.waitFor(/Type yes to queue/);
  await p.call("decision.set", { taskId, decision: "agent" });
  listener.child.stdin.end("yes\n");
  assert.equal((await listener.close)[0], 1);
  assert.match(listener.log(), /Alternative limit/);
  assert.equal(existsSync(message + ".queue"), false);
  assert.equal((await p.call("task.get", { taskId })).host, "cli");
});

test("T3 can use installed mcp-remote. Wrong checkout, marker, host and invalid URL never bind.", { timeout: 25_000 }, async t => {
  const p = setup(t);
  const taskId = await p.open();
  const args = ["connect", "t3", "--environment", "env", "--project", "project", "--thread", "thread", "--task", taskId];
  const run = (cwd: string, ...extra: string[]) => exec(binary, [...args, ...extra], { cwd, env: p.env, timeout: 8000 });
  await assert.rejects(run(p.state, "--marker", "marker", ...proxy), /in this checkout/);
  await assert.rejects(run(p.checkout, "--marker", "other", ...proxy), /Missing design marker/);
  await assert.rejects(run(p.checkout, "--marker", "marker", ...proxy, "readonly"), /writable Codex or Claude/);
  // mcp-remote cannot finish sign-in over plain HTTP beyond loopback, even on a tailnet.
  for (const url of ["http://example.test/mcp", "http://192.168.1.4:3773/mcp", "http://100.105.104.36:3773/mcp", "http://box.example.ts.net/mcp"]) {
    await assert.rejects(run(p.checkout, "--url", url), /HTTPS or loopback/);
  }
  symlinkSync(process.execPath, join(p.state, "node"));
  writeFileSync(join(p.state, "npx"), '#!/bin/sh\necho attempted > "$DESIGN_HOME/downloaded"\n', { mode: 0o700 });
  await assert.rejects(exec(binary, [...args, "--url", "http://localhost:9000/mcp"], {
    cwd: p.checkout, env: { ...p.env, PATH: p.state },
  }), /Install mcp-remote/);
  assert.equal(existsSync(join(p.env.DESIGN_HOME!, "downloaded")), false);
  assert.equal((await p.call("task.get", { taskId })).host, "cli");
  writeFileSync(join(p.state, "mcp-remote"), `#!/bin/sh
test "$1" = http://localhost:9000/mcp || exit 1
exec "${process.execPath}" "${fixture}"
`, { mode: 0o700 });
  const listener = p.launch([...args.slice(1), "--marker", "marker", "--persistent", "--url", "http://localhost:9000/mcp"]);
  await listener.waitFor(/Connected to the bound T3/);
  assert.partialDeepStrictEqual(await p.call("task.get", { taskId }), {
    connected: true, host: "t3", mode: "persistent", sessionId: "thread",
  });
  await assert.rejects(run(p.checkout, "--marker", "marker", ...proxy), /unconnected design/);
  assert.equal(await listener.stop(), 0);
});

test("T3 connects a Claude thread over a Tailscale Serve HTTPS URL", { timeout: 25_000 }, async t => {
  const p = setup(t);
  const taskId = await p.open();
  const url = "https://box.example.ts.net/mcp";
  writeFileSync(join(p.state, "mcp-remote"), `#!/bin/sh
test "$1" = ${url} && test $# = 1 || exit 1
exec "${process.execPath}" "${fixture}" claude
`, { mode: 0o700 });
  const listener = p.launch(["t3", "--environment", "env", "--project", "project", "--thread", "thread",
    "--task", taskId, "--marker", "marker", "--url", url]);
  await listener.waitFor(/Connected to the bound T3/);
  assert.match(listener.log(), /Claude thread · Chooser/);
  assert.partialDeepStrictEqual(await p.call("task.get", { taskId }), { connected: true, host: "t3", sessionId: "thread" });
  assert.equal(await listener.stop(), 0);
  const logs = await p.call("logs.query", { taskId, source: "host", event: "host.connection" });
  assert.ok(logs.events.some((row: {provider?: string}) => row.provider === "claudeAgent"));
  assert.doesNotMatch(JSON.stringify(logs), /codex|box\.example/);
});

test("Inside a T3 thread, connect uses its server and thread and --pair queues pairing without prompts", { timeout: 25_000 }, async t => {
  const p = setup(t);
  const taskId = await p.open();
  const message = join(p.state, "pair");
  const url = "http://127.0.0.1:3773/mcp";
  writeFileSync(join(p.state, "mcp-remote"), `#!/bin/sh
test "$1" = ${url} && test $# = 1 || exit 1
exec "${process.execPath}" "${fixture}" auto "${p.checkout}" "${message}"
`, { mode: 0o700 });
  Object.assign(p.env, { T3CODE_HOST: "0.0.0.0", T3CODE_PORT: "3773", T3CODE_THREAD_ID: "thread" });
  const listener = p.launch(["t3", "--task", taskId, "--pair"]);
  await listener.waitFor(/after the current turn in this thread ends/);
  const sent = JSON.parse(readFileSync(message + ".queue", "utf8"));
  assert.partialDeepStrictEqual(sent, { threadId: "thread", mode: "queue", environmentId: "env" });
  writeFileSync(message, sent.message);
  await listener.waitFor(/Connected to the bound T3/);
  assert.match(listener.log(), /Using the T3 Code server running this terminal · http:\/\/127\.0\.0\.1:3773\/mcp/);
  assert.doesNotMatch(listener.log(), /Enter a number|Type yes|Paste the MCP URL/);
  assert.partialDeepStrictEqual(await p.call("task.get", { taskId }), { connected: true, host: "t3", sessionId: "thread" });
  assert.equal(await listener.stop(), 0);
  await assert.rejects(exec(binary, ["connect", "t3", "--task", taskId, "--pair", "--marker", "m"], { cwd: p.checkout, env: p.env }));
  // A T3 server bound to its Tailscale address cannot sign in over HTTP, so the URL is not guessed.
  const guessed = exec(binary, ["connect", "t3", "--task", taskId, "--pair"], {
    cwd: p.checkout, env: { ...p.env, T3CODE_HOST: "100.105.104.36" }, timeout: 8000,
  });
  guessed.child.stdin!.end();
  await assert.rejects(guessed, /Paste the MCP URL[\s\S]*No answer/);
});

test("--callback hands a pasted sign-in address only to a waiting mcp-remote on this machine", { timeout: 20_000 }, async t => {
  const p = setup(t);
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url!);
    if (req.url === "/.mcp-remote/id") res.setHeader("content-type", "application/json").end('{"mcpRemote":true}');
    else res.end("Authorization successful!");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const run = (...args: string[]) => exec(binary, ["connect", "t3", ...args], { cwd: p.checkout, env: p.env, timeout: 8000 });
  const address = `http://localhost:${port}/oauth/callback?code=abc&state=xyz&iss=https%3A%2F%2Fbox.example.ts.net`;
  assert.match((await run("--callback", address)).stdout, /Delivered the sign-in address/);
  assert.deepEqual(seen, ["/.mcp-remote/id", "/oauth/callback?code=abc&state=xyz&iss=https%3A%2F%2Fbox.example.ts.net"]);
  for (const bad of [address.replace("localhost", "100.105.104.36"), address.replace("&state=xyz", ""),
    `http://localhost:${port}/wait-for-auth?code=abc&state=xyz`]) {
    await assert.rejects(run("--callback", bad), /full localhost sign-in address/);
  }
  await assert.rejects(run("--callback", address, "--task", "x"), /design connect t3 --callback ADDRESS/);
  server.close();
  await assert.rejects(run("--callback", address), /No sign-in is waiting on this machine/);
  assert.equal(seen.length, 2);
});

test("connect creates a trusted design only after explicit consent, and cancellation leaves no binding", { timeout: 20_000 }, async t => {
  const p = setup(t);
  const declined = p.launch(["t3", "--new", ...proxy]);
  declined.child.stdin.end("no\n");
  assert.equal((await declined.close)[0], 1);
  assert.deepEqual(await p.call("task.list"), []);
  const canceled = p.launch(["t3", "--new", "--trust", "--thread", "thread", ...proxy]);
  await canceled.waitFor(/Type yes to queue/);
  canceled.child.stdin.write("no\n");
  await canceled.waitFor(/Press Enter after/);
  canceled.child.stdin.end("q\n");
  assert.equal((await canceled.close)[0], 1);
  assert.match(canceled.log(), /Private one-use canvas link/);
  const [task] = await p.call("task.list");
  assert.equal(task.host, "cli");
  assert.equal(task.connected, false);
});

test("Pi terminal opens with the shipped extension, attaches once, then reopens the verified branch", { timeout: 20_000 }, async t => {
  const p = setup(t);
  const taskId = await p.open();
  const state = join(p.state, "record");
  writeFileSync(join(p.state, "pi"), `#!/bin/sh
exec "${process.execPath}" "${state}.mjs" "$@"
`, { mode: 0o700 });
  writeFileSync(state + ".mjs", `
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync, existsSync } from "node:fs";
    const file = process.argv[1] + ".branch";
    const entries = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    const [, , option, extension, resume, sessionId] = process.argv;
    assert.equal(option, "--extension");
    assert.equal(resume, entries.length ? "--session" : undefined);
    assert.equal(sessionId, entries.length ? "test-session" : undefined);
    const { default: activate } = await import(extension);
    const handlers = {};
    activate({
      on(name, fn) { handlers[name] = fn }, registerCommand(){},
      appendEntry(customType, data) {
        entries.push({type:"custom", customType, data});
        writeFileSync(file, JSON.stringify(entries));
      },
      sendUserMessage() { throw new Error("Cannot send a message") }
    });
    const ctx = {
      sessionManager: {getSessionId:()=>"test-session", getBranch:()=>entries, getCwd:()=>process.cwd()},
      ui: { notify: text => console.error(text) }, hasPendingMessages:()=>true, isIdle:()=>true,
    };
    await handlers.session_start({},ctx);
    assert.equal(process.env.DESIGN_PI_CONNECT_TASK, undefined);
    await handlers.session_shutdown();
  `);
  const run = () => exec(binary, ["connect", "pi", "--task", taskId, "--persistent"], { cwd: p.checkout, env: p.env });
  assert.match((await run()).stderr, /Agentic Design connected/);
  assert.ok(existsSync(state + ".mjs.branch"));
  const before = readFileSync(state + ".mjs.branch", "utf8");
  assert.match((await run()).stderr, /Agentic Design connected/);
  assert.equal(readFileSync(state + ".mjs.branch", "utf8"), before);
  assert.partialDeepStrictEqual(await p.call("task.get", { taskId }), {
    mode: "persistent", host: "pi", sessionId: "test-session", connected: false,
  });
});

test("A pairing message that T3 rejects shows the reason of T3", { timeout: 20_000 }, async t => {
  const p = setup(t);
  const taskId = await p.open();
  const connect = (mode: string) => p.launch(["t3", "--task", taskId, "--thread", "thread", "--pair",
    ...proxy, mode, p.checkout, join(p.state, "message")]);
  const refused = connect("refused");
  await refused.waitFor(/T3 rejected t3_thread_send\. The thread is being moved\.\n.*not confirmed/);
  assert.equal(await refused.stop(), 1);
  // Posting the message by hand would not help here. Every request would fail.
  const denied = connect("denied");
  assert.equal((await denied.close)[0], 1);
  assert.match(denied.log(), /higher permission mode than your T3 sign-in allows/);
  assert.doesNotMatch(denied.log(), /not confirmed|post these two lines/);
  assert.partialDeepStrictEqual(await p.call("task.get", { taskId }), { host: "cli", connected: false });
});
