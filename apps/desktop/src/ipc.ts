import type { ApprovalOutcome, ModelTier, ModeName } from "@cooper/core";
import type { OnboardingResult } from "@cooper/host";
import type { Language, LanguageSetting } from "@cooper/host/i18n";

export type ConnectionInput = Omit<OnboardingResult, "apiKey" | "contextWindow"> & { apiKey?: string; tier?: ModelTier | null };
export type ConfigFieldIssue = { path: string; message: string };
/** Closed set of configuration targets the renderer may ask the host to open. Never carries paths. */
export type ConfigOpenRequest = {
  target: "config-file" | "config-dir";
  action: "open" | "reveal";
};
type ConnectionWarningProjection = {
  settingsWarnings: string[];
  mcpWarnings: string[];
  skillWarnings: string[];
};
type ConnectionFormProjection = {
  revision: string;
  file: string;
  fileExists: boolean;
  fields: Partial<Omit<ConnectionInput, "apiKey" | "tier">>;
  /** Whether a non-empty saved key exists; the key value itself never crosses IPC. */
  hasKey: boolean;
  activeTier: ModelTier | null;
  activeModel: string;
  hasTiers: boolean;
};
export type ConnectionStatus =
  | ({ kind: "ready" | "incomplete" } & ConnectionFormProjection & ConnectionWarningProjection)
  | ({ kind: "invalid-schema"; issues: ConfigFieldIssue[] } & ConnectionFormProjection & ConnectionWarningProjection)
  | ({
    kind: "invalid-json";
    reason: "syntax" | "not-object" | "read";
    /** Sanitized category text only — never a native SyntaxError message or source snippet. */
    message: string;
    file: string;
    fileExists: boolean;
  } & ConnectionWarningProjection);
export type ConnectionTest = { ok: true } | { ok: false; error: string };

export type DesktopMode = ModeName;
export type ChatMessage = { role: "user" | "assistant"; text: string };
export type ToolDisplay = {
  role: "tool";
  toolName?: string;
  summary: string;
  text: string;
  isError: boolean;
  durationMs?: number;
  status?: "denied" | "stopped" | "interrupted" | "not-started";
};
export type ActiveTool = { callId: string; summary: string; startedAt: number; toolName?: string };
export type ContextNoteDisplay = { role: "context-note"; summary: string; text: string };
export type ReasoningDisplay = { role: "reasoning"; text: string };
export type RunDisplay = {
  sessionId: string;
  requestId: string;
  turnId: string;
  runId?: string;
  status: "pending" | "running" | "in-use" | "read-only" | "stopping" | "completed" | "stopped" | "interrupted" | "failed" | "limit-reached";
  reason?: string;
  stopRequested?: "user-stop" | "host-shutdown";
  continuable: boolean;
  error?: string;
};
export type DesktopDraft = { key: string; text: string; pending: boolean; warning?: string };
export type ApprovalDiffLine = {
  kind: "hunk" | "add" | "remove" | "context";
  text: string;
  oldLine?: number;
  newLine?: number;
};

export type ApprovalCommandPreview = {
  shell: string;
  cwd: string;
  outbound: boolean;
  command: string;
  purpose: string;
  note?: string;
  review?: string;
};

export type ApprovalEvent = {
  type: "approval";
  id: string;
  title: string;
  preview: string;
  previewKind?: "diff" | "command" | "text";
  diffLines?: ApprovalDiffLine[];
  commandPreview?: ApprovalCommandPreview;
  previewChanged?: boolean;
  allowSessionGrant?: boolean;
};
export type DesktopState = {
  root: string;
  model: string;
  /** Resolved UI locale and raw user preference; UI-only, never sent to providers. */
  locale: Language;
  language: LanguageSetting;
  expandReasoning: boolean;
  mode: DesktopMode;
  sessionId: string | null;
  sessions: { id: string; title: string; updatedAt: string }[];
  messages: (ChatMessage | ToolDisplay | ContextNoteDisplay | ReasoningDisplay)[];
  draft: DesktopDraft;
  run?: RunDisplay;
  approval?: ApprovalEvent;
  preparingTool?: boolean;
  activeTool?: ActiveTool;
  running?: boolean;
  sessionGrants: string[];
  permissionWarnings: string[];
  settingsWarnings: string[];
  mcpWarnings: string[];
  skillWarnings: string[];
  recoveryNotice?: string;
  modelTier: string;
  modelTierOptions: { value: string; label: string }[];
};

export type DesktopCommandResult = {
  kind: "command";
  state: DesktopState;
  resetConversation: boolean;
  view?: "help" | "status" | "sessions" | "config" | "language";
  warning?: string;
};

export type DesktopSubmission =
  | { kind: "message"; state: DesktopState }
  | { kind: "command-error"; message: string }
  | DesktopCommandResult;

export type DesktopEvent =
  | { type: "accepted"; message: ChatMessage; sessionId: string; requestId?: string; turnId?: string; draft: DesktopDraft }
  | { type: "reconciled"; state: DesktopState }
  | { type: "draft-pending"; key: string }
  | { type: "draft-error"; key: string; message: string }
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "run"; run: RunDisplay }
  | { type: "run-settled" }
  | { type: "retry"; attempt: number; maxAttempts: number; delayMs: number }
  | { type: "answer"; text: string }
  | { type: "context-compacted"; action: string; before: number; after: number }
  | ({ type: "tool-start" } & ActiveTool)
  | ({ type: "tool"; callId: string; content: string } & Omit<ToolDisplay, "role" | "text">)
  | { type: "tool-interrupted"; callId: string }
  | ApprovalEvent
  | { type: "approval-closed"; id: string; preparing?: boolean }
  | { type: "session-grants"; grants: string[] }
  | { type: "permission-warnings"; warnings: string[] }
| { type: "session-title"; sessionId: string; title: string };

export type DesktopApi = {
  windowsTitlebar: boolean;
  openMenu(id: string, x: number, y: number): Promise<void>;
  getState(): Promise<DesktopState | null>;
  getConnection(): Promise<ConnectionStatus>;
  testConnection(revision: string, input: ConnectionInput): Promise<ConnectionTest>;
  saveConnection(revision: string, input: ConnectionInput): Promise<DesktopState | null>;
  openConfig(request: ConfigOpenRequest): Promise<void>;
  openWorkspace(): Promise<DesktopState | null>;
  newChat(): Promise<DesktopState | null>;
  restoreSession(id: string): Promise<DesktopState | null>;
  setMode(mode: DesktopMode): Promise<DesktopState>;
  setModelTier(tier: string): Promise<DesktopState | null>;
  setLanguage(language: string): Promise<DesktopState>;
  clearGrants(): Promise<DesktopState>;
  saveDraft(key: string, text: string): Promise<void>;
  keepEditingDraft(key: string): Promise<DesktopState>;
  submit(key: string, input: string): Promise<DesktopSubmission>;
  continueTurn(turnId: string): Promise<DesktopState>;
  stop(runId?: string): Promise<void>;
  approve(id: string, outcome: ApprovalOutcome): Promise<void>;
  openLink(url: string): Promise<void>;
  copyText(text: string): Promise<void>;
  subscribe(listener: (event: DesktopEvent) => void): () => void;
};
