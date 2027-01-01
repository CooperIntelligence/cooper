import path from "node:path";
import { randomUUID } from "node:crypto";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize, type RenderOptions } from "ink";
import { PromptInput } from "./prompt-input.js";
import Spinner from "ink-spinner";
import {
  JobService,
  SessionGrants,
  SessionWriter,
  createRunCommandTool,
  contextInputBudget,
  formatSessionRecoveryNotice,
  isDurableSessionVersion,
  jobScope,
  listSessions,
  loadPermissionRules,
  normalizeTitleLine,
  permissionModeNotice,
  readSessionTitle,
  prepareContext,
  resolveContextConfig,
  resumeSession,
  runAgent,
  RunMetricsCollector,
  runCommandTool,
  sessionMetricsFile,
  sessionsDir,
  toToolSpec,
  writeSessionTitle,
  type ApprovalOutcome,
  type ApprovalRequest,
  type LoadedInstructions,
  type LoadedSession,
  type Message,
  type ModelTier,
  type Provider,
  type Rule,
  type RunMetricsStatus,
  type RunMetricsSummary,
  type SkillCatalog,
  type Tool,
} from "@cooper/core";
import {
  commandHelp,
  completeCommand,
  commandDescription,
  filterCommands,
  formatMcp,
  formatRunMetrics,
  formatSessions,
  formatStatus,
  formatTools,
  isModeCommand,
  modeDescription,
  modeForCommand,
  describeApprover,
  parseCommand,
  type ParsedCommand,
} from "./commands.js";
import { ApprovalPanel } from "./approval.js";
import { useNumericMenu } from "./numeric-menu.js";
import { visiblePreviewText, wrapPreviewText } from "./preview.js";
import { createMarkdownFormatter, type MarkdownLine } from "./markdown.js";
import type { ModeResolution } from "./args.js";
import { describeModel, loadConfig, modelRequestError, modelSelectionChanged, resolveConfig, selectModelTier, type ApprovalMode, type Config } from "@cooper/host";
import { compactForModel, modelBudget, needsResumeBudgetCheck, transitionMessage } from "@cooper/host";
import {
  createAuxiliaryReviewer, firstUserPromptForTitle, generateSessionTitle, resolveAuxiliaryTarget, resolveSummaryTarget,
} from "@cooper/host";
import fs from "node:fs";
import { ConfigEditor, configFieldIndex } from "./config-editor.js";
import type { McpReport } from "@cooper/host";
import { configureWebSearchTool, createProvider } from "@cooper/host";
import { buildResumeView } from "./session-view.js";
import { CliSessionRun, prepareCliSession } from "./session-run.js";
import { formatSkills, resolveSkillPrompt, skillTools } from "./skills.js";
import { parseSettings, readSettingsDocument, writeSettingsDocument, type SettingsDocument } from "@cooper/host";
import { splitCompletedLines, splitContent } from "./stream-lines.js";
import { MetricsLedger, readLastRunSummary } from "./metrics-ledger.js";
import { buildSystemPrompt, describeInstructions } from "@cooper/host";
import {
  createTranslator, isLanguageSetting, languageSettingLabel, resolveLocale, systemLocaleFrom, t,
  type LanguageSetting, type Language,
} from "@cooper/host/i18n";
import { isLegacyModelTier } from "@cooper/core";
import type { UiItem } from "./ui-types.js";
import { toolDisplayOutput } from "./tool-output.js";

export const tuiRenderOptions = {
  exitOnCtrlC: false,
  // Leave unchanged prompt cells in place instead of erasing the input frame.
  incrementalRendering: process.platform === "win32",
} satisfies RenderOptions;

type ModelConfirmation = { text: string; resolve: (confirmed: boolean) => void };



function ModelConfirmationPanel({ confirmation, locale = "en" }: { confirmation: ModelConfirmation; locale?: Language }) {
  const { columns, rows } = useWindowSize();
  const width = Math.max(2, columns - 4);
  const [inputReady, setInputReady] = useState(false);
  const options = [
    { number: "1", label: t(locale, "tier.compactAndSwitch"), value: true },
    { number: "2", label: t(locale, "tier.keepCurrent"), value: false },
  ];
  const choose = (index: number) => {
    const option = options[index];
    if (option) confirmation.resolve(option.value);
  };

  const hint = rows >= 5 ? t(locale, "tier.confirmHint") : "";
  const menu = useNumericMenu({
    options,
    width,
    hint,
    onChoose: choose,
    onEscape: () => confirmation.resolve(false),
    onInterrupt: () => confirmation.resolve(false),
  });

  const borderRows = 2;
  const confirmationLines = wrapPreviewText(confirmation.text, width);
  const textBudget = rows >= 4
    ? Math.max(1, rows - borderRows - menu.controlLineCount)
    : 0;
  const visibleConfirmation = confirmationLines.slice(0, textBudget);
  const remainingRows = rows - borderRows - menu.controlLineCount - visibleConfirmation.length;
  const showExplanation = confirmationLines.length <= textBudget && remainingRows > 0;

  // Match ApprovalPanel: never render before this panel's input listener is
  // attached, otherwise a fast keypress can race the same-render swap.
  useEffect(() => {
    setInputReady(true);
  }, []);
  if (!inputReady) return null;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
      maxHeight={Math.max(1, rows)}
      overflow="hidden"
    >
      {visibleConfirmation.map((line, index) => (
        <Text key={index} wrap="truncate-end">{line || " "}</Text>
      ))}
      {showExplanation ? <Text>{t(locale, "tier.compactWarning")}</Text> : null}
      {menu.controls}
    </Box>
  );
}

function truncate(text: string, max: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

function formatCount(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

/** plan green · ask cyan · accept edits magenta · auto yellow — the prompt prefix is the mode HUD. */
function modePromptColor(mode: ApprovalMode): string {
  if (mode === "plan") return "green";
  if (mode === "auto") return "yellow";
  if (mode === "acceptEdits") return "magenta";
  return "cyan";
}

function previewLines(text: string, maxLines = 6, locale: Language = "en"): string[] {
  const lines = text.split(/\r?\n/);
  const shown = lines.slice(0, maxLines).map((line) => truncate(line, 160));
  if (lines.length > maxLines) {
    shown.push(t(locale, "tui.previewMoreLines", { count: lines.length - maxLines }));
  }
  return shown;
}

function ReplyLine({ line, live }: { line: MarkdownLine; live: boolean }) {
  // Markdown accent (headings, inline code): orange instead of the old cyan.
  const accent = "#ff8c00";
  if (line.kind === "code-label") {
    return <Text dimColor wrap="truncate-end">{line.text}</Text>;
  }
  if (line.kind === "code") {
    return <Text>{line.text || " "}</Text>;
  }

  const text = (
    <Text
      bold={line.kind === "heading"}
      color={line.kind === "heading" ? accent : undefined}
      wrap={live ? "truncate-end" : "wrap"}
    >
      {line.spans.length === 0
        ? " "
        : line.spans.map((span, index) => (
            <Text
              key={index}
              bold={span.bold}
              italic={span.italic}
              color={span.code ? accent : undefined}
            >
              {span.text}
            </Text>
          ))}
    </Text>
  );
  if (line.kind !== "list") return text;
  return (
    <Box>
      <Text>{line.prefix}</Text>
      <Box flexShrink={1}>{text}</Box>
    </Box>
  );
}

// Half-block rendering of the open hexagon and center diamond in the Cooper logo.
const COOPER_MARK = [
  " ▄▄█▀█▄▄ ",
  "██  ▄  ██",
  "██  ▀  ██",
  " ▀▀█▄    ",
].join("\n");

function StartupHeader({ item, locale = "en" }: { item: Extract<UiItem, { kind: "header" }>; locale?: Language }) {
  const { columns, rows } = useWindowSize();
  const showMark = columns >= 60 && rows >= 16;

  return (
    <Box>
      {showMark && (
        <Box flexShrink={0} marginRight={2}>
          <Text color="#56DCC8">{COOPER_MARK}</Text>
        </Box>
      )}
      <Box flexDirection="column" flexShrink={1} minWidth={0}>
        <Box>
          <Text bold>
            C<Text color="#56DCC8">OO</Text>PER
          </Text>
          <Text dimColor wrap="truncate-end">{`  ${item.model}`}</Text>
        </Box>
        <Text dimColor wrap="truncate-middle">{item.root}</Text>
        {item.autoMode && <Text color="yellow">{t(locale, "tui.autoModeActive")}</Text>}
        {item.resume && <Text dimColor>{item.resume}</Text>}
      </Box>
    </Box>
  );
}

/**
 * Status dot for a tool still running: the default terminal foreground color
 * (so it inverts with light/dark backgrounds), blinking like a cursor. Only
 * ever rendered in the live region — finished rows commit their final dot once.
 */
function BlinkDot() {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const timer = setInterval(() => setOn((visible) => !visible), 500);
    return () => clearInterval(timer);
  }, []);
  return <Text>{on ? "●" : " "}</Text>;
}

function ItemRow({ item, live = false, locale = "en" }: { item: UiItem; live?: boolean; locale?: Language }) {
  if (item.kind === "header") {
    return <StartupHeader item={item} locale={locale} />;
  }

  if (item.kind === "user") {
    return (
      <Box marginTop={1}>
        <Text color="cyan" bold>
          {"❯ "}
        </Text>
        <Text wrap="wrap">{item.text}</Text>
      </Box>
    );
  }

  if (item.kind === "assistant-line") {
    return (
      <Box flexDirection="column" marginTop={item.first ? 1 : 0}>
        {item.first ? (
          <Text color="green" bold>
            Cooper
          </Text>
        ) : null}
        <ReplyLine line={item.line} live={live} />
      </Box>
    );
  }

  if (item.kind === "reasoning-line") {
    return (
      <Box>
        <Text color="gray" dimColor wrap="wrap">
          {`· ${item.text}`}
        </Text>
      </Box>
    );
  }

  if (item.kind === "notice") {
    return (
      <Box marginTop={1}>
        <Text color={item.tone === "error" ? "red" : "gray"} wrap="wrap">
          {item.text}
        </Text>
      </Box>
    );
  }

  // Dots, not glyphs: green = finished normally, red = ended abnormally,
  // yellow = denied, blinking default-color = still running.
  const icon =
    item.status === "running" ? (
      <BlinkDot />
    ) : item.status === "denied" ? (
      <Text color="yellow">●</Text>
    ) : item.status === "error" ? (
      <Text color="red">●</Text>
    ) : (
      <Text color="green">●</Text>
    );

  const headline = item.summary.split(/\r?\n/)[0] ?? item.summary;

  return (
    <Box marginTop={1} flexDirection="column">
      <Box>
        <Box flexShrink={0}>
          <Box marginRight={1}>{icon}</Box>
          <Text color="magenta">{item.name}</Text>
        </Box>
        <Box flexShrink={1} minWidth={0}>
          <Text dimColor wrap="truncate-end"> {truncate(visiblePreviewText(headline), 120)}</Text>
        </Box>
        <Box flexShrink={0}>
          {item.durationMs !== undefined ? <Text dimColor>{"  "}{item.durationMs}ms</Text> : null}
          {item.processGrant ? <Text dimColor> · process grant</Text> : null}
        </Box>
      </Box>
      {item.output ? (
        <Box marginLeft={2} flexDirection="column">
          {previewLines(item.output, 6, locale).map((line, index) => (
            <Text key={index} dimColor wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * While a message streams, complete lines are committed to <Static> exactly
 * once and therefore scroll naturally into history. Only the unfinished
 * trailing line lives in the dynamic region. This keeps the dynamic frame
 * a couple of rows tall, which is what prevents Ink from taking its Windows
 * fullscreen-clear path and stamping duplicated copies into scrollback.
 */
export function App({
  config: initialConfig,
  root,
  mode,
  modeSource,
  instructions,
  skills,
  showReasoningFlag,
  provider: initialProvider,
  tools: initialTools,
  mcp,
  modeNotice,
  session,
  resumed,
  resumeNotice,
  rules: flagRules,
  systemLocale: systemLocaleProp,
  autoTitle = true,
}: {
  config: Config;
  root: string;
  mode: ApprovalMode;
  /** Where the startup mode came from (flag/env/session/config/default). */
  modeSource: ModeResolution["source"];
  instructions: LoadedInstructions;
  skills?: SkillCatalog;
  showReasoningFlag: boolean;
  /** Provider created by the entry point from the initial configuration. */
  provider: Provider;
  /** Built-in tools plus any connected MCP tools. */
  tools: Tool[];
  /** MCP status for /mcp and startup notices. */
  mcp: McpReport;
  /** Restored/refused mode information, when resuming a session. */
  modeNotice?: string;
  /** Writes this conversation; null with `--no-session`. */
  session: SessionWriter | null;
  /** Previously saved conversation to restore, if `--resume` was used. */
  resumed: LoadedSession | null;
  resumeNotice?: string;
  /** Command-line allow rules (--allow / --allow-exec), applied last. */
  rules?: readonly Rule[];
  /** Explicit system locale override (tests); defaults to POSIX env + Intl detection. */
  systemLocale?: string;
  /** Experimental background first-message session titles; interactive default true. */
  autoTitle?: boolean;
}) {
  const { exit } = useApp();
  const { columns } = useWindowSize();
  const systemLocale = useMemo(() => systemLocaleProp ?? systemLocaleFrom(process.env, Intl.DateTimeFormat().resolvedOptions().locale),
    [systemLocaleProp]);
  const [languageSetting, setLanguageState] = useState<LanguageSetting>(initialConfig.language);
  const active = useRef({
    config: initialConfig,
    provider: initialProvider,
    tools: [...initialTools, ...skillTools(skills)],
  });
  const [configEdit, setConfigEdit] = useState<{ document: SettingsDocument; field: number } | null>(null);
  // The TUI is interactive by definition; the policy is the single source of
  // the permission decisions. Its preset changes at runtime, but the system
  // prompt deliberately stays mode-neutral.
  const modeRef = useRef<ApprovalMode>(mode);
  const [modeState, setModeState] = useState<ApprovalMode>(mode);
  const locale = resolveLocale(languageSetting, systemLocale);
  const translate = createTranslator(locale);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  // Tracked separately so /status can say where the current mode came from;
  // in-session switches count as "command".
  const [modeSourceState, setModeSourceState] = useState<
    ModeResolution["source"] | "command"
  >(modeSource);
  // Mutable so /clear can swap in a fresh SessionWriter; `sessionsEnabled`
  // is fixed at mount (--no-session never starts saving on clear either).
  const [sessionWriter, setSessionWriter] = useState(session);
  const sessionWriterRef = useRef(sessionWriter);
  sessionWriterRef.current = sessionWriter;
  useEffect(() => () => sessionWriter?.close(), [sessionWriter]);
  // Normal exit terminates the process tree of every job this TUI owns.
  useEffect(() => () => {
    void jobsRef.current.shutdown();
  }, []);
  const sessionsEnabled = useRef(session !== null).current;
  const history = useRef<Message[]>([
    {
      role: "system",
      content: buildSystemPrompt({
        root,
        interactive: true,
        instructions: instructions.text,
        skills,
      }),
    },
    ...(resumed?.messages ?? []),
    permissionModeNotice(mode),
  ]);
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const lastMetrics = useRef<RunMetricsSummary | null>(null);
  // Loaded at startup and committed atomically with /reload and /config saves;
  // every turn reads this ref.
  const permissionRules = useRef<readonly Rule[]>([]);
  // Approvals for this conversation only; cleared on /clear and /resume.
  const grants = useRef(new SessionGrants());
  // Background jobs live in this TUI process; the owner id binds them to the
  // current conversation so a cleared conversation cannot see or stop them.
  const jobsRef = useRef(new JobService());
  const jobOwnerRef = useRef(randomUUID());
  const preserveFittingHistory = useRef(false);
  const calibrationRef = useRef<{ model?: string; current: { ratio: number; samples: number } }>({
    current: { ratio: 1, samples: 0 },
  });
  const modelConfirmationRef = useRef<ModelConfirmation | null>(null);
  const [modelConfirmation, setModelConfirmation] = useState<ModelConfirmation | null>(null);
  const sessionFailureShown = useRef(false);
  // Bumped by /clear to remount <Static> after an ANSI screen wipe.
  const [staticKey, setStaticKey] = useState(0);
  // Session titles (experimental): at most one in-flight background call per sessionId.
  // Never touches history, provider prefixes, or SessionWriter locks.
  const titleControllers = useRef(new Map<string, AbortController>());
  const scheduledTitleIds = useRef(new Set<string>());
  useEffect(() => {
    const controllers = titleControllers.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
    };
  }, []);

  const approvalResolver = useRef<((decision: ApprovalOutcome) => void) | null>(
    null,
  );

  const [pendingApproval, setPendingApproval] = useState<{ id: number; request: ApprovalRequest } | null>(
    null,
  );
  const buildHeader = (id: number, loaded: LoadedSession | null = null): UiItem => ({
    id,
    kind: "header",
    model: visiblePreviewText(describeModel(active.current.config)),
    root,
    autoMode: modeRef.current === "auto",
    resume: loaded === null ? undefined : `Resumed session ${loaded.header.id}`,
  });

  const restoredView = (loaded: LoadedSession, effective: Message[]) => {
    const uiByCall = new Map([...loaded.toolUi].flatMap(([index, ui]) => {
      const message = loaded.messages[index];
      return message?.role === "tool" ? [[message.toolCallId, ui] as const] : [];
    }));
    const messages = effective.filter((message) => message.role !== "system");
    const toolUi: LoadedSession["toolUi"] = new Map();
    for (const [index, message] of messages.entries()) {
      if (message.role !== "tool") continue;
      const ui = uiByCall.get(message.toolCallId);
      if (ui) toolUi.set(index, ui);
    }
    return { ...loaded, messages, toolUi };
  };

  // Replayed history and the banner are committed once, before the live
  // region exists, so resumed rows scroll into history exactly like live ones.
  const [initial] = useState(() => {
    const header = buildHeader(0, resumed);

    let id = 1;
    const startup: UiItem[] = [];
    for (const warning of mcp.warnings) {
      startup.push({
        id: id++,
        kind: "notice",
        tone: "info",
        text: `MCP: ${warning}`,
      });
    }
    for (const status of mcp.statuses) {
      if (status.ok) continue;
      startup.push({
        id: id++,
        kind: "notice",
        tone: "error",
        text: `MCP server ${status.name} failed: ${status.error ?? "unknown error"}`,
      });
    }
    if (modeNotice !== undefined) {
      startup.push({
        id: id++,
        kind: "notice",
        tone: "info",
        text: `Mode: ${modeNotice}`,
      });
    }

    const view =
      resumed !== null
        ? buildResumeView(resumed, id, { showReasoning: active.current.config.showReasoning })
        : { items: [] as UiItem[], nextId: id };
    return { items: [header, ...startup, ...view.items], nextId: view.nextId };
  });
  const [committed, setCommitted] = useState<UiItem[]>(initial.items);
  const nextId = useRef(initial.nextId);
  const [live, setLive] = useState<UiItem | null>(null);
  const [input, setInput] = useState("");
  const pasteTargetRef = useRef<((text: string) => void) | null>(null);
  // Slash-command popup: index into `matches` and a one-shot dismiss that
  // resets on the next keystroke (Esc keeps the typed text).
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reasoningHint, setReasoningHint] = useState<string | null>(null);
  // Tail of the reasoning line that has not been committed yet.
  const [liveReasoning, setLiveReasoning] = useState<string | null>(null);

  const pushCommitted = (item: UiItem) => {
    setCommitted((previous) => [...previous, item]);
  };

  // A failed session write must never take down the conversation; tell the
  // user once and keep working.
  const warnSession = (error: Error | null) => {
    if (error === null || sessionFailureShown.current) return;
    sessionFailureShown.current = true;
    pushCommitted({
      id: nextId.current++,
      kind: "notice",
      tone: "error",
      text: `Session not saved: ${error.message}`,
    });
  };

  const switchMode = (next: ApprovalMode) => {
    if (busyRef.current) {
      pushCommitted({
        id: nextId.current++,
        kind: "notice",
        tone: "info",
        text: t(locale, "tui.busyModeSwitchNotice"),
      });
      return;
    }
    if (modeRef.current === next) {
      pushCommitted({
        id: nextId.current++,
        kind: "notice",
        tone: "info",
        text: t(locale, "tui.alreadyInMode", { mode: modeDescription(next, locale) }),
      });
      return;
    }

    modeRef.current = next;
    setModeState(next);
    setModeSourceState("command");
    const notice = permissionModeNotice(next);
    history.current.push(notice);
    warnSession(sessionWriter?.appendMessage(notice) ?? null);
    pushCommitted({
      id: nextId.current++,
      kind: "notice",
      tone: "info",
      text: t(locale, "tui.currentMode", { mode: modeDescription(next, locale) }),
    });
  };

  const notice = (text: string, tone: "info" | "error" = "info") => {
    pushCommitted({ id: nextId.current++, kind: "notice", tone, text });
  };


  const prepareConfig = (config: Config) => {
    const current = active.current;
    const provider = config.protocol === current.config.protocol &&
      config.baseURL === current.config.baseURL &&
      config.apiKey === current.config.apiKey &&
      config.model === current.config.model &&
      config.maxOutputTokens === current.config.maxOutputTokens &&
      config.modelSelection?.reasoningEffort === current.config.modelSelection?.reasoningEffort &&
      (config.modelSelection?.imageInput === true) === (current.config.modelSelection?.imageInput === true) &&
      config.context.maxOutputTokens === current.config.context.maxOutputTokens &&
      config.tierFallback === current.config.tierFallback &&
      config.modelTiers?.fallback.maxOutputTokens === current.config.modelTiers?.fallback.maxOutputTokens &&
      (config.protocol !== "openai-responses" ||
        (config.showReasoning === current.config.showReasoning &&
          config.sources.maxOutputTokens === current.config.sources.maxOutputTokens))
      ? current.provider
      : createProvider(config, { allowLegacyThinking: false });
    const commandTool = createRunCommandTool(config.shell);
    const tools = current.tools.map((tool) =>
      tool.name === commandTool.name ? commandTool : tool,
    );
    return { config, provider, tools: configureWebSearchTool(tools, config.webSearch) };
  };

  const reportConfig = (config: Config, actionKey: "config.reloaded" | "config.savedAndApplied") => {
    notice(t(locale, "config.summaryLine", {
      action: t(locale, actionKey),
      model: visiblePreviewText(describeModel(config)),
      protocol: config.protocol,
    }));
    for (const warning of config.settingsWarnings) notice(t(locale, "status.warningLine", { warning }));
  };

  const activateConfig = (next: ReturnType<typeof prepareConfig>) => {
    const previous = active.current.config.shell;
    const shell = next.config.shell;
    const executableKey = (file: string) => {
      const normalized = path.normalize(file);
      return process.platform === "win32" ? normalized.toLowerCase() : normalized;
    };
    if (previous.kind !== shell.kind || executableKey(previous.executable) !== executableKey(shell.executable)) {
    }
    active.current = next;
    setLanguageState(next.config.language);
  };

  const prepareModelHistory = async (
    next: ReturnType<typeof prepareConfig>,
    messages: Message[],
    check: boolean,
  ): Promise<Message[] | null> => {
    if (!check) return messages;
    const budget = modelBudget(next.config, messages, next.tools, next.provider);
    if (budget.estimated <= budget.limit) return messages;
    const text = transitionMessage(next.config, budget, localeRef.current);
    if (!budget.context.enabled) throw new Error(`${text} ${t(locale, "tier.compactionDisabledSuffix")}`);
    busyRef.current = true;
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const confirmed = await new Promise<boolean>((resolve) => {
        const confirmation = {
          text,
          resolve: (value: boolean) => {
            modelConfirmationRef.current = null;
            setModelConfirmation(null);
            resolve(value);
          },
        };
        modelConfirmationRef.current = confirmation;
        setModelConfirmation(confirmation);
      });
      if (!confirmed) return null;
      return await compactForModel(next.config, next.provider, messages, budget, controller.signal,
        resolveSummaryTarget(next.config, { model: next.config.model, contextWindow: next.config.context.window, provider: next.provider }));
    } finally {
      abortRef.current = null;
      busyRef.current = false;
      setBusy(false);
    }
  };

  const saveModelSelection = (
    writer: SessionWriter | null,
    config: Config,
    original: Message[],
    effective: Message[],
  ) => {
    const selection = config.modelSelection;
    if (!writer || !selection) return;
    const error = original === effective
      ? writer.appendModelSelection(selection)
      : writer.appendCheckpoint("model-switch", effective, undefined, selection);
    if (error) throw new Error(t(locale, "model.saveSelectionFailed", { error: error.message }));
  };

  const applyModelConfig = async (
    next: ReturnType<typeof prepareConfig>,
    beforeApply?: () => void,
    candidateRules?: readonly Rule[],
  ) => {
    const current = active.current.config;
    const original = history.current;
    const changed = modelSelectionChanged(current.modelSelection, next.config);
    const check = Boolean(current.modelSelection?.tier || next.config.modelSelection?.tier) &&
      (changed || current.modelSelection?.tier !== next.config.modelSelection?.tier ||
        current.protocol !== next.config.protocol || current.baseURL !== next.config.baseURL);
    const effective = await prepareModelHistory(next, original, check);
    if (effective === null) return false;
    beforeApply?.();
    if (changed || current.modelSelection?.tier !== next.config.modelSelection?.tier || effective !== original) {
      try {
        saveModelSelection(sessionWriter, next.config, original, effective);
      } catch (error) {
        if (!beforeApply) throw error;
        setConfigEdit(null);
        notice(`Configuration saved. The running session kept its previous model and permission rules. ${error instanceof Error ? error.message : String(error)}`, "error");
        return false;
      }
    }
    history.current = effective;
    activateConfig(next);
    if (candidateRules !== undefined) permissionRules.current = candidateRules;
    if (check) preserveFittingHistory.current = true;
    if (effective !== original) notice(t(locale, "tier.contextCompacted"));
    return true;
  };

  const switchTier = async (tier: ModelTier) => {
    try {
      const next = prepareConfig(selectModelTier(active.current.config, tier));
      if (await applyModelConfig(next)) notice(`Model · ${visiblePreviewText(describeModel(next.config))}`);
    } catch (error) {
      notice(`${t(locale, "tier.switchFailed")} ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  /** Pure candidate load: never mutates permissionRules until activation commits. */
  const loadCandidateRules = async (config: Pick<Config, "settingsFile" | "permissions">) => {
    const loaded = await loadPermissionRules({
      workspace: root,
      user: { file: config.settingsFile ?? "config.json", value: config.permissions ?? [] },
    });
    return { rules: [...loaded.rules, ...(flagRules ?? [])] as readonly Rule[], warnings: loaded.warnings };
  };

  const reloadConfig = async () => {
    try {
      const config = selectModelTier(loadConfig({ showReasoning: showReasoningFlag }),
        active.current.config.modelSelection?.tier, active.current.config.modelSelection);
      const candidate = await loadCandidateRules(config);
      if (await applyModelConfig(prepareConfig(config), undefined, candidate.rules)) {
        reportConfig(config, "config.reloaded");
        for (const warning of candidate.warnings) notice(t(locale, "ui.permissionRuleLine", { warning }));
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      notice(t(locale, "config.reloadFailed", { detail }), "error");
    }
  };

  const openConfig = (name: string) => {
    const field = configFieldIndex(name);
    if (field < 0) {
      notice(t(locale, "config.unknownSetting"), "error");
      return;
    }
    try {
      setConfigEdit({ document: readSettingsDocument(), field });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      notice(t(locale, "config.openFailed", { detail }), "error");
    }
  };

  const saveConfig = async (values: Record<string, unknown>) => {
    if (configEdit === null) return;
    if (busyRef.current) return;
    const { document } = configEdit;
    const cleanedValues = { ...values };
    const removedAutoMode = cleanedValues.mode === "auto";
    if (removedAutoMode) delete cleanedValues.mode;
    try {
      const settings = parseSettings(cleanedValues, document.file);
      const config = selectModelTier(resolveConfig(settings, { showReasoning: showReasoningFlag }),
        active.current.config.modelSelection?.tier, active.current.config.modelSelection);
      const next = prepareConfig(config);
      const candidate = await loadCandidateRules(config);
      if (await applyModelConfig(next, () => {
        writeSettingsDocument(document, cleanedValues);
        if (removedAutoMode) notice(t(locale, "config.autoModeIgnored"));
      }, candidate.rules)) {
        setConfigEdit(null);
        reportConfig(config, "config.savedAndApplied");
        for (const warning of candidate.warnings) notice(t(locale, "ui.permissionRuleLine", { warning }));
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      notice(t(locale, "config.saveFailed", { detail }), "error");
    }
  };

  /**
   * /clear (aliases /new, /reset): a new conversation, not a truncated one.
   * The old session file is left intact for --sessions / --resume; only the
   * in-memory transcript and the terminal scrollback start over.
   */
  const clearConversation = () => {
    const next = prepareConfig(selectModelTier(active.current.config));
    let writer: SessionWriter | null = null;
    if (sessionsEnabled) {
      try {
        writer = SessionWriter.create({ cwd: root, model: next.config.model, version: 3 });
        saveModelSelection(writer, next.config, [], []);
      } catch (error) {
        notice(
          t(locale, "session.startFailed", { error: error instanceof Error ? error.message : String(error) }),
          "error",
        );
        return;
      }
      warnSession(writer.appendMessage(permissionModeNotice(modeState)));
    }
    // A fresh chat has its own startup model choice and no inherited grants.
    grants.current.clear();
    // Background jobs belong to the old conversation: stop them rather than
    // leaving processes the new conversation can neither see nor own.
    void jobsRef.current.shutdown(jobOwnerRef.current);
    jobOwnerRef.current = randomUUID();
    activateConfig(next);
    preserveFittingHistory.current = false;
    setSessionWriter(writer);

    history.current = [
      {
        role: "system",
        content: buildSystemPrompt({
          root,
          interactive: true,
          instructions: instructions.text,
          skills,
        }),
      },
      permissionModeNotice(modeState),
    ];

    // Ink cannot erase rows that already scrolled into history; wipe the
    // terminal ourselves and remount <Static> so the banner is the first row.
    if (process.stdout.isTTY) {
      process.stdout.write("\u001B[2J\u001B[H\u001B[3J");
    }
    sessionFailureShown.current = false;
    setCommitted([buildHeader(nextId.current++)]);
    setLive(null);
    setLiveReasoning(null);
    setReasoningHint(null);
    setStaticKey((key) => key + 1);
  };

  /**
   * /resume <id>: switch the conversation to a saved session (unique id
   * prefix accepted). Loads first so a bad id never disturbs the current
   * transcript; the old file stays as-is, and the process mode is kept
   * (option A) - only the write target changes.
   */
  const resumeConversation = async (idArg: string) => {
    if (!sessionsEnabled) {
      notice(t(locale, "session.resumeUnsupported"), "error");
      return;
    }
    const id = idArg.trim();
    if (id === "") {
      notice(t(locale, "session.resumeUsage"), "error");
      return;
    }

    let loaded: LoadedSession;
    try {
      loaded = resumeSession({ cwd: root, id });
    } catch (error) {
      notice(
        t(locale, "session.resumeFailed", { error: error instanceof Error ? error.message : String(error) }),
        "error",
      );
      return;
    }

    if (sessionWriter?.hasWriteAccess && sessionWriter.id === loaded.header.id) {
      notice(t(locale, "session.alreadyIn", { id: loaded.header.id }));
      return;
    }

    let writer: SessionWriter | undefined;
    let effective: Message[];
    let next: ReturnType<typeof prepareConfig>;
    let changed: boolean;
    let compacted: boolean;
    let repairNotice: string | undefined;
    const modeMessage = permissionModeNotice(modeState);
    try {
      if (isDurableSessionVersion(loaded.header.version)) {
        writer = SessionWriter.from(loaded, { writeV2: true });
        const prepared = prepareCliSession(writer);
        loaded = prepared.session;
        repairNotice = prepared.notice;
      } else {
        repairNotice = formatSessionRecoveryNotice(loaded);
      }
      next = prepareConfig(selectModelTier(active.current.config,
        loaded.modelSelection ? loaded.modelSelection.tier : undefined, loaded.modelSelection));
      changed = modelSelectionChanged(loaded.modelSelection, next.config);
      const original: Message[] = [history.current[0]!, ...loaded.messages, modeMessage];
      const result = await prepareModelHistory(next, original, needsResumeBudgetCheck(next.config, loaded.modelSelection));
      if (result === null) {
        writer?.close();
        return;
      }
      effective = result;
      compacted = effective !== original;
      writer ??= SessionWriter.from(loaded);
      saveModelSelection(writer, next.config, original, effective);
    } catch (error) {
      writer?.close();
      notice(
        t(locale, "session.openFailed", { error: error instanceof Error ? error.message : String(error) }),
        "error",
      );
      return;
    }
    // A resumed conversation never restores approvals from the old process.
    grants.current.clear();
    // Same for background jobs: the new conversation does not inherit them.
    void jobsRef.current.shutdown(jobOwnerRef.current);
    jobOwnerRef.current = randomUUID();
    activateConfig(next);
    preserveFittingHistory.current = needsResumeBudgetCheck(next.config, loaded.modelSelection);
    setSessionWriter(writer);
    // The process mode is kept; the session only stores the notice.
    history.current = effective;
    // A switch checkpoint already contains the current permission notice.
    if (!compacted) warnSession(writer.appendMessage(modeMessage));

    if (process.stdout.isTTY) {
      process.stdout.write("\u001B[2J\u001B[H\u001B[3J");
    }
    sessionFailureShown.current = false;

    const header = buildHeader(nextId.current++, loaded);
    const view = buildResumeView(compacted ? restoredView(loaded, effective) : loaded, nextId.current,
      { showReasoning: active.current.config.showReasoning });
    setCommitted([header, ...view.items]);
    nextId.current = view.nextId;
    setLive(null);
    setLiveReasoning(null);
    setReasoningHint(null);
    setStaticKey((key) => key + 1);
    if (changed) notice(`Saved model settings changed. Using ${visiblePreviewText(describeModel(next.config))}.`);
    if (compacted) notice(t(locale, "tier.contextCompacted"));
    if (repairNotice) notice(repairNotice);
  };

  const compactNow = async () => {
    const { config, provider, tools } = active.current;
    const contextConfig = resolveContextConfig(config.context);
    if (!contextConfig.enabled) {
      notice(t(locale, "tier.compactDisabledNotice"));
      return;
    }

    const specs = tools.map(toToolSpec);
    const estimate = modelBudget(config, history.current, tools, provider).estimated;
    const usable = contextInputBudget(contextConfig);
    const summarizeLimit = usable * contextConfig.summarizeAt;
    if (estimate <= summarizeLimit) {
      notice(t(locale, "compact.tooSmall", {
        estimate: formatTokens(estimate),
        threshold: formatTokens(summarizeLimit),
      }));
      return;
    }

    busyRef.current = true;
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const actions = await prepareContext({
        messages: history.current,
        tools: specs,
        provider,
        model: config.model,
        config: contextConfig,
        signal: controller.signal,
        force: true,
        useProviderEstimate: true,
        summarizer: resolveSummaryTarget(config, { model: config.model, contextWindow: config.context.window, provider }),
      });
      if (actions.length === 0) {
        notice(t(locale, "compact.noChanges"));
      } else {
        for (const action of actions) {
          notice(
            `⤓ ${t(locale, "tui.compactNotice", { before: formatTokens(action.before), after: formatTokens(action.after), action: action.action })}`,
          );
          warnSession(
            sessionWriter?.recordEvent(
              {
                type: "context-compacted",
                action: action.action,
                before: action.before,
                after: action.after,
              },
              history.current,
            ) ?? null,
          );
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        notice(
          t(locale, "compact.failed", { error: error instanceof Error ? error.message : String(error) }),
          "error",
        );
      }
    } finally {
      abortRef.current = null;
      busyRef.current = false;
      setBusy(false);
    }
  };

  const changeLanguage = (args: string) => {
    const currentLocale = localeRef.current;
    const value = args.trim().toLowerCase();
    if (!value) {
      notice([
        t(currentLocale, "language.current", {
          setting: languageSettingLabel(languageSetting, currentLocale),
          resolved: languageSettingLabel(locale, currentLocale),
        }),
        t(currentLocale, "language.usage"),
      ].join("\n"));
      return;
    }
    if (!isLanguageSetting(value)) {
      notice(t(currentLocale, "language.invalid", { value: args.trim() }), "error");
      return;
    }
    try {
      const document = readSettingsDocument();
      const values = { ...document.raw, language: value };
      writeSettingsDocument(document, values);
      const nextLocale = resolveLocale(value, systemLocale);
      setLanguageState(value);
      active.current = {
        ...active.current,
        config: {
          ...active.current.config,
          language: value,
          sources: { ...active.current.config.sources, language: "config" },
        },
      };
      notice(t(nextLocale, "language.changed", { name: languageSettingLabel(value, nextLocale) }));
    } catch (error) {
      notice(t(currentLocale, "language.saveFailed", {
        error: error instanceof Error ? error.message : String(error),
      }), "error");
    }
  };

  const scheduleAutoTitle = (writer: SessionWriter | null, config: Config): void => {
    if (!autoTitle || !writer || !sessionsEnabled || !fs.existsSync(writer.file)) return;
    const sessionId = writer.id;
    const sessionFile = writer.file;
    if (scheduledTitleIds.current.has(sessionId)) return;
    const existing = readSessionTitle(sessionFile);
    if (existing && (existing.source === "user" || existing.source === "model")) {
      scheduledTitleIds.current.add(sessionId);
      return;
    }
    let firstText: string | undefined;
    try {
      firstText = firstUserPromptForTitle(sessionFile);
    } catch {
      return;
    }
    if (!firstText) return;

    let target: ReturnType<typeof resolveAuxiliaryTarget> | undefined;
    try {
      target = resolveAuxiliaryTarget(config, "title", {
        model: config.model, contextWindow: config.context.window, provider: active.current.provider,
      });
    } catch {
      // Invalid slot config: keep preview and never retry on another model.
      return;
    }

    // Mark only once valid input and target exist (before async work): at most one
    // automatic model attempt per session in this process, without burning the
    // attempt on a transient local read/resolve failure.
    scheduledTitleIds.current.add(sessionId);
    const controller = new AbortController();
    titleControllers.current.set(sessionId, controller);
    void generateSessionTitle(target, sessionFile, firstText, { signal: controller.signal })
      .then((outcome) => {
        if (titleControllers.current.get(sessionId) === controller) {
          titleControllers.current.delete(sessionId);
        }
        if (outcome.status !== "written") return;
        if (sessionWriterRef.current?.id !== sessionId) return;
        pushCommitted({
          id: nextId.current++,
          kind: "notice",
          tone: "info",
          text: t(localeRef.current, "title.autoGenerated", { title: outcome.title }),
        });
      })
      .catch(() => {
        // Title is best-effort and never surfaces unhandled rejections.
      });
  };

  const renameCurrentSession = (args: string) => {
    const currentLocale = localeRef.current;
    const writer = sessionWriter;
    if (!sessionsEnabled || writer === null || !fs.existsSync(writer.file)) {
      notice(t(currentLocale, "title.noSession"), "error");
      return;
    }
    const clean = normalizeTitleLine(args);
    if (!clean) {
      notice(t(currentLocale, "title.usage"), "error");
      return;
    }
    try {
      writeSessionTitle(writer.file, { title: clean, source: "user" });
    } catch (error) {
      notice(t(currentLocale, "title.failed", {
        error: error instanceof Error ? error.message : String(error),
      }), "error");
      return;
    }
    scheduledTitleIds.current.add(writer.id);
    const inFlight = titleControllers.current.get(writer.id);
    if (inFlight) {
      inFlight.abort();
      titleControllers.current.delete(writer.id);
    }
    notice(t(currentLocale, "title.renamed", { title: clean }));
  };

  const handleCommand = async (command: ParsedCommand) => {
    if (command.kind === "unknown") {
      if (isLegacyModelTier(command.name)) {
        notice(t(locale, "tier.retiredCommand", { command: `/${command.name}` }), "error");
        return;
      }
      const shown = command.name.length > 0 ? `/${command.name}` : "/";
      notice(t(locale, "tui.unknownCommand", { command: shown }), "error");
      return;
    }
    if (command.kind !== "command") return;

    switch (command.name) {
      case "help":
        notice(commandHelp(modeState, locale));
        return;
      case "language":
        changeLanguage(command.args);
        return;
      case "rename":
        renameCurrentSession(command.args);
        return;
      case "clear":
        clearConversation();
        return;
      case "compact":
        await compactNow();
        return;
      case "resume":
        await resumeConversation(command.args);
        return;
      case "fast":
      case "pro":
        if (command.args.trim()) notice(`Usage: /${command.name}`, "error");
        else await switchTier(command.name);
        return;
      case "sessions": {
        try {
          notice(formatSessions(listSessions(sessionsDir(root)), locale));
        } catch (error) {
          notice(
            t(locale, "sessions.listFailed", { error: error instanceof Error ? error.message : String(error) }),
            "error",
          );
        }
        return;
      }
      case "mcp":
        notice(formatMcp(mcp, locale));
        return;
      case "tools":
        notice(formatTools(active.current.tools, locale));
        return;
      case "skills":
        notice(formatSkills(skills, locale));
        return;
      case "status": {
        const { config, tools, provider } = active.current;
        const sessionInfo = sessionWriter !== null
          ? t(locale, "status.sessionLine", { id: sessionWriter.id })
          : t(locale, "status.sessionNotSaved");
        const instructionSources = describeInstructions(instructions.sources, root);
        notice([
          t(locale, "status.workspaceLine", { root }),
          t(locale, "status.instructionsLine", {
            sources: instructionSources === "none" ? t(locale, "status.none") : instructionSources,
          }),
          sessionInfo,
          t(locale, "status.standingRulesLine", { count: permissionRules.current.length }),
          t(locale, "status.approverLine", { approver: describeApprover(modeState, locale) }),
          ...(grants.current.list().length === 0
            ? []
            : [t(locale, "status.sessionGrantsLine", { grants: grants.current.list().join(", ") })]),
          formatStatus({
            config,
            mode: modeState,
            modeSource: modeSourceState,
            contextTokens: modelBudget(config, history.current, tools, provider).estimated,
            locale,
          }),
        ].join("\n"));
        return;
      }
      case "metrics": {
        const inMemory = lastMetrics.current;
        if (inMemory !== null) {
          notice(formatRunMetrics(inMemory, locale));
          return;
        }
        // No run in this process yet: fall back to the session's on-disk
        // ledger so a resumed session can still show its last run.
        const ledgerFile =
          sessionWriter !== null && isDurableSessionVersion(sessionWriter.header.version)
            ? sessionMetricsFile(sessionWriter.file)
            : null;
        const fromDisk = ledgerFile !== null ? readLastRunSummary(ledgerFile) : null;
        notice(
          fromDisk !== null
            ? `${formatRunMetrics(fromDisk, locale)}\n${t(locale, "metrics.fromDisk")}`
            : formatRunMetrics(null, locale),
        );
        return;
      }
      case "reload":
        await reloadConfig();
        return;
      case "config":
        openConfig(command.args);
        return;
      case "exit":
        exit();
        return;
      default:
        if (isModeCommand(command.name)) {
          switchMode(modeForCommand(command.name));
        }
    }
  };

  // Record the mode that this process actually starts with. The notice is
  // appended after any resumed history; it never rewrites the system prompt.
  useEffect(() => {
    const start = async () => {
      const { config } = active.current;
      const original = history.current;
      try {
        const loadedRules = await loadCandidateRules(config);
        permissionRules.current = loadedRules.rules;
        for (const warning of loadedRules.warnings) notice(t(locale, "ui.permissionRuleLine", { warning }));
        const effective = resumed
          ? await prepareModelHistory(active.current, original, needsResumeBudgetCheck(config, resumed.modelSelection))
          : original;
        if (effective === null) {
          exit();
          return;
        }
        saveModelSelection(sessionWriter, config, original, effective);
        history.current = effective;
        if (resumed) preserveFittingHistory.current = needsResumeBudgetCheck(config, resumed.modelSelection);
        if (sessionWriter) {
          if (effective === original) warnSession(sessionWriter.appendMessage(permissionModeNotice(mode)));
        }
        if (resumed && effective !== original) {
          if (process.stdout.isTTY) process.stdout.write("\u001B[2J\u001B[H\u001B[3J");
          const header = buildHeader(nextId.current++, resumed);
          const view = buildResumeView(restoredView(resumed, effective), nextId.current,
            { showReasoning: active.current.config.showReasoning });
          setCommitted([header, ...view.items]);
          nextId.current = view.nextId;
          setStaticKey((key) => key + 1);
        }
        if (modelSelectionChanged(resumed?.modelSelection, config)) {
          notice(`Saved model settings changed. Using ${visiblePreviewText(describeModel(config))}.`);
        }
        if (effective !== original) notice(t(locale, "tier.contextCompacted"));
        if (resumeNotice) notice(resumeNotice);
      } catch (error) {
        exit(error instanceof Error ? error : new Error(String(error)));
      }
    };
    void start();
    // `mode` is the startup mode; runtime changes are recorded by switchMode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resolveApproval = (decision: ApprovalOutcome) => {
    const resolver = approvalResolver.current;
    approvalResolver.current = null;
    setPendingApproval(null);
    resolver?.(decision);
  };

  usePaste((pastedText) => {
    pasteTargetRef.current?.(pastedText);
  });

  useInput((inputChar, key) => {
    if (modelConfirmationRef.current || (configEdit !== null && !busyRef.current) ||
        pendingApproval !== null || approvalResolver.current !== null) return;

    // Slash-command popup: ink-text-input ignores up/down/tab, so these
    // never fight the text cursor. Escape dismisses the popup first and
    // only aborts a turn when the popup is already closed.
    if (suggestionsVisible) {
      if (key.upArrow) {
        setSuggestionIndex((index) => Math.max(0, index - 1));
        return;
      }
      if (key.downArrow) {
        setSuggestionIndex((index) =>
          Math.min(matches.length - 1, index + 1),
        );
        return;
      }
      if (key.tab) {
        const spec = matches[activeIndex];
        if (spec !== undefined) setInput(completeCommand(input, spec));
        return;
      }
      if (key.escape) {
        setSuggestionsDismissed(true);
        return;
      }
    }

    if (key.ctrl && inputChar === "c") {
      if (abortRef.current) {
        abortRef.current.abort();
      } else {
        exit();
      }
      return;
    }
    if (key.escape && abortRef.current) {
      abortRef.current.abort();
    }
  });

  const submit = async (value: string) => {
    if (configEdit !== null) return;
    const parsed = parseCommand(value);
    if (parsed.kind !== "prompt" && !(parsed.kind === "command" && parsed.name === "skill")) {
      setInput("");
      if (busyRef.current) {
        pushCommitted({
          id: nextId.current++,
          kind: "notice",
          tone: "info",
          text: t(localeRef.current, "tui.busyCommandNotice"),
        });
        return;
      }
      if (sessionWriter && !sessionWriter.hasWriteAccess && parsed.kind === "command" &&
          !["resume", "clear", "exit", "help", "status", "sessions", "tools", "mcp", "skills", "language", "rename"].includes(parsed.name)) {
        notice(t(locale, "session.notWritableNotice"), "info");
        return;
      }
      await handleCommand(parsed);
      return;
    }

    const text = value.trim();
    if (!text || busyRef.current) return;
    const durable = sessionWriter !== null && sessionWriter !== undefined &&
      isDurableSessionVersion(sessionWriter.header.version);
    let submitRepairNotice: string | undefined;
    if (durable) {
      try {
        if (!sessionWriter!.hasWriteAccess) {
          throw new Error(t(locale, "session.notWritableNotice"));
        }
        const prepared = prepareCliSession(sessionWriter!);
        submitRepairNotice = prepared.notice;
      } catch (error) {
        notice(visiblePreviewText(error instanceof Error ? error.message : String(error)), "error");
        return;
      }
    }
    const { config, provider, tools } = active.current;
    const { showReasoning } = config;

    // Guards against a second submit landing before React re-renders and
    // unmounts the input (e.g. Enter key repeat).
    busyRef.current = true;
    setInput("");

    let prompt: Awaited<ReturnType<typeof resolveSkillPrompt>>;
    try {
      prompt = await resolveSkillPrompt(text, skills);
    } catch (error) {
      notice(visiblePreviewText(error instanceof Error ? error.message : String(error)), "error");
      busyRef.current = false;
      return;
    }

    const push = pushCommitted;

    setBusy(true);
    if (!durable) push({ id: nextId.current++, kind: "user", text });
    if (prompt.activation) {
      history.current.push(prompt.activation);
      if (!durable) warnSession(sessionWriter?.appendMessage(prompt.activation) ?? null);
    }
    history.current.push(prompt.user);
    if (!durable) warnSession(sessionWriter?.appendMessage(prompt.user) ?? null);
    if (!durable) scheduleAutoTitle(sessionWriter, config);

    const controller = new AbortController();
    abortRef.current = controller;

    let lineBuffer = "";
    let lineStarted = false;
    let liveLineId: number | null = null;
    let sawText = false;
    let formatLine = createMarkdownFormatter();

    // Reasoning is display-only: it never enters the conversation history.
    let reasoningBuffer = "";
    let reasoningChars = 0;
    let lastHintAt = 0;

    const commitLine = (text: string) => {
      const line = formatLine(text);
      if (line === null) return;
      push({
        id: nextId.current++,
        kind: "assistant-line",
        line,
        first: !lineStarted,
      });
      lineStarted = true;
    };

    const showLiveLine = () => {
      if (lineBuffer.length === 0) {
        if (liveLineId !== null) {
          setLive(null);
          liveLineId = null;
        }
        return;
      }
      if (liveLineId === null) liveLineId = nextId.current++;
      // A single unterminated line can still be arbitrarily long; cap the
      // live preview so the dynamic frame never grows tall.
      const preview =
        lineBuffer.length > 240 ? `…${lineBuffer.slice(-240)}` : lineBuffer;
      setLive({
        id: liveLineId,
        kind: "assistant-line",
        line: { kind: "text", spans: [{ text: preview }] },
        first: !lineStarted,
      });
    };

    const appendText = (delta: string) => {
      sawText = true;
      const split = splitCompletedLines(lineBuffer, delta);
      lineBuffer = split.buffer;
      for (const line of split.lines) commitLine(line);
      showLiveLine();
    };

    const flushText = (content: string) => {
      if (lineBuffer.length > 0) {
        const remaining = lineBuffer;
        lineBuffer = "";
        commitLine(remaining);
      }

      // Some providers may deliver the final text only in the completion
      // (no text deltas). Fall back to the authoritative content.
      if (!sawText && content.trim().length > 0) {
        for (const line of splitContent(content)) commitLine(line);
      }

      setLive(null);
      liveLineId = null;
      lineStarted = false;
      sawText = false;
      formatLine = createMarkdownFormatter();
    };

    const showLiveReasoning = () => {
      if (!showReasoning || reasoningBuffer.length === 0) {
        setLiveReasoning(null);
        return;
      }
      // The live region stays one row; the full line is committed on flush.
      const preview =
        reasoningBuffer.length > 240
          ? `…${reasoningBuffer.slice(-240)}`
          : reasoningBuffer;
      setLiveReasoning(preview);
    };

    const flushReasoning = () => {
      if (!showReasoning) return;
      if (reasoningBuffer.length > 0) {
        push({
          id: nextId.current++,
          kind: "reasoning-line",
          text: reasoningBuffer,
        });
        reasoningBuffer = "";
      }
      setLiveReasoning(null);
    };

    const handleReasoning = (delta: string) => {
      reasoningChars += delta.length;

      if (showReasoning) {
        const split = splitCompletedLines(reasoningBuffer, delta);
        reasoningBuffer = split.buffer;
        for (const line of split.lines) {
          push({ id: nextId.current++, kind: "reasoning-line", text: line });
        }
        showLiveReasoning();
      }

      // Throttle: reasoning arrives in many small deltas.
      const now = Date.now();
      if (now - lastHintAt >= 120) {
        lastHintAt = now;
        setReasoningHint(t(localeRef.current, "tui.reasoningChars", { count: formatCount(reasoningChars) }));
      }
    };

    let run: CliSessionRun | undefined;
    const runId = randomUUID();
    const metrics = new RunMetricsCollector({
      runId,
      sessionId: sessionWriter?.id ?? null,
      model: config.model,
      protocol: config.protocol,
      mode: modeRef.current,
      workspace: root,
      contextWindow: config.context.window,
      resumed: resumed !== null && resumed !== undefined,
    });
    // Durable (v2) sessions keep an append-only run ledger beside the
    // session file. A broken default sink reports once, disables itself,
    // and never fails the run.
    const reportMetricsError = (error: unknown): void => {
      push({
        id: nextId.current++,
        kind: "notice",
        tone: "error",
        text: `session metrics not saved: ${error instanceof Error ? error.message : String(error)}`,
      });
    };
    let sessionLedger: MetricsLedger | null = null;
    const dropSessionLedger = (error: unknown): void => {
      if (sessionLedger === null) return;
      try { sessionLedger.close(); } catch { /* The ledger is already unusable. */ }
      sessionLedger = null;
      reportMetricsError(error);
    };
    if (durable && sessionWriter !== null) {
      try {
        sessionLedger = new MetricsLedger(sessionMetricsFile(sessionWriter.file), { append: true });
        sessionLedger.write(metrics.started);
      } catch (error) {
        if (sessionLedger !== null) dropSessionLedger(error);
        else reportMetricsError(error);
      }
    }
    let outcome: RunMetricsStatus = "completed";
    let outcomeReason: string | null = null;
    let exitCode = 0;
    let toolDenied = false;
    const onStop = () => warnSession(run?.requestStop() ?? null);
    try {
      if (submitRepairNotice) notice(submitRepairNotice);
      if (durable) {
        const runMessages = prompt.activation ? [prompt.activation, prompt.user] : [prompt.user];
        run = new CliSessionRun(sessionWriter!, runMessages, { runId });
        scheduleAutoTitle(sessionWriter, config);
        controller.signal.addEventListener("abort", onStop, { once: true });
        push({ id: nextId.current++, kind: "user", text });
      }
      const preserve = preserveFittingHistory.current;
      preserveFittingHistory.current = false;
      for await (const event of runAgent({
        provider,
        model: config.model,
        tools,
        messages: history.current,
        context: {
          root,
          jobs: jobScope(jobsRef.current, jobOwnerRef.current),
          imageInput: config.modelSelection?.imageInput === true,
        },
        mode: modeRef.current,
        rules: permissionRules.current,
        grants: grants.current,
        resolveAsk: modeRef.current === "auto"
          ? createAuxiliaryReviewer(config, {
            workspace: root,
            network: true,
            isolation: "none",
          }, { model: config.model, contextWindow: config.context.window, provider })
          : undefined,
        contextBudget: config.context,
        summarizer: resolveSummaryTarget(config, { model: config.model, contextWindow: config.context.window, provider }),
        useProviderEstimate: true,
        calibrationState: calibrationRef.current,
        preserveFittingInitialHistory: preserve,
        signal: controller.signal,
        beforeTool: run?.beforeTool,
        requireCompleteResponse: durable,
        approve: (request) =>
          new Promise<ApprovalOutcome>((resolve) => {
            run?.awaitingApproval();
            approvalResolver.current = (decision) => {
              run?.resumeTool();
              resolve(decision);
            };
            setPendingApproval({ id: nextId.current++, request });
          }),
      })) {
        const metric = metrics.record(event);
        if (metric !== null && sessionLedger !== null) {
          try {
            sessionLedger.write(metric);
          } catch (error) {
            dropSessionLedger(error);
          }
        }
        if (run) run.record(event, history.current);
        switch (event.type) {
          case "turn-start":
            break;

          case "model-attempt":
            if (event.attempt > 1) {
              reasoningBuffer = "";
              setLiveReasoning(null);
              setReasoningHint(null);
            }
            break;

          case "text-delta":
            // Any pending reasoning belongs before the answer, not after it.
            flushReasoning();
            appendText(event.delta);
            break;

          case "reasoning-delta":
            handleReasoning(event.delta);
            break;

          case "assistant-done": {
            flushReasoning();

            const reasoningTokens = event.usage?.reasoningTokens;
            if (
              !showReasoning &&
              reasoningTokens !== undefined &&
              reasoningTokens > 0
            ) {
              push({
                id: nextId.current++,
                kind: "reasoning-line",
                text: t(locale, "tui.reasonedTokens", { count: formatTokens(reasoningTokens) }),
              });
            }

            flushText(event.content);
            setReasoningHint(null);
            break;
          }

          case "tool-approval": {
            const denial = event.review?.decision === "deny" ? event.review.reason : undefined;
            const deniedLabel = t(locale, "approval.deniedLabel");
            const label = event.outcome === "deny"
              ? (denial ? `${deniedLabel} · ${denial}` : deniedLabel)
              : event.outcome === "allow-session" ? t(locale, "approval.allowedSessionLabel") : t(locale, "approval.allowedOnceLabel");
            const lines = event.summary.split(/\r?\n/);
            const action = event.call.name === runCommandTool.name ? lines[1] ?? lines[0] : lines[0];
            notice(`${label} · ${truncate(visiblePreviewText(action ?? event.call.name), 120)}`);
            break;
          }

          case "tool-start": {
            const toolItemId = nextId.current++;
            setLive({
              id: toolItemId,
              kind: "tool",
              name: event.call.name,
              summary: event.summary,
              status: "running",
            });
            break;
          }

          case "tool-end": {
            setLive(null);
            if (event.denied) toolDenied = true;
            if (event.approval === "user-denied") break;
            const status = event.denied
              ? "denied"
              : event.isError
                ? "error"
                : "ok";
            push({
              id: nextId.current++,
              kind: "tool",
              name: event.call.name,
              summary: event.summary,
              status,
              output: toolDisplayOutput(event.call.name, event.result.content, status),
              durationMs: event.durationMs,
              processGrant: event.approval === "process-grant",
            });
            break;
          }

          case "context-compacted":
            push({
              id: nextId.current++,
              kind: "notice",
              tone: "info",
              text: `⤓ ${t(locale, "tui.compactNotice", { before: formatTokens(event.before), after: formatTokens(event.after), action: event.action })}`,
            });
            break;

          case "max-turns":
            outcome = "limit-reached";
            outcomeReason = "limit-reached";
            exitCode = 1;
            push({
              id: nextId.current++,
              kind: "notice",
              tone: "error",
              text: t(locale, "tui.stoppedAfterTurns", { turns: event.turns }),
            });
            break;
        }

        // Persist completed messages (with displayReasoning) and compaction
        // snapshots; text and reasoning deltas are not recorded individually.
        if (!run && (
          event.type === "assistant-done" ||
          event.type === "tool-end" ||
          event.type === "context-compacted"
        )) {
          warnSession(
            sessionWriter?.recordEvent(event, history.current) ?? null,
          );
        }
      }
    } catch (error) {
      warnSession(run?.finish(true) ?? null);
      resolveApproval("deny");
      setLive(null);
      if (controller.signal.aborted) {
        outcome = "stopped";
        outcomeReason = "user-stop";
        exitCode = 130;
        if (lineBuffer.length > 0) {
          commitLine(lineBuffer);
        }
        push({
          id: nextId.current++,
          kind: "notice",
          tone: "info",
          text: t(locale, "tui.interrupted"),
        });
      } else {
        outcome = "failed";
        outcomeReason = run?.failureReason() ?? "provider-error";
        exitCode = 1;
        push({
          id: nextId.current++,
          kind: "notice",
          tone: "error",
          text: t(locale, "tui.errorPrefix", { detail: visiblePreviewText(modelRequestError(config, error)) }),
        });
      }
    } finally {
      if (outcome === "completed") exitCode = toolDenied ? 2 : 0;
      lastMetrics.current = metrics.finish(outcome, outcomeReason, exitCode);
      if (sessionLedger !== null) {
        try {
          sessionLedger.write(lastMetrics.current);
        } catch (error) {
          dropSessionLedger(error);
        }
        if (sessionLedger !== null) {
          try { sessionLedger.close(); } catch { /* Best effort after a failed write. */ }
          sessionLedger = null;
        }
      }
      controller.signal.removeEventListener("abort", onStop);
      if (durable) {
        try {
          const prepared = prepareCliSession(sessionWriter!);
          history.current = [history.current[0]!, ...prepared.session.messages];
        } catch {
          sessionWriter!.close();
        }
      }
      abortRef.current = null;
      busyRef.current = false;
      setBusy(false);
      setReasoningHint(null);
      setLiveReasoning(null);
    }
  };

  const matches = filterCommands(input);
  const activeIndex = Math.min(suggestionIndex, Math.max(0, matches.length - 1));
  const suggestionsVisible = !busy && !suggestionsDismissed && matches.length > 0;
  const usageWidth = Math.max(...matches.map((spec) => spec.usage.length), 1);
  const promptPrefix = `${modeState} > `;
  const prefixWidth = promptPrefix.length;
  // Keep both widths integral so Yoga cannot round the input beyond the terminal edge.
  const inlinePrompt = columns - prefixWidth >= 2;
  const inputWidth = inlinePrompt ? columns - prefixWidth : columns;

  return (
    <Box flexDirection="column">
      <Static key={staticKey} items={committed} style={{ width: "100%" }}>
        {(item) => <ItemRow key={item.id} item={item} locale={locale} />}
      </Static>

      {liveReasoning !== null && !pendingApproval ? (
        <Box>
          <Text color="gray" dimColor wrap="truncate-end">
            {`· ${liveReasoning}`}
          </Text>
        </Box>
      ) : null}

      {live && !pendingApproval ? <ItemRow item={live} live locale={locale} /> : null}
      <Box marginTop={pendingApproval ? 0 : 1}>
        {pendingApproval ? (
          <ApprovalPanel
            key={pendingApproval.id}
            request={pendingApproval.request}
            locale={locale}
            onDecision={resolveApproval}
            onInterrupt={() => {
              abortRef.current?.abort();
              resolveApproval("deny");
            }}
          />
        ) : modelConfirmation ? (
          <ModelConfirmationPanel confirmation={modelConfirmation} locale={locale} />
        ) : configEdit !== null && !busy ? (
          <ConfigEditor
            initial={configEdit.document.raw}
            initialIndex={configEdit.field}
            onSave={saveConfig}
            onCancel={() => setConfigEdit(null)}
            pasteTargetRef={pasteTargetRef}
            locale={locale}
          />
        ) : busy ? (
          <Text>
            <Text color="yellow">
              <Spinner type="dots" />
            </Text>
            <Text dimColor>
              {`  ${reasoningHint ?? t(locale, "tui.working")} · ${modeState} · ${t(locale, "tui.escToInterrupt")}`}
            </Text>
          </Text>
        ) : (
          <Box flexDirection="column">
            {suggestionsVisible ? (
              <Box
                borderStyle="round"
                borderColor="cyan"
                paddingX={1}
                flexDirection="column"
              >
                {matches.map((spec, index) => (
                  <Text
                    key={spec.name}
                    inverse={index === activeIndex}
                    wrap="truncate-end"
                  >
                    {spec.usage.padEnd(usageWidth)}
                    {"  "}
                    {commandDescription(spec, translate)}
                  </Text>
                ))}
              </Box>
            ) : null}
            <Box flexDirection={inlinePrompt ? "row" : "column"}>
              <Box flexShrink={0} width={inlinePrompt ? prefixWidth : columns}>
                <Text color={modePromptColor(modeState)} wrap="truncate-end">{promptPrefix}</Text>
              </Box>
              <Box flexShrink={0} width={inputWidth}>
                <PromptInput
                  value={input}
                  onChange={(value) => {
                    setInput(value);
                    setSuggestionIndex(0);
                    setSuggestionsDismissed(false);
                  }}
                  onSubmit={(value) => {
                    // Enter runs the highlighted match when the popup is up, so
                    // `/re` + Enter behaves like `/resume` without typing it out.
                    if (suggestionsVisible) {
                      const spec = matches[activeIndex];
                      if (spec !== undefined) {
                        void submit(completeCommand(value, spec));
                        return;
                      }
                    }
                    void submit(value);
                  }}
                  placeholder={t(locale, "tui.placeholder")}
                  multiline
                  pasteTargetRef={pasteTargetRef}
                />
              </Box>
            </Box>
          </Box>
        )}
      </Box>
    </Box>
  );
}
