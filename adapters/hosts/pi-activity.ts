// Summarize Pi's RPC event stream for Studio. The service keeps only the
// latest snapshot, so it holds bounded text and never streams raw deltas.

export type Step = {
  at: number;
  kind: "request" | "tool" | "reply" | "retry" | "error" | "idle";
  text: string;
  id?: string;
  ok?: boolean;
  ms?: number;
};

export type Snapshot = {
  state: "starting" | "idle" | "thinking" | "writing" | "tool" | "retrying" | "compacting";
  detail?: string;
  since: number;
  model?: { provider: string; id: string; thinking?: string };
  transcript?: string;
  preview?: string;
  turns: number;
  tokens: number;
  cost: number;
  steps: Step[];
};

type Row = Record<string, any>;

const STEPS = 40;
const PREVIEW = 280;

// Pi's tool calls can include a listener's private lease. The workspace must
// never see it, even though its viewer owns the task.
const SECRET = /("?(?:claimId|lease|listenerKey|token|marker|secret|password|apiKey|api_key)"?\s*[:=]\s*"?)[^"',}\s]+/gi;
export function redact(text: string) {
  return text.replace(SECRET, "$1…");
}

function clip(text: string, max: number) {
  const flat = redact(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

function tail(text: string, max: number) {
  const flat = redact(text).replace(/\s+/g, " ").trimStart();
  return flat.length > max ? "…" + flat.slice(flat.length - max + 1) : flat;
}

export function describeTool(name: string, args: unknown) {
  const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
  const path = input.path ?? input.file_path ?? input.filePath;
  if (name === "bash" && typeof input.command === "string") return clip(`$ ${input.command.split("\n")[0]}`, 160);
  if (typeof path === "string") return clip(`${name} ${path}`, 160);
  const shown = JSON.stringify(args ?? {});
  return clip(shown === "{}" ? name : `${name} ${shown}`, 160);
}

function text(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(part => part?.type === "text").map(part => part.text).join("\n");
}

export class Activity {
  #snapshot: Snapshot = { state: "starting", since: Date.now(), turns: 0, tokens: 0, cost: 0, steps: [] };
  #buffer = "";

  snapshot(): Snapshot {
    return structuredClone(this.#snapshot);
  }

  #set(state: Snapshot["state"], detail?: string) {
    const s = this.#snapshot;
    if (s.state !== state || s.detail !== detail) s.since = Date.now();
    s.state = state;
    s.detail = detail;
  }

  #step(step: Omit<Step, "at">) {
    const steps = this.#snapshot.steps;
    steps.push({ at: Date.now(), ...step });
    if (steps.length > STEPS) steps.splice(0, steps.length - STEPS);
  }

  // Report the configured model and session file from get_state.
  state(data: Row) {
    const model = data?.model;
    if (model?.provider && model?.id) {
      this.#snapshot.model = { provider: String(model.provider), id: String(model.id), thinking: data.thinkingLevel };
    }
    if (typeof data?.sessionFile === "string") this.#snapshot.transcript = data.sessionFile;
  }

  // Returns true when the snapshot changed in a way worth publishing.
  event(row: Row): boolean {
    const s = this.#snapshot;
    switch (row.type) {
      case "agent_start":
        this.#set("thinking");
        return true;
      case "turn_start":
        s.turns++;
        this.#set("thinking");
        return true;
      case "message_start":
        if (row.message?.role === "assistant") this.#buffer = "";
        return false;
      case "message_update": {
        const update = row.assistantMessageEvent ?? {};
        if (update.type === "thinking_start") {
          this.#buffer = "";
          this.#set("thinking");
        } else if (update.type === "text_start") {
          this.#buffer = "";
          this.#set("writing");
        } else if (update.type === "toolcall_start") {
          this.#set("tool", `Preparing ${update.toolName ?? "a tool"}`);
        } else if (update.type === "thinking_delta" || update.type === "text_delta") {
          this.#buffer = (this.#buffer + (update.delta ?? "")).slice(-PREVIEW * 4);
          s.preview = tail(this.#buffer, PREVIEW);
        } else return false;
        return true;
      }
      case "message_end": {
        const message = row.message ?? {};
        if (message.role === "user") {
          const first = text(message.content).split("\n").find((line: string) => line.trim() && !/^\[[^\]]+\]$/.test(line.trim()));
          this.#step({ kind: "request", text: clip(first ?? "New request", 160) });
          return true;
        }
        if (message.role !== "assistant") return false;
        const usage = message.usage ?? {};
        s.tokens += Number(usage.totalTokens) || 0;
        s.cost += Number(usage.cost?.total) || 0;
        if (message.stopReason === "error") {
          this.#step({ kind: "error", text: clip(message.errorMessage || "Model request failed", 200) });
        } else {
          const reply = text(message.content);
          if (reply.trim()) this.#step({ kind: "reply", text: clip(reply, 240) });
        }
        s.preview = undefined;
        return true;
      }
      case "tool_execution_start": {
        const summary = describeTool(row.toolName, row.args);
        this.#set("tool", summary);
        this.#step({ kind: "tool", id: row.toolCallId, text: summary });
        return true;
      }
      case "tool_execution_end": {
        const step = s.steps.findLast(item => item.kind === "tool" && item.id === row.toolCallId);
        if (step) {
          step.ok = !row.isError;
          if (typeof row.durationMs === "number") step.ms = Math.round(row.durationMs);
        }
        this.#set("thinking");
        return true;
      }
      case "auto_retry_start":
        this.#set("retrying", clip(`Attempt ${row.attempt}/${row.maxAttempts}: ${row.errorMessage ?? "retrying"}`, 200));
        this.#step({ kind: "retry", text: s.detail! });
        return true;
      case "auto_retry_end":
        if (row.success === false) this.#step({ kind: "error", text: clip(row.finalError ?? "Retries failed", 200) });
        return true;
      case "compaction_start":
        this.#set("compacting");
        return true;
      case "compaction_end":
        this.#set("thinking");
        return true;
      case "agent_settled":
        this.#set("idle");
        s.preview = undefined;
        this.#step({ kind: "idle", text: row.aborted ? "Stopped" : "Waiting for feedback" });
        return true;
      default:
        return false;
    }
  }
}
