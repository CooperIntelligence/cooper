import type { ApprovalOutcome } from "@cooper/core";
import { isSlashInput } from "@cooper/host/commands";
import { bindCommandMenu } from "./command-menu.js";
import { DESKTOP_COMMANDS } from "./commands.js";
import { formatErrorMessage } from "./errors.js";
import type { ActiveTool, ApprovalEvent, ChatMessage, DesktopApi, DesktopCommandResult, DesktopDraft, DesktopEvent, DesktopMode, DesktopState, RunDisplay, ToolDisplay } from "./ipc.js";
import { renderMarkdown } from "./markdown.js";
import { bindModelSetup } from "./model-setup.js";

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
const mode = element<HTMLSelectElement>("mode");
const autoMode = element<HTMLOptionElement>("mode-auto");
const askMode = element<HTMLOptionElement>("mode-ask");
const sendShortcut = element<HTMLSelectElement>("send-shortcut");
const composer = element<HTMLFormElement>("composer");
const sendOptions = element("send-options");
const model = element("model");
const prompt = element<HTMLTextAreaElement>("prompt");
const pendingDraft = element("pending-draft");
const keepEditingButton = element<HTMLButtonElement>("keep-editing");
const sessions = element("sessions");
const messages = element("messages");
const conversation = element("conversation");
const approval = element("approval");
const activity = element("activity");
const errorBox = element("error");
const warningsBox = element("warnings");
const approvalChanged = element("approval-changed");
const approvalActions = element("approval-actions");
const allowSessionNote = element("session-grant-note");
const sessionConfirm = element("session-confirm");
const cancelSessionGrant = element<HTMLButtonElement>("cancel-session-grant");
const confirmSessionGrant = element<HTMLButtonElement>("confirm-session-grant");
const modelTier = element<HTMLSelectElement>("model-tier");
const runStatus = element("run-status");
const runDetail = element("run-detail");
const continueButton = element<HTMLButtonElement>("continue-turn");
const commandOutput = element<HTMLDialogElement>("command-output");

const sendShortcutKey = "cooper.desktop.sendShortcut";
const savedShortcut = localStorage.getItem(sendShortcutKey);
if (savedShortcut && Array.from(sendShortcut.options).some((option) => option.value === savedShortcut)) {
  sendShortcut.value = savedShortcut;
}
function displaySendShortcut(): void {
  sendButton.title = `Send (${sendShortcut.selectedOptions[0]?.textContent})`;
}

sendShortcut.addEventListener("change", () => {
  localStorage.setItem(sendShortcutKey, sendShortcut.value);
  displaySendShortcut();
});
displaySendShortcut();

let state: DesktopState | null = null;
let liveAnswer: { row: HTMLElement; text: string; timer?: ReturnType<typeof setTimeout> } | undefined;
let liveReasoning: Text | undefined;
let liveTool: (ActiveTool & { card: ToolCard; timer: ReturnType<typeof setInterval> }) | undefined;
let pendingApproval: string | undefined;
let preparingTool = false;
let working = false;
let connectionReady = false;
let reattached = false;
let running = false;
let displayedRun: RunDisplay | undefined;
let retryStatus = "";
let currentApproval: ApprovalEvent | undefined;
let confirmingSessionGrant = false;
let permissionWarnings: string[] = [];
let sessionGrants: string[] = [];
let grantsDialogOpen = false;
let promptEditSerial = 0;
let submitPromptSerial: number | undefined;
let tierOptionsKey = "";

const commandMenu = bindCommandMenu(prompt, element("command-menu"), availableCommands, saveCurrentDraft);

function availableCommands() {
  return DESKTOP_COMMANDS;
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
  const onlyCommands = isReadOnly() || displayedRun?.needsReview;
  sendButton.disabled = working || !state || prompt.readOnly || !prompt.value.trim() ||
    (Boolean(onlyCommands) && !isSlashInput(prompt.value));
}

function updateControls(): void {
  openButton.disabled = working || !connectionReady;
  newWorkspace.disabled = working || !connectionReady;
  settingsButton.disabled = working;
  newButton.disabled = working || state === null;
  for (const button of sessions.querySelectorAll("button")) button.disabled = working;
  mode.disabled = working || isReadOnly() || state === null;
  modelTier.disabled = working || state === null || modelTier.options.length === 0;
  prompt.disabled = state === null;
  prompt.readOnly = state?.draft.pending ?? false;
  prompt.placeholder = isReadOnly()
    ? "Conversation is read-only. Local slash commands like /new or /resume still work."
    : "Ask Cooper about your workspace";
  updateSendButton();
  pendingDraft.hidden = !prompt.readOnly;
  keepEditingButton.disabled = working;
  stopButton.hidden = !running;
  sendButton.hidden = running;
  composer.hidden = state === null || pendingApproval !== undefined;
  if (composer.hidden && sendOptions.matches(":popover-open")) sendOptions.hidePopover();
  commandMenu.refresh();
  const stopping = displayedRun?.status === "stopping";
  stopButton.disabled = stopping;
  approvalStopButton.disabled = stopping;
  activity.textContent = pendingApproval ? "Approval required" :
    stopping ? "Stopping…" :
    liveTool ? "Running tool…" :
    preparingTool ? "Checking approval…" :
    retryStatus || (running ? "Working…" : "");
  const recoverable = displayedRun?.continuable;
  runStatus.hidden = !displayedRun || displayedRun.status === "running" || (displayedRun.status === "completed" && !recoverable);
  continueButton.hidden = !recoverable;
  continueButton.disabled = working;
  refreshRunButton.hidden = displayedRun?.status !== "in-use" && displayedRun?.status !== "read-only";
  refreshRunButton.disabled = working;
  if (displayedRun) {
    const { status, reason, error, stopRequested, needsReview, reviewed } = displayedRun;
    runDetail.textContent = reviewed ? "Recovery check finished. Confirm the findings before continuing." :
      needsReview && recoverable ? "Some tool outcomes could not be verified. Run a read-only check before continuing." :
      status === "interrupted" && stopRequested ?
        (stopRequested === "user-stop" ? "User requested a stop. The run did not record an end." : "Cooper began shutting down. The run did not record an end.") :
      status === "interrupted" ? "Interrupted. End reason unknown." :
      status === "in-use" ? "Another Cooper process is using this conversation. Refresh after it finishes to load new messages." :
      status === "read-only" ? "The conversation lock is unavailable. View messages here or use a local command like /new." :
      status === "stopped" ? (reason === "host-shutdown" ? "Stopped when Cooper closed." : "Stopped by the user.") :
      status === "pending" ? "Message saved. The run has not started." :
      status === "limit-reached" ? "The agent reached its turn limit." :
      status === "failed" ? (error ? `Run failed: ${error}` : reason ? `Run failed (${reason}).` : "Run failed.") : stopping ? "Stopping…" : "";
    continueButton.textContent = reviewed ? "Confirm and continue" : needsReview ? "Review interrupted tools" : "Continue";
  }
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

function addMessage({ role, text }: ChatMessage, scroll = true): HTMLElement {
  const row = document.createElement("div");
  row.className = "message " + role;
  if (role === "assistant") row.innerHTML = renderMarkdown(text);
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
    answer.row.innerHTML = renderMarkdown(answer.text);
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
  if (content) answer.row.innerHTML = renderMarkdown(content);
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
}

function addContextNote(summary: string, text?: string, scroll = true): void {
  const follow = isFollowing();
  const details = document.createElement("details");
  details.className = "context-note";
  const label = document.createElement("summary");
  label.textContent = summary;
  details.append(label);
  if (text) {
    const body = document.createElement("pre");
    body.textContent = text;
    details.append(body);
  }
  messages.append(details);
  element("empty").hidden = true;
  if (scroll && follow) scrollToEnd();
}

type ToolCard = {
  details: HTMLDetailsElement;
  status: HTMLSpanElement;
  duration: HTMLSpanElement;
  content: HTMLPreElement;
};

function addToolCard(label: string, scroll = true): ToolCard {
  const details = document.createElement("details");
  details.className = "tool";
  const summary = document.createElement("summary");
  const heading = document.createElement("span");
  heading.className = "tool-heading";
  const description = document.createElement("span");
  description.className = "tool-label";
  description.textContent = label;
  const status = document.createElement("span");
  status.className = "tool-state";
  const duration = document.createElement("span");
  duration.className = "tool-duration";
  duration.setAttribute("aria-hidden", "true");
  const content = document.createElement("pre");
  heading.append(description, status, duration);
  summary.append(heading);
  details.append(summary, content);
  messages.append(details);
  element("empty").hidden = true;
  if (scroll) scrollToEnd();
  return { details, status, duration, content };
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function addTool(result: ToolDisplay, card?: ToolCard, scroll = true): void {
  card ??= addToolCard(result.summary, scroll && isFollowing());
  const statuses = { denied: "Denied", stopped: "Stopped", interrupted: "Result unknown", "not-started": "Not run" };
  card.details.classList.remove("executing");
  card.details.classList.toggle("failure", result.isError);
  card.status.textContent = result.status ? statuses[result.status] : result.isError ? "Failed" : "Completed";
  const durationMs = result.durationMs ?? 0;
  card.duration.textContent = durationMs < 1000 ? "" : formatDuration(durationMs);
  card.content.hidden = !result.text;
  card.content.textContent = result.text;
}

function clearActiveTool(): ToolCard | undefined {
  if (!liveTool) return undefined;
  const { card, timer } = liveTool;
  clearInterval(timer);
  liveTool = undefined;
  return card;
}

function showActiveTool(tool: ActiveTool): void {
  if (liveTool?.callId === tool.callId) return;
  clearActiveTool();
  const card = addToolCard(tool.summary, isFollowing());
  card.details.classList.add("executing");
  card.status.textContent = "Running";
  card.content.hidden = true;
  const update = () => { card.duration.textContent = formatDuration(Date.now() - tool.startedAt); };
  update();
  liveTool = { ...tool, card, timer: setInterval(update, 1000) };
}

function showInterruptedTool(): void {
  const tool = liveTool;
  if (!tool) return;
  addTool({ role: "tool", summary: tool.summary, text: "The run ended before a tool result was recorded.",
    status: "interrupted", isError: true }, clearActiveTool());
}

function appendReasoning(delta: string): void {
  if (!delta) return;
  const follow = isFollowing();
  if (!liveReasoning) {
    const details = document.createElement("details");
    details.className = "reasoning";
    details.open = state?.expandReasoning ?? false;
    const summary = document.createElement("summary");
    summary.textContent = "Reasoning";
    const content = document.createElement("pre");
    content.setAttribute("aria-live", "off");
    liveReasoning = document.createTextNode("");
    content.append(liveReasoning);
    details.append(summary, content);
    messages.insertBefore(details, liveAnswer?.row ?? null);
  }
  liveReasoning.appendData(delta);
  if (follow) scrollToEnd();
}

function displayState(next: DesktopState, resetConversation: boolean): void {
  state = next;
  displayedRun = next.run;
  main.dataset.view = next.sessionId === null ? "new" : "chat";
  const workspacePath = element("workspace-path");
  workspacePath.hidden = false;
  workspacePath.title = next.root;
  workspacePath.textContent = next.root;
  newWorkspace.textContent = next.root.split(/[\\/]/).filter(Boolean).at(-1) ?? next.root;
  newWorkspace.title = next.root;
  newWorkspace.setAttribute("aria-label", `Change workspace from ${newWorkspace.textContent}`);
  model.textContent = next.model;
  model.title = next.model;
  askMode.textContent = "Ask · Host shell";
  mode.value = next.mode;
  const nextTierOptionsKey = JSON.stringify(next.modelTierOptions);
  if (nextTierOptionsKey !== tierOptionsKey) {
    tierOptionsKey = nextTierOptionsKey;
    modelTier.replaceChildren(...next.modelTierOptions.map(({ value, label }) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }));
  }
  modelTier.hidden = next.modelTierOptions.length === 0;
  modelTier.value = next.modelTier;
  displaySessionGrants(next.sessionGrants);
  displayWarnings(next.permissionWarnings);
  const active = next.sessions.find(({ id }) => id === next.sessionId);
  const title = element("conversation-title");
  title.textContent = active?.title ?? "New conversation";
  title.title = active?.title ?? "";
  sessions.replaceChildren(...next.sessions.map(({ id, title }) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = title;
    button.title = `${title}\n${id}`;
    if (id === next.sessionId) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => { void transition(() => api.restoreSession(id)); });
    return button;
  }));
  if (resetConversation) {
    displayDraft(next.draft);
    messages.replaceChildren();
    clearTimeout(liveAnswer?.timer);
    liveAnswer = undefined;
    liveReasoning = undefined;
    clearActiveTool();
    for (const message of next.messages) {
      if (message.role === "context-note") addContextNote(message.summary, message.text, false);
      else if (message.role === "tool") addTool(message, undefined, false);
      else addMessage(message, false);
    }
    const empty = element("empty");
    empty.hidden = next.messages.length > 0 || next.activeTool !== undefined;
    preparingTool = Boolean(next.preparingTool);
    if (next.activeTool) showActiveTool(next.activeTool);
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
      mode.value = state.mode;
      modelTier.value = state.modelTier;
    }
  } catch (error) {
    failed = true;
    showError(error);
    if (state) {
      mode.value = state.mode;
      modelTier.value = state.modelTier;
    }
  } finally {
    working = false;
    running = false;
    retryStatus = "";
    preparingTool = false;
    if (failed) discardLiveStream();
    else finishAnswer();
    showInterruptedTool();
    liveReasoning = undefined;
    updateControls();
    if (focusPrompt && !prompt.disabled && !prompt.readOnly) prompt.focus();
  }
}

function receive(event: DesktopEvent): void {
  switch (event.type) {
    case "reconciled":
      displayState(event.state, true);
      break;
    case "run":
      displayedRun = event.run;
      if (event.run.status !== "running") retryStatus = "";
      break;
    case "run-settled":
      if (reattached) {
        reattached = false;
        working = false;
        running = false;
        void transition(() => api.getState());
      }
      break;
    case "retry":
      retryStatus = `Reconnecting… attempt ${event.attempt}/${event.maxAttempts}`;
      break;
    case "accepted": {
      if (!state) break;
      const existing = state.sessions.find(({ id }) => id === event.sessionId);
      const active = existing ?? { id: event.sessionId, title: event.message.text.replace(/\s+/g, " ").slice(0, 72) };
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
      retryStatus = "";
      appendAnswer(event.delta);
      break;
    case "reasoning":
      retryStatus = "";
      appendReasoning(event.delta);
      break;
    case "answer":
      retryStatus = "";
      finishAnswer(event.text);
      liveReasoning = undefined;
      break;
    case "context-compacted": {
      const label = event.action === "summarize" ? "Context summarized" :
        event.action === "truncate" ? "Context truncated" : "Older tool outputs pruned";
      addContextNote(`${label} · ${event.before} → ${event.after} est. tokens`,
        "Older history was compacted in the model context. This view keeps the full visible transcript.");
      break;
    }
    case "tool-start":
      preparingTool = false;
      showActiveTool(event);
      break;
    case "tool":
      preparingTool = false;
      addTool({ role: "tool", summary: event.summary, text: event.content, isError: event.isError,
        durationMs: event.durationMs, status: event.status }, liveTool?.callId === event.callId ? clearActiveTool() : undefined);
      break;
    case "tool-interrupted":
      if (liveTool?.callId === event.callId) showInterruptedTool();
      break;
    case "approval":
      preparingTool = false;
      currentApproval = event;
      confirmingSessionGrant = false;
      pendingApproval = event.id;
      element("approval-title").textContent = event.title;
      element("approval-preview").textContent = event.preview;
      approvalChanged.hidden = !event.previewChanged;
      approvalChanged.textContent = event.previewChanged
        ? "Target changed since the previous preview. Review the updated diff or command before approving."
        : "";
      approval.hidden = false;
      sessionConfirm.hidden = true;
      approvalActions.hidden = false;
      allowSessionButton.hidden = event.allowSessionGrant !== true;
      allowSessionNote.hidden = event.allowSessionGrant !== true;
      setApprovalButtonsDisabled(false);
      approval.focus({ preventScroll: true });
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
  }
  updateControls();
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
  const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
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
  const rows: [string, string][] = sessionGrants.length === 0 ? [["Session grants", "None active"]] :
    sessionGrants.map((key) => {
      const separator = key.indexOf(":");
      return separator < 0 ? [key, ""] : [key.slice(0, separator), key.slice(separator + 1)];
    });
  renderCommandOutput("Session permissions (memory only)", rows);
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
  grantsButton.textContent = `Grants · ${sessionGrants.length}`;
  grantsButton.title = sessionGrants.length ? `Active session grants (in memory only):\n${sessionGrants.join("\n")}` : "";
  if (grantsDialogOpen) renderGrantsRows();
}

function displayWarnings(warnings: readonly string[]): void {
  permissionWarnings = [...warnings];
  warningsBox.replaceChildren(...permissionWarnings.map((warning) => {
    const row = document.createElement("p");
    row.textContent = `Permission rule: ${warning}`;
    return row;
  }));
  warningsBox.hidden = permissionWarnings.length === 0;
}

function presentCommand({ view, state }: DesktopCommandResult): void {
  switch (view) {
    case "help":
      showCommandOutput("Commands", availableCommands().map(({ usage, description }) => [usage, description]));
      break;
    case "status":
      showCommandOutput("Workspace status", [
        ["Workspace", state.root],
        ["Conversation ID", state.sessionId ?? "New conversation"],
        ["Model", state.model],
        ["Model tier", state.modelTier === "base" ? "base model" : state.modelTier],
        ["Approval mode", state.mode],
        ["Session grants", state.sessionGrants.length ? `${state.sessionGrants.length} active (memory only)` : "none"],
        ...(state.permissionWarnings.length > 0 ? [["Permission warnings", state.permissionWarnings.join("\n")] as [string, string]] : []),
      ]);
      break;
    case "sessions":
      setSidebarHidden(false);
      (sessions.querySelector<HTMLButtonElement>('[aria-current="true"]') ??
        sessions.querySelector<HTMLButtonElement>("button") ?? newButton).focus();
      break;
    case "config":
      setup.open();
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
mode.addEventListener("change", () => { void transition(() => api.setMode(mode.value as DesktopMode), false); });
modelTier.addEventListener("change", () => { void transition(() => api.setModelTier(modelTier.value), false); });
allowButton.addEventListener("click", () => { void approve("allow"); });
allowSessionButton.addEventListener("click", () => {
  if (!pendingApproval || currentApproval?.allowSessionGrant !== true) return;
  confirmingSessionGrant = true;
  approvalActions.hidden = true;
  allowSessionNote.hidden = true;
  sessionConfirm.hidden = false;
  confirmSessionGrant.focus({ preventScroll: true });
});
function leaveSessionConfirm(): void {
  confirmingSessionGrant = false;
  sessionConfirm.hidden = true;
  approvalActions.hidden = false;
  allowSessionNote.hidden = currentApproval?.allowSessionGrant !== true;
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
  void transition(() => api.continueTurn(run.turnId, run.reviewed), false);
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
  if (pressed === sendShortcut.value) {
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
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  if (document.querySelector("dialog[open]")) return;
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
}, showError);
settingsButton.addEventListener("click", setup.open);
updateControls();
void setup.start();
void api.getState().then((current) => {
  if (!current || state) return;
  displayState(current, true);
  reattached = running = working = Boolean(current.running);
  if (current.approval) receive(current.approval);
  updateControls();
}).catch(showError);
