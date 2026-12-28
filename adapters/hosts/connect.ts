import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import metadata from "../../package.json" with { type: "json" };
import { available } from "../../scripts/onboard-config.ts";
import { BindingError, call } from "./inbox.ts";
import { failure, record } from "../../scripts/network-logs.ts";
import { runSync } from "../../scripts/network-transport.ts";
import { hostProcess } from "./telemetry.ts";
import { listenT3, outsideAgent, supportedAgent, waitingForInput, type DesignTask, type ThreadPage, type Tools } from "./t3.ts";

const help = `Connect a design in the current checkout to a coding session.

  design connect t3 [--task ID | --new --trust] [--persistent]
                    [--url URL | -- PROXY ARGS...]
                    [--environment ID] [--project ID] [--thread ID] [--marker VALUE | --pair]
  design connect t3 --callback ADDRESS
  design connect t3 --auto [--url URL]
  design connect t3 --forget
  design connect pi [--task ID | --new --trust] [--persistent]

Choose a design interactively or supply --task. --new --trust authorizes
project code for a new design. Connections default to temporary. A saved
task reconnects only to the same coding session with its original mode.
Canvas requests can start model turns and incur charges.

Run --auto in a T3 Code thread terminal to approve Studio delivery for new
designs in this checkout. Only feedback sent from Studio wakes the original
thread. No listener or pairing turn is required. --forget revokes this approval.

T3 uses the installed mcp-remote with --url, T3_MCP_URL, a T3 Code server on
loopback running this terminal or a prompted URL. Inside a T3 Code thread the
listener also defaults to that thread. Sign-in needs HTTPS or loopback. Serve a
T3 server reached over Tailscale with HTTPS, for example through Tailscale Serve.
If missing, a terminal can offer to run a pinned proxy via npx after approval.
Alternatively, supply an authorized stdio proxy after --. Select a writable
Codex or Claude conversation and approve a pairing message, paste one yourself
or use --marker with an existing value. --pair queues the pairing message
without asking. Ctrl+C disconnects the listener.
Approving sign-in in a browser on another device ends on a localhost address
that fails to load there. Run --callback with that address on the machine
running the listener to hand it to mcp-remote.
Pi opens a terminal with the design extension and connects the selected task.`;

const checkout = realpathSync(process.cwd());

function argumentsFor(argv: string[]) {
  const [host, ...rest] = argv;
  const sep = rest.indexOf("--");
  const { values } = parseArgs({
    args: sep === -1 ? rest : rest.slice(0, sep),
    options: {
      task: { type: "string" }, new: { type: "boolean" }, trust: { type: "boolean" },
      persistent: { type: "boolean" }, url: { type: "string" }, environment: { type: "string" },
      project: { type: "string" }, thread: { type: "string" }, marker: { type: "string" },
      pair: { type: "boolean" }, callback: { type: "string" },
      auto: { type: "boolean" }, forget: { type: "boolean" },
    },
  });
  const proxy = sep === -1 ? [] : rest.slice(sep + 1);
  if (values.callback && (host !== "t3" || sep !== -1 || Object.keys(values).length !== 1)) throw new Error(help);
  if ((values.auto || values.forget) && (host !== "t3" || sep !== -1 ||
      Object.keys(values).some(key => values.forget ? key !== "forget" : !["auto", "url"].includes(key)))) throw new Error(help);
  if (!["t3", "pi"].includes(host) || (values.new && values.task) || (values.trust && !values.new) ||
      (sep !== -1 && (!proxy[0] || values.url)) || (values.pair && values.marker) ||
      (host === "pi" && (proxy.length || values.url || values.environment || values.project || values.thread || values.marker || values.pair)) ||
      Object.values(values).some(value => typeof value === "string" && (!value.trim() || /[\r\n]/.test(value)))) {
    throw new Error(help);
  }
  return { ...values, host, proxy };
}
type Options = ReturnType<typeof argumentsFor>;

// Project names, task briefs and thread titles are user content. Keep one option per line.
function label(text: string) {
  return text.replace(/\p{C}/gu, " ").replace(/\s+/g, " ").slice(0, 100);
}

let input: ReturnType<typeof createInterface> | undefined;
let lines: AsyncIterator<string> | undefined;

async function ask(question: string) {
  input ??= createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines ??= input[Symbol.asyncIterator]();
  process.stderr.write(question + " ");
  const answer = await lines.next();
  if (answer.done) throw new Error("No answer. Run design connect in a terminal or supply the missing options.");
  return answer.value.trim();
}

async function choose<T>(question: string, rows: T[], describe: (row: T) => string) {
  console.error(question);
  rows.forEach((value, i) => console.error(`  ${i + 1}. ${describe(value)}`));
  for (;;) {
    const value = await ask("Enter a number or q to cancel.");
    if (!value || value.toLowerCase() === "q") throw new Error("Canceled.");
    if (/^[1-9]\d*$/.test(value) && Number(value) <= rows.length) return rows[Number(value) - 1];
  }
}

function samePath(path: string, target: string) {
  try { return realpathSync(path) === target; } catch { return false; }
}

function eligible(task: DesignTask, host: string) {
  return !task.transferred && !task.connected && !task.options?.archive &&
    (task.host === "cli" || task.host === host) && (samePath(task.checkout, checkout) ||
      host === "t3" && !!task.originCheckout && samePath(task.originCheckout, checkout));
}

async function checkAttachment(taskId: string) {
  const status = await call<{ attachError: string | null }>("host.status", { taskId });
  if (status.attachError !== null) throw new BindingError(status.attachError || "Cannot confirm host policy. Check the service version.");
}

async function selectTask(options: Options) {
  let taskId = options.task;
  if (!taskId && !options.new) {
    const tasks = (await call<DesignTask[]>("task.list", {})).filter(t => eligible(t, options.host));
    const selected = await choose("Choose a design in " + label(checkout), [...tasks, null],
      task => task ? `${label(task.name || "Untitled")} · ${label(task.events?.[0]?.text || "No brief")} · ${task.host} · ${task.id.slice(0, 8)}`
        : "Start a new design here");
    taskId = selected?.id;
  }
  if (!taskId) {
    if (!options.trust && await ask(`Allow project code to run in previews for ${label(checkout)}? Type yes to trust.`) !== "yes") {
      throw new Error("Canceled.");
    }
    const task = await call<DesignTask & { url: string }>("task.bind", { trusted: true, checkout });
    console.log(`Design task ${task.id}\nPrivate one-use canvas link\n${task.url}`);
    return task;
  }
  const task = await call<DesignTask>("task.get", { taskId });
  if (task.id !== taskId || !eligible(task, options.host)) {
    throw new Error("Choose an unconnected design in this checkout, using its original host if already bound.");
  }
  if (task.host !== "cli" && options.persistent && task.mode !== "persistent") {
    throw new Error("This design has a temporary connection. Reconnect without --persistent.");
  }
  return task;
}

type Project = { id: string; workspaceRoot: string; title: string; deletedAt?: string; archivedAt?: string };
type Thread = Pick<ThreadPage["thread"], "threadId" | "providerInstanceId" | "projectId" | "readOnly" | "archived" | "title"> & {
  branch?: string; status: string;
};

// t3_thread_list omits worktreePath. Match the project using the main checkout,
// then check the selected thread's actual path before asking for a marker.
function mainCheckout() {
  try {
    const common = runSync("git", "rev-parse", 3, () => execFileSync("git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
    return dirname(realpathSync(common));
  } catch { return checkout; }
}

async function pages<T>(tools: Tools, name: "projects" | "threads", params: object) {
  const rows: T[] = [];
  let cursor = 0;
  for (;;) {
    const page = await tools<{ projects: T[]; threads: T[]; nextCursor: number | null }>(
      name === "projects" ? "t3_project_list" : "t3_thread_list", { ...params, limit: 100, cursor });
    rows.push(...page[name]);
    if (page.nextCursor == null) return rows;
    if (page.nextCursor <= cursor) throw new Error("T3 returned an invalid pagination cursor.");
    cursor = page.nextCursor;
  }
}

function writable(thread: Thread, projectId: string) {
  return thread.projectId === projectId && supportedAgent(thread) && !thread.archived && !thread.readOnly;
}

async function chooseThread(tools: Tools, environmentId: string, projectId?: string) {
  if (!projectId) {
    const root = mainCheckout();
    const projects = (await pages<Project>(tools, "projects", { environmentId })).filter(p =>
      !p.deletedAt && !p.archivedAt && (samePath(p.workspaceRoot, checkout) || samePath(p.workspaceRoot, root)));
    if (!projects.length) throw new Error("No matching T3 project. Check the environment or specify --project.");
    projectId = (projects.length === 1 ? projects[0] : await choose("Choose a T3 project", projects,
      p => `${label(p.title)} · ${label(p.workspaceRoot)}`)).id;
  }
  const threads = (await pages<Thread>(tools, "threads", { environmentId, projectId }))
    .filter(t => writable(t, projectId));
  if (!threads.length) throw new Error("Open a writable Codex or Claude thread in this T3 project and try again.");
  return choose("Choose a Codex or Claude thread in this checkout", threads,
    t => `${label(t.title || "Untitled")} · ${agentName(t)} · ${label(t.branch || "no branch")} · ${label(t.status)} · ${label(t.threadId).slice(-8)}`);
}

function agentName(thread: Pick<Thread, "providerInstanceId">) {
  return thread.providerInstanceId === "codex" ? "Codex" : "Claude";
}

const loopbackHosts = ["localhost", "127.0.0.1", "[::1]"];

// T3 Code sets these variables in the shells of its threads and terminals.
// mcp-remote signs in over plain HTTP only on loopback, so a server bound to
// another address needs an HTTPS URL instead.
function hereUrl() {
  const { T3CODE_HOST: host = "", T3CODE_PORT: port = "" } = process.env;
  if (!/^\d{1,5}$/.test(port)) return undefined;
  const name = ["", "0.0.0.0", "::", "::1"].includes(host) ? "127.0.0.1" : host;
  return loopbackHosts.includes(name) ? `http://${name}:${port}/mcp` : undefined;
}

function hereThread(options: Options) {
  return options.url || options.project ? undefined : process.env.T3CODE_THREAD_ID?.trim() || undefined;
}

async function proxyCommand(options: Options) {
  if (options.proxy.length) return options.proxy;
  const here = options.url || process.env.T3_MCP_URL ? undefined : hereUrl();
  if (here) console.error("Using the T3 Code server running this terminal · " + here);
  const raw = options.url || process.env.T3_MCP_URL || here ||
    await ask("Paste the MCP URL from T3 Settings → Sharing & access.");
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopbackHosts.includes(url.hostname)))) {
    // mcp-remote refuses to request sign-in tokens over plain HTTP beyond loopback.
    throw new Error("Use an HTTPS or loopback T3 MCP URL without credentials, query or fragment. " +
      "For a T3 server on another machine, serve it over HTTPS, for example with Tailscale Serve.");
  }
  const target = [url.href];
  if (available("mcp-remote")) return ["mcp-remote", ...target];
  if (!process.stdin.isTTY || !available("npx")) {
    throw new Error("Install mcp-remote on PATH or supply an authorized stdio proxy after --.");
  }
  const version = "mcp-remote@0.18.3";
  const scope = options.auto ? "for setup and future Studio deliveries" : "for this connection";
  if (await ask(`mcp-remote is missing. Allow npx to download and run ${version} ${scope}? Type yes to approve.`) !== "yes") {
    throw new Error("Canceled.");
  }
  return ["npx", "--yes", version, ...target];
}

async function configureAuto(options: Options) {
  const folder = join(process.env.DESIGN_HOME!, "t3");
  const path = join(folder, createHash("sha256").update(checkout).digest("hex") + ".json");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory()) throw new Error("Expected a private T3 configuration directory.");
  if (options.forget) {
    rmSync(path, { force: true });
    console.log("Automatic T3 delivery disabled for " + label(checkout));
    return;
  }
  const threadId = process.env.T3CODE_THREAD_ID?.trim();
  if (!threadId) throw new Error("Run design connect t3 --auto from the thread's T3 terminal.");
  const [command, ...args] = await proxyCommand(options);
  const client = new Client({ name: "agentic-design", version: metadata.version });
  try {
    await client.connect(new StdioClientTransport({ command, args }), { timeout: 180_000 });
    const tools = await outsideAgent(client);
    const { environmentId } = await tools<{ environmentId: string }>("t3_environment_read", {});
    if (!environmentId) throw new Error("Cannot verify this T3 environment.");
    const { thread } = await tools<ThreadPage>("t3_thread_read", { environmentId, threadId, limit: 1 });
    const projectId = thread.projectId;
    const project = await tools<Project>("t3_project_read", { environmentId, projectId });
    if (!projectId || project.id !== projectId || project.archivedAt || project.deletedAt ||
        thread.threadId !== threadId || !writable(thread, projectId) ||
        !samePath(thread.worktreePath ?? project.workspaceRoot, checkout)) {
      throw new Error("Open a writable Codex or Claude thread in this checkout.");
    }
    console.error(`T3 project · ${label(project.title)} · ${label(environmentId)}\nCheckout · ${label(checkout)}`);
    if (await ask("Allow Studio feedback on new designs here to start paid turns in their original T3 threads? Type yes to approve.") !== "yes") {
      throw new Error("Canceled.");
    }
    // Store identity and transport only. The OAuth session belongs to mcp-remote.
    const profile = { id: randomUUID(), checkout, environmentId, projectId, url: args.at(-1), npx: command === "npx" };
    if (existsSync(path) && lstatSync(path).isFile()) {
      const current = JSON.parse(readFileSync(path, "utf8"));
      // Re-authenticating the same endpoint keeps existing designs attached.
      if (current.checkout === checkout && current.environmentId === environmentId &&
          current.projectId === projectId && current.url === profile.url && typeof current.id === "string") {
        profile.id = current.id;
      }
    }
    const tmp = join(folder, randomUUID());
    writeFileSync(tmp, JSON.stringify(profile), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
    console.log("Automatic T3 delivery enabled for new designs in this checkout. Revoke with design connect t3 --forget.");
  } finally { await client.close(); }
}

function allowPairing(thread: ThreadPage["thread"]) {
  if (waitingForInput(thread)) throw new BindingError("T3 is waiting for input. Resolve its question or approval before pairing.");
}

async function pairThread(
  tools: Tools, options: Options, task: DesignTask, target: { environmentId: string; threadId: string },
  read: (signal: AbortSignal) => Promise<ThreadPage>, signal: AbortSignal,
) {
  const answer = options.pair ? "yes"
    : await ask("Send a pairing message to this thread? This may start a paid turn. Type yes to queue, Enter to paste manually or q to cancel.");
  if (signal.aborted || !["", "yes", "no"].includes(answer)) throw new Error("Canceled.");
  // Keep the pairing request stable across retries, even when the queue reply is lost.
  const digest = createHash("sha256").update(JSON.stringify([task.id, task.marker, target.environmentId, target.threadId])).digest("hex");
  const marker = answer === "yes" ? digest.slice(0, 32) : randomUUID();
  const message = `[agentic-design:${marker}]\nPair this design. Wait for the next design request.`;
  if (answer === "yes") {
    const seen = (page: ThreadPage) => page.items.some(item =>
      item.sourceThreadId === target.threadId && item.visibility === "local" && item.type === "user_message" &&
      ["running", "completed"].includes(item.status) && item.text === message);
    const current = await call<DesignTask>("task.get", { taskId: task.id });
    if (current.host !== "cli" || current.marker !== task.marker || !eligible(current, "t3")) {
      throw new BindingError("The chosen design changed. Reconnect from the task chooser.");
    }
    await checkAttachment(task.id);
    const page = await read(signal);
    if (seen(page)) return marker;
    allowPairing(page.thread);
    // A thread pairing itself is busy with the turn that started this listener.
    // T3 starts the queued message only after that turn ends.
    const self = target.threadId === process.env.T3CODE_THREAD_ID;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(self ? 30 * 60_000 : 15_000)]);
    try {
      const sent = await tools<{ threadId: string; delivery: string }>("t3_thread_send", {
        ...target, clientRequestId: "design-pair-" + digest, mode: "queue", message,
      }, deadline);
      if (sent.threadId !== target.threadId || !["queued", "started"].includes(sent.delivery)) {
        throw new BindingError("Unexpected T3 response. Check the original thread.");
      }
      console.error("Waiting for T3 to confirm the pairing message…" +
        (self ? " It starts after the current turn in this thread ends." : ""));
      for (;;) {
        const next = await read(deadline);
        if (seen(next)) return marker;
        allowPairing(next.thread);
        await delay(750, undefined, { signal: deadline });
      }
    } catch (error) {
      if (signal.aborted || error instanceof BindingError) throw error;
      if (!deadline.aborted) console.error(error instanceof Error ? error.message : String(error));
      console.error("Pairing was not confirmed. Check for a queued message before posting. Wait for it or cancel and reconnect later.");
    }
  }
  console.error("If the pairing message is absent, post these two lines in that thread. Posting may start a paid turn.");
  console.error(message);
  if (signal.aborted || await ask("Press Enter after posting, or q to cancel.")) throw new Error("Canceled.");
  return marker;
}

async function t3(options: Options, task: DesignTask) {
  console.error("Sign in through the MCP proxy. Credentials stay with the proxy. Allow reading projects and threads and queuing turns.\n" +
    "Approving on another device? Copy the localhost address the browser ends on and run design connect t3 --callback 'ADDRESS' on this machine.");
  const proxy = await proxyCommand(options);
  await listenT3(task, proxy, async (tools, signal) => {
    signal.addEventListener("abort", () => input?.close(), { once: true });
    const env = await tools<{ environmentId: string; label: string }>("t3_environment_read", { environmentId: options.environment });
    const { environmentId } = env;
    if (!environmentId || (options.environment && options.environment !== environmentId)) throw new Error("Different T3 environment.");
    console.error(`T3 environment · ${label(env.label || environmentId)} · ${label(environmentId)}`);

    const resume = task.host === "t3";
    const selected = options.thread || (resume ? task.sessionId : hereThread(options));
    const choice = selected ? undefined : await chooseThread(tools, environmentId, options.project);
    const sessionId = selected ?? choice!.threadId;
    const target = { environmentId, threadId: sessionId };
    const { thread } = await tools<ThreadPage>("t3_thread_read", { ...target, limit: 1 }, signal);
    const projectId = options.project ?? choice?.projectId ?? thread.projectId;
    if (!sessionId || thread.threadId !== sessionId || !writable(thread, projectId)) {
      throw new Error("Select a writable Codex or Claude thread in the chosen project.");
    }
    const project = await tools<Project>("t3_project_read", { environmentId, projectId });
    if (project.id !== projectId || project.archivedAt || project.deletedAt ||
        !samePath(thread.worktreePath ?? project.workspaceRoot, checkout)) {
      throw new Error("The selected thread uses a different checkout or inactive project. Choose the thread owning this directory.");
    }
    console.error(`T3 project · ${label(project.title || projectId)}\n${agentName(thread)} thread · ${label(thread.title || sessionId)} · ${label(sessionId)}`);
    let marker = options.marker ?? task.marker;
    if (!resume && !options.marker) {
      allowPairing(thread);
      marker = await pairThread(tools, options, task, target, async abort => {
        const project = await tools<Project>("t3_project_read", { environmentId, projectId }, abort);
        const page = await tools<ThreadPage>("t3_thread_read", { ...target, limit: 100, maxCharsPerItem: 4000 }, abort);
        if (project.id !== projectId || project.archivedAt || project.deletedAt ||
            page.thread.threadId !== sessionId || !writable(page.thread, projectId) ||
            !samePath(page.thread.worktreePath ?? project.workspaceRoot, checkout)) {
          throw new BindingError("The T3 destination changed. Select the intended thread again.");
        }
        return page;
      }, signal);
    }
    input?.close();
    return { environmentId, projectId, sessionId, marker, mode: resume ? task.mode : options.persistent ? "persistent" : "temporary" };
  });
}

// mcp-remote waits for the sign-in redirect on loopback of the listener's
// machine. A browser elsewhere cannot reach it, so the reviewer copies the
// address it ended on. Its code is useless without the PKCE verifier that
// stays with mcp-remote. Only forward it to a waiting mcp-remote.
async function deliverCallback(address: string) {
  const url = URL.parse(address.trim());
  const query = url?.searchParams;
  if (!url || url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !url.port ||
      url.username || url.password || url.hash || !query?.get("state") || !(query.get("code") || query.get("error")) ||
      url.pathname.startsWith("/.mcp-remote/") || url.pathname === "/wait-for-auth") {
    throw new Error("Paste the full localhost sign-in address your browser ended on, including code and state.");
  }
  const base = `http://127.0.0.1:${url.port}`;
  const waiting = await fetch(base + "/.mcp-remote/id", { signal: AbortSignal.timeout(3000) })
    .then(response => response.ok ? response.json() : undefined, () => undefined);
  if (waiting?.mcpRemote !== true) {
    throw new Error(`No sign-in is waiting on this machine at port ${url.port}. Start design connect t3 here, then open its new sign-in link.`);
  }
  const response = await fetch(base + url.pathname + url.search, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (response.status >= 400) throw new Error("mcp-remote rejected the address: " + label((await response.text()).trim()));
  console.log("Delivered the sign-in address. The listener finishes sign-in; check its output.");
}

async function pi(options: Options, task: DesignTask) {
  input?.close();
  const extension = fileURLToPath(new URL(import.meta.url.endsWith(".js") ? "./pi.js" : "./pi.ts", import.meta.url));
  const resume = task.host === "pi";
  const args = ["--extension", extension, ...(resume ? ["--session", task.sessionId] : [])];
  const mode = resume ? "resume" : options.persistent ? "persistent" : "temporary";
  console.error(`Starting Pi for ${label(task.name || task.id)}. Use /design-disconnect to pause delivery.`);
  const finish = hostProcess("pi", task.id, "pi", args);
  const child = spawn("pi", args, {
    stdio: "inherit", env: { ...process.env, DESIGN_PI_CONNECT_TASK: task.id, DESIGN_PI_CONNECT_MODE: mode },
  });
  child.once("error", error => finish("error", failure(error)));
  let stopping = false;
  const stop = () => { stopping = true; child.kill("SIGTERM"); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const [status, signal] = await once(child, "exit");
  const failed = !stopping && status !== 0 && signal !== "SIGINT";
  finish(failed ? "error" : "ok", failed ? "exit" : undefined, status);
  if (failed) throw new Error("Pi stopped. Check the selected session and extension.");
}

async function main([host, ...args]: string[]) {
  if (!host || ["-h", "--help"].includes(host) || ["-h", "--help"].includes(args[0])) {
    console.log(help);
    return;
  }
  const options = argumentsFor([host, ...args]);
  if (options.auto || options.forget) return configureAuto(options);
  if (options.callback) return deliverCallback(options.callback);
  console.error("Connecting can deliver saved feedback and start paid model turns. Checkout · " + label(checkout));
  const task = await selectTask(options);
  if (task.host === "cli") await checkAttachment(task.id);
  if (host === "t3") await t3(options, task);
  else await pi(options, task);
}

const started = performance.now();
main(process.argv.slice(2)).catch(error => {
  if (error.code === "ENOENT") {
    console.error("Install " + (error.path || "the selected host command") + " on PATH before connecting.");
  } else console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
}).finally(() => {
  input?.close();
  const host = process.argv[2];
  if (host === "t3" || host === "pi") record("cli.command", { source: "cli", command: "connect", action: host,
    durationMs: performance.now() - started, outcome: process.exitCode ? "error" : "ok" });
});
