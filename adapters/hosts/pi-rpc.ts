import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { call } from "./inbox.ts";
import { Activity } from "./pi-activity.ts";
import type { Task } from "./inbox.ts";
import { failure } from "../../scripts/network-logs.ts";
import { hostProcess } from "./telemetry.ts";

type PairedTask = Task & { events: Array<{ status: string }>; hasAssignedWork?: boolean };

// An explicitly armed watcher holds no lease and starts no Pi process until
// there is work. A lost session never authorizes a fresh one.
async function selectedTask(taskId: string, watch: boolean) {
  for (;;) {
    const task = await call<PairedTask>("task.get", { taskId });
    if (task.transferred) throw new Error("The reviewer selected another session for this task.");
    if (task.host !== "pi" || task.id !== taskId || !task.sessionId) throw new Error("Expected a bound Pi task");
    if (!watch) return task;
    if (task.mode !== "persistent") throw new Error("A temporary Pi task cannot be watched");
    if (!task.connected && (task.hasAssignedWork || task.events.some(event => event.status === "saved" || event.status === "received"))) return task;
    await delay(1500);
  }
}

// Pi's stream is JSONL split only on LF. readline would also split on U+2028
// and U+2029, which are valid inside JSON strings such as model output.
function records(stream: NodeJS.ReadableStream, line: (text: string) => void) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  stream.on("data", (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const row = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (row) line(row);
    }
  });
}

// A model is passed straight to Pi's --model. Accept a provider/id pattern
// with an optional thinking suffix, never another flag.
function modelArgument(value: string | undefined) {
  if (!value) return [];
  if (!/^[A-Za-z0-9~][A-Za-z0-9._~:/@+-]{0,199}$/.test(value)) throw new Error("Invalid Pi model");
  return ["--model", value];
}

// Use the same extension in the managed process and a user's Pi terminal.
// This keeps identity checks and delivery local to the active session branch.
async function supervise(args: string[]) {
  const [action, value, trust, policy] = args;
  const resume = args.length === 2 && ["resume", "watch"].includes(action) && /^[a-zA-Z0-9_-]+$/.test(value);
  const bind = action === "bind" && ["temporary", "persistent"].includes(value) && trust === "--trust" &&
    (args.length === 3 || (args.length === 4 && ["reported", "verified"].includes(policy)));
  const workspace = action === "workspace" && args.length === 2 && /^[a-f0-9]{32}$/.test(value) &&
    !!process.env.DESIGN_PI_MARKER;
  if (!resume && !bind && !workspace) {
    throw new Error("Usage: node pi-rpc.ts bind temporary|persistent --trust [reported|verified] OR resume|watch TASK_ID");
  }
  const task = resume ? await selectedTask(value, action === "watch") : undefined;
  const extension = fileURLToPath(new URL("./pi.ts", import.meta.url));
  // A workspace session keeps its transcript in the task's private folder,
  // apart from the sessions Pi lists for this checkout.
  const sessions = workspace ? process.env.DESIGN_PI_SESSION_DIR : undefined;
  const piArgs = [
    "--mode", "rpc", "--extension", extension,
    ...(workspace ? sessions ? ["--session-dir", sessions] : ["--no-session"] : []),
    ...(workspace ? modelArgument(process.env.DESIGN_PI_MODEL) : []),
    ...(task ? ["--session", task.sessionId] : []),
  ];
  const finish = hostProcess("pi", workspace ? value : task?.id, "pi", piArgs);
  const child = spawn("pi", piArgs, {
    cwd: task?.checkout ?? process.cwd(),
    env: { ...process.env, DESIGN_PI_MANAGED: action },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  child.once("error", error => finish("error", failure(error)));
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    child.stdin.end();
    setTimeout(() => child.kill("SIGKILL"), workspace ? 750 : 8_000).unref();
  }
  // The service owns this stdin pipe. Close Pi even if the service crashes.
  if (workspace) process.stdin.once("end", stop).resume();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.stdin.on("error", stop);
  let fault: string | undefined;
  let reason: string | undefined;
  let connected = false;
  let sessionId: string;
  const timer = setTimeout(() => {
    reason = "timeout";
    fault = "Timed out checking the Pi session and connecting its extension";
    stop();
  }, 45_000);
  function request(type: string, extra?: object) {
    child.stdin.write(JSON.stringify({ type, id: type, ...extra }) + "\n");
  }
  // The service shows what a workspace Pi is doing. Publish at most a few
  // snapshots per second; deltas only change the latest preview text.
  const activity = new Activity();
  let published = 0;
  let pending: NodeJS.Timeout | undefined;
  function publish() {
    if (!workspace || stopping) return;
    clearTimeout(pending);
    pending = undefined;
    published = Date.now();
    console.log(JSON.stringify({ activity: activity.snapshot() }));
  }
  function changed() {
    if (!workspace || pending) return;
    pending = setTimeout(publish, Math.max(0, 400 - (Date.now() - published)));
  }
  records(child.stdout, line => {
    if (stopping) return;
    try {
      const row = JSON.parse(line);
      if (activity.event(row)) changed();
      if (workspace && row.type === "extension_error") throw new Error(row.error || "Pi extension failed");
      if (workspace && row.type === "message_end" && row.message?.role === "assistant" &&
        row.message.stopReason === "error") {
        reason = "provider";
        throw new Error(row.message.errorMessage || "Pi could not complete its turn");
      }
      if (row.type === "extension_ui_request") {
        if (row.method === "notify") {
          if (workspace && row.notifyType === "error") {
            // execFile diagnostics include the CLI argument containing the
            // private lease. Surface the service's reason to the workspace.
            const reason = String(row.message).split("\n").findLast(line => line.startsWith("Error: "));
            throw new Error(reason ?? row.message);
          }
          if (row.message?.startsWith(workspace ? `Agentic Design connected to ${value} (temporary)` : "Agentic Design connected to ")) connected = true;
          console.error(row.message);
        } else if (["select", "confirm", "input", "editor"].includes(row.method)) {
          if (workspace) throw new Error("Pi needs interactive input. Attach a Pi terminal to continue.");
          console.error("Pi needs interactive input. No answer was sent.");
        }
      }
      if (row.type !== "response") return;
      if (!row.success) throw new Error(row.error || "Pi rejected the connection");
      if (row.id === "get_state") {
        if (!row.data.sessionId || (task && row.data.sessionId !== task.sessionId)) {
          throw new Error("Pi opened a different session");
        }
        sessionId = row.data.sessionId;
        activity.state(row.data);
        request("get_commands");
      } else if (row.id === "get_commands") {
        const name = workspace ? "design-attach" : task ? "design-connect" : "design-bind";
        const command = row.data.commands.find((cmd: { name: string }) => cmd.name === name);
        if (!command || (workspace && (command.source !== "extension" || !command.sourceInfo?.path ||
          realpathSync(command.sourceInfo.path) !== realpathSync(extension)))) {
          throw new Error("Pi did not load the Agentic Design extension");
        }
        request("prompt", { message: `/${name} ${bind ? args.slice(1).join(" ") : value}` });
      } else if (row.id === "prompt") {
        if (row.data.disposition !== "handled" || !connected) throw new Error("Pi did not confirm the requested design binding");
        clearTimeout(timer);
        if (workspace) {
          console.log(JSON.stringify({ sessionId }));
          publish();
        }
      }
    } catch (error) {
      fault = error instanceof Error ? error.message : "Invalid Pi response";
      stop();
    }
  });
  request("get_state");
  try {
    const [status] = await exit;
    const unexpected = !stopping && (workspace || !connected || status !== 0);
    finish(fault || unexpected ? "error" : "ok", reason ?? (fault ? "rpc" : unexpected ? "exit" : undefined), status);
    if (fault) throw new Error(fault);
    if (unexpected) throw new Error("Pi RPC stopped unexpectedly");
  } finally {
    clearTimeout(timer);
    clearTimeout(pending);
    if (workspace) process.stdin.destroy();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

supervise(process.argv.slice(2)).catch(error => {
  if (process.argv[2] === "workspace") {
    const reason = error.code === "ENOENT" ? "Pi is unavailable. Install pi on the service PATH and restart the service." : error.message;
    console.log(JSON.stringify({ error: reason }));
  }
  console.error(error.message);
  process.exitCode = 1;
});
