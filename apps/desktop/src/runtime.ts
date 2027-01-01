import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  JobService, SessionGrants, SessionWriter, createRunCommandTool, createSkillTool, diffText, discoverSkills,
  hasSessionLocks, isDurableSessionVersion, isLegacyModelTier, isRuntimeNotice, jobScope, latestRuntimeNotice, listSessions, loadPermissionRules, loadProjectInstructions, loadSession, modelTierNames, newSessionId, permissionModeNotice,
  formatRunErrorDetail, formatSessionRecoveryNotice, resumeSession, runAgent, sessionBackupFile, sessionWriterBusy, sessionsDir, workspaceKey,
  normalizeTitleLine, readSessionTitle, writeSessionTitle,
  type ApprovalOutcome, type ApprovalRequest, type LoadedSession, type Message, type ModelTier,
  type ModeName, type Provider, type RunPhase, type SkillCatalog, type StopCause, type Tool, type ToolCall,
} from "@cooper/core";
import {
  buildSystemPrompt, compactForModel, configureWebSearchTool, createAuxiliaryReviewer, createProvider, firstUserPromptForTitle, generateSessionTitle,
  loadConfig, modelBudget, needsResumeBudgetCheck, prepareTools, readSettingsDocument, resolveAuxiliaryTarget, resolveSummaryTarget,
  selectModelTier, transitionMessage, type Config, type PreparedTools,
  writeSettingsDocument, type SettingsDocument,
} from "@cooper/host";
import { isLanguageSetting, resolveLocale, systemLocaleFrom, t, type Language, type LanguageSetting } from "@cooper/host/i18n";
import { parseCommand } from "@cooper/host/commands";
import { DESKTOP_COMMANDS, type DesktopCommandName } from "./commands.js";
import { collectConfigSecrets, redactSecretsForIpc } from "./config-recovery.js";
import type { Draft, DraftStore } from "./drafts.js";
import type { ActiveTool, ApprovalDiffLine, ApprovalEvent, ContextNoteDisplay, DesktopCommandResult, DesktopDraft, DesktopEvent, DesktopMode, DesktopState, DesktopSubmission, RunDisplay, ToolDisplay } from "./ipc.js";

type Workspace = {
  root: string;
  config: Config;
  instructions: string;
  skills: SkillCatalog;
  tools: Tool[];
  prepared: PreparedTools;
  permissionWarnings: string[];
  /** Pre-scrubbed warning arrays; snapshot() spreads these with zero disk/config reloads. */
  warningCache: { settingsWarnings: string[]; mcpWarnings: string[]; skillWarnings: string[] };
};

type Chat = {
  config: Config;
  provider: Provider;
  mode: DesktopMode;
  grants: SessionGrants;
  /** Owner id for this conversation's background jobs; never persisted. */
  jobOwner: string;
  messages: Message[];
  writer: SessionWriter | null;
  sessionId: string | null;
  saved?: LoadedSession;
  pendingNotices: Message[];
  preserveFittingHistory: boolean;
  /** Learned input-token calibration shared across runs of this conversation. */
  calibrationState: { model?: string; current: { ratio: number; samples: number } };
  lastError?: string;
  recoveryNotice?: string;
};

export type CompactionConfirmRequest = {
  kind: "resume" | "switch" | "tier";
  model: string;
  estimated: number;
  limit: number;
  message: string;
};

class CompactCancelledError extends Error {
  constructor(message = "Compaction was cancelled; the conversation and model were left unchanged.") {
    super(message);
    this.name = "CompactCancelledError";
  }
}

const SUMMARY_STUB = /^\[Earlier conversation summary/;
const TRUNCATE_STUB = /^\[\d+ earlier messages were dropped/;

function contextNoteFor(text: string, locale: Language): ContextNoteDisplay | undefined {
  if (SUMMARY_STUB.test(text)) {
    return { role: "context-note", summary: t(locale, "context.earlierSummary"), text };
  }
  if (TRUNCATE_STUB.test(text)) {
    return { role: "context-note", summary: t(locale, "context.earlierDropped"), text };
  }
  return undefined;
}

function persist(error: Error | null): void {
  if (error) throw error;
}

function projectRun(session: LoadedSession | undefined): RunDisplay | undefined {
  if (!session) return undefined;
  const submission = [...session.submissions.values()].at(-1);
  if (!submission) return undefined;
  const run = session.runs.findLast(({ turnId }) => turnId === submission.turnId);
  const status = run?.end?.status ?? (run ? "interrupted" : "pending");
  return { sessionId: session.header.id, requestId: submission.requestId, turnId: submission.turnId, runId: run?.runId, status,
    reason: run?.end?.reason ?? (run ? "unknown" : undefined), stopRequested: run?.stopRequested,
    continuable: status !== "completed" };
}

type ApprovalPresentation = Pick<ApprovalEvent, "title" | "preview" | "previewKind" | "diffLines" | "commandPreview">;

function describeApproval({ preview, summary, reviewReason }: ApprovalRequest): ApprovalPresentation {
  if (preview?.kind === "diff") {
    const diff = diffText(preview.before, preview.after, { preserveLineEndings: true });
    const diffLines: ApprovalDiffLine[] = [];
    const lines = diff.hunks.flatMap((hunk) => {
      const header = `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
      diffLines.push({ kind: "hunk", text: header });
      return [
        header,
        ...hunk.lines.map((line) => {
          const clean = line.text.replace(/\r?\n$/, "");
          diffLines.push({
            kind: line.kind,
            text: clean,
            ...(line.oldLine !== null ? { oldLine: line.oldLine } : {}),
            ...(line.newLine !== null ? { newLine: line.newLine } : {}),
          });
          const legacy = line.text.replace(/\r\n$/, "␍").replace(/\n$/, "");
          return (line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ") + legacy;
        }),
      ];
    });
    return {
      title: preview.path,
      preview: lines.join("\n") || (preview.createsFile ? "Create an empty file." : "No changes."),
      previewKind: "diff",
      diffLines,
    };
  }
  if (preview?.kind === "command") {
    return {
      title: "Run command",
      preview: [`Purpose: ${preview.description}`,
        ...(preview.note ? [`Note: ${preview.note}`] : []),
        ...(reviewReason ? [`Review: ${reviewReason}`] : []),
        `${preview.shell} · ${preview.cwd}${preview.outbound ? " · outbound network enabled" : ""}`, preview.command].join("\n\n"),
      previewKind: "command",
      commandPreview: {
        shell: preview.shell,
        cwd: preview.cwd,
        outbound: preview.outbound === true,
        command: preview.command,
        purpose: preview.description,
        ...(preview.note ? { note: preview.note } : {}),
        ...(reviewReason ? { review: reviewReason } : {}),
      },
    };
  }
  if (preview?.kind === "text") return { title: preview.title, preview: preview.text, previewKind: "text" };
  return {
    title: "Approve tool",
    preview: preview?.kind === "unavailable" ? `${summary}\n\n${preview.reason}` : summary,
    previewKind: "text",
  };
}

export class DesktopRuntime {
  private workspace?: Workspace;
  private chat?: Chat;
  // Background jobs live in the Electron main process; each Chat owns its
  // scope so a new conversation never inherits another one's jobs.
  private readonly jobs = new JobService();
  private opening?: Promise<unknown>;
  private running?: Promise<DesktopState>;
  private controller?: AbortController;
  private budgetController?: AbortController;
  private active?: { writer: SessionWriter; run: RunDisplay; phase: RunPhase };
  private approval?: { event: ApprovalEvent; resolve(outcome: ApprovalOutcome): void };
  private preparingTool = false;
  private activeTool?: ActiveTool;
  private languageSetting: LanguageSetting = "auto";
  private readonly titleTasks = new Map<string, AbortController>();
  private readonly scheduledTitleIds = new Set<string>();

  constructor(
    private readonly emit: (event: DesktopEvent) => void,
    private readonly drafts: DraftStore,
    private readonly home?: string,
    private readonly useV2 = hasSessionLocks(),
    private readonly confirmCompaction?: (request: CompactionConfirmRequest) => Promise<boolean>,
    private readonly options?: { systemLocale?: () => string; autoTitle?: boolean },
  ) {}

  /** Effective UI language for interface chrome only; model-facing text stays English. */
  locale(): Language {
    const systemLocale = this.options?.systemLocale?.() ??
      systemLocaleFrom(process.env, Intl.DateTimeFormat().resolvedOptions().locale);
    return resolveLocale(this.languageSetting, systemLocale);
  }

  setLanguage(language: string): DesktopState {
    this.requireIdle();
    const { workspace, chat } = this.current();
    const value = language.trim().toLowerCase();
    if (!isLanguageSetting(value)) {
      throw new Error(t(this.locale(), "language.invalid", { value: language.trim() }));
    }
    const document = readSettingsDocument(this.home);
    writeSettingsDocument(document, { ...document.raw, language: value });
    this.languageSetting = value;
    workspace.config = {
      ...workspace.config,
      language: value,
      sources: { ...workspace.config.sources, language: "config" },
    };
    chat.config = { ...chat.config, language: value };
    return this.snapshot(workspace, chat);
  }

  getState(): DesktopState | null {
    if (!this.workspace || !this.chat) return null;
    const { workspace, chat } = this.current();
    const active = this.active;
    const writer = active?.writer ?? (this.running && chat.sessionId ? chat.writer : null);
    const state = this.snapshot(workspace, chat, writer ? loadSession(writer.file) : chat.saved);
    return { ...state, run: active?.writer.hasActiveRun ? active.run : state.run,
      approval: this.approval?.event, preparingTool: this.preparingTool, activeTool: this.activeTool,
      running: Boolean(this.running) };
  }

  /** Startup/workspace-scoped MCP and Skills warnings; permission rules stay separate. */
  getExtensionWarnings(): { mcpWarnings: string[]; skillWarnings: string[] } {
    return {
      mcpWarnings: [...(this.workspace?.warningCache.mcpWarnings ?? [])],
      skillWarnings: [...(this.workspace?.warningCache.skillWarnings ?? [])],
    };
  }

  private buildWarningCache(
    config: Config,
    prepared: PreparedTools,
    skills: SkillCatalog,
    secrets: readonly string[],
  ): Workspace["warningCache"] {
    const mcpRaw = [...prepared.mcp.warnings];
    for (const status of prepared.mcp.statuses) {
      // Only surface server name + failure fact, never stderr tails which can echo server secrets.
      if (!status.ok) mcpRaw.push(`MCP server "${status.name}" failed to connect and was skipped.`);
    }
    return {
      settingsWarnings: config.settingsWarnings.map((w) => redactSecretsForIpc(w, secrets)),
      mcpWarnings: mcpRaw.map((w) => redactSecretsForIpc(w, secrets)),
      skillWarnings: skills.warnings.map((w) => redactSecretsForIpc(w, secrets)),
    };
  }

  async saveConnection(config: Config, document: SettingsDocument, values: Record<string, unknown>,
    tier?: ModelTier | null): Promise<DesktopState | null> {
    this.requireIdle();
    const workspace = this.workspace;
    const chat = this.chat;
    const selected = selectModelTier(config, tier !== undefined ? tier : chat?.config.modelSelection?.tier, chat?.config.modelSelection);
    const provider = createProvider(selected);
    if (!workspace || !chat) {
      writeSettingsDocument(document, values);
      this.languageSetting = config.language;
      return null;
    }

    let tools = workspace.tools;
    if (config.shell.kind !== workspace.config.shell.kind || config.shell.executable !== workspace.config.shell.executable) {
      const command = createRunCommandTool(config.shell);
      tools = tools.map((tool) => tool.name === command.name ? command : tool);
    }
    tools = configureWebSearchTool(tools, config.webSearch);
    const previous = chat.config;
    const budgetChanged = (selected.modelSelection?.inputLimit ?? 0) < (previous.modelSelection?.inputLimit ?? 0);
    const checkBudget = budgetChanged || (Boolean(selected.modelSelection?.tier) &&
      (selected.model !== previous.model || selected.protocol !== previous.protocol || selected.baseURL !== previous.baseURL));

    return this.trackOpening(async () => {
      try {
        const fit = await this.fitMessagesToConfig(selected, provider, chat.messages, tools, "switch", checkBudget);
        const nextWarningCache = this.buildWarningCache(config, workspace.prepared, workspace.skills,
          [...collectConfigSecrets(values), config.apiKey]);
        writeSettingsDocument(document, values);
        try {
          if (chat.sessionId !== null) await this.persistModelChange(workspace, chat, fit.messages, selected, fit.compacted);
        } catch (error) {
          throw new Error(`Configuration saved. The running session kept its previous model. ${error instanceof Error ? error.message : String(error)}`);
        }
        if (fit.compacted && chat.sessionId === null) this.applyInMemoryCompaction(chat, fit.messages);
        workspace.config = config;
        workspace.warningCache = nextWarningCache;
        workspace.tools = tools;
        chat.config = selected;
        chat.provider = provider;
        this.languageSetting = config.language;
        chat.preserveFittingHistory ||= checkBudget;
        return this.snapshot(workspace, chat);
      } catch (error) {
        // Cancellation happens during the pre-write budget confirmation: nothing is written to
        // disk, session log, or live chat config, matching setModelTier's cancel contract.
        if (error instanceof CompactCancelledError) return null;
        throw error;
      }
    });
  }

  async openWorkspace(directory: string): Promise<DesktopState> {
    this.requireIdle();
    return this.trackOpening(async () => {
      if (this.workspace && this.chat) this.drafts.flush(this.draftKey(this.workspace, this.chat));
      return this.prepareWorkspace(directory);
    });
  }

  private async prepareWorkspace(directory: string): Promise<DesktopState> {
    const root = resolve(directory);
    if (!(await stat(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);
    const config = loadConfig({ home: this.home });
    this.languageSetting = config.language;
    const warningSecrets = [config.apiKey];
    try {
      warningSecrets.push(...collectConfigSecrets(readSettingsDocument(this.home).raw));
    } catch { /* config.settingsWarnings still get scrubbed against the active apiKey */ }
    const userHome = this.home === undefined ? undefined : dirname(this.home);
    const [instructions, skills] = await Promise.all([
      loadProjectInstructions(root, { home: userHome }),
      discoverSkills(root, userHome),
    ]);
    const prepared = await prepareTools({
      root, home: this.home, explicit: [], loadProject: false,
      shell: config.shell, webSearch: config.webSearch,
    });
    const tools = skills.skills.size ? [...prepared.tools, createSkillTool(skills)] : prepared.tools;
    const currentMode = this.chat?.mode;
    const workspace: Workspace = {
      root, config, instructions: instructions.text, skills, prepared, tools, permissionWarnings: [],
      warningCache: this.buildWarningCache(config, prepared, skills, warningSecrets),
    };
    try {
      let chat = this.createChat(workspace, undefined, currentMode);
      const key = this.draftKey(workspace, chat);
      let warning: string | undefined;
      try {
        const original = this.findAcceptedDraft(workspace, this.drafts.read(key));
        if (original) {
          chat = this.createChat(workspace, original, currentMode);
          warning = this.clearDraft(key);
        }
      } catch { /* The regular draft view reports an unreadable draft or receipt. */ }
      const state = this.snapshot(workspace, chat);
      if (warning) state.draft.warning = warning;
      // The old workspace's conversation jobs stop with its chat.
      if (this.chat) void this.jobs.shutdown(this.chat.jobOwner);
      await this.workspace?.prepared.close();
      this.workspace = workspace;
      this.chat = chat;
      return state;
    } catch (error) {
      await prepared.close();
      throw error;
    }
  }

  private createChat(workspace: Workspace, saved?: LoadedSession, mode?: DesktopMode): Chat {
    const config = selectModelTier(workspace.config, saved?.modelSelection?.tier, saved?.modelSelection);
    const activeMode = mode ?? config.defaultMode ?? "ask";
    const system = buildSystemPrompt({
      root: workspace.root, desktop: true, interactive: true,
      instructions: workspace.instructions, skills: workspace.skills,
    });
    const notice = permissionModeNotice(activeMode);
    const messages: Message[] = [{ role: "system", content: system }, ...(saved?.messages ?? [])];
    const pendingNotices: Message[] = [];
    if (latestRuntimeNotice(messages)?.content !== notice.content) {
      messages.push(notice);
      pendingNotices.push(notice);
    }
    const provider = createProvider(config);
    const preserveFittingHistory = needsResumeBudgetCheck(config, saved?.modelSelection);
    return {
      messages, config, provider, mode: activeMode, pendingNotices, preserveFittingHistory,
      calibrationState: { current: { ratio: 1, samples: 0 } },
      grants: new SessionGrants(),
      jobOwner: randomUUID(),
      writer: saved?.header.version === 1 ? SessionWriter.from(saved) : null,
      sessionId: saved?.header.id ?? null,
      saved,
      recoveryNotice: saved ? formatSessionRecoveryNotice(saved) : undefined,
    };
  }

  async newChat(id?: string): Promise<DesktopState | null> {
    this.requireIdle();
    const { workspace, chat: previous } = this.current();
    const saved = id === undefined ? undefined : resumeSession({ cwd: workspace.root, home: this.home, id });
    const chat = this.createChat(workspace, saved, previous.mode);
    return this.trackOpening(async () => {
      try {
        if (saved && chat.preserveFittingHistory) {
          const fit = await this.fitMessagesToConfig(chat.config, chat.provider, chat.messages, workspace.tools, "resume", true);
          if (fit.compacted && chat.sessionId !== null) await this.persistModelChange(workspace, chat, fit.messages, chat.config, true);
          if (fit.compacted && chat.sessionId === null) this.applyInMemoryCompaction(chat, fit.messages);
          chat.preserveFittingHistory = true;
        }
        this.drafts.flush(this.draftKey(workspace, previous));
        // Jobs belong to the conversation that started them; a new chat stops
        // the previous owner's jobs instead of leaving them unowned.
        void this.jobs.shutdown(previous.jobOwner);
        this.chat = chat;
        return this.snapshot(workspace, chat);
      } catch (error) {
        if (error instanceof CompactCancelledError) return null;
        throw error;
      }
    });
  }

  async setModelTier(value: string): Promise<DesktopState | null> {
    if (value !== "base" && !Object.hasOwn(modelTierNames, value)) throw new Error(`Unsupported model tier: ${value}`);
    this.requireIdle();
    const { workspace, chat } = this.current();
    const tier = value === "base" ? null : value as ModelTier;
    const selected = selectModelTier(workspace.config, tier);
    const provider = createProvider(selected);
    const checkBudget = needsResumeBudgetCheck(selected, chat.config.modelSelection);
    return this.trackOpening(async () => {
      try {
        const fit = await this.fitMessagesToConfig(selected, provider, chat.messages, workspace.tools, "tier", checkBudget);
        if (chat.sessionId !== null) await this.persistModelChange(workspace, chat, fit.messages, selected, fit.compacted);
        if (fit.compacted && chat.sessionId === null) this.applyInMemoryCompaction(chat, fit.messages);
        chat.config = selected;
        chat.provider = provider;
        chat.preserveFittingHistory ||= checkBudget;
        return this.snapshot(workspace, chat);
      } catch (error) {
        if (error instanceof CompactCancelledError) return null;
        throw error;
      }
    });
  }

  clearGrants(): DesktopState {
    const { workspace, chat } = this.current();
    chat.grants.clear();
    this.emit({ type: "session-grants", grants: [] });
    return this.snapshot(workspace, chat);
  }

  saveDraft(key: string, text: string): void {
    const { workspace, chat } = this.current();
    if (key === this.draftKey(workspace, chat) && !this.opening && !this.readDraft(workspace, chat).pending) {
      this.drafts.edit(key, text);
    }
  }

  keepEditingDraft(key: string): DesktopState {
    this.requireIdle();
    const { workspace, chat } = this.current();
    if (key !== this.draftKey(workspace, chat)) throw new Error("This draft is no longer open.");
    const draft = this.drafts.read(key);
    if (draft.pending && chat.writer) {
      const history = resumeSession({ cwd: workspace.root, home: this.home, id: chat.writer.id });
      chat.writer = SessionWriter.from(history);
      this.refresh(chat, history);
    }
    this.drafts.write(key, { ...draft, pending: false });
    return this.snapshot(workspace, chat);
  }

  setMode(mode: DesktopMode): DesktopState {
    this.requireIdle();
    const { workspace, chat } = this.current();
    if (mode !== chat.mode) {
      const notice = permissionModeNotice(mode);
      chat.mode = mode;
      chat.messages.push(notice);
      chat.pendingNotices.push(notice);
    }
    return this.snapshot(workspace, chat);
  }

  async submit(key: string, input: string): Promise<DesktopSubmission> {
    this.requireIdle();
    const { workspace, chat } = this.current();
    if (key !== this.draftKey(workspace, chat)) throw new Error("This draft is no longer open.");
    const command = parseCommand(input, DESKTOP_COMMANDS);
    if (command.kind === "prompt") return { kind: "message", state: await this.send(command.text) };
    if (command.kind === "unknown") {
      if (isLegacyModelTier(command.name)) {
        return { kind: "command-error", message: t(this.locale(), "tier.retiredCommand", { command: `/${command.name}` }) };
      }
      return { kind: "command-error", message: t(this.locale(), "tui.unknownCommand", { command: `/${command.name}` }) };
    }
    try {
      return await this.runCommand(key, input, command);
    } catch (error) {
      return { kind: "command-error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async runCommand(key: string, input: string, command: { name: DesktopCommandName; args: string }): Promise<DesktopCommandResult> {
    const { workspace, chat } = this.current();
    const draft = this.drafts.read(key);
    if (draft.pending) throw new Error(t(this.locale(), "draft.checkBeforeCommand"));
    if (command.name === "resume" && !command.args) throw new Error(t(this.locale(), "cmd.usageResumeDesktop"));
    if (command.name !== "resume" && command.name !== "language" && command.name !== "rename" && command.args) throw new Error(`Usage: /${command.name}`);

    let state: DesktopState | null;
    let resetConversation = false;
    let view: DesktopCommandResult["view"];
    switch (command.name) {
      case "clear":
      case "resume":
        state = await this.newChat(command.name === "resume" ? command.args : undefined);
        resetConversation = true;
        break;
      case "plan":
      case "ask":
      case "auto":
        state = this.setMode(command.name);
        break;
      case "accept-edits":
        state = this.setMode("acceptEdits");
        break;
      case "fast":
      case "pro":
        state = await this.setModelTier(command.name);
        break;
      case "help":
      case "sessions":
      case "status":
      case "config":
        state = this.snapshot(workspace, chat);
        view = command.name;
        break;
      case "language":
        if (command.args) state = this.setLanguage(command.args);
        else {
          state = this.snapshot(workspace, chat);
          view = "language";
        }
        break;
      case "rename":
        state = this.renameCurrentSession(command.args);
        break;
    }

    if (!state) return { kind: "command", state: this.snapshot(workspace, this.current().chat), resetConversation: false };

    let warning: string | undefined;
    if (draft.text === input) {
      warning = this.clearDraft(key, "Command completed");
      if (state.draft.key === key) state.draft = { ...state.draft, text: "" };
    }
    return { kind: "command", state, resetConversation, view, warning };
  }

  async send(prompt: string): Promise<DesktopState> {
    this.requireIdle();
    const { workspace, chat } = this.current();
    const text = prompt.trim();
    if (!text) throw new Error(t(this.locale(), "error.enterMessageFirst"));
    return this.start((signal) => this.submitAndRun(workspace, chat, prompt, text, signal));
  }

  async continueTurn(turnId: string): Promise<DesktopState> {
    this.requireIdle();
    const { workspace, chat } = this.current();
    if (chat.saved === undefined || !isDurableSessionVersion(chat.saved.header.version)) throw new Error(t(this.locale(), "session.continuationUnsupported"));
    return this.start(async (signal) => {
      const writer = SessionWriter.from(chat.saved!, { writeV2: true });
      try {
        const session = loadSession(writer.file);
        const run = projectRun(session);
        if (!run?.continuable || run.turnId !== turnId) throw new Error(t(this.locale(), "session.turnNotContinuable"));
        const noticeText = formatSessionRecoveryNotice(session, session.integrity.cutTail ? sessionBackupFile(session.file) : undefined);
        persist(writer.recover(session));
        chat.recoveryNotice = noticeText;
        this.flushNotices(writer, chat);
        this.flushModelSelection(writer, chat);
        this.refresh(chat, loadSession(writer.file));
        const message: Message = { role: "user", runtime: "recovery", content: "The user asked to continue this turn. Use the recorded and recovered tool results; verify external state before repeating any action whose outcome is unknown." };
        persist(writer.appendMessage(message));
        chat.messages.push(message);
        return await this.run(workspace, chat, writer, signal, { turnId, requestId: run.requestId });
      } finally {
        writer.close();
      }
    });
  }

  private async start(operation: (signal: AbortSignal) => Promise<DesktopState>): Promise<DesktopState> {
    const controller = new AbortController();
    this.controller = controller;
    const running = operation(controller.signal);
    this.running = running;
    try {
      return await running;
    } finally {
      this.running = undefined;
      this.controller = undefined;
      this.active = undefined;
      this.emit({ type: "run-settled" });
    }
  }

  private async submitAndRun(workspace: Workspace, chat: Chat, draftText: string, text: string, signal: AbortSignal): Promise<DesktopState> {
    const key = this.draftKey(workspace, chat);
    const previous = this.drafts.read(key);
    if (previous.pending) throw new Error(t(this.locale(), "draft.checkBeforeSend"));
    const storedVersion = chat.saved?.header.version ?? chat.writer?.header.version;
    const version: 1 | 2 | 3 = storedVersion === 1 || storedVersion === 2 || storedVersion === 3
      ? storedVersion : this.useV2 ? 3 : 1;
    const submission = isDurableSessionVersion(version)
      ? (previous.text === draftText && previous.submission) || { sessionId: chat.sessionId ?? newSessionId(), requestId: randomUUID() }
      : undefined;
    const draft: Draft = { text: draftText, pending: true, ...(submission ? { submission } : {}) };
    this.drafts.write(key, draft);

    let writer: SessionWriter | undefined;
    let mayHaveWritten = false;
    try {
      const linked = submission && this.readSubmissionSession(workspace, submission.sessionId);
      writer = chat.writer ?? (linked
        ? SessionWriter.from(linked, { writeV2: true })
        : SessionWriter.create({ cwd: workspace.root, model: chat.config.model, home: this.home,
          id: submission?.sessionId, version }));
      if (!isDurableSessionVersion(writer.header.version)) chat.writer = writer;
      if (submission) {
        const current = loadSession(writer.file);
        const receipt = current.submissions.get(submission.requestId);
        if (receipt) {
          if (receipt.text !== text) throw new Error("This submission ID belongs to a different message.");
          chat.sessionId = writer.id;
          this.refresh(chat, current);
          this.clearDraft(key);
          const state = this.snapshot(workspace, chat);
          this.emit({ type: "reconciled", state });
          return state;
        }
        if (current.integrity.cutTail && previous.submission?.requestId === submission.requestId) {
          mayHaveWritten = true;
          throw new Error("The original submission cannot be verified after truncation of the session log tail.");
        }
        const noticeText = formatSessionRecoveryNotice(current, current.integrity.cutTail ? sessionBackupFile(current.file) : undefined);
        persist(writer.recover(current));
        chat.recoveryNotice = noticeText;
      }
      this.flushNotices(writer, chat);
      this.flushModelSelection(writer, chat);
      this.refresh(chat, loadSession(writer.file));
      const turnId = submission ? randomUUID() : undefined;
      const user: Message = { role: "user", content: text };
      mayHaveWritten = true;
      persist(writer.appendMessage(user, undefined, undefined, submission && turnId
        ? { kind: "submission", requestId: submission.requestId, turnId } : undefined));
      chat.messages.push(user);
      chat.sessionId = writer.id;
      this.scheduleAutoTitle(writer, chat);
      const warning = this.clearDraft(key);
      const editor = this.readDraft(workspace, chat);
      this.emit({ type: "accepted", message: { role: "user", text }, sessionId: writer.id,
        requestId: submission?.requestId, turnId,
        draft: warning ? { ...editor, warning } : editor });
      mayHaveWritten = false;
      return await this.run(workspace, chat, writer, signal, submission && turnId ? { turnId, requestId: submission.requestId } : undefined);
    } catch (error) {
      if (mayHaveWritten) {
        this.emit({ type: "draft-pending", key });
      } else if (this.drafts.read(key).pending) {
        try {
          this.drafts.write(key, { ...draft, pending: false });
        } catch (draftError) {
          this.emit({ type: "draft-pending", key });
          this.emit({ type: "draft-error", key, message: `Could not save draft: ${String(draftError)}` });
        }
      }
      throw error;
    } finally {
      if (writer !== undefined && isDurableSessionVersion(writer.header.version)) {
        writer.close();
        if (chat.writer === writer) chat.writer = null;
      }
    }
  }

  private clearDraft(key: string, result = "Message saved"): string | undefined {
    try {
      this.drafts.write(key, { text: "", pending: false });
      return undefined;
    } catch (error) {
      this.drafts.edit(key, "");
      return `${result}. Could not clear the saved draft: ${String(error)}`;
    }
  }

  private readSubmissionSession(workspace: Workspace, id: string): LoadedSession | undefined {
    const file = join(sessionsDir(workspace.root, this.home), `${id}.jsonl`);
    return existsSync(file) ? resumeSession({ cwd: workspace.root, home: this.home, id }) : undefined;
  }

  private findAcceptedDraft(workspace: Workspace, draft: Draft): LoadedSession | undefined {
    if (!draft.pending || !draft.submission) return undefined;
    const session = this.readSubmissionSession(workspace, draft.submission.sessionId);
    const receipt = session?.submissions.get(draft.submission.requestId);
    return receipt?.text === draft.text.trim() ? session : undefined;
  }

  private refresh(chat: Chat, session: LoadedSession): void {
    chat.saved = session;
    chat.messages = [chat.messages[0]!, ...session.messages, ...chat.pendingNotices];
  }

  private flushNotices(writer: SessionWriter, chat: Chat): void {
    while (chat.pendingNotices.length > 0) {
      const notice = chat.pendingNotices[0]!;
      persist(writer.appendMessage(notice));
      chat.pendingNotices.shift();
    }
  }

  private flushModelSelection(writer: SessionWriter, chat: Chat): void {
    if (chat.config.modelSelection) persist(writer.appendModelSelection(chat.config.modelSelection));
  }

  private trackOpening<T>(work: () => Promise<T>): Promise<T> {
    const tracked: Promise<T> = work().finally(() => {
      if (this.opening === tracked) this.opening = undefined;
    });
    this.opening = tracked;
    return tracked;
  }

  private async fitMessagesToConfig(target: Config, provider: Provider, messages: Message[], tools: Tool[],
    kind: CompactionConfirmRequest["kind"], check: boolean): Promise<{ messages: Message[]; compacted: boolean }> {
    const budget = modelBudget(target, messages, tools, provider);
    if (!check || budget.estimated <= budget.limit) return { messages, compacted: false };
    const message = transitionMessage(target, budget, this.locale());
    const confirmed = this.confirmCompaction
      ? await this.confirmCompaction({ kind, model: target.model, estimated: budget.estimated, limit: budget.limit, message })
      : false;
    if (!confirmed) throw new CompactCancelledError();
    if (!budget.context.enabled) throw new Error(`${message} ${t(this.locale(), "tier.compactionDisabledSuffix")}`);
    const controller = new AbortController();
    this.budgetController = controller;
    try {
      const effective = await compactForModel(target, provider, messages, budget, controller.signal,
        resolveSummaryTarget(target, { model: target.model, contextWindow: target.context.window, provider }));
      return { messages: effective, compacted: true };
    } finally {
      if (this.budgetController === controller) this.budgetController = undefined;
    }
  }

  private async persistModelChange(workspace: Workspace, chat: Chat, targetMessages: Message[], target: Config,
    compacted: boolean): Promise<void> {
    this.withSessionWriter(workspace, chat, (writer) => {
      if (compacted) {
        persist(writer.appendCheckpoint("model-switch", targetMessages, new Date(), target.modelSelection));
        chat.pendingNotices.length = 0;
        this.refresh(chat, loadSession(writer.file));
      } else if (target.modelSelection) {
        persist(writer.appendModelSelection(target.modelSelection));
      }
    });
    if (compacted) chat.preserveFittingHistory = true;
  }

  private applyInMemoryCompaction(chat: Chat, targetMessages: Message[]): void {
    const pending = chat.pendingNotices.filter((notice) => targetMessages.includes(notice));
    const inline = targetMessages.filter((message) => message.role !== "system" && !pending.includes(message));
    chat.messages = [chat.messages[0]!, ...inline, ...pending];
    chat.pendingNotices = pending;
    chat.preserveFittingHistory = true;
  }

  private withSessionWriter(workspace: Workspace, chat: Chat, work: (writer: SessionWriter) => void): void {
    if (chat.writer && chat.writer.header.version === 1) {
      work(chat.writer);
      return;
    }
    if (!chat.sessionId) throw new Error("This conversation has no saved session yet.");
    const session = resumeSession({ cwd: workspace.root, home: this.home, id: chat.sessionId });
    const writer = SessionWriter.from(session, { writeV2: true });
    try {
      work(writer);
    } finally {
      writer.close();
    }
  }

  private presentRun(run: RunDisplay | undefined, chat: Chat): RunDisplay | undefined {
    return run?.status === "failed" && chat.lastError ? { ...run, error: chat.lastError } : run;
  }

  private async run(workspace: Workspace, chat: Chat, writer: SessionWriter, signal: AbortSignal,
    turn?: { turnId: string; requestId: string }): Promise<DesktopState> {
    let dispatching: Pick<ActiveTool, "callId" | "summary" | "toolName"> | undefined;
    chat.lastError = undefined;
    try {
      if (turn) {
        const { turnId, requestId } = turn;
        const runId = writer.startRun(turnId);
        const run: RunDisplay = { sessionId: writer.id, requestId, turnId, runId,
          status: "running", continuable: false };
        this.active = { writer, run, phase: "model" };
        this.emit({ type: "run", run });
      }
      const permissionRules = await loadPermissionRules({
        workspace: workspace.root,
        user: { file: chat.config.settingsFile ?? "config.json", value: chat.config.permissions ?? [] },
      });
      if (JSON.stringify(permissionRules.warnings) !== JSON.stringify(workspace.permissionWarnings)) {
        workspace.permissionWarnings = [...permissionRules.warnings];
        this.emit({ type: "permission-warnings", warnings: [...workspace.permissionWarnings] });
      }
      for await (const event of runAgent({
        provider: chat.provider, model: chat.config.model, tools: workspace.tools,
        messages: chat.messages,
        context: {
          root: workspace.root,
          jobs: jobScope(this.jobs, chat.jobOwner),
          imageInput: chat.config.modelSelection?.imageInput === true,
        },
        mode: chat.mode,
        rules: permissionRules.rules,
        grants: chat.grants,
        resolveAsk: chat.mode === "auto"
          ? createAuxiliaryReviewer(chat.config, {
            workspace: workspace.root,
            network: true,
            isolation: "none",
          }, { model: chat.config.model, contextWindow: chat.config.context.window, provider: chat.provider })
          : undefined,
        contextBudget: chat.config.context,
        summarizer: resolveSummaryTarget(chat.config, { model: chat.config.model, contextWindow: chat.config.context.window, provider: chat.provider }), signal,
        // Renderer appends reasoning deltas to an already-visible card with no segment reset.
        retryAfterReasoning: false,
        useProviderEstimate: true,
        calibrationState: chat.calibrationState,
        preserveFittingInitialHistory: chat.preserveFittingHistory,
        requireCompleteResponse: Boolean(turn),
        beforeTool: turn ? (call, mutable) => {
          this.active!.phase = "storage";
          writer.beforeTool(call, mutable);
          this.active!.phase = "tool";
          if (dispatching) this.startTool(dispatching);
          dispatching = undefined;
        } : undefined,
        approve: (request) => {
          if (this.active) this.active.phase = "approval";
          return this.requestApproval(request);
        },
      })) {
        if (event.type === "reasoning-delta") {
          this.emit({ type: "reasoning", delta: event.delta });
          continue;
        }
        if (event.type === "turn-start" && this.active) this.active.phase = "model";
        if (event.type === "retry-wait") this.emit({ ...event, type: "retry" });
        if (event.type === "tool-start") {
          const tool = { callId: event.call.id, summary: event.summary, toolName: event.call.name };
          if (turn) dispatching = tool;
          else this.startTool(tool);
        }
        try { persist(writer.recordEvent(event, chat.messages)); }
        catch (error) {
          if (this.active) this.active.phase = "storage";
          throw error;
        }
        if (event.type === "context-compacted") {
          this.emit({ type: "context-compacted", action: event.action, before: event.before, after: event.after });
        }
        if (event.type === "tool-approval") {
          this.emit({ type: "session-grants", grants: [...chat.grants.list()] });
        }
        if (event.type === "text-delta") this.emit({ type: "text", delta: event.delta });
        if (event.type === "assistant-done") this.emit({ type: "answer", text: event.content });
        if (event.type === "tool-end") {
          this.preparingTool = false;
          this.activeTool = undefined;
          const status = event.denied ? "denied" : signal.aborted && event.isError ? "stopped" : undefined;
          this.emit({ type: "tool", callId: event.call.id, toolName: event.call.name, summary: event.summary, content: event.result.content,
            isError: event.isError, ...(!event.denied ? { durationMs: event.durationMs } : {}), ...(status ? { status } : {}) });
        }
        if (event.type === "max-turns") {
          if (!this.active) throw new Error("The agent reached its turn limit.");
          persist(writer.endRun("limit-reached", "limit-reached", this.active.phase));
        }
      }
      if (this.active?.run.stopRequested) persist(writer.endRun("stopped", this.active.run.stopRequested, this.active.phase));
    } catch (error) {
      if (this.active) {
        const { run, phase } = this.active;
        const saveError = writer.endRun(run.stopRequested ? "stopped" : "failed", run.stopRequested ??
          (phase === "storage" ? "storage-error" : phase === "tool" ? "tool-error" : "provider-error"), phase,
          run.stopRequested ? undefined : formatRunErrorDetail(error, chat.config.apiKey));
        if (saveError) this.emit({ type: "draft-error", key: this.draftKey(workspace, chat), message: `Could not record run status: ${saveError.message}` });
      }
      if (!signal.aborted) {
        chat.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    } finally {
      chat.preserveFittingHistory = false;
      this.preparingTool = false;
      if (this.activeTool) {
        const { callId } = this.activeTool;
        this.activeTool = undefined;
        this.emit({ type: "tool-interrupted", callId });
      }
      try {
        // Refresh both the provider context and the saved UI metadata.
        const session = loadSession(writer.file);
        this.refresh(chat, session);
        const run = this.presentRun(projectRun(session), chat);
        if (run) this.emit({ type: "run", run });
      } catch (error) {
        this.emit({ type: "draft-error", key: this.draftKey(workspace, chat), message: `Could not refresh conversation history: ${String(error)}` });
      }
    }
    return this.snapshot(workspace, chat);
  }

  private requestApproval(request: ApprovalRequest): Promise<ApprovalOutcome> {
    return new Promise((resolve) => {
      const id = randomUUID();
      const event: ApprovalEvent = { type: "approval", id, ...describeApproval(request),
        ...(request.previewChanged ? { previewChanged: true } : {}),
        ...(request.allowSessionGrant !== undefined ? { allowSessionGrant: request.allowSessionGrant } : {}) };
      this.preparingTool = false;
      this.approval = { event, resolve };
      this.emit(event);
    });
  }

  approve(id: string, outcome: ApprovalOutcome): void {
    const pending = this.approval;
    if (!pending || pending.event.id !== id) throw new Error("This approval is no longer active.");
    if (outcome !== "allow" && outcome !== "allow-session" && outcome !== "deny") throw new Error("Invalid approval.");
    this.approval = undefined;
    this.preparingTool = outcome !== "deny";
    this.emit({ type: "approval-closed", id, ...(this.preparingTool ? { preparing: true } : {}) });
    pending.resolve(outcome);
  }

  private startTool(tool: Pick<ActiveTool, "callId" | "summary" | "toolName">): void {
    this.preparingTool = false;
    this.activeTool = { ...tool, startedAt: Date.now() };
    this.emit({ type: "tool-start", ...this.activeTool });
  }

  stop(runId?: string, reason: StopCause = "user-stop"): void {
    const active = this.active;
    if ((runId !== undefined && active?.run.runId !== runId) || (active && !active.writer.hasActiveRun)) return;
    if (!this.controller || this.controller.signal.aborted) return;
    this.controller.abort();
    if (active) {
      active.run = { ...active.run, status: "stopping", stopRequested: reason };
      const error = active.writer.stopRequested(reason);
      this.emit({ type: "run", run: active.run });
      if (error) {
        const { workspace, chat } = this.current();
        this.emit({ type: "draft-error", key: this.draftKey(workspace, chat), message: `Could not record stop request: ${error.message}` });
      }
    }
    if (this.approval) this.approve(this.approval.event.id, "deny");
  }

  async dispose(): Promise<void> {
    for (const controller of this.titleTasks.values()) controller.abort();
    this.titleTasks.clear();
    this.budgetController?.abort();
    this.stop(undefined, "host-shutdown");
    await this.running?.catch(() => {});
    await this.opening?.catch(() => {});
    try {
      // Normal exit terminates every job tree this process still owns.
      await this.jobs.shutdown();
      this.drafts.close();
    } finally {
      await this.workspace?.prepared.close();
    }
  }

  private scheduleAutoTitle(writer: SessionWriter, chat: Chat): void {
    if (this.options?.autoTitle === false || chat.config.autoTitle === false || !existsSync(writer.file)) return;
    const sessionId = writer.id;
    const sessionFile = writer.file;
    if (this.scheduledTitleIds.has(sessionId)) return;
    const existing = readSessionTitle(sessionFile);
    if (existing && (existing.source === "user" || existing.source === "model")) {
      this.scheduledTitleIds.add(sessionId);
      return;
    }

    let firstText: string | undefined;
    try {
      firstText = firstUserPromptForTitle(sessionFile);
    } catch {
      return;
    }
    if (!firstText) return;

    let target: ReturnType<typeof resolveAuxiliaryTarget>;
    try {
      target = resolveAuxiliaryTarget(chat.config, "title", {
        model: chat.config.model, contextWindow: chat.config.context.window, provider: chat.provider,
      });
    } catch {
      return;
    }

    this.scheduledTitleIds.add(sessionId);
    const controller = new AbortController();
    this.titleTasks.set(sessionId, controller);
    void generateSessionTitle(target, sessionFile, firstText, { signal: controller.signal })
      .then((outcome) => {
        if (this.titleTasks.get(sessionId) === controller) this.titleTasks.delete(sessionId);
        if (outcome.status === "written") {
          this.emit({ type: "session-title", sessionId, title: outcome.title });
        }
      })
      .catch(() => {
        // Best-effort background title: never surface unhandled rejections or retry models.
      });
  }

  private renameCurrentSession(titleArg: string): DesktopState {
    const { workspace, chat } = this.current();
    const locale = this.locale();
    const sessionFile = chat.writer?.file ??
      (chat.sessionId !== null ? join(sessionsDir(workspace.root, this.home), `${chat.sessionId}.jsonl`) : null);
    if (!sessionFile || !existsSync(sessionFile)) {
      throw new Error(t(locale, "title.noSession"));
    }
    const clean = normalizeTitleLine(titleArg);
    if (!clean) throw new Error(t(locale, "title.usage"));
    try {
      writeSessionTitle(sessionFile, { title: clean, source: "user" });
    } catch (error) {
      throw new Error(t(locale, "title.failed", { error: error instanceof Error ? error.message : String(error) }));
    }
    const sessionId = chat.sessionId;
    if (sessionId !== null) {
      this.scheduledTitleIds.add(sessionId);
      const inFlight = this.titleTasks.get(sessionId);
      if (inFlight) {
        inFlight.abort();
        this.titleTasks.delete(sessionId);
      }
      this.emit({ type: "session-title", sessionId, title: clean });
    }
    return this.snapshot(workspace, chat);
  }

  private current(): { workspace: Workspace; chat: Chat } {
    if (!this.workspace || !this.chat) throw new Error(t(this.locale(), "error.workspaceFirst"));
    return { workspace: this.workspace, chat: this.chat };
  }

  private requireIdle(): void {
    if (this.running || this.opening) throw new Error(t(this.locale(), "error.notIdle"));
  }

  private draftKey(workspace: Workspace, chat: Chat): string {
    return createHash("sha256").update(JSON.stringify([workspaceKey(workspace.root), chat.sessionId])).digest("hex");
  }

  private readDraft(workspace: Workspace, chat: Chat): DesktopDraft {
    const key = this.draftKey(workspace, chat);
    try {
      const draft = this.drafts.read(key);
      if (draft.pending && draft.submission) {
        let accepted;
        try { accepted = this.findAcceptedDraft(workspace, draft); }
        catch { return { key, text: draft.text, pending: true, warning: "Could not verify the original submission." }; }
        if (accepted) {
          const warning = this.clearDraft(key);
          return { key, text: "", pending: false, warning };
        }
      }
      return { key, text: draft.text, pending: draft.pending };
    } catch (error) {
      return { key, text: "", pending: false, warning: `Could not read saved draft: ${String(error)}` };
    }
  }

  private snapshot(workspace: Workspace, chat: Chat, stored = chat.saved): DesktopState {
    let run = this.presentRun(projectRun(stored), chat);
    const ownRun = this.active?.writer.hasActiveRun && stored?.file === this.active.writer.file;
    if (stored && run && !ownRun) {
      try {
        if (!hasSessionLocks()) throw new Error("Session locking is unavailable.");
        if (run.status === "interrupted" && stored.runs.some(({ end }) => !end) && sessionWriterBusy(stored.file)) {
          run = { ...run, status: "in-use", continuable: false };
        }
      } catch {
        run = { ...run, status: "read-only", continuable: false };
      }
    }
    let calls: ToolCall[] | undefined;
    const transcript = (stored?.messages ?? chat.messages)
      .flatMap((message, index): DesktopState["messages"] => {
        if (message.role === "assistant") calls = message.toolCalls;
        if (message.role === "tool") {
          if (ownRun && stored?.synthesizedIndices.has(index)) return [];
          const ui = stored?.toolUi.get(index);
          const summary = ui?.summary ?? calls?.find(({ id }) => id === message.toolCallId)?.name ?? "Tool result";
          const status: ToolDisplay["status"] = ui?.denied ? "denied" :
            ui?.recovery === "not-started" ? "not-started" :
            ui?.recovery ? "interrupted" : undefined;
          return [{ role: "tool", toolName: ui?.toolName ?? calls?.find(({ id }) => id === message.toolCallId)?.name ?? "tool",
            summary, text: message.content,
            isError: ui?.isError ?? message.isError ?? false,
            ...(ui && !ui.denied && !ui.recovery ? { durationMs: ui.durationMs } : {}),
            ...(status === undefined ? {} : { status }) }];
        }
        if (message.role === "assistant") {
          const rows: DesktopState["messages"] = message.displayReasoning
            ? [{ role: "reasoning", text: message.displayReasoning }] : [];
          if (message.content) rows.push({ role: "assistant", text: message.content });
          return rows;
        }
        if (message.role === "user" && !message.runtime) {
          const note = contextNoteFor(message.content, this.locale());
          if (note) return [note];
        }
        return message.role === "user" && !isRuntimeNotice(message) && message.content
          ? [{ role: "user", text: message.content }] : [];
      });
    const tiers = chat.config.modelTiers;
    const configuredTiers = tiers !== undefined &&
      (Object.keys(tiers.entries).length > 0 || tiers.defaultTier !== undefined);
    // Only configured fast/pro tiers appear in the selector; no duplicate "base"
    // entry when tiers are configured. When no tiers are configured, show plain model.
    const modelTierOptions = configuredTiers ? (Object.keys(modelTierNames) as ModelTier[])
      .filter((name) => tiers!.entries[name] !== undefined)
      .map((name) => ({
        value: name,
        label: `${modelTierNames[name]} · ${tiers!.entries[name]!.selection.model}`,
      })) : [];
    return {
      root: workspace.root,
      model: chat.config.model,
      locale: this.locale(),
      language: this.languageSetting,
      expandReasoning: chat.config.showReasoning,
      mode: chat.mode,
      sessionId: chat.sessionId,
      draft: this.readDraft(workspace, chat),
      run,
      sessions: listSessions(sessionsDir(workspace.root, this.home))
        .filter(({ preview }) => preview !== "(no messages)")
        .map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      messages: transcript,
      sessionGrants: [...chat.grants.list()],
      permissionWarnings: [...workspace.permissionWarnings],
      settingsWarnings: [...workspace.warningCache.settingsWarnings],
      mcpWarnings: [...workspace.warningCache.mcpWarnings],
      skillWarnings: [...workspace.warningCache.skillWarnings],
      recoveryNotice: chat.recoveryNotice,
      modelTier: chat.config.modelSelection?.tier ?? "base",
      modelTierOptions,
    };
  }
}
