import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { Task } from "../../sdk/client.ts";

const execute = promisify(execFile);
const id = z.string().regex(/^[a-f0-9]{32}$/);

// Keep reviewer authority outside design_call. Only the MCP client's own
// elicitation response can approve this specific revision.
export function registerLock(server: McpServer, binary: string) {
  server.registerTool("design_request_lock", {
    description: "Ask the reviewer to lock one reviewed design. Use exact task and revision IDs. Never grants checkout writes.",
    inputSchema: z.strictObject({ taskId: id, revisionId: id }),
  }, async ({ taskId, revisionId }, { signal }) => {
    const options = { signal, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 };
    const task: Task = JSON.parse((await execute(binary,
      ["call", "task.get", JSON.stringify({ taskId, watch: false })], options)).stdout);
    const target = task.revisions.find(r => r.id === revisionId);
    if (task.id !== taskId || task.options?.archive || !target || target.superseded ||
        target.status !== "ready" || target.label === "Current") {
      throw new Error("Choose an active, reviewed alternative using its exact revision ID.");
    }
    const receipt = (status: string, instructions?: string) => {
      const structuredContent = { taskId, revisionId, label: target.label, status, ...(instructions ? { instructions } : {}) };
      return { structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
    };
    if (task.lockedId === revisionId) return receipt("locked");
    if (!server.server.getClientCapabilities()?.elicitation?.form) {
      return receipt("needs-reviewer", `Ask the reviewer to open the link from design url ${taskId} --review ${revisionId}, or run design lock ${taskId} ${revisionId} in their terminal. Never confirm on their behalf.`);
    }
    const label = (value: string) => value.replace(/\p{C}/gu, " ").slice(0, 100);
    const answer = await server.server.elicitInput({
      mode: "form",
      message: `Lock ${label(target.label)} for ${label(task.name || task.checkout)}?\nTask ${taskId}\nRevision ${revisionId}\nThis selects the design only. Checkout files stay unchanged.`,
      requestedSchema: {
        type: "object", required: ["confirm"],
        properties: { confirm: { type: "boolean", title: "Lock this direction", default: false } },
      },
    }, { signal });
    if (answer.action !== "accept" || answer.content?.confirm !== true) return receipt("declined");
    signal.throwIfAborted();
    const result = execute(binary, ["lock", taskId, revisionId, "--if-locked", task.lockedId || "none"], options);
    result.child.stdin!.on("error", () => {}).end("yes\n");
    const updated: Task = JSON.parse((await result).stdout.trim().split("\n").at(-1)!);
    if (updated.lockedId !== revisionId) throw new Error("Selection changed. Review the current alternatives.");
    return receipt("locked");
  });
}
