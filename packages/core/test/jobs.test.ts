import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JobService, jobScope } from "../src/jobs.js";
import { createRunCommandTool, type CommandShell } from "../src/tools/shell.js";
import { jobKillTool, jobListTool, jobOutputTool } from "../src/tools/job.js";
import type { ToolContext } from "../src/tools/tool.js";

let root = "";
const service = new JobService();
const owner = "session-a";

const shell: CommandShell = process.platform === "win32"
  ? { kind: "cmd", executable: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") }
  : { kind: "sh", executable: "/bin/sh" };
const shellTool = createRunCommandTool(shell);
/** A command that stays alive long enough to observe running state. */
const sleepCommand = process.platform === "win32"
  ? "ping -n 30 127.0.0.1 > NUL"
  : "sleep 30";

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-jobs-"));
});

afterAll(async () => {
  await service.shutdown();
  await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
});

const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({
  root,
  jobs: jobScope(service, owner),
  ...extra,
});

describe("JobService", () => {
  it("starts a job, reports output once, and marks the exit", async () => {
    const started = service.start({
      owner,
      command: "echo hello",
      cwd: root,
      executable: process.execPath,
      args: ["-e", "console.log('hello')"],
    });
    expect(started.started).toBe(true);
    if (!started.started) return;

    const waited = await service.wait(owner, started.job.id, 5_000);
    expect(waited.exited).toBe(true);

    const first = await service.read(owner, started.job.id);
    expect(first.status).toBe("exited");
    expect(first.stdout).toContain("hello");
    expect(first.exitCode).toBe(0);

    // The cursor advanced: a second read sees nothing new.
    const second = await service.read(owner, started.job.id);
    expect(second.stdout).toBe("");
    expect(second.stderr).toBe("");
  });

  it("advances stdout and stderr cursors independently without repeating already-read bytes", async () => {
    const local = new JobService();
    const localOwner = "stream-cursors";
    const suffix = `${process.pid}-${Date.now()}`;
    const gateA = path.join(root, `gate-a-${suffix}`);
    const gateB = path.join(root, `gate-b-${suffix}`);
    const gateC = path.join(root, `gate-c-${suffix}`);
    const script = [
      "const fs = require('node:fs');",
      "const wait = (f, next) => { const t = setInterval(() => { if (fs.existsSync(f)) { clearInterval(t); next(); } }, 10); };",
      "console.error('err-long-11111111');",
      `wait(${JSON.stringify(gateA)}, () => { process.stdout.write('out-1'); wait(${JSON.stringify(gateB)}, () => {`,
      "  console.error('err-2'); process.stdout.write('-out-2');",
      `  wait(${JSON.stringify(gateC)}, () => { console.error('err-3'); process.exit(0); });`,
      "}); });",
    ].join(" ");
    const started = local.start({ owner: localOwner, command: "gated-streams", cwd: root, executable: process.execPath, args: ["-e", script] });
    expect(started.started).toBe(true);
    if (!started.started) return;
    const id = started.job.id;

    const drain = async (done: (acc: { out: string; err: string }) => boolean) => {
      const acc = { out: "", err: "" };
      const deadline = Date.now() + 5_000;
      while (!done(acc) && Date.now() < deadline) {
        const chunk = await local.read(localOwner, id);
        acc.out += chunk.stdout;
        acc.err += chunk.stderr;
        if (!done(acc)) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { out: acc.out.replace(/\r/g, ""), err: acc.err.replace(/\r/g, "") };
    };

    try {
      const s1 = await drain((a) => a.err.includes("err-long-11111111"));
      expect(s1).toEqual({ out: "", err: "err-long-11111111\n" });

      await fs.writeFile(gateA, "go");
      const s2 = await drain((a) => a.out.includes("out-1"));
      expect(s2).toEqual({ out: "out-1", err: "" });

      // stdout total (5) is now far smaller than stderr total (18): a shared
      // cursor would replay the tail of already-consumed stderr here.
      await fs.writeFile(gateB, "go");
      const s3 = await drain((a) => a.out.includes("-out-2") && a.err.includes("err-2"));
      expect(s3).toEqual({ out: "-out-2", err: "err-2\n" });

      await fs.writeFile(gateC, "go");
      const s4 = await drain((a) => a.err.includes("err-3"));
      expect(s4).toEqual({ out: "", err: "err-3\n" });
      const exited = await local.wait(localOwner, id, 5_000);
      expect(exited.exited).toBe(true);

      const afterExit = await local.read(localOwner, id);
      expect(afterExit.stdout).toBe("");
      expect(afterExit.stderr).toBe("");
      expect(local.list(localOwner).find((job) => job.id === id)?.unreadChars).toBe(0);
    } finally {
      await local.shutdown();
    }
  }, 20_000);

  it("does not kill a job when a wait times out", async () => {
    const started = service.start({
      owner,
      command: "sleep",
      cwd: root,
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
    });
    expect(started.started).toBe(true);
    if (!started.started) return;

    const waited = await service.wait(owner, started.job.id, 100);
    expect(waited.exited).toBe(false);
    expect(service.list(owner).find((job) => job.id === started.job.id)?.status).toBe("running");

    const killed = await service.kill(owner, started.job.id);
    expect("missing" in killed).toBe(false);
    if (!("missing" in killed)) expect(killed.status).toBe("killed");
  }, 15_000);

  it("refuses to touch jobs owned by another conversation", async () => {
    const started = service.start({
      owner,
      command: "echo private",
      cwd: root,
      executable: process.execPath,
      args: ["-e", "console.log('private')"],
    });
    expect(started.started).toBe(true);
    if (!started.started) return;

    const stranger = jobScope(service, "session-b");
    expect(stranger.list()).toEqual([]);
    const read = await stranger.read(started.job.id);
    expect(read.stderr).toContain("No such job:");
    const killed = await stranger.kill(started.job.id);
    expect("missing" in killed).toBe(true);

    // The owner can still stop it.
    const owned = await service.kill(owner, started.job.id);
    expect("missing" in owned).toBe(false);
  });

  it("kills a job only after the exit is confirmed", async () => {
    const started = service.start({
      owner,
      command: "runaway",
      cwd: root,
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60000)"],
    });
    expect(started.started).toBe(true);
    if (!started.started) return;

    const view = await service.kill(owner, started.job.id);
    expect("missing" in view).toBe(false);
    if (!("missing" in view)) {
      expect(view.status).toBe("killed");
      expect(view.endedAt).toBeGreaterThan(0);
    }
  }, 15_000);

  it("applies an explicit job deadline", async () => {
    const started = service.start({
      owner,
      command: "short-lived",
      cwd: root,
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60000)"],
      deadlineMs: 200,
    });
    expect(started.started).toBe(true);
    if (!started.started) return;

    const waited = await service.wait(owner, started.job.id, 10_000);
    expect(waited.exited).toBe(true);
    const view = service.list(owner).find((job) => job.id === started.job.id);
    expect(view?.status).toBe("killed");
  }, 15_000);

  it("bounds the output window and reports dropped unread bytes", async () => {
    const started = service.start({
      owner,
      command: "flood",
      cwd: root,
      executable: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(200000))"],
    });
    expect(started.started).toBe(true);
    if (!started.started) return;

    await service.wait(owner, started.job.id, 10_000);
    const chunk = await service.read(owner, started.job.id);
    expect(chunk.truncated).toBe(true);
    // The window is bounded: never the full 200k.
    expect(chunk.stdout.length).toBeLessThanOrEqual(60_000);
    expect(chunk.stdout.length).toBeGreaterThan(0);
  }, 15_000);

  it("reports truncated stderr overflow once and clears it independently of stdout", async () => {
    const local = new JobService();
    const localOwner = "stderr-overflow";
    const started = local.start({
      owner: localOwner,
      command: "stderr-flood",
      cwd: root,
      executable: process.execPath,
      args: ["-e", "process.stderr.write('y'.repeat(200000))"],
    });
    expect(started.started).toBe(true);
    if (!started.started) return;

    try {
      await local.wait(localOwner, started.job.id, 10_000);
      const first = await local.read(localOwner, started.job.id);
      expect(first.truncated).toBe(true);
      expect(first.stderr.length).toBeLessThanOrEqual(60_000);
      expect(first.stderr.length).toBeGreaterThan(0);

      const second = await local.read(localOwner, started.job.id);
      expect(second.truncated).toBe(false);
      expect(second.stderr).toBe("");
    } finally {
      await local.shutdown();
    }
  }, 15_000);

  it("keeps starting jobs at the cap by evicting finished ones", async () => {
    const capped = new JobService();
    const startOne = async (): Promise<string> => {
      const started = capped.start({
        owner,
        command: "quick",
        cwd: root,
        executable: process.execPath,
        args: ["-e", "0"],
      });
      expect(started.started).toBe(true);
      if (!started.started) throw new Error(started.reason);
      await capped.wait(owner, started.job.id, 10_000);
      await capped.read(owner, started.job.id);
      return started.job.id;
    };

    for (let index = 0; index < 32; index += 1) await startOne();
    expect(capped.size).toBe(32);
    const firstEvicted = capped.list(owner).at(-1)?.id;

    const extra = await startOne();
    expect(capped.size).toBeLessThanOrEqual(32);
    expect(capped.list(owner).some((job) => job.id === extra)).toBe(true);
    // Finished jobs are evicted oldest-first once they have no unread output.
    if (firstEvicted !== undefined) {
      expect(capped.list(owner).some((job) => job.id === firstEvicted)).toBe(false);
    }
    await capped.shutdown();
  }, 30_000);

  it("keeps foreground commands readable after the wait limit hands them off", async () => {
    const input = {
      command: sleepCommand,
      description: "Wait long enough to exceed the handoff limit.",
      timeout_ms: 1000,
    };
    const result = await shellTool.execute(input, ctx());
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("continues as background job");

    const jobs = service.list(owner);
    const handedOff = jobs.find((job) => job.command === sleepCommand && job.status === "running");
    expect(handedOff).toBeDefined();
    if (handedOff) await service.kill(owner, handedOff.id);
  }, 15_000);
});

describe("shell background mode", () => {
  it("describes exec.background when run_in_background is set", () => {
    const action = shellTool.actionOf?.({
      command: "npm test",
      description: "Run the test suite.",
      run_in_background: true,
    });
    expect(action).toMatchObject({ kind: "exec.background", command: "npm test" });

    const foreground = shellTool.actionOf?.({ command: "npm test", description: "Run the test suite." });
    expect(foreground).toMatchObject({ kind: "exec" });
  });

  it("returns a job id immediately and keeps the process running", async () => {
    const input = {
      command: sleepCommand,
      description: "Start a long-running wait in the background.",
      run_in_background: true,
    };
    const result = await shellTool.execute(input, ctx());
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("Started background job");

    const running = service.list(owner).find((job) => job.command === sleepCommand && job.status === "running");
    expect(running).toBeDefined();
    if (running) await service.kill(owner, running.id);
  }, 15_000);

  it("refuses run_in_background without a job scope", async () => {
    const result = await shellTool.execute(
      { command: "echo hi", description: "Try to start a background job.", run_in_background: true },
      { root },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("unavailable");
  });

  it("discloses the wait-limit handoff in the preview", async () => {
    const preview = await shellTool.preview?.(
      { command: "echo hi", description: "Print a greeting." },
      ctx(),
    );
    expect(preview).toMatchObject({ kind: "command" });
    if (preview?.kind === "command") {
      expect(preview.note).toContain("background job");
    }

    const legacy = await shellTool.preview?.(
      { command: "echo hi", description: "Print a greeting." },
      { root },
    );
    if (legacy?.kind === "command") expect(legacy.note).toBeUndefined();
  });

  it("keeps the legacy wait-then-kill path when no job scope is present", async () => {
    const controller = new AbortController();
    const marker = path.join(root, "legacy-running.txt");
    const running = shellTool.execute(
      {
        command: `node -e "require('node:fs').writeFileSync('legacy-running.txt','x');setTimeout(()=>{},60000)"`,
        description: "Run until cancelled.",
        timeout_ms: 60_000,
      },
      { root, signal: controller.signal },
    );
    try {
      await expect.poll(() => fs.readFile(marker, "utf8").catch(() => ""), { timeout: 4_000 }).toBe("x");
    } finally {
      controller.abort();
    }
    await expect(running).resolves.toMatchObject({
      isError: true,
      content: expect.stringContaining("Command cancelled."),
    });
  }, 15_000);
});

describe("job tools", () => {
  it("lists, reads, and stops jobs through the owner scope", async () => {
    const started = await shellTool.execute(
      { command: "echo from-job", description: "Produce output in the background.", run_in_background: true },
      ctx(),
    );
    expect(started.content).toMatch(/Started background job (job-[0-9a-f]+)/);
    const jobId = /Started background job (job-[0-9a-f]+)/.exec(started.content)?.[1];
    expect(jobId).toBeDefined();
    if (!jobId) return;

    // Wait for the echo to finish so its output is deterministic.
    await service.wait(owner, jobId, 5_000);

    const list = await jobListTool.execute({}, ctx());
    expect(list.content).toContain(jobId);
    expect(list.content).toContain("echo from-job");

    const output = await jobOutputTool.execute({ job_id: jobId }, ctx());
    expect(output.isError).toBeFalsy();
    expect(output.content).toContain("from-job");

    // The cursor advanced: nothing unread remains.
    const again = await jobOutputTool.execute({ job_id: jobId }, ctx());
    expect(again.content).toContain("(no unread output)");

    const kill = await jobKillTool.execute({ job_id: jobId }, ctx());
    expect(kill.isError).toBeFalsy();
    expect(kill.content).toContain("exited");
  }, 15_000);

  it("answers with an error for a missing job id", async () => {
    const output = await jobOutputTool.execute({ job_id: "job-deadbeef" }, ctx());
    expect(output.isError).toBe(true);
    expect(output.content).toContain("No such job");

    const kill = await jobKillTool.execute({ job_id: "job-deadbeef" }, ctx());
    expect(kill.isError).toBe(true);
  });

  it("reports unavailable without a job scope", async () => {
    const list = await jobListTool.execute({}, { root });
    expect(list.isError).toBe(true);
    expect(list.content).toContain("unavailable");
  });

  it("exposes read-only actions for list and output, and job.kill for stop", () => {
    expect(jobListTool.actionOf?.({})).toEqual({ kind: "job.read" });
    expect(jobOutputTool.actionOf?.({ job_id: "job-x" })).toEqual({ kind: "job.read", job: "job-x" });
    expect(jobKillTool.actionOf?.({ job_id: "job-x" })).toEqual({ kind: "job.kill", job: "job-x" });
    expect(jobListTool.capabilities).toEqual(["read"]);
    expect(jobOutputTool.capabilities).toEqual(["read"]);
  });

  it("previews a stop with the job command", async () => {
    const started = await shellTool.execute(
      { command: "echo preview-me", description: "Start a job for the preview.", run_in_background: true },
      ctx(),
    );
    const jobId = /Started background job (job-[0-9a-f]+)/.exec(started.content)?.[1];
    expect(jobId).toBeDefined();
    if (!jobId) return;

    const preview = await jobKillTool.preview?.({ job_id: jobId }, ctx());
    expect(preview).toMatchObject({ kind: "text" });
    if (preview?.kind === "text") expect(preview.text).toContain("preview-me");

    await service.kill(owner, jobId);
  }, 15_000);
});
