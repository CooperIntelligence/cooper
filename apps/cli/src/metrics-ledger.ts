import fs from "node:fs";
import path from "node:path";
import type { RunMetricsRecord } from "@cooper/core";

/** Append-only JSONL ledger for one run. */
export class MetricsLedger {
  private fd: number | null = null;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.fd = fs.openSync(file, "w", 0o600);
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
