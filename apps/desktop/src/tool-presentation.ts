import { t, type Language } from "@cooper/host/i18n";

export type ToolIconKind =
  | "terminal" | "read" | "write" | "edit" | "search" | "list"
  | "globe" | "image" | "job" | "skill" | "git" | "tool" | "reasoning";

export type ToolTone = "running" | "ok" | "error" | "denied" | "muted";

export type ToolRowInput = {
  summary: string;
  text?: string;
  toolName?: string;
  isError?: boolean;
  status?: "denied" | "stopped" | "interrupted" | "not-started";
  durationMs?: number;
  running?: boolean;
};

export type ToolRowModel = {
  icon: ToolIconKind;
  label: string;
  detail: string;
  statusText: string;
  tone: ToolTone;
};

export function toolIconKind(toolName?: string, summary = ""): ToolIconKind {
  const source = (toolName || summary).toLowerCase();
  if (source.includes("shell") || source.includes("command") || source.startsWith("run")) return "terminal";
  if (source.includes("edit")) return "edit";
  if (source.includes("write")) return "write";
  if (source.includes("grep") || source.includes("search")) return "search";
  if (source.includes("glob") || source.includes("list") || source.includes("find")) return "list";
  if (source.includes("web") || source.includes("fetch") || source.includes("http")) return "globe";
  if (source.includes("image")) return "image";
  if (source.includes("job")) return "job";
  if (source.includes("skill")) return "skill";
  if (source.includes("git")) return "git";
  if (source.includes("read")) return "read";
  return "tool";
}

export function presentToolRow(input: ToolRowInput, locale: Language = "en"): ToolRowModel {
  const icon = toolIconKind(input.toolName, input.summary);
  const rawLines = input.summary.replace(/\r\n/g, "\n").split("\n");
  const firstLine = (rawLines[0] ?? "").replace(/\s+/g, " ").trim();
  const isShell = icon === "terminal";

  let label = firstLine;
  if (isShell) {
    label = firstLine.replace(/\s+·\s+\[[^\]]*\]\s*$/, "").trim() || firstLine;
  }
  if (!label) label = input.toolName || t(locale, "tool.fallbackLabel");

  const extra = rawLines.slice(1).join("\n").trim();
  const result = (input.text ?? "").replace(/\s+$/, "");
  const parts: string[] = [];
  if (extra) parts.push(extra);
  if (result && result !== extra && !extra.includes(result)) parts.push(result);
  const detail = parts.join("\n\n").trim();

  if (input.running) return { icon, label, detail, statusText: t(locale, "tool.running"), tone: "running" };
  if (input.status === "denied") return { icon, label, detail, statusText: t(locale, "tool.denied"), tone: "denied" };
  if (input.status === "stopped") return { icon, label, detail, statusText: t(locale, "tool.stopped"), tone: "muted" };
  if (input.status === "interrupted") return { icon, label, detail, statusText: t(locale, "tool.resultUnknown"), tone: "denied" };
  if (input.status === "not-started") return { icon, label, detail, statusText: t(locale, "tool.notRun"), tone: "muted" };
  if (input.isError) return { icon, label, detail, statusText: t(locale, "tool.failed"), tone: "error" };
  return { icon, label, detail, statusText: "", tone: "ok" };
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    : `${minutes}m ${totalSeconds % 60}s`;
}

export function formatProcessSummary(toolCount: number, failedCount: number, durationMs?: number, locale: Language = "en"): string {
  const parts: string[] = [];
  if (toolCount > 0) parts.push(t(locale, toolCount === 1 ? "trace.toolCount.one" : "trace.toolCount.other", { count: toolCount }));
  if (failedCount > 0) parts.push(t(locale, "trace.failedCount", { count: failedCount }));
  if (durationMs !== undefined && durationMs >= 1000) parts.push(formatDuration(durationMs));
  return parts.join(" · ");
}

export function reasoningPreview(text: string, maxChars = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

export function groupSessionsByDate<T extends { updatedAt: string }>(
  sessions: readonly T[],
  nowMs = Date.now(),
  locale: Language = "en",
): { label: string; items: T[] }[] {
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  const yesterdayDate = new Date(midnight);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const todayStart = midnight.getTime();
  const yesterdayStart = yesterdayDate.getTime();

  const buckets: { label: string; items: T[] }[] = [
    { label: t(locale, "ui.groupToday"), items: [] },
    { label: t(locale, "ui.groupYesterday"), items: [] },
    { label: t(locale, "ui.groupEarlier"), items: [] },
  ];
  const sorted = [...sessions].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  for (const session of sorted) {
    const time = Date.parse(session.updatedAt);
    const bucket = Number.isFinite(time) && time >= todayStart ? 0 : Number.isFinite(time) && time >= yesterdayStart ? 1 : 2;
    buckets[bucket]!.items.push(session);
  }
  return buckets.filter((bucket) => bucket.items.length > 0);
}

export function formatRelativeTime(iso: string, nowMs = Date.now(), locale: Language = "en"): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, Math.floor((nowMs - time) / 1000));
  if (seconds < 45) return t(locale, "ui.timeNow");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return locale === "zh" ? `${minutes}分` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return locale === "zh" ? `${hours}时` : `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return locale === "zh" ? `${days}天` : `${days}d`;
  const date = new Date(time);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}
