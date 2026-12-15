import { basename } from "node:path";
import { record } from "../../scripts/network-logs.ts";

const commands = new Set(["ssh", "scp", "sftp", "mcp-remote", "npx", "npm", "node", "bash", "sh", "zsh", "git", "design", "pi"]);
const flags = new Set(["--yes", "--help", "--version", "--transport", "--allow-http", "--debug", "--stdio", "--port",
  "-4", "-6", "-A", "-a", "-C", "-D", "-F", "-i", "-J", "-L", "-l", "-N", "-o", "-p", "-q", "-R", "-T", "-t",
  "-v", "-vv", "-vvv", "-W", "-X", "-c", "-lc", "--mode", "--extension", "--no-session", "--session", "--session-dir", "--model"]);

// Paths, targets, environment assignments, free-form flags and values can all
// contain credentials. Never attempt to reconstruct a command from this summary.
function commandSummary(executable: string, args: string[]) {
  const name = basename(executable);
  return { command: commands.has(name) ? name : "other", argCount: args.length,
    flags: [...new Set(args.map(arg => arg.split("=", 1)[0]).filter(arg => flags.has(arg)))].slice(0, 12) };
}

// Unlike the proxy's argv array, a Pi shell tool exposes one command string.
// Count words in a bounded preview, never interpret quoting or expand variables.
function shellSummary(line: string) {
  const [first, ...words] = line.slice(0, 4096).trim().split(/\s+/);
  const executable = first.replace(/^["']|["']$/g, "");
  const { command, flags } = commandSummary(executable === "$DESIGN_BIN" ? "design" : executable, words);
  return { command, flags, wordCount: words.length + 1 };
}

export function hostProcess(host: "t3" | "pi", taskId: string | undefined, command: string, args: string[]) {
  const started = performance.now();
  const context = { source: "host", host, taskId, ...commandSummary(command, args) };
  record("shell.start", context);
  let done = false;
  return (outcome: "ok" | "error" | "cancelled", reason?: string, exitCode?: number | null) => {
    if (done) return;
    done = true;
    record("shell.exit", { ...context, durationMs: performance.now() - started, outcome, reason, exitCode });
  };
}

const providers = new Set(["openai", "openai-codex", "azure-openai-responses", "anthropic", "google", "google-vertex",
  "google-gemini-cli", "amazon-bedrock", "mistral", "openrouter", "groq", "xai", "github-copilot", "deepseek", "cerebras"]);
const models = /^(?:gpt-\d{1,2}(?:\.\d{1,2})?(?:-(?:codex|mini|nano|pro))?|o[134](?:-mini)?|claude-(?:opus|sonnet|haiku)-\d{1,2}(?:-\d{1,2})?|gemini-\d{1,2}(?:\.\d{1,2})?-(?:pro|flash))$/;
const tokens = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? value : undefined;
type Message = {
  role: string;
  content?: string | { type: string; text?: string }[];
  model?: string; provider?: string; stopReason?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
};

type Events = { on(event: string, handler: (event: unknown) => Promise<void>): void };

// Pi may also host unrelated work. Observe only a run that consumes a message
// injected by this extension, and forget it on the next prompt or disconnect.
export function observePi(pi: Events, emit = record) {
  let queued: { key: string; taskId: string; eventId: string } | undefined;
  let active: { taskId: string; eventId: string } | undefined;
  let started = 0;
  let status: number | undefined;
  let responseMs: number | undefined;
  let firstOutputMs: number | undefined;
  const tools = new Map<string, { started: number; fields: object; shell: boolean }>();
  function startRequest() {
    started = performance.now();
    status = responseMs = firstOutputMs = undefined;
  }
  function reset() {
    active = undefined;
    tools.clear();
  }
  pi.on("agent_end", async () => reset());
  pi.on("before_provider_request", async () => {
    if (active) startRequest();
  });
  pi.on("after_provider_response", async event => {
    if (!active) return;
    const code = (event as { status: number }).status;
    if (!Number.isInteger(code) || code < 100 || code > 599) return;
    status = code;
    responseMs = performance.now() - started;
    if (code >= 400) emit("provider.response", { source: "host", host: "pi", ...active,
      status, outcome: "error", reason: "http_" + status, durationMs: responseMs });
  });
  pi.on("message_update", async event => {
    if (!active || firstOutputMs !== undefined) return;
    const type = (event as { assistantMessageEvent?: { type: string } }).assistantMessageEvent?.type;
    if (type === "text_delta" || type === "thinking_delta" || type === "toolcall_delta")
      firstOutputMs = performance.now() - started;
  });
  pi.on("message_end", async event => {
    const { message } = event as { message?: Message };
    if (message?.role === "user") {
      reset();
      if (!queued) return;
      const text = typeof message.content === "string" ? message.content :
        message.content?.find(part => part.type === "text")?.text;
      if (text?.startsWith("[" + queued.key + "]\n")) {
        active = { taskId: queued.taskId, eventId: queued.eventId };
        queued = undefined;
        startRequest();
      }
    } else if (active && message?.role === "assistant") {
      const { usage, stopReason } = message;
      const provider = message.provider && providers.has(message.provider) ? message.provider : "other";
      const model = typeof message.model === "string" && models.test(message.model) ? message.model : "other";
      emit("provider.turn", { source: "host", host: "pi", ...active, durationMs: performance.now() - started,
        provider, model, op: provider + "/" + model, status, responseMs, firstOutputMs,
        inputTokens: tokens(usage?.input), outputTokens: tokens(usage?.output),
        cacheRead: tokens(usage?.cacheRead), cacheWrite: tokens(usage?.cacheWrite),
        phase: stopReason && ["stop", "length", "toolUse", "error", "aborted"].includes(stopReason) ? stopReason : "other",
        outcome: stopReason === "error" ? "error" : stopReason === "aborted" ? "cancelled" : "ok" });
      startRequest();
    }
  });
  pi.on("tool_execution_start", async event => {
    if (!active || tools.size >= 64) return;
    const { toolCallId, toolName, args } = event as { toolCallId: string; toolName: string; args?: { command?: string } };
    const shell = toolName === "bash" || toolName === "shell";
    const mcp = typeof toolName === "string" && /^mcp(?:_|$)/.test(toolName);
    if (!shell && !mcp) return;
    tools.set(toolCallId, { started: performance.now(), shell, fields: { op: shell ? "shell" : "mcp",
      ...(mcp && { argCount: Object.keys(args ?? {}).length }),
      ...(shell && typeof args?.command === "string" && shellSummary(args.command)) } });
  });
  pi.on("tool_execution_end", async event => {
    const { toolCallId, isError } = event as { toolCallId: string; isError: boolean };
    const tool = tools.get(toolCallId);
    if (!tool || !active) return;
    tools.delete(toolCallId);
    emit(tool.shell ? "shell.exit" : "mcp.request", { source: "host", host: "pi", ...active, ...tool.fields,
      durationMs: performance.now() - tool.started,
      outcome: isError ? "error" : "ok" });
  });
  return {
    queued(key: string, taskId: string, eventId: string) { queued = { key, taskId, eventId }; },
    reset() { reset(); queued = undefined; },
  };
}
