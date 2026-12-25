import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";

/**
 * In-process background job runtime. Jobs belong to the Cooper process, not
 * to a session file: a resume or restart never revives them, and an old id
 * answers with a definite "does not exist".
 *
 * Ownership is enforced by the scope the host hands to `ToolContext`, never
 * by guessing from a model-supplied id: an id is only a stable reference.
 */

const MAX_MODEL_WINDOW_CHARS = 60_000;
/** Hard cap on concurrently registered jobs; new starts are refused, never silently dropped. */
const MAX_JOBS = 32;
/** Grace period between a cooperative stop request and process-tree termination. */
const TERMINATE_GRACE_MS = 2_000;

export type JobStatus = "running" | "exited" | "killed";

export type JobRecord = {
  id: string;
  owner: string;
  command: string;
  cwd: string;
  startedAt: number;
  status: JobStatus;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  endedAt?: number;
};

/** A job as the owner sees it: status plus how much unread output exists. */
export type JobView = JobRecord & {
  unreadChars: number;
  /** True when unread output was dropped from the bounded window. */
  truncated: boolean;
};

export type JobOutputChunk = {
  id: string;
  status: JobStatus;
  /** Only output the owner has not read yet; reading advances the cursor. */
  stdout: string;
  stderr: string;
  /** True when older unread output was dropped before this chunk. */
  truncated: boolean;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
};

export type StartJobOptions = {
  owner: string;
  command: string;
  cwd: string;
  executable: string;
  args: string[];
  /**
   * Total lifetime in milliseconds from launch. When it expires the job is
   * killed; it is independent of any single wait limit.
   */
  deadlineMs?: number;
  /** Node spawn options; the runtime enforces stdio and detached policy. */
  spawnOptions?: Partial<SpawnOptions>;
};

export type JobStartResult =
  | { started: true; job: JobView }
  | { started: false; reason: string };

type Waiter = {
  read: (chunk: JobOutputChunk) => void;
  timer?: NodeJS.Timeout;
};

/** One bounded stream window with its own eviction, shared read cursor per job. */
type StreamWindow = {
  window: string;
  /** Absolute count of bytes ever appended; the window covers [windowStart, total). */
  total: number;
  windowStart: number;
  droppedUnread: boolean;
};

type InternalJob = {
  record: JobRecord;
  child: ChildProcess;
  out: StreamWindow;
  err: StreamWindow;
  /** Per-stream model read cursors; stdout and stderr advance independently. */
  outCursor: number;
  errCursor: number;
  waiters: Set<Waiter>;
  exitWaiters: Set<(job: InternalJob) => void>;
  deadlineTimer?: NodeJS.Timeout;
};

export class JobService {
  readonly #jobs = new Map<string, InternalJob>();
  readonly #killed = new Set<string>();

  get size(): number {
    return this.#jobs.size;
  }

  start(options: StartJobOptions): JobStartResult {
    // Finished jobs stay addressable for later reads, but they must not lock
    // the service out: at the cap, make room by evicting terminal records.
    if (this.#jobs.size >= MAX_JOBS) this.#pruneTerminal(MAX_JOBS - 1);
    if (this.#jobs.size >= MAX_JOBS) {
      return {
        started: false,
        reason: `The background job limit (${MAX_JOBS}) is reached. Wait for a running job to finish or stop one before starting another.`,
      };
    }

    const id = `job-${randomUUID().slice(0, 8)}`;
    let child: ChildProcess;
    try {
      const spawnOptions: SpawnOptions = {
        ...options.spawnOptions,
        cwd: options.cwd,
        windowsHide: true,
        // A separate process group on POSIX lets us terminate the whole tree.
        detached: process.platform !== "win32",
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      };
      child = spawn(options.executable, options.args, spawnOptions);
    } catch (error) {
      return {
        started: false,
        reason: `Failed to start command: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const record: JobRecord = {
      id,
      owner: options.owner,
      command: options.command,
      cwd: options.cwd,
      startedAt: Date.now(),
      status: "running",
    };
    const job: InternalJob = {
      record,
      child,
      out: { window: "", total: 0, windowStart: 0, droppedUnread: false },
      err: { window: "", total: 0, windowStart: 0, droppedUnread: false },
      outCursor: 0,
      errCursor: 0,
      waiters: new Set(),
      exitWaiters: new Set(),
    };
    this.#jobs.set(id, job);

    if (options.deadlineMs !== undefined && options.deadlineMs > 0) {
      job.deadlineTimer = setTimeout(() => {
        if (job.record.status !== "running") return;
        this.#killed.add(id);
        this.#requestStop(job);
        setTimeout(() => {
          if (job.record.status === "running") this.#forceKillTree(job);
        }, TERMINATE_GRACE_MS);
      }, options.deadlineMs);
      job.deadlineTimer.unref?.();
    }

    const append = (stream: StreamWindow, chunk: string, cursor: number) => {
      if (chunk.length === 0) return;
      stream.window += chunk;
      stream.total += chunk.length;
      const overflow = stream.total - stream.windowStart - MAX_MODEL_WINDOW_CHARS;
      if (overflow > 0) {
        // Drop the oldest bytes. Unread data lost this way is reported as
        // truncation on the next read; later bytes keep draining either way
        // so a loud child can never block the pipe.
        if (cursor < stream.windowStart + overflow) stream.droppedUnread = true;
        stream.window = stream.window.slice(overflow);
        stream.windowStart += overflow;
      }
      this.#notifyOutput(job);
    };

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => append(job.out, chunk, job.outCursor));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => append(job.err, chunk, job.errCursor));

    child.on("error", (error) => {
      const detail = (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `Could not launch ${options.executable} in ${options.cwd}. Check the working directory and shell setting in config.json.`
        : `Error: failed to run command: ${error.message}`;
      append(job.err, `${detail}\n`, job.errCursor);
      this.#settle(job, "exited", null, null);
    });
    child.on("close", (code, signal) => {
      const status: JobStatus = this.#killed.has(id) ? "killed" : "exited";
      this.#settle(job, status, code, signal);
    });

    return { started: true, job: this.#view(job) };
  }

  /** Jobs owned by `owner`, newest first. Read cursors are untouched. */
  list(owner: string): JobView[] {
    return [...this.#jobs.values()]
      .filter((job) => job.record.owner === owner)
      .sort((a, b) => b.record.startedAt - a.record.startedAt)
      .map((job) => this.#view(job));
  }

  /**
   * Read output the owner has not seen yet. Returns immediately with whatever
   * is buffered; with `wait`, resolves on the next output, job exit, or
   * `timeoutMs` — a timeout never kills the job.
   */
  read(
    owner: string,
    id: string,
    options: { wait?: boolean; timeoutMs?: number } = {},
  ): JobOutputChunk | Promise<JobOutputChunk> {
    const job = this.#owned(owner, id);
    if (job === undefined) return this.#missing(id);
    if (!options.wait || job.record.status !== "running") {
      return this.#chunk(job);
    }

    return new Promise<JobOutputChunk>((resolve) => {
      const waiter: Waiter = { read: resolve };
      waiter.timer = setTimeout(() => {
        job.waiters.delete(waiter);
        resolve(this.#chunk(job));
      }, options.timeoutMs ?? 5_000);
      job.waiters.add(waiter);
    });
  }

  /**
   * Wait for a job to exit, up to `timeoutMs`. Resolves `exited: false` on
   * timeout without touching the process — the caller decides what a wait
   * limit means (the foreground shell hands the job off instead of killing it).
   */
  async wait(
    owner: string,
    id: string,
    timeoutMs: number,
  ): Promise<{ exited: boolean; view: JobView | { missing: string } }> {
    const job = this.#owned(owner, id);
    if (job === undefined) return { exited: false, view: { missing: this.#missing(id).stderr } };
    if (job.record.status !== "running") return { exited: true, view: this.#view(job) };

    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        job.exitWaiters.delete(onExit);
        resolve(false);
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      job.exitWaiters.add(onExit);
    });
    return { exited, view: this.#view(job) };
  }

  /**
   * Stop a job the owner holds: ask first, escalate to the process tree after
   * a grace period, and only mark it terminal once the exit is confirmed.
   */
  async kill(owner: string, id: string): Promise<JobView | { missing: string }> {
    const job = this.#owned(owner, id);
    if (job === undefined) return { missing: this.#missing(id).stderr };
    if (job.record.status !== "running") return this.#view(job);

    this.#killed.add(id);
    this.#requestStop(job);
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        job.exitWaiters.delete(onExit);
        resolve(false);
      }, TERMINATE_GRACE_MS);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      job.exitWaiters.add(onExit);
    });
    if (!exited) this.#forceKillTree(job);
    // Wait for the confirmed exit so the returned view is never a lie.
    if (job.record.status === "running") {
      await new Promise<void>((resolve) => {
        job.exitWaiters.add(() => resolve());
      });
    }
    return this.#view(job);
  }

  /** Terminate every job (or one owner's jobs). The host calls this on exit and archival. */
  async shutdown(owner?: string): Promise<void> {
    const owned = [...this.#jobs.values()].filter(
      (job) => owner === undefined || job.record.owner === owner,
    );
    await Promise.all(owned.map(async (job) => {
      if (job.record.status !== "running") return;
      this.#killed.add(job.record.id);
      this.#requestStop(job);
      this.#forceKillTree(job);
      await new Promise<void>((resolve) => {
        if (job.record.status !== "running") {
          resolve();
          return;
        }
        job.exitWaiters.add(() => resolve());
      });
    }));
  }

  #owned(owner: string, id: string): InternalJob | undefined {
    const job = this.#jobs.get(id);
    // A foreign or unknown id answers the same way: ids are references, not secrets.
    return job !== undefined && job.record.owner === owner ? job : undefined;
  }

  #missing(id: string): JobOutputChunk {
    return { id, status: "exited", stdout: "", stderr: `No such job: ${id}`, truncated: false };
  }

  #view(job: InternalJob): JobView {
    const unread = Math.max(0, job.out.total - job.outCursor) +
      Math.max(0, job.err.total - job.errCursor);
    return {
      ...job.record,
      unreadChars: unread,
      truncated: (job.out.droppedUnread && job.outCursor <= job.out.windowStart) ||
        (job.err.droppedUnread && job.errCursor <= job.err.windowStart),
    };
  }

  #slice(stream: StreamWindow, readCursor: number): { text: string; dropped: boolean } {
    const from = Math.max(readCursor, stream.windowStart);
    return {
      text: stream.window.slice(from - stream.windowStart),
      dropped: stream.droppedUnread,
    };
  }

  #chunk(job: InternalJob): JobOutputChunk {
    const out = this.#slice(job.out, job.outCursor);
    const err = this.#slice(job.err, job.errCursor);
    const truncated = out.dropped || err.dropped;
    job.outCursor = job.out.total;
    job.errCursor = job.err.total;
    job.out.droppedUnread = false;
    job.err.droppedUnread = false;
    const { record } = job;
    return {
      id: record.id,
      status: record.status,
      stdout: out.text,
      stderr: err.text,
      truncated,
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
      ...(record.signal === undefined ? {} : { signal: record.signal }),
    };
  }

  #notifyOutput(job: InternalJob): void {
    if (job.waiters.size === 0) return;
    const waiter = job.waiters.values().next().value as Waiter | undefined;
    if (waiter === undefined) return;
    job.waiters.delete(waiter);
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    waiter.read(this.#chunk(job));
  }

  #settle(
    job: InternalJob,
    status: JobStatus,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (job.record.status !== "running") return;
    job.record.status = status;
    job.record.exitCode = code;
    job.record.signal = signal;
    job.record.endedAt = Date.now();
    if (job.deadlineTimer !== undefined) {
      clearTimeout(job.deadlineTimer);
      job.deadlineTimer = undefined;
    }
    for (const waiter of [...job.waiters]) {
      job.waiters.delete(waiter);
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.read(this.#chunk(job));
    }
    for (const exitWaiter of [...job.exitWaiters]) {
      job.exitWaiters.delete(exitWaiter);
      exitWaiter(job);
    }
    // Keep terminal records for later reads, but never grow past the cap.
    if (this.#jobs.size > MAX_JOBS) this.#pruneTerminal();
  }

  #pruneTerminal(limit = MAX_JOBS): void {
    // Evict drained records first, so unread output is only dropped when every
    // finished job still has some.
    const terminal = [...this.#jobs.values()]
      .filter((job) => job.record.status !== "running")
      .sort((a, b) => {
        const unreadA = this.#view(a).unreadChars > 0 ? 1 : 0;
        const unreadB = this.#view(b).unreadChars > 0 ? 1 : 0;
        return unreadA - unreadB || (a.record.endedAt ?? 0) - (b.record.endedAt ?? 0);
      });
    while (this.#jobs.size > limit && terminal.length > 0) {
      const oldest = terminal.shift();
      if (oldest) this.#jobs.delete(oldest.record.id);
    }
  }

  /** Cooperative stop first: SIGTERM on POSIX, plain taskkill on Windows. */
  #requestStop(job: InternalJob): void {
    const pid = job.child.pid;
    if (pid === undefined) return;
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(pid), "/T"], { windowsHide: true, stdio: "ignore" });
      } else {
        process.kill(-pid, "SIGTERM");
      }
    } catch {
      // Already gone; the exit event settles the record.
    }
  }

  #forceKillTree(job: InternalJob): void {
    const pid = job.child.pid;
    if (pid === undefined) return;
    try {
      if (process.platform === "win32") {
        // /T must cover grandchildren: an exited parent does not imply the tree is gone.
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } else {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          process.kill(pid, "SIGKILL");
        }
      }
    } catch {
      // Best effort; the exit event is the source of truth.
    }
  }
}

/** Owner-scoped view of a `JobService`, handed to tools through `ToolContext`. */
export type JobOwnerScope = {
  list(): JobView[];
  read(id: string, options?: { wait?: boolean; timeoutMs?: number }): JobOutputChunk | Promise<JobOutputChunk>;
  wait(id: string, timeoutMs: number): Promise<{ exited: boolean; view: JobView | { missing: string } }>;
  kill(id: string): Promise<JobView | { missing: string }>;
  start(options: Omit<StartJobOptions, "owner">): JobStartResult;
};

export function jobScope(service: JobService, owner: string): JobOwnerScope {
  return {
    list: () => service.list(owner),
    read: (id, options) => service.read(owner, id, options),
    wait: (id, timeoutMs) => service.wait(owner, id, timeoutMs),
    kill: (id) => service.kill(owner, id),
    start: (options) => service.start({ ...options, owner }),
  };
}
