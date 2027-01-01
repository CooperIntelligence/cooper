import type { ApprovalOutcome } from "@cooper/core";
import { commandDescription, isSlashInput } from "@cooper/host/commands";
import { languageSettingLabel, resolveLocale, t, type I18nKey, type Language, type TranslateParams } from "@cooper/host/i18n";
import { approvalBadges } from "./approval-presentation.js";
import { bindCommandMenu } from "./command-menu.js";
import { Dropdown } from "./dropdown.js";
import { DESKTOP_COMMANDS } from "./commands.js";
import { formatErrorMessage } from "./errors.js";
import { formatDuration, formatProcessSummary, formatRelativeTime, groupSessionsByDate, presentToolRow, reasoningPreview, type ToolIconKind, type ToolRowModel } from "./tool-presentation.js";
import type { ActiveTool, ApprovalEvent, ChatMessage, DesktopApi, DesktopCommandResult, DesktopDraft, DesktopEvent, DesktopMode, DesktopState, RunDisplay, ToolDisplay } from "./ipc.js";
import { codeLanguageLabel, renderMarkdown } from "./markdown.js";
import { bindModelSetup } from "./model-setup.js";
import { UI_TEXT_BINDINGS } from "./ui-strings.js";

declare global {
  interface Window { cooper: DesktopApi }
}

function element<T extends HTMLElement>(id: string): T {
  const target = document.getElementById(id);
  if (!target) throw new Error(`Missing desktop element ${id}`);
  return target as T;
}

const api = window.cooper;
const openButton = element<HTMLButtonElement>("open-workspace");
const settingsButton = element<HTMLButtonElement>("model-settings");
const main = element("main");
const newWorkspace = element<HTMLButtonElement>("new-workspace");
const newWorkspaceLabel = element("new-workspace-label");
const titlebar = element("window-titlebar");
const sidebar = element("sidebar");
const toggleSidebar = element<HTMLButtonElement>("toggle-sidebar");
const toggleSidebarTop = element<HTMLButtonElement>("toggle-sidebar-top");
const grantsButton = element<HTMLButtonElement>("session-grants");
const clearGrantsButton = element<HTMLButtonElement>("clear-grants");
const refreshRunButton = element<HTMLButtonElement>("refresh-run");
const newButton = element<HTMLButtonElement>("new-chat");
const sendButton = element<HTMLButtonElement>("send");
const stopButton = element<HTMLButtonElement>("stop");
const approvalStopButton = element<HTMLButtonElement>("stop-approval");
const allowButton = element<HTMLButtonElement>("allow");
const allowSessionButton = element<HTMLButtonElement>("allow-session");
const denyButton = element<HTMLButtonElement>("deny");
const modeDropdown = new Dropdown(element<HTMLButtonElement>("mode"), element("mode-menu"), {
  options: [
    { value: "ask", label: "Ask" },
    { value: "plan", label: "Plan · Read only" },
    { value: "acceptEdits", label: "Accept edits" },
    { value: "auto", label: "Auto · Reviewed commands" },
  ],
  value: "ask",
  preferAbove: true,
});
const sendShortcutDropdown = new Dropdown(element<HTMLButtonElement>("send-shortcut"), element("send-shortcut-menu"), {
  options: [
    { value: "enter", label: "Enter" },
    { value: "mod-enter", label: "Ctrl/⌘+Enter" },
    { value: "shift-enter", label: "Shift+Enter" },
  ],
  value: "enter",
  preferAbove: true,
});
const languageDropdown = new Dropdown(element<HTMLButtonElement>("language-select"), element("language-menu"), {
  options: [
    { value: "auto", label: "Auto (system)" },
    { value: "zh", label: "中文" },
    { value: "en", label: "English" },
  ],
  value: "auto",
  preferAbove: true,
});
let currentLocale: Language = resolveLocale("auto", navigator.language);
function tr(key: I18nKey, params?: TranslateParams): string {
  return t(currentLocale, key, params);
}
const composer = element<HTMLFormElement>("composer");
const sendOptions = element("send-options");
const model = element("model");
const prompt = element<HTMLTextAreaElement>("prompt");
const pendingDraft = element("pending-draft");
const keepEditingButton = element<HTMLButtonElement>("keep-editing");
const sessions = element("sessions");
const sessionsEmpty = element("sessions-empty");
const starterChips = element("starter-chips");
const messages = element("messages");
const conversation = element("conversation");
const approval = element("approval");
const activity = element("activity");
const errorBox = element("error");
const warningsBox = element("warnings");
const configWarningsBox = element<HTMLDetailsElement>("config-warnings");
const configWarningsSummary = element("config-warnings-summary");
const configWarningsList = element("config-warnings-list");
const recoveryBanner = element("recovery-banner");
const approvalChanged = element("approval-changed");
const approvalActions = element("approval-actions");
const approvalBadgesBox = element("approval-badges");
const sessionConfirm = element("session-confirm");
const cancelSessionGrant = element<HTMLButtonElement>("cancel-session-grant");
const confirmSessionGrant = element<HTMLButtonElement>("confirm-session-grant");
const modelTierDropdown = new Dropdown(element<HTMLButtonElement>("model-tier"), element("model-tier-menu"), {
  placeholder: "Model tier",
  preferAbove: true,
});
const runStatus = element("run-status");
const runDetail = element("run-detail");
const continueButton = element<HTMLButtonElement>("continue-turn");
const commandOutput = element<HTMLDialogElement>("command-output");

const sendShortcutKey = "cooper.desktop.sendShortcut";
const savedShortcut = localStorage.getItem(sendShortcutKey);
if (savedShortcut && sendShortcutDropdown.hasOption(savedShortcut)) {
  sendShortcutDropdown.value = savedShortcut;
}
function displaySendShortcut(): void {
  sendButton.title = tr("ui.sendWithShortcut", { shortcut: sendShortcutDropdown.selectedLabel });
  const sendKey = sendShortcutDropdown.value === "mod-enter" ? "Ctrl/⌘+Enter" : sendShortcutDropdown.value === "shift-enter" ? "Shift+Enter" : "Enter";
  element("empty-hint").textContent = tr("ui.sendHint", { shortcut: sendKey });
}

sendShortcutDropdown.trigger.addEventListener("change", () => {
  localStorage.setItem(sendShortcutKey, sendShortcutDropdown.value);
  displaySendShortcut();
});
displaySendShortcut();

let state: DesktopState | null = null;
let liveAnswer: { row: HTMLElement; text: string; timer?: ReturnType<typeof setTimeout> } | undefined;
let liveReasoning: Text | undefined;
let liveReasoningPreview: HTMLSpanElement | undefined;
type TraceGroupView = {
  root: HTMLDetailsElement;
  title: HTMLSpanElement;
  meta: HTMLSpanElement;
  body: HTMLElement;
  startedAt: number;
};
let traceGroup: TraceGroupView | undefined;
const activeTools = new Map<string, ActiveTool & { card: ToolCard; timer: ReturnType<typeof setInterval> }>();
let pendingApproval: string | undefined;
let preparingTool = false;
let working = false;
let connectionReady = false;
let reattached = false;
let running = false;
let displayedRun: RunDisplay | undefined;
let retryStatus: { attempt: number; maxAttempts: number } | undefined;
let currentApproval: ApprovalEvent | undefined;
let confirmingSessionGrant = false;
let permissionWarnings: string[] = [];
let sessionGrants: string[] = [];
let grantsDialogOpen = false;
let promptEditSerial = 0;
let submitPromptSerial: number | undefined;
let tierOptionsKey = "";

const commandMenu = bindCommandMenu(prompt, element("command-menu-list"), availableCommands, saveCurrentDraft);

function availableCommands() {
  return DESKTOP_COMMANDS.map((spec) => ({ ...spec, description: commandDescription(spec, tr) }));
}

function applyLocaleLabels(): void {
  document.documentElement.lang = currentLocale === "zh" ? "zh-CN" : "en";
  for (const binding of UI_TEXT_BINDINGS) {
    const target = document.getElementById(binding.id);
    if (!target) continue;
    const value = tr(binding.key);
    switch (binding.prop) {
      case "aria-label":
        target.setAttribute("aria-label", value);
        break;
      case "title":
        (target as HTMLElement).title = value;
        break;
      case "placeholder":
        (target as HTMLTextAreaElement).placeholder = value;
        break;
      default:
        target.textContent = value;
        break;
    }
  }
  modeDropdown.setOptions([
    { value: "ask", label: tr("modeOption.ask") },
    { value: "plan", label: tr("modeOption.plan") },
    { value: "acceptEdits", label: tr("modeOption.acceptEdits") },
    { value: "auto", label: tr("modeOption.auto") },
  ]);
  modelTierDropdown.placeholder = tr("ui.modelTier");
  languageDropdown.setOptions([
    { value: "auto", label: tr("language.autoLabel") },
    { value: "zh", label: languageSettingLabel("zh", currentLocale) },
    { value: "en", label: languageSettingLabel("en", currentLocale) },
  ]);
  for (const button of messages.querySelectorAll<HTMLButtonElement>("button.code-copy:not(.copied)")) {
    button.textContent = tr("trace.copy");
  }
  displaySendShortcut();
  setup.refreshLocale();
  if (state) displayConfigWarnings(state.settingsWarnings, state.mcpWarnings, state.skillWarnings);
  if (currentApproval) {
    renderApprovalChrome(currentApproval);
    renderApprovalPreview(currentApproval);
  }
}

function scrollToEnd(): void {
  conversation.scrollTop = conversation.scrollHeight;
}

function isFollowing(): boolean {
  return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight <= 24;
}

function showError(error: unknown): void {
  errorBox.textContent = formatErrorMessage(error);
  errorBox.hidden = false;
}

function isReadOnly(): boolean {
  return displayedRun?.status === "in-use" || displayedRun?.status === "read-only";
}

function updateSendButton(): void {
  sendButton.disabled = working || !state || prompt.readOnly || !prompt.value.trim();
}

function updateControls(): void {
  openButton.disabled = working || !connectionReady;
  newWorkspace.disabled = working || !connectionReady;
  settingsButton.disabled = working;
  newButton.disabled = working || state === null;
  for (const button of sessions.querySelectorAll("button")) button.disabled = working;
  modeDropdown.disabled = working || isReadOnly() || state === null;
  languageDropdown.disabled = working;
  modelTierDropdown.disabled = working || state === null || modelTierDropdown.optionCount === 0;
  prompt.disabled = state === null;
  prompt.readOnly = state?.draft.pending ?? false;
  prompt.placeholder = tr("ui.promptPlaceholder");
  updateSendButton();
  pendingDraft.hidden = !prompt.readOnly;
  keepEditingButton.disabled = working;
  stopButton.hidden = !running;
  sendButton.hidden = running;
  composer.hidden = state === null || pendingApproval !== undefined || isReadOnly();
  starterChips.hidden = composer.hidden || main.dataset.view !== "new";
  if (composer.hidden) {
    if (sendOptions.matches(":popover-open")) sendOptions.hidePopover();
    modeDropdown.close();
    modelTierDropdown.close();
    languageDropdown.close();
  }
  commandMenu.refresh();
  const stopping = displayedRun?.status === "stopping";
  stopButton.disabled = stopping;
  approvalStopButton.disabled = stopping;
  const activityText = pendingApproval ? tr("ui.activityApproval") :
    stopping ? tr("ui.activityStopping") :
    activeTools.size > 0 ? tr("ui.activityRunningTool") :
    preparingTool ? tr("ui.activityChecking") :
    (retryStatus ? tr("ui.retrying", retryStatus) : "") || (running ? tr("ui.activityWorking") : "");
  activity.textContent = activityText;
  activity.hidden = !activityText;

  const recoverable = displayedRun?.continuable;
  continueButton.hidden = !recoverable;
  continueButton.disabled = working;
  refreshRunButton.hidden = displayedRun?.status !== "in-use" && displayedRun?.status !== "read-only";
  refreshRunButton.disabled = working;
  let detailText = "";
  if (displayedRun) {
    const { status, reason, error, stopRequested } = displayedRun;
    detailText = status === "interrupted" && stopRequested ?
        (stopRequested === "user-stop" ? tr("runDetail.userStopUnrecorded") : tr("runDetail.shutdownUnrecorded")) :
      status === "interrupted" ? tr("runDetail.interruptedUnknown") :
      status === "in-use" ? tr("runDetail.lockInUse") :
      status === "read-only" ? tr("runDetail.lockUnavailable") :
      status === "stopped" ? (reason === "host-shutdown" ? tr("runDetail.stoppedShutdown") : tr("runDetail.stoppedByUser")) :
      status === "pending" ? tr("runDetail.messageSaved") :
      status === "limit-reached" ? tr("runDetail.turnLimit") :
      status === "failed" ? (error ? tr("runDetail.failedWithError", { error }) : reason ? tr("runDetail.failedWithReason", { reason }) : tr("runDetail.failed")) : stopping ? tr("ui.activityStopping") : "";
    runStatus.dataset.tone = status === "failed" || status === "interrupted" ? "error" :
      status === "in-use" || status === "read-only" || status === "limit-reached" ? "warning" : "neutral";
  }
  runDetail.textContent = detailText;
  runStatus.hidden = !displayedRun || displayedRun.status === "running" || (!detailText && !recoverable);
}

function displayDraft(draft: DesktopDraft): void {
  prompt.value = draft.text;
  if (draft.warning) showError(draft.warning);
}

function saveCurrentDraft(): void {
  updateSendButton();
  const draft = state?.draft;
  if (draft && !draft.pending) void api.saveDraft(draft.key, prompt.value).catch(showError);
}

const ICON_PATHS: Record<ToolIconKind | "chevron", string> = {
  terminal: '<polyline points="3.5 4.5 7.5 8 3.5 11.5"/><line x1="9" y1="11.5" x2="13" y2="11.5"/>',
  read: '<path d="M3.5 2.5h6l3 3v8h-9z"/><path d="M9.5 2.5v3h3M5.5 8.5h5M5.5 11h3.5"/>',
  write: '<path d="M3 12.5V14h1.5L13 5.5 11 3.5z"/><path d="M9.5 5l1.5 1.5"/>',
  edit: '<path d="M3 13.5h10"/><path d="M4 10.5L10.5 4l1.8 1.8L5.8 12.3H4z"/>',
  search: '<circle cx="7" cy="7" r="4.2"/><path d="M10 10l3.5 3.5"/>',
  list: '<path d="M5.5 4.5H13M5.5 8H13M5.5 11.5H13M2.5 4.5h.5M2.5 8h.5M2.5 11.5h.5"/>',
  globe: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.5 1.6 2.2 3.4 2.2 5.5S9.5 12 8 13.5C6.5 12 5.8 10.1 5.8 8S6.5 4 8 2.5z"/>',
  image: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><circle cx="5.8" cy="6.3" r=".9"/><path d="M3 12l3.4-3.4 2.4 2.4 1.8-1.8 2.4 2.8"/>',
  job: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/>',
  skill: '<path d="M8 2l1.7 4.3L14 8l-4.3 1.7L8 14l-1.7-4.3L2 8l4.3-1.7z"/>',
  git: '<circle cx="4.5" cy="4" r="1.5"/><circle cx="11.5" cy="5" r="1.5"/><circle cx="4.5" cy="12" r="1.5"/><path d="M4.5 5.5v5M6 4.3c3.5.2 5.5 1.5 5.5 4"/>',
  tool: '<path d="M10.3 2.5a2.8 2.8 0 0 0-3.5 3.5L3 9.8 6.2 13l3.8-3.8a2.8 2.8 0 0 0 3.5-3.5l-1.8 1.8-1.7-1.7z"/>',
  reasoning: '<path d="M8 2.3a3.8 3.8 0 0 0-2.2 6.9V10.5h4.4V9.2A3.8 3.8 0 0 0 8 2.3z"/><path d="M6.5 12.5h3M7 14h2"/>',
  chevron: '<polyline points="6 4.5 9.5 8 6 11.5"/>',
};

function iconSpan(kind: ToolIconKind | "chevron", className: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = className;
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[kind]}</svg>`;
  return span;
}

function groupCounts(body: HTMLElement): { tools: number; failed: number } {
  const rows = Array.from(body.children).filter((el) => el.classList.contains("tool"));
  const failed = rows.filter((el) => {
    const tone = (el as HTMLElement).dataset.tone;
    return tone === "error" || tone === "denied";
  }).length;
  return { tools: rows.length, failed };
}

function updateTraceGroupMeta(): void {
  if (!traceGroup) return;
  const { tools, failed } = groupCounts(traceGroup.body);
  traceGroup.meta.textContent = formatProcessSummary(tools, failed, undefined, currentLocale);
  traceGroup.meta.classList.toggle("has-failure", failed > 0);
}

function ensureTraceGroup(): TraceGroupView {
  if (traceGroup) return traceGroup;
  const follow = isFollowing();
  const root = document.createElement("details");
  root.className = "trace-group";
  root.open = true;
  const summary = document.createElement("summary");
  summary.className = "trace-group-summary";
  const title = document.createElement("span");
  title.className = "trace-group-title";
  title.textContent = running ? tr("ui.activityWorking") : tr("trace.process");
  const meta = document.createElement("span");
  meta.className = "trace-group-meta";
  summary.append(iconSpan("chevron", "trace-chevron"), title, meta);
  const body = document.createElement("div");
  body.className = "trace-group-body";
  root.append(summary, body);
  messages.append(root);
  element("empty").hidden = true;
  traceGroup = { root, title, meta, body, startedAt: Date.now() };
  updateTraceGroupMeta();
  if (follow) scrollToEnd();
  return traceGroup;
}

function finishTraceGroup(options: { forceCollapse?: boolean } = {}): void {
  const group = traceGroup;
  if (!group) return;
  traceGroup = undefined;
  if (group.body.children.length === 0) {
    group.root.remove();
    return;
  }
  const { tools, failed } = groupCounts(group.body);
  group.title.textContent = tools === 0 ? tr("trace.reasoning") : tr("trace.process");
  group.meta.textContent = formatProcessSummary(tools, failed, Date.now() - group.startedAt, currentLocale);
  group.meta.classList.toggle("has-failure", failed > 0);
  group.root.open = !options.forceCollapse && failed > 0;
}

function renderAssistantMarkdown(row: HTMLElement, text: string): void {
  row.innerHTML = renderMarkdown(text);
  for (const pre of Array.from(row.querySelectorAll("pre"))) {
    if (pre.parentElement?.classList.contains("code-block")) continue;
    const codeEl = pre.querySelector("code");
    const block = document.createElement("div");
    block.className = "code-block";
    pre.parentNode?.insertBefore(block, pre);
    const header = document.createElement("div");
    header.className = "code-header";
    const lang = document.createElement("span");
    lang.className = "code-lang";
    lang.textContent = codeLanguageLabel(codeEl?.className ?? "");
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "code-copy";
    copy.textContent = tr("trace.copy");
    header.append(lang, copy);
    block.append(header, pre);
  }
}

function addMessage({ role, text }: ChatMessage, scroll = true): HTMLElement {
  finishTraceGroup();
  const row = document.createElement("div");
  row.className = "message " + role;
  if (role === "assistant") renderAssistantMarkdown(row, text);
  else row.textContent = text;
  messages.append(row);
  element("empty").hidden = true;
  if (scroll) scrollToEnd();
  return row;
}

function appendAnswer(delta: string): void {
  if (!delta) return;
  const follow = isFollowing();
  const answer = liveAnswer ??= { row: addMessage({ role: "assistant", text: "" }, follow), text: "" };
  answer.text += delta;
  answer.timer ??= setTimeout(() => {
    answer.timer = undefined;
    const follow = isFollowing();
    renderAssistantMarkdown(answer.row, answer.text);
    if (follow) scrollToEnd();
  }, 80);
}

function finishAnswer(text?: string): void {
  const answer = liveAnswer;
  liveAnswer = undefined;
  if (!answer) {
    if (text) addMessage({ role: "assistant", text }, isFollowing());
    return;
  }
  clearTimeout(answer.timer);
  const follow = isFollowing();
  const content = text ?? answer.text;
  if (content) renderAssistantMarkdown(answer.row, content);
  else answer.row.remove();
  if (follow) scrollToEnd();
}

function discardLiveStream(): void {
  if (liveAnswer) {
    clearTimeout(liveAnswer.timer);
    liveAnswer.row.remove();
    liveAnswer = undefined;
  }
  liveReasoning?.parentElement?.closest("details")?.remove();
  liveReasoning = undefined;
  liveReasoningPreview = undefined;
  if (traceGroup && traceGroup.body.children.length === 0) {
    traceGroup.root.remove();
    traceGroup = undefined;
  } else {
    updateTraceGroupMeta();
  }
}

function traceRowSummary(icon: ToolIconKind, labelText: string): { summary: HTMLElement; label: HTMLSpanElement; chevron: HTMLSpanElement } {
  const summary = document.createElement("summary");
  summary.className = "trace-summary";
  const label = document.createElement("span");
  label.className = "trace-label";
  label.textContent = labelText;
  const chevron = iconSpan("chevron", "trace-chevron");
  summary.append(iconSpan(icon, "trace-icon"), label, chevron);
  return { summary, label, chevron };
}

function addContextNote(summaryText: string, text?: string, scroll = true): void {
  const follow = isFollowing();
  const details = document.createElement("details");
  details.className = "context-note trace-item";
  details.dataset.tone = "muted";
  const { summary, chevron } = traceRowSummary("list", summaryText);
  details.append(summary);
  if (text) {
    const body = document.createElement("pre");
    body.className = "trace-detail";
    body.textContent = text;
    details.append(body);
  } else {
    chevron.hidden = true;
  }
  ensureTraceGroup().body.append(details);
  if (scroll && follow) scrollToEnd();
}

type ToolCard = {
  details: HTMLDetailsElement;
  icon: HTMLSpanElement;
  label: HTMLSpanElement;
  status: HTMLSpanElement;
  duration: HTMLSpanElement;
  content: HTMLPreElement;
  chevron: HTMLSpanElement;
};

function addToolCard(): ToolCard {
  const details = document.createElement("details");
  details.className = "tool trace-item";
  const summary = document.createElement("summary");
  summary.className = "trace-summary";
  const icon = iconSpan("tool", "trace-icon");
  const label = document.createElement("span");
  label.className = "trace-label";
  const status = document.createElement("span");
  status.className = "trace-status";
  const duration = document.createElement("span");
  duration.className = "trace-duration";
  const chevron = iconSpan("chevron", "trace-chevron");
  summary.append(icon, label, status, duration, chevron);
  summary.addEventListener("click", (event) => {
    if (details.classList.contains("no-detail")) event.preventDefault();
  });
  const content = document.createElement("pre");
  content.className = "trace-detail";
  details.append(summary, content);
  ensureTraceGroup().body.append(details);
  return { details, icon, label, status, duration, content, chevron };
}

function applyToolModel(card: ToolCard, model: ToolRowModel, durationMs?: number): void {
  card.details.dataset.tone = model.tone;
  card.details.classList.toggle("executing", model.tone === "running");
  card.details.classList.toggle("failure", model.tone === "error" || model.tone === "denied");
  card.icon.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[model.icon]}</svg>`;
  card.label.textContent = model.label;
  card.label.title = model.label;
  card.status.textContent = model.statusText;
  card.status.hidden = !model.statusText;
  card.content.textContent = model.detail;
  card.content.hidden = !model.detail;
  card.chevron.hidden = !model.detail;
  card.details.classList.toggle("no-detail", !model.detail);
  if (model.tone === "error" && model.detail) card.details.open = true;
  if (durationMs !== undefined) {
    card.duration.textContent = durationMs < 1000 ? "" : formatDuration(durationMs);
  }
}

function addTool(result: ToolDisplay, card?: ToolCard, scroll = true): void {
  const follow = scroll && isFollowing();
  card ??= addToolCard();
  applyToolModel(card, presentToolRow({
    summary: result.summary, text: result.text, toolName: result.toolName,
    isError: result.isError, status: result.status, durationMs: result.durationMs,
  }, currentLocale), result.durationMs ?? 0);
  updateTraceGroupMeta();
  if (follow) scrollToEnd();
}

function clearActiveTool(callId: string): { card: ToolCard; summary: string; toolName?: string } | undefined {
  const entry = activeTools.get(callId);
  if (!entry) return undefined;
  clearInterval(entry.timer);
  activeTools.delete(callId);
  return entry;
}

function clearAllActiveTools(): void {
  for (const id of Array.from(activeTools.keys())) clearActiveTool(id);
}

function showActiveTool(tool: ActiveTool): void {
  if (activeTools.has(tool.callId)) return;
  if (liveAnswer) finishAnswer();
  const follow = isFollowing();
  const card = addToolCard();
  applyToolModel(card, presentToolRow({ summary: tool.summary, toolName: tool.toolName, running: true }, currentLocale), 0);
  const update = () => {
    const elapsed = Date.now() - tool.startedAt;
    card.duration.textContent = elapsed < 1000 ? "" : formatDuration(elapsed);
  };
  update();
  updateTraceGroupMeta();
  if (follow) scrollToEnd();
  activeTools.set(tool.callId, { ...tool, card, timer: setInterval(update, 1000) });
}

function showInterruptedTool(callId: string): void {
  const entry = clearActiveTool(callId);
  if (!entry) return;
  addTool({ role: "tool", toolName: entry.toolName, summary: entry.summary, text: tr("tool.interruptedDetail"),
    status: "interrupted", isError: true }, entry.card);
  updateTraceGroupMeta();
}

function createReasoningCard(): { details: HTMLDetailsElement; preview: HTMLSpanElement; content: HTMLPreElement } {
  const details = document.createElement("details");
  details.className = "reasoning trace-item";
  details.dataset.tone = "muted";
  details.open = state?.expandReasoning ?? false;
  const summary = document.createElement("summary");
  summary.className = "trace-summary";
  const kind = document.createElement("span");
  kind.className = "trace-kind";
  kind.textContent = tr("trace.think");
  const sep = document.createElement("span");
  sep.className = "trace-sep";
  sep.textContent = "·";
  const preview = document.createElement("span");
  preview.className = "trace-preview";
  const labelWrap = document.createElement("span");
  labelWrap.className = "trace-label reasoning-line";
  labelWrap.append(kind, sep, preview);
  summary.append(iconSpan("reasoning", "trace-icon"), labelWrap, iconSpan("chevron", "trace-chevron"));
  const content = document.createElement("pre");
  content.className = "trace-detail reasoning-detail";
  details.append(summary, content);
  ensureTraceGroup().body.append(details);
  return { details, preview, content };
}

function addPersistedReasoning(text: string, scroll = true): void {
  const follow = scroll && isFollowing();
  const { preview, content } = createReasoningCard();
  preview.textContent = reasoningPreview(text);
  content.textContent = text;
  updateTraceGroupMeta();
  if (follow) scrollToEnd();
}

function appendReasoning(delta: string): void {
  if (!delta) return;
  const follow = isFollowing();
  if (!liveReasoning) {
    const { preview, content } = createReasoningCard();
    content.setAttribute("aria-live", "off");
    liveReasoning = document.createTextNode("");
    liveReasoningPreview = preview;
    content.append(liveReasoning);
    updateTraceGroupMeta();
  }
  liveReasoning.appendData(delta);
  if (liveReasoningPreview) liveReasoningPreview.textContent = reasoningPreview(liveReasoning.data);
  if (follow) scrollToEnd();
}

function displayState(next: DesktopState, resetConversation: boolean): void {
  state = next;
  currentLocale = next.locale;
  applyLocaleLabels();
  displayedRun = next.run;
  main.dataset.view = next.sessionId === null ? "new" : "chat";
  const workspaceName = next.root.split(/[\\/]/).filter(Boolean).at(-1) ?? next.root;
  element("workspace-name").textContent = workspaceName;
  const workspacePath = element("workspace-path");
  workspacePath.title = next.root;
  workspacePath.textContent = next.root;
  openButton.title = tr("ui.openWorkspaceTitle");
  openButton.setAttribute("aria-label", tr("ui.openWorkspaceAria", { root: next.root }));
  newWorkspaceLabel.textContent = next.root;
  newWorkspace.title = tr("ui.openWorkspaceTitle");
  newWorkspace.setAttribute("aria-label", tr("ui.changeWorkspaceAria", { name: workspaceName }));
  model.textContent = next.model;
  model.title = next.model;
  model.hidden = next.modelTierOptions.length > 0;
  modeDropdown.value = next.mode;
  const nextTierOptionsKey = JSON.stringify(next.modelTierOptions);
  if (nextTierOptionsKey !== tierOptionsKey) {
    tierOptionsKey = nextTierOptionsKey;
    modelTierDropdown.setOptions(next.modelTierOptions);
  }
  modelTierDropdown.hidden = next.modelTierOptions.length === 0;
  modelTierDropdown.value = next.modelTier;
  languageDropdown.value = next.language;
  displaySessionGrants(next.sessionGrants);
  displayWarnings(next.permissionWarnings);
  displayConfigWarnings(next.settingsWarnings, next.mcpWarnings, next.skillWarnings);
  recoveryBanner.textContent = next.recoveryNotice ?? "";
  recoveryBanner.hidden = !next.recoveryNotice;
  const active = next.sessions.find(({ id }) => id === next.sessionId);
  const title = element("conversation-title");
  title.textContent = active?.title ?? tr("ui.newConversation");
  title.title = active?.title ?? "";
  sessions.replaceChildren(...groupSessionsByDate(next.sessions, Date.now(), currentLocale).flatMap(({ label, items }) => {
    const heading = document.createElement("div");
    heading.className = "session-group-label";
    heading.textContent = label;
    return [heading, ...items.map(({ id, title, updatedAt }) => {
      const button = document.createElement("button");
      button.type = "button";
      const labelSpan = document.createElement("span");
      labelSpan.className = "session-item-title";
      labelSpan.textContent = title;
      const time = document.createElement("span");
      time.className = "session-item-time";
      time.textContent = formatRelativeTime(updatedAt, Date.now(), currentLocale);
      button.append(labelSpan, time);
      button.title = `${title}\n${id}`;
      if (id === next.sessionId) button.setAttribute("aria-current", "true");
      button.dataset.sessionId = id;
      button.addEventListener("click", () => { void transition(() => api.restoreSession(id)); });
      return button;
    })];
  }));
  sessionsEmpty.hidden = next.sessions.length > 0;
  if (resetConversation) {
    displayDraft(next.draft);
    messages.replaceChildren();
    traceGroup = undefined;
    clearTimeout(liveAnswer?.timer);
    liveAnswer = undefined;
    liveReasoning = undefined;
    liveReasoningPreview = undefined;
    clearAllActiveTools();
    for (const message of next.messages) {
      if (message.role === "reasoning") addPersistedReasoning(message.text, false);
      else if (message.role === "context-note") addContextNote(message.summary, message.text, false);
      else if (message.role === "tool") addTool(message, undefined, false);
      else addMessage(message, false);
    }
    preparingTool = Boolean(next.preparingTool);
    let activeGroup: TraceGroupView | undefined;
    if (next.activeTool) {
      showActiveTool(next.activeTool);
      activeGroup = traceGroup;
    } else {
      finishTraceGroup({ forceCollapse: true });
    }
    for (const group of messages.querySelectorAll<HTMLDetailsElement>("details.trace-group")) {
      if (group !== activeGroup?.root) group.open = false;
    }
    const empty = element("empty");
    empty.hidden = next.messages.length > 0 || next.activeTool !== undefined;
    scrollToEnd();
  }
}

async function transition(operation: () => Promise<DesktopState | null>, resetConversation = true): Promise<void> {
  if (working) return;
  const focusPrompt = running;
  const serialAtStart = promptEditSerial;
  let failed = false;
  working = true;
  errorBox.hidden = true;
  updateControls();
  try {
    const next = await operation();
    if (next) {
      displayState(next, resetConversation);
      if (focusPrompt) {
        if (promptEditSerial === serialAtStart) displayDraft(next.draft);
        else saveCurrentDraft();
      }
    } else if (state) {
      modeDropdown.value = state.mode;
      modelTierDropdown.value = state.modelTier;
      languageDropdown.value = state.language;
    }
  } catch (error) {
    failed = true;
    showError(error);
    if (state) {
      modeDropdown.value = state.mode;
      modelTierDropdown.value = state.modelTier;
      languageDropdown.value = state.language;
    }
  } finally {
    working = false;
    running = false;
    retryStatus = undefined;
    preparingTool = false;
    if (failed) discardLiveStream();
    else finishAnswer();
    for (const callId of Array.from(activeTools.keys())) showInterruptedTool(callId);
    finishTraceGroup();
    liveReasoning = undefined;
    liveReasoningPreview = undefined;
    updateControls();
    if (focusPrompt && !prompt.disabled && !prompt.readOnly) prompt.focus();
  }
}

function receive(event: DesktopEvent): void {
  switch (event.type) {
    case "reconciled":
      displayState(event.state, true);
      break;
    case "run": {
      displayedRun = event.run;
      if (event.run.status !== "running") retryStatus = undefined;
      if (event.run.status === "completed" || event.run.status === "stopped" || event.run.status === "failed" ||
          event.run.status === "interrupted" || event.run.status === "limit-reached") {
        finishTraceGroup();
      }
      break;
    }
    case "run-settled":
      if (reattached) {
        reattached = false;
        working = false;
        running = false;
        void transition(() => api.getState());
      }
      break;
    case "retry":
      retryStatus = { attempt: event.attempt, maxAttempts: event.maxAttempts };
      break;
    case "accepted": {
      if (!state) break;
      const existing = state.sessions.find(({ id }) => id === event.sessionId);
      const active = existing ?? { id: event.sessionId, title: event.message.text.replace(/\s+/g, " ").slice(0, 72), updatedAt: new Date().toISOString() };
      const sessions = [active, ...state.sessions.filter(({ id }) => id !== active.id)];
      displayState({ ...state, sessionId: event.sessionId, sessions, draft: event.draft }, false);
      if (submitPromptSerial === undefined || promptEditSerial === submitPromptSerial) displayDraft(event.draft);
      else saveCurrentDraft();
      submitPromptSerial = undefined;
      addMessage(event.message);
      break;
    }
    case "draft-pending":
      if (state?.draft.key === event.key) state.draft.pending = true;
      break;
    case "draft-error":
      if (state?.draft.key === event.key) showError(event.message);
      break;
    case "text":
      retryStatus = undefined;
      appendAnswer(event.delta);
      break;
    case "reasoning":
      retryStatus = undefined;
      appendReasoning(event.delta);
      break;
    case "answer":
      retryStatus = undefined;
      finishAnswer(event.text);
      liveReasoning = undefined;
      liveReasoningPreview = undefined;
      break;
    case "context-compacted": {
      const label = event.action === "summarize" ? tr("context.summarized") :
        event.action === "truncate" ? tr("context.truncated") :
        event.action === "prune" ? tr("context.pruned") : tr("context.compactedGeneric");
      addContextNote(tr("context.summaryLine", { label, before: event.before, after: event.after }),
        tr("context.compactDetail"));
      break;
    }
    case "tool-start":
      preparingTool = false;
      showActiveTool(event);
      break;
    case "tool":
      preparingTool = false;
      addTool({ role: "tool", toolName: event.toolName, summary: event.summary, text: event.content, isError: event.isError,
        durationMs: event.durationMs, status: event.status }, clearActiveTool(event.callId)?.card);
      break;
    case "tool-interrupted":
      showInterruptedTool(event.callId);
      break;
    case "approval":
      preparingTool = false;
      currentApproval = event;
      confirmingSessionGrant = false;
      pendingApproval = event.id;
      renderApprovalChrome(event);
      renderApprovalPreview(event);
      approval.hidden = false;
      sessionConfirm.hidden = true;
      approvalActions.hidden = false;
      allowSessionButton.hidden = event.allowSessionGrant !== true;
      setApprovalButtonsDisabled(false);
      allowButton.focus({ preventScroll: true });
      break;
    case "approval-closed":
      if (pendingApproval === event.id) {
        pendingApproval = undefined;
        currentApproval = undefined;
        confirmingSessionGrant = false;
        approval.hidden = true;
        preparingTool = Boolean(event.preparing);
      }
      break;
    case "session-grants":
      displaySessionGrants(event.grants);
      break;
    case "permission-warnings":
      displayWarnings(event.warnings);
      break;
    case "session-title": {
      if (state) {
        state = {
          ...state,
          sessions: state.sessions.map((session) =>
            session.id === event.sessionId ? { ...session, title: event.title } : session),
        };
      }
      if (state?.sessionId === event.sessionId) {
        const titleEl = element("conversation-title");
        titleEl.textContent = event.title;
        titleEl.title = event.title;
      }
      for (const button of sessions.querySelectorAll<HTMLButtonElement>("button[data-session-id]")) {
        if (button.dataset.sessionId !== event.sessionId) continue;
        const label = button.querySelector(".session-item-title");
        if (label) label.textContent = event.title;
        button.title = `${event.title}\n${event.sessionId}`;
      }
      break;
    }
  }
  updateControls();
}

function renderApprovalChrome(event: ApprovalEvent): void {
  const title = event.previewKind === "command" || event.title === "Run command" ? tr("approval.runCommand")
    : event.title === "Approve tool" ? tr("approval.approveTool")
    : event.title === "Stop background job" ? tr("preview.stopJobTitle")
    : event.title === "Fetch public web page" ? tr("preview.webFetchTitle")
    : event.title === "Search the public web" ? tr("preview.webSearchTitle")
    : event.title;
  element("approval-title").textContent = title;
  approvalBadgesBox.replaceChildren(...approvalBadges(event, currentLocale).map((badge) => {
    const span = document.createElement("span");
    span.className = "approval-badge";
    span.dataset.tone = badge.tone;
    span.textContent = badge.text;
    return span;
  }));
  approvalChanged.hidden = !event.previewChanged;
  approvalChanged.textContent = event.previewChanged ? tr("approval.changedNotice") : "";
}

function renderApprovalPreview(event: ApprovalEvent): void {
  const container = element("approval-preview");
  const kind = event.previewKind ?? (event.diffLines?.length ? "diff" : "text");
  container.classList.toggle("is-diff", kind === "diff");
  container.classList.toggle("is-command", kind === "command");
  container.replaceChildren();

  if (kind === "diff" && event.diffLines && event.diffLines.length > 0) {
    const view = document.createElement("div");
    view.className = "diff-view";
    for (const line of event.diffLines) {
      const row = document.createElement("div");
      row.className = `diff-row diff-${line.kind}`;
      const code = document.createElement("span");
      code.className = "diff-code";
      if (line.kind === "hunk") {
        code.textContent = line.text;
        row.append(code);
      } else {
        const oldGutter = document.createElement("span");
        oldGutter.className = "diff-gutter";
        oldGutter.textContent = line.oldLine === undefined ? "" : String(line.oldLine);
        const newGutter = document.createElement("span");
        newGutter.className = "diff-gutter";
        newGutter.textContent = line.newLine === undefined ? "" : String(line.newLine);
        const sign = document.createElement("span");
        sign.className = "diff-sign";
        sign.textContent = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
        code.append(sign, document.createTextNode(line.text));
        row.append(oldGutter, newGutter, code);
      }
      view.append(row);
    }
    container.append(view);
    return;
  }

  if (kind === "command" && event.commandPreview) {
    const info = event.commandPreview;
    const box = document.createElement("div");
    box.className = "command-preview";
    const purpose = document.createElement("p");
    purpose.className = "command-purpose";
    purpose.textContent = info.purpose;
    box.append(purpose);
    if (info.note) {
      const note = document.createElement("p");
      note.className = "command-note";
      note.textContent = tr("approval.noteLine", { text: info.note });
      box.append(note);
    }
    if (info.review) {
      const review = document.createElement("p");
      review.className = "command-review";
      review.textContent = tr("approval.reviewNoteLine", { text: info.review });
      box.append(review);
    }
    const meta = document.createElement("div");
    meta.className = "command-meta";
    meta.textContent = `${info.shell} · ${info.cwd}`;
    const pre = document.createElement("pre");
    pre.className = "command-code";
    pre.textContent = info.command;
    box.append(meta, pre);
    container.append(box);
    return;
  }

  const pre = document.createElement("pre");
  pre.className = "approval-plain";
  pre.textContent = event.preview === "Create an empty file." ? tr("approval.emptyDiff")
    : event.preview === "No changes." ? tr("approval.noChanges")
    : event.preview;
  container.append(pre);
}

function setApprovalButtonsDisabled(disabled: boolean): void {
  allowButton.disabled = disabled;
  allowSessionButton.disabled = disabled;
  denyButton.disabled = disabled;
  confirmSessionGrant.disabled = disabled;
  cancelSessionGrant.disabled = disabled;
}

async function approve(outcome: ApprovalOutcome): Promise<void> {
  if (!pendingApproval) return;
  setApprovalButtonsDisabled(true);
  try {
    await api.approve(pendingApproval, outcome);
  } catch (error) {
    setApprovalButtonsDisabled(false);
    showError(error);
  }
}

messages.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const copyButton = event.target.closest("button.code-copy");
  if (copyButton instanceof HTMLButtonElement) {
    const code = copyButton.closest(".code-block")?.querySelector("pre code")?.textContent ?? "";
    void api.copyText(code).then(() => {
      copyButton.textContent = tr("trace.copied");
      copyButton.classList.add("copied");
      setTimeout(() => {
        copyButton.textContent = tr("trace.copy");
        copyButton.classList.remove("copied");
      }, 1500);
    }).catch(showError);
    return;
  }
  const target = event.target.closest("a[href]");
  if (!(target instanceof HTMLAnchorElement)) return;
  event.preventDefault();
  void api.openLink(target.href).catch(showError);
});

function focusNewPrompt(): void {
  if (state?.sessionId === null && !prompt.disabled && !prompt.readOnly) prompt.focus({ preventScroll: true });
}

function setSidebarHidden(hidden: boolean): void {
  sidebar.hidden = hidden;
  for (const button of [toggleSidebar, toggleSidebarTop]) {
    button.setAttribute("aria-expanded", String(!hidden));
  }
}

function renderCommandOutput(title: string, rows: readonly (readonly [string, string])[]): void {
  element("command-title").textContent = title;
  element("command-details").replaceChildren(...rows.flatMap(([label, value]) => {
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = value;
    return [term, description];
  }));
}

function showCommandOutput(title: string, rows: readonly (readonly [string, string])[]): void {
  grantsDialogOpen = false;
  clearGrantsButton.hidden = true;
  renderCommandOutput(title, rows);
  if (!commandOutput.open) commandOutput.showModal();
}

function renderGrantsRows(): void {
  const rows: [string, string][] = sessionGrants.length === 0 ? [[tr("ui.sessionGrants"), tr("ui.noneActive")]] :
    sessionGrants.map((key) => {
      const separator = key.indexOf(":");
      return separator < 0 ? [key, ""] : [key.slice(0, separator), key.slice(separator + 1)];
    });
  renderCommandOutput(tr("ui.sessionGrantsTitle"), rows);
  clearGrantsButton.hidden = sessionGrants.length === 0;
}

function presentGrantsDialog(): void {
  grantsDialogOpen = true;
  renderGrantsRows();
  if (!commandOutput.open) commandOutput.showModal();
}

function displaySessionGrants(grants: readonly string[]): void {
  sessionGrants = [...grants];
  grantsButton.hidden = sessionGrants.length === 0;
  grantsButton.textContent = tr("ui.grantsCount", { count: sessionGrants.length });
  grantsButton.title = sessionGrants.length ? tr("ui.grantsTitle", { list: sessionGrants.join("\n") }) : "";
  if (grantsDialogOpen) renderGrantsRows();
}

function displayWarnings(warnings: readonly string[]): void {
  permissionWarnings = [...warnings];
  warningsBox.replaceChildren(...permissionWarnings.map((warning) => {
    const row = document.createElement("p");
    row.textContent = tr("ui.permissionRuleLine", { warning });
    return row;
  }));
  warningsBox.hidden = permissionWarnings.length === 0;
}

function displayConfigWarnings(settings: readonly string[], mcp: readonly string[], skills: readonly string[]): void {
  const groups: { label: string; items: readonly string[] }[] = [
    { label: tr("setup.warningSourceConfig"), items: settings },
    { label: tr("setup.warningSourceMcp"), items: mcp },
    { label: tr("setup.warningSourceSkills"), items: skills },
  ];
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  configWarningsBox.hidden = total === 0;
  configWarningsSummary.textContent = tr("setup.warningsSummary", { count: total });
  const rows: HTMLElement[] = [];
  for (const group of groups) {
    for (const text of group.items) {
      const row = document.createElement("p");
      const tag = document.createElement("span");
      tag.className = "setup-warning-source";
      tag.textContent = group.label;
      row.append(tag, document.createTextNode(text));
      rows.push(row);
    }
  }
  configWarningsList.replaceChildren(...rows);
}

function presentCommand({ view, state }: DesktopCommandResult): void {
  switch (view) {
    case "help":
      showCommandOutput(tr("ui.commandsTitle"), availableCommands().map(({ usage, description }) => [usage, description]));
      break;
    case "status": {
      const modeLabels: Record<DesktopMode, I18nKey> = {
        ask: "modeOption.ask",
        plan: "modeOption.plan",
        acceptEdits: "modeOption.acceptEdits",
        auto: "modeOption.auto",
      };
      showCommandOutput(tr("ui.workspaceStatus"), [
        [tr("ui.workspace"), state.root],
        [tr("ui.conversationId"), state.sessionId ?? tr("ui.newConversation")],
        [tr("ui.model"), state.model],
        [tr("ui.modelTier"), state.modelTier === "base" ? tr("ui.baseModel") : state.modelTier],
        [tr("ui.approvalMode"), tr(modeLabels[state.mode])],
        [tr("ui.sessionGrants"), state.sessionGrants.length ? tr("ui.grantsActiveMemory", { count: state.sessionGrants.length }) : tr("ui.none")],
        ...(state.permissionWarnings.length > 0 ? [[tr("ui.permissionWarnings"), state.permissionWarnings.join("\n")] as [string, string]] : []),
      ]);
      break;
    }
    case "sessions":
      setSidebarHidden(false);
      (sessions.querySelector<HTMLButtonElement>('[aria-current="true"]') ??
        sessions.querySelector<HTMLButtonElement>("button") ?? newButton).focus();
      break;
    case "config":
      setup.open();
      break;
    case "language":
      showCommandOutput(tr("language.label"), [
        [tr("language.settingLabel"), languageSettingLabel(state.language, currentLocale)],
        [tr("language.resolvedLabel"), state.locale === "zh" ? "中文" : "English"],
        ["/language", "auto | zh | en"],
      ]);
      break;
  }
}

element("close-command-output").addEventListener("click", () => commandOutput.close());
commandOutput.addEventListener("close", () => {
  grantsDialogOpen = false;
  clearGrantsButton.hidden = true;
});
grantsButton.addEventListener("click", presentGrantsDialog);
clearGrantsButton.addEventListener("click", () => {
  void api.clearGrants().then((next) => {
    if (state) displayState(next, false);
    else displaySessionGrants(next.sessionGrants);
  }).catch(showError);
});
refreshRunButton.addEventListener("click", () => {
  const id = displayedRun?.sessionId;
  if (id) void transition(() => api.restoreSession(id), true);
});
for (const button of [openButton, newWorkspace]) {
  button.addEventListener("click", () => { void transition(() => api.openWorkspace()).then(focusNewPrompt); });
}
newButton.addEventListener("click", () => { void transition(() => api.newChat()).then(focusNewPrompt); });
starterChips.addEventListener("click", (event) => {
  const chip = event.target instanceof Element ? event.target.closest(".starter-chip") : null;
  if (!(chip instanceof HTMLButtonElement) || prompt.disabled || prompt.readOnly) return;
  prompt.value = chip.textContent ?? "";
  prompt.dispatchEvent(new Event("input", { bubbles: true }));
  prompt.focus();
});
modeDropdown.trigger.addEventListener("change", () => { void transition(() => api.setMode(modeDropdown.value as DesktopMode), false); });
modelTierDropdown.trigger.addEventListener("change", () => { void transition(() => api.setModelTier(modelTierDropdown.value), false); });
languageDropdown.trigger.addEventListener("change", () => { void transition(() => api.setLanguage(languageDropdown.value), false); });
allowButton.addEventListener("click", () => { void approve("allow"); });
allowSessionButton.addEventListener("click", () => {
  if (!pendingApproval || currentApproval?.allowSessionGrant !== true) return;
  confirmingSessionGrant = true;
  approvalActions.hidden = true;
  sessionConfirm.hidden = false;
  confirmSessionGrant.focus({ preventScroll: true });
});
function leaveSessionConfirm(): void {
  confirmingSessionGrant = false;
  sessionConfirm.hidden = true;
  approvalActions.hidden = false;
  allowButton.focus({ preventScroll: true });
}
cancelSessionGrant.addEventListener("click", () => {
  leaveSessionConfirm();
  allowSessionButton.focus({ preventScroll: true });
});
confirmSessionGrant.addEventListener("click", () => { void approve("allow-session"); });
denyButton.addEventListener("click", () => { void approve("deny"); });
function stopCurrentRun(): void {
  const runId = displayedRun?.status === "running" ? displayedRun.runId : undefined;
  void api.stop(runId).catch(showError);
}
for (const button of [stopButton, approvalStopButton]) {
  button.addEventListener("click", stopCurrentRun);
}
continueButton.addEventListener("click", () => {
  const run = displayedRun;
  if (!run?.continuable || working) return;
  running = true;
  void transition(() => api.continueTurn(run.turnId), false);
});
keepEditingButton.addEventListener("click", () => {
  const draft = state?.draft;
  if (!draft?.pending) return;
  void transition(() => api.keepEditingDraft(draft.key)).then(() => {
    if (!prompt.disabled && !prompt.readOnly) prompt.focus();
  });
});
prompt.addEventListener("input", () => {
  promptEditSerial += 1;
  saveCurrentDraft();
});
composer.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = prompt.value;
  const key = state?.draft.key;
  if (!key || sendButton.disabled) return;
  const slash = isSlashInput(text);
  submitPromptSerial = slash ? undefined : promptEditSerial;
  running = !slash;
  commandMenu.dismiss();
  let command: DesktopCommandResult | undefined;
  void transition(async () => {
    const result = await api.submit(key, text);
    if (result.kind === "message") return result.state;
    if (result.kind === "command-error") {
      showError(result.message);
      return null;
    }
    displayState(result.state, result.resetConversation);
    if (!result.resetConversation) displayDraft(result.state.draft);
    if (result.warning) showError(result.warning);
    command = result;
    return null;
  }, false).then(() => {
    submitPromptSerial = undefined;
    if (!slash) return;
    if (!prompt.disabled && !prompt.readOnly) prompt.focus({ preventScroll: true });
    if (command) presentCommand(command);
  }).catch((error) => {
    submitPromptSerial = undefined;
    showError(error);
  });
});
prompt.addEventListener("keydown", (event) => {
  // Some IMEs report 229 for the key that commits the candidate.
  if (event.isComposing || event.keyCode === 229) return;
  if (commandMenu.handleKey(event) || event.key !== "Enter" || event.altKey) return;

  const modified = event.ctrlKey || event.metaKey;
  if (modified && event.shiftKey) return;
  const pressed = modified ? "mod-enter" : event.shiftKey ? "shift-enter" : "enter";
  if (pressed === sendShortcutDropdown.value) {
    event.preventDefault();
    if (!event.repeat) composer.requestSubmit();
  } else if (modified) {
    event.preventDefault();
    if (!prompt.readOnly) {
      prompt.setRangeText("\n", prompt.selectionStart, prompt.selectionEnd, "end");
      saveCurrentDraft();
    }
  }
});

window.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing) return;
  if (pendingApproval && !confirmingSessionGrant && event.key === "Enter" && !event.altKey && !event.shiftKey) {
    const target = event.target instanceof HTMLElement ? event.target : null;
    const nativeButton = !event.ctrlKey && !event.metaKey && target?.closest("button") !== null && target?.closest("button") !== undefined;
    if (nativeButton) return;
    if (target?.closest("input, textarea, select")) return;
    event.preventDefault();
    if (!allowButton.disabled) void approve("allow");
    return;
  }
  if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
  if (pendingApproval) {
    event.preventDefault();
    if (confirmingSessionGrant) leaveSessionConfirm();
    else void approve("deny");
    return;
  }
  if (running && displayedRun?.status !== "stopping") {
    event.preventDefault();
    stopCurrentRun();
  }
});

const unsubscribe = api.subscribe(receive);
window.addEventListener("beforeunload", unsubscribe, { once: true });
for (const button of [toggleSidebar, toggleSidebarTop]) {
  button.addEventListener("click", () => setSidebarHidden(!sidebar.hidden));
}
if (!api.windowsTitlebar) toggleSidebarTop.hidden = false;
if (api.windowsTitlebar) {
  titlebar.hidden = false;
  for (const button of titlebar.querySelectorAll<HTMLButtonElement>("button[data-menu]")) {
    button.addEventListener("mousedown", (event) => {
      // Native Edit commands should still target the focused editor.
      if (event.button === 0) event.preventDefault();
    });
    button.addEventListener("click", () => {
      const { left, bottom } = button.getBoundingClientRect();
      void api.openMenu(button.dataset.menu!, left, bottom).catch(showError);
    });
  }
}
const setup = bindModelSetup(api, (next) => {
  connectionReady = true;
  if (next) displayState(next, false);
  updateControls();
  if (next === null && !state) newWorkspace.focus();
}, showError, () => currentLocale, () => state !== null);
settingsButton.addEventListener("click", setup.open);
applyLocaleLabels();
updateControls();
void setup.start();
void api.getState().then((current) => {
  if (!current || state) return;
  displayState(current, true);
  reattached = running = working = Boolean(current.running);
  if (current.approval) receive(current.approval);
  updateControls();
}).catch(showError);
