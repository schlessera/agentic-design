import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { enableCapture } from "../../scripts/browser.ts";

async function canvasBrief(url: string) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await enableCapture(page, url);
    await page.goto(url);
    await page.getByText("Task details").click();
    await page.getByText("Confirmation required").waitFor();
    await page.getByText("Agent-reported").waitFor();
    const reviewer = page.getByRole("button", { name: "Me", exact: true });
    assert.equal(await reviewer.getAttribute("aria-pressed"), "true");
    const reservation = page.waitForResponse(r => r.url().endsWith("/api/decision.set"));
    await reviewer.click();
    assert.equal((await (await reservation).json()).reserved, true);
    await page.frameLocator("iframe").locator("input[data-effort][value=medium]").waitFor();
    await page.getByRole("button", {name: "Capture Current"}).click();
    await page.getByLabel("Message to agent").fill("Clarify the locked model");
    const submission = page.waitForResponse(r => r.url().endsWith("/api/feedback.submit"));
    await page.getByRole("button", {name: "Send message"}).click();
    return await (await submission).json();
  } finally {
    await browser.close();
  }
}

// Only the explicit pilot command runs project scripts. Normal test runs use
// a small synthetic preview and a private, disposable Pi configuration.
const [, , target, trust, mode = "temporary"] = process.argv;
if (target && (trust !== "--trust" || !["temporary", "persistent", "replacement"].includes(mode))) {
  throw new Error("npm run pilot:pi -- CHECKOUT --trust [temporary|persistent|replacement]");
}
const native = target && realpathSync(target);
for (const scenario of native ? [mode] : ["temporary", "persistent", "replacement"]) {
  const replacement = scenario === "replacement";
  const connection = replacement ? "temporary" : scenario;
  test(`Pi ${scenario} · exact evidence and two tool turns with a scripted provider`, {
    timeout: native ? 1_800_000 : 60_000,
  }, async t => {
    let executable: string;
    try {
      executable = execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim();
    } catch {
      if (native) assert.fail("Install Pi to run the Brain Kit integration");
      return t.skip("Pi not installed");
    }
    const root = mkdtempSync(join(tmpdir(), "design-turn-"));
    const cwd = native || join(root, "checkout");
    // An inherited live listener wrapper can redirect "stop" to another service.
    const bin = resolve((native && process.env.DESIGN_BIN) || "target/debug/design");
    const adapter = join(root, "adapter.mjs");
    const env = {
      PATH: root + ":" + process.env.PATH, HOME: process.env.HOME,
      DESIGN_HOME: join(root, "home"), DESIGN_BIN: bin, DESIGN_STORYBOOK_ADAPTER: native ? "scripts/brain-kit/build.ts" : adapter,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
      DESIGN_STORYBOOK_TESTS: process.env.DESIGN_STORYBOOK_TESTS,
      DESIGN_FIXTURES: resolve("scripts/brain-kit/fixtures"),
      PI_CODING_AGENT_DIR: join(root, "profile"), PI_OFFLINE: "1",
      PI_EXECUTABLE: executable,
    };
    const server = createServer();
    t.after(() => {
      server.close();
      server.closeAllConnections();
      execFileSync(bin, ["stop"], { env });
      rmSync(root, { force: true, recursive: true });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    mkdirSync(env.PI_CODING_AGENT_DIR);
    writeFileSync(join(env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "offline-only", api: "openai-completions",
      models: [{ id: "fixture", name: "Fixture", input: ["text", "image"], contextWindow: 128000, maxTokens: 4096 }],
    } } }));
    writeFileSync(join(root, "pi"), `#!/bin/sh
  exec "$PI_EXECUTABLE" --offline --provider fixture --model fixture --tools bash,read --no-approve --no-extensions --no-mcp --no-skills --no-themes --no-prompt-templates --no-context-files "$@"
  `, { mode: 0o700 });
    if (!native) {
      writeFileSync(adapter, `
        import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
        const [source,site]=process.argv.slice(2);
        mkdirSync(site);
        writeFileSync(site+"/iframe.html",'<div id="storybook-root"><button>'+readFileSync(source+"/picker.txt","utf8")+'</button></div>');
        console.log(JSON.stringify({path:"/iframe.html?id=fixture"}));
      `);
      mkdirSync(cwd);
      execFileSync("git", ["init", "-q"], { cwd });
      writeFileSync(join(cwd, "picker.txt"), "Current");
      execFileSync("git", ["add", "picker.txt"], { cwd });
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "base"], { cwd });
    }
    const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], {cwd});
    const snapshot = () => [
      git("status", "--porcelain"), git("diff", "--binary"), git("diff", "--cached", "--binary"),
      readFileSync(git("rev-parse","--path-format=absolute","--git-path","index").toString().trim()),
    ];
    const before = snapshot();
    const call = (op: string, input = {}) => JSON.parse(execFileSync(bin, ["call", op, JSON.stringify(input)], { cwd, env, encoding: "utf8", stdio: "pipe" }));
    async function waitFor(fn: () => unknown) {
      for (let i = 0; i < (native ? 1200 : 120); i++) {
        if (fn()) return;
        await delay(native ? 500 : 100);
      }
      assert.fail(`Timeout waiting for ${fn}`);
    }
    async function request() {
      const [req, res] = await once(server, "request", { signal: AbortSignal.timeout(native ? 660_000 : 15_000) }) as [IncomingMessage, ServerResponse];
      let body = "";
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body).messages.at(-1);
      function reply(delta: object, finish_reason: string) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const packet = (delta: object, finish_reason: string | null) =>
          "data: " + JSON.stringify({ id: "fixture", model: "fixture", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
        res.end(packet({ role: "assistant", ...delta }, null) + packet({}, finish_reason) + "data: [DONE]\n\n");
      }
      return { message, reply };
    }
    function launch(...args: string[]) {
      const child = spawn(process.execPath, [
        fileURLToPath(new URL("./pi-rpc.ts", import.meta.url)), ...args,
      ], { cwd, env, stdio: "inherit" });
      const closed = once(child, "close");
      return async () => {
        child.kill("SIGTERM");
        await closed;
      };
    }
    const persistent = connection === "persistent";
    let stop = launch("bind", connection, "--trust", persistent ? "verified" : "reported");
    try {
      await waitFor(() => call("task.list")[0]?.connected);
      const taskId = call("task.list")[0].id;
      const read = () => call("task.get", { taskId });
      const original = read();
      const reported = call("decision.set", { taskId, decision: "agent" });
      assert.equal(reported.delegation, "agent");
      assert.equal(reported.decision, persistent ? "reviewer" : "agent");
      assert.deepEqual(reported.permissions, original.permissions);
      await waitFor(() => {
        const current = read().revisions[0];
        if (current.status === "failed") assert.fail(current.error);
        return current.status === "ready";
      });
      let footer: string | undefined;
      for (const [round, label] of ["1a", "2a"].entries()) {
        let recipient = original;
        if (round && replacement) {
          await stop();
          assert.equal(read().connected, false);
          stop = launch("bind", connection, "--trust");
          await waitFor(() => call("task.list")[0]?.connected);
          recipient = call("task.list")[0];
          assert.notEqual(recipient.sessionId, original.sessionId);
        }
        if (round && persistent) {
          await stop();
          assert.equal(read().connected, false);
          // This watcher must wait for new feedback and recover the same Pi
          // branch on its own. Sending another prompt would invalidate the test.
          stop = launch("watch", taskId);
        }
        const revision = read().revisions[round];
        const incoming = request();
        let event;
        if (native && persistent && !round) {
          event = await canvasBrief(call("workspace.url", { taskId }).url);
          assert.ok(event.observationId);
          assert.throws(() => call("decision.set", { taskId, decision: "agent" }), /reserved/);
        } else if (round && native) {
          const { url } = call("workspace.url", { taskId });
          const feedback = JSON.parse(execFileSync(process.execPath, ["scripts/feedback.ts", url], { encoding: "utf8" }));
          event = feedback.event;
          assert.equal(event.observationId, feedback.captures[0].id);
          assert.equal(call("feedback.submit", { taskId, ...event }).id, event.id);
        } else {
          event = call("feedback.submit", {
            taskId, revisionId: revision.id, observationId: revision.observations[0].id,
            requestId: label, text: round ? "Shorten the heading" : "Clarify the locked model",
          });
        }
        if (round && replacement) {
          execFileSync(bin, ["offer", recipient.id, taskId], { cwd, env });
          assert.equal(read().events[round].status, "saved");
          assert.equal(read().sessionId, original.sessionId);
          execFileSync(bin, ["resume", taskId], { cwd, env, input: "1\nyes\n" });
          assert.equal(read().reserved, true);
        }
        const first = await incoming;
        assert.equal(read().sessionId, recipient.sessionId);
        assert.equal(first.message.role, "user");
        const [text, image] = first.message.content;
        const commandLine = text.text.split("\n").find((line: string) => line.includes(" call round.reserve "));
        const input = JSON.parse(commandLine.match(/ call round\.reserve '(.+)'$/)[1]);
        assert.equal(input.taskId, taskId);
        assert.equal(input.eventId, event.id);
        assert.ok(input.claimId);
        const bytes = Buffer.from(image.image_url.url.split(",")[1], "base64");
        const obs = read().revisions[round].observations.find((o: { id: string }) => o.id === event.observationId);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), obs.hash);
        // Do not let round.reserve count as proof that the listener saw the message.
        await waitFor(() => read().events[round].status === "received");
        assert.equal(read().events[round].resultId, null);

        let turn = first;
        async function tool(name: string, args: object, step: string) {
          const result = request();
          turn.reply({ tool_calls: [{ index: 0, id: label + step, type: "function",
            function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
          turn = await result;
          return turn.message;
        }
        function quoted(value: string) {
          return "'" + value.replaceAll("'", "'\\''") + "'";
        }
        async function command(op: string, data: object, prefix = "") {
          const command = prefix + `"$DESIGN_BIN" call ${op} ${quoted(JSON.stringify(data))}`;
          const result = await tool("bash", { command, timeout: 640 }, op.split(".")[0]);
          assert.equal(result.role, "tool");
          return JSON.parse(result.content);
        }
        if (round && replacement) {
          const history = text.text.split("\n").find((line: string) => line.includes(" call task.get "));
          const context = JSON.parse((await tool("bash", { command: history }, "context")).content);
          assert.equal(context.id, taskId);
          assert.equal(context.events[0].text, "Clarify the locked model");
          assert.equal(context.revisions[1].id, revision.id);
        }
        const draft = JSON.parse((await tool("bash", { command: commandLine }, "reserve")).content);
        assert.equal(draft.label, label);
        assert.equal(draft.id, read().events[round].resultId);
        assert.equal(call("round.reserve", input).id, draft.id);
        const edit = native
          ? `git apply --no-index "$DESIGN_FIXTURES/${label}.patch"`
          : `printf '%s' ${label} > picker.txt`;
        const args = { taskId, revisionId: draft.id, claimId: input.claimId };
        const result = await command("preview.build", args, `cd ${quoted(draft.dir)} && ${edit} && `);
        assert.equal(result.status, "pending");
        const render = await tool("read", { path: result.imagePath }, "read");
        const received = render.content.find((part: {type: string}) => part.type === "image_url");
        assert.deepEqual(Buffer.from(received.image_url.url.split(",")[1], "base64"), readFileSync(result.imagePath));
        if (native) {
          const expected = round ? "Chat model · locked" : "Model for this chat · locked";
          const verified = JSON.parse(execFileSync(process.execPath, ["scripts/brain-kit/verify.ts", result.url, expected], { encoding: "utf8" }));
          assert.equal(verified.cases.length, 4);
          if (round) assert.equal(verified.footer, footer);
          footer = verified.footer;
        }
        const reviewed = await command("review.record", {
          ...args, observationId: result.observationId, note: "Scripted tool-turn fixture. No model review.",
        });
        assert.equal(reviewed.status, "ready");
        turn.reply({ content: "Done" }, "stop");
        assert.equal(read().revisions.length, round + 2);
        assert.equal(read().events[round].status, "acted");
        console.log(label, "verified with Pi and scripted responses");
      }
      assert.deepEqual(snapshot(), before);
    } finally {
      await stop();
    }
    const tasks = call("task.list");
    const disconnected = tasks.at(-1);
    if (replacement) {
      assert.equal(tasks.length, 2);
      assert.equal(tasks[0].revisions.length, 1);
      assert.equal(tasks[0].events.length, 0);
    }
    assert.equal(disconnected.connected, false);
    assert.deepEqual(disconnected.revisions.map((r: {label:string}) => r.label), ["Current","1a","2a"]);
    assert.equal(call("feedback.submit", {taskId:disconnected.id, requestId:"after", text:"Later"}).status, "saved");
  });
}
