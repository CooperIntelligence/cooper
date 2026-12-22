import { z } from "zod";
import type { Tool, ToolResult } from "./tool.js";

const unavailable: ToolResult = {
  content: "Background jobs are unavailable in this session.",
  isError: true,
};

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

const listInput = z.object({});

export const jobListTool: Tool<typeof listInput> = {
  name: "job_list",
  description:
    "List background jobs started in this conversation with their status and unread output size.",
  inputSchema: listInput,
  capabilities: ["read"],
  actionOf() {
    return { kind: "job.read" };
  },
  summarize() {
    return "List background jobs";
  },
  execute(_input, ctx) {
    if (ctx.jobs === undefined) return Promise.resolve(unavailable);
    const jobs = ctx.jobs.list();
    if (jobs.length === 0) {
      return Promise.resolve({ content: "No background jobs." });
    }
    const now = Date.now();
    const lines = jobs.map((job) => {
      const state = job.status === "running"
        ? `running ${formatDuration(now - job.startedAt)}`
        : job.status === "killed"
          ? "killed"
          : `exited (code ${job.exitCode ?? "unknown"})`;
      const unread = job.unreadChars > 0 ? ` · ${job.unreadChars} unread chars` : "";
      return `${job.id} · ${state}${unread} · ${job.command}`;
    });
    return Promise.resolve({ content: lines.join("\n") });
  },
};

const outputInput = z.object({
  job_id: z.string().min(1).describe("The job id returned by shell or job_list."),
  wait: z.boolean().optional()
    .describe("Wait until the job produces output, exits, or the timeout expires. Defaults to false."),
  timeout_ms: z.number().int().min(100).max(600_000).optional()
    .describe("How long a wait may block in milliseconds. Defaults to 5000. Never stops the job."),
});

export const jobOutputTool: Tool<typeof outputInput> = {
  name: "job_output",
  description:
    "Read output of a background job this conversation owns that has not been read yet. " +
    "Reading advances the cursor; a wait timeout returns the current state without stopping the job.",
  inputSchema: outputInput,
  capabilities: ["read"],
  actionOf(input) {
    return { kind: "job.read", job: input.job_id };
  },
  summarize(input) {
    return `Read output of ${input.job_id}${input.wait ? " (waiting)" : ""}`;
  },
  async execute(input, ctx) {
    if (ctx.jobs === undefined) return unavailable;
    const chunk = await ctx.jobs.read(input.job_id, {
      ...(input.wait === undefined ? {} : { wait: input.wait }),
      ...(input.timeout_ms === undefined ? {} : { timeoutMs: input.timeout_ms }),
    });

    // A missing job answers through the same shape; surface it as an error.
    if (chunk.stderr.startsWith("No such job:")) {
      return { content: chunk.stderr, isError: true };
    }

    const sections: string[] = [];
    if (chunk.status === "running") {
      sections.push(`[${chunk.id} · running]`);
    } else {
      sections.push(`[${chunk.id} · ${chunk.status}${chunk.exitCode === undefined ? "" : ` · exit code ${chunk.exitCode}`}${chunk.signal ? ` (signal ${chunk.signal})` : ""}]`);
    }
    if (chunk.truncated) sections.push("[… older unread output dropped …]");
    if (chunk.stdout.trim()) sections.push(chunk.stdout.trimEnd());
    if (chunk.stderr.trim()) sections.push(`[stderr]\n${chunk.stderr.trimEnd()}`);
    if (!chunk.stdout.trim() && !chunk.stderr.trim()) sections.push("(no unread output)");
    return { content: sections.join("\n\n") };
  },
};

const killInput = z.object({
  job_id: z.string().min(1).describe("The job id returned by shell or job_list."),
});

export const jobKillTool: Tool<typeof killInput> = {
  name: "job_kill",
  description:
    "Stop a background job this conversation owns. Asks the process to exit, then terminates the process tree if it does not.",
  inputSchema: killInput,
  capabilities: ["execute"],
  actionOf(input) {
    return { kind: "job.kill", job: input.job_id };
  },
  summarize(input) {
    return `Stop background job ${input.job_id}`;
  },
  preview(input, ctx) {
    const job = ctx.jobs?.list().find((candidate) => candidate.id === input.job_id);
    if (job === undefined) {
      return { kind: "invalid", reason: `No such job: ${input.job_id}` };
    }
    return {
      kind: "text",
      title: "Stop background job",
      text: `${job.id} · ${job.command}\nThe process tree will be terminated.`,
    };
  },
  async execute(input, ctx) {
    if (ctx.jobs === undefined) return unavailable;
    const result = await ctx.jobs.kill(input.job_id);
    if ("missing" in result) return { content: result.missing, isError: true };
    return {
      content: `${result.id} is ${result.status}${result.exitCode === undefined ? "" : ` (exit code ${result.exitCode})`}.`,
    };
  },
};

export const jobTools: Tool[] = [jobListTool, jobOutputTool, jobKillTool];
