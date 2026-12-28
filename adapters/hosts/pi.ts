import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BindingError, call, checkTask, connect, deliveryKey, message, offers } from "./inbox.ts";
import type { Call, Connection, Destination, Task } from "./inbox.ts";
import { observePi } from "./telemetry.ts";

// The extension only needs this subset of Pi's API. Pi supplies the runtime.
type Part = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Binding = Pick<Task, "id" | "marker" | "mode" | "sessionId"> & { paused?: boolean };
type Entry = {
  type: string;
  customType?: string;
  data?: Binding;
  message?: { role: string; content: string | Part[] };
};
type Context = {
  sessionManager: {
    getSessionId(): string;
    getCwd(): string;
    getBranch(): Entry[];
  };
  ui: { notify(text: string, type?: "info" | "error"): void };
  isIdle(): boolean;
  hasPendingMessages(): boolean;
};
type Pi = {
  on(event: string, handler: (event: unknown, ctx: Context) => Promise<void>): void;
  registerCommand(name: string, command: {
    description: string;
    handler: (args: string, ctx: Context) => Promise<void>;
  }): void;
  appendEntry(key: string, value: Binding | null): void;
  sendUserMessage(parts: Part[], options?: { deliverAs: "followUp" }): void;
};

const bindingKey = "agentic-design.binding";
function binding(ctx: Context) {
  return ctx.sessionManager.getBranch()
    .findLast(entry => entry.type === "custom" && entry.customType === bindingKey)?.data;
}

export function piDestination(task: Task, pi: Pick<Pi, "sendUserMessage">, ctx: Context, active: () => boolean,
  queuedTurn?: (key: string, taskId: string, eventId: string) => void): Destination {
  const session = ctx.sessionManager;
  const offer = offers();
  function verify() {
    checkTask(task, "pi", session.getSessionId(), session.getCwd());
    const saved = binding(ctx);
    if (!active() || saved?.id !== task.id || saved.marker !== task.marker || saved.sessionId !== task.sessionId) {
      throw new BindingError("Missing design binding on this Pi session branch");
    }
  }
  return {
    async check() { verify(); },
    async deliver(event, canSend, progress) {
      verify();
      const key = deliveryKey(task, event);
      const received = session.getBranch().some(entry => {
        if (entry.type !== "message" || entry.message?.role !== "user") return false;
        const { content } = entry.message;
        const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
        return text?.startsWith(`[${key}]\n`);
      });
      if (received) return true;
      // Escape in Pi stops the agent and empties its queue. An idle session
      // with nothing pending no longer has the message.
      const next = await offer.next(key, () => ctx.hasPendingMessages() || !ctx.isIdle());
      if (typeof next === "string") {
        if (next === "removed") progress?.("removed");
        return false;
      }
      if (ctx.hasPendingMessages()) {
        progress?.("waiting");
        return false;
      }
      const parts: Part[] = [{ type: "text", text: message(task, event) }];
      const paths = new Set([event.imagePath]);
      for (const reference of event.references ?? []) {
        if (reference.evidenceKind && reference.evidenceKind !== "unavailable") paths.add(reference.imagePath);
      }
      for (const path of paths) {
        if (!path) continue;
        const image = await readFile(path);
        parts.push({ type: "image", data: image.toString("base64"), mimeType: "image/png" });
      }
      if (canSend && !await canSend()) return false;
      // The session could have changed while reading a capture. No await
      // between the final check and injection into this extension's session.
      verify();
      if (ctx.hasPendingMessages()) return false;
      queuedTurn?.(key, event.taskId ?? task.id, event.id);
      pi.sendUserMessage(parts, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
      offer.sent(key);
      progress?.("queued");
      return false;
    },
  };
}

export default function designPi(pi: Pi, rpc: Call = call) {
  const telemetry = observePi(pi);
  let inbox: Connection | undefined;
  let generation = 0;
  let retry: NodeJS.Timeout | undefined;

  async function stop() {
    telemetry.reset();
    generation++;
    clearTimeout(retry);
    const previous = inbox;
    inbox = undefined;
    await previous?.close();
  }

  async function start(ctx: Context, reconnect: boolean, expected?: string, retries = 21, onlyIfIdle = false) {
    const run = generation + 1;
    await stop();
    if (run !== generation) return;
    const saved = binding(ctx);
    if (!saved || saved.sessionId !== ctx.sessionManager.getSessionId() ||
      (expected && saved.id !== expected)) {
      if (reconnect) throw new Error("No design task bound on this branch");
      return;
    }
    if (!reconnect && (saved.mode !== "persistent" || saved.paused)) return;
    if (saved.paused && process.env.DESIGN_PI_MANAGED === "watch") {
      const reason = "Delivery was disconnected. Explicitly resume the original Pi session.";
      ctx.ui.notify(reason, "error");
      throw new Error(reason);
    }
    const task = await rpc<Task>("task.get", { taskId: saved.id });
    if (run !== generation) return;
    if (task.transferred) throw new Error("The reviewer selected another session for this task.");
    if (task.id !== saved.id || task.mode !== saved.mode) throw new Error("Design task changed");
    const automatic = !reconnect || process.env.DESIGN_PI_MANAGED === "watch";
    // A crashed terminal can leave a 30-second lease. Retry in the background
    // for just over one lease, checking the same branch on every attempt.
    if (!reconnect && task.connected && retries > 0) {
      retry = setTimeout(() => {
        if (run !== generation) return;
        void start(ctx, false, saved.id, retries - 1).catch(error => ctx.ui.notify(error.message, "error"));
      }, 1500);
      return;
    }
    if (automatic && task.connected) throw new Error("Another session is already connected");
    // A workspace lease can be established before the supervisor receives
    // Pi's RPC reply. Hold feedback until the service verifies both identities.
    let ready = false;
    const managed: Call = async <T>(op: string, input: object) => {
      if (op === "host.next" && !ready) {
        ready = (await rpc<{ ready: boolean }>("host.status", { taskId: task.id })).ready;
        if (!ready) return { event: null } as T;
      }
      // Rust releases the lease when the child exits. Invoking the CLI from
      // session_shutdown could otherwise restart a stopped service.
      if (op === "host.disconnect") return {} as T;
      return rpc<T>(op, input);
    };
    const transport = process.env.DESIGN_PI_MANAGED === "workspace" ? managed : rpc;
    const connection = await connect(task, piDestination(task, pi, ctx, () => generation === run, telemetry.queued),
      transport, automatic || onlyIfIdle);
    if (run !== generation) {
      await connection.close();
      return;
    }
    if (saved.paused) pi.appendEntry(bindingKey, { ...saved, paused: false });
    inbox = connection;
    inbox.start(error => ctx.ui.notify(error, "error"));
    ctx.ui.notify(`Agentic Design connected to ${task.id} (${task.mode}). Open with design browser ${task.id}`);
  }

  pi.on("session_start", async (_, ctx) => {
    // Consume this launch request once. Switching branches or opening another
    // design in the same terminal must never repeat an initial attachment.
    const taskId = process.env.DESIGN_PI_CONNECT_TASK;
    const mode = process.env.DESIGN_PI_CONNECT_MODE;
    if (taskId && mode && !process.env.DESIGN_PI_MANAGED) {
      delete process.env.DESIGN_PI_CONNECT_TASK;
      delete process.env.DESIGN_PI_CONNECT_MODE;
      if (mode === "resume") return start(ctx, true, taskId, 0, true);
      if (mode !== "temporary" && mode !== "persistent") throw new Error("Invalid Pi connection mode");
      return bind(ctx, mode, { taskId }, true);
    }
    // The RPC supervisor explicitly selects one task after verifying get_state.
    if (!process.env.DESIGN_PI_MANAGED) await start(ctx, false);
  });
  pi.on("session_shutdown", stop);

  async function bind(ctx: Context, mode: Task["mode"], target: { taskId: string } | { policy: string }, onlyIfIdle = false) {
    const previous = binding(ctx);
    if (previous && !previous.paused) throw new Error("Already bound. Use /design-connect or /design-disconnect first.");
    const sessionId = ctx.sessionManager.getSessionId();
    const checkout = ctx.sessionManager.getCwd();
    const marker = process.env.DESIGN_PI_MANAGED === "workspace" ? process.env.DESIGN_PI_MARKER : randomUUID();
    if (!marker) throw new Error("Missing workspace Pi launch marker");
    const run = generation;
    const identity = { host: "pi", mode, marker, sessionId, checkout };
    const result = "taskId" in target
      ? await rpc<{ id: string }>("host.attach", { ...identity, ...target, workspace: process.env.DESIGN_PI_MANAGED === "workspace" })
      : await rpc<{ id: string }>("task.bind", { ...identity, ...target, trusted: true });
    if (run !== generation || sessionId !== ctx.sessionManager.getSessionId() ||
      checkout !== ctx.sessionManager.getCwd() || ("taskId" in target && result.id !== target.taskId)) {
      throw new Error("Pi session or task changed during binding");
    }
    pi.appendEntry(bindingKey, { id: result.id, mode, marker, sessionId });
    await start(ctx, true, result.id, 0, onlyIfIdle);
  }

  pi.registerCommand("design-bind", {
    description: "Start a design task. Use /design-bind temporary|persistent --trust [reported|verified]",
    async handler(args, ctx) {
      const match = /^(temporary|persistent) --trust(?: (reported|verified))?$/.exec(args.trim());
      if (!match) throw new Error("Expected /design-bind temporary|persistent --trust [reported|verified]");
      await bind(ctx, match[1] as Task["mode"], { policy: match[2] ?? "reported" });
    },
  });
  pi.registerCommand("design-attach", {
    description: "Connect an existing unbound design in this checkout. Use /design-attach TASK_ID [temporary|persistent]",
    async handler(args, ctx) {
      const match = /^([a-zA-Z0-9_-]+)(?: (temporary|persistent))?$/.exec(args.trim());
      if (!match) throw new Error("Expected /design-attach TASK_ID [temporary|persistent]");
      await bind(ctx, match[2] === "persistent" ? "persistent" : "temporary", { taskId: match[1] });
    },
  });
  pi.registerCommand("design-connect", {
    description: "Resume the design task bound to this branch for this session",
    async handler(args, ctx) { await start(ctx, true, args.trim()); },
  });
  pi.registerCommand("design-disconnect", {
    description: "Pause delivery on this branch until you explicitly reconnect",
    async handler(_, ctx) {
      const saved = binding(ctx);
      if (saved) pi.appendEntry(bindingKey, { ...saved, paused: true });
      await stop();
    },
  });
}
