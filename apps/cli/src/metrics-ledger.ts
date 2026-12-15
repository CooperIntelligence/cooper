import fs from "node:fs";
import path from "node:path";
import type { RunMetricsRecord, RunMetricsSummary } from "@cooper/core";

/** Append-only JSONL ledger for one run. */
export class MetricsLedger {
  private fd: number | null = null;

  /**
   * `append` joins a per-session ledger that outlives one run; the default
   * (truncate) keeps the one-shot `--metrics-out` semantics.
   */
  constructor(file: string, options: { append?: boolean } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.fd = fs.openSync(file, options.append ? "a" : "w", 0o600);
  }

  write(record: RunMetricsRecord): void {
    if (this.fd === null) return;
    fs.writeSync(this.fd, `${JSON.stringify(record)}\n`);
  }

  close(): void {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

/**
 * Last completed-run summary in a ledger file, or null when the file is
 * missing, empty, or has no `run.finished` yet (a killed run leaves the
 * ledger without a terminal record; consumers must treat that as incomplete).
 */
export function readLastRunSummary(file: string): RunMetricsSummary | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") continue;
    try {
      const record: unknown = JSON.parse(line);
      if (
        record !== null &&
        typeof record === "object" &&
        (record as { type?: unknown }).type === "run.finished"
      ) {
        return record as RunMetricsSummary;
      }
    } catch {
      // A torn trailing line is expected after a hard kill; keep scanning.
    }
  }
  return null;
}
