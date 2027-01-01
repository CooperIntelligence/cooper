import { Dropdown } from "./dropdown.js";
import { t, type I18nKey, type Language, type TranslateParams } from "@cooper/host/i18n";
import { formatErrorMessage } from "./errors.js";
import type { ConnectionInput, ConnectionStatus, DesktopApi, DesktopState } from "./ipc.js";

export function bindModelSetup(
  api: DesktopApi,
  onReady: (state?: DesktopState | null) => void,
  onError: (error: unknown) => void,
  getLocale: () => Language = () => "en",
  /** True when a workspace/chat is open (so saveConnection returning null means compaction was cancelled). */
  hasWorkspace: () => boolean = () => false,
) {
  const dialog = document.querySelector<HTMLDialogElement>("#model-setup")!;
  const title = dialog.querySelector("#setup-title")!;
  const form = dialog.querySelector<HTMLFormElement>("#setup-form")!;
  const protocol = new Dropdown(
    dialog.querySelector<HTMLButtonElement>("#setup-protocol")!,
    dialog.querySelector<HTMLElement>("#setup-protocol-menu")!,
    {
      options: [
        { value: "openai-chat", label: "OpenAI Chat Completions" },
        { value: "openai-responses", label: "OpenAI Responses" },
        { value: "anthropic-messages", label: "Anthropic Messages" },
      ],
      placeholder: t(getLocale(), "setup.protocolPlaceholder"),
      preferAbove: false,
    },
  );
  const address = form.querySelector<HTMLInputElement>("#setup-address")!;
  const model = form.querySelector<HTMLInputElement>("#setup-model")!;
  const tierNote = form.querySelector<HTMLElement>("#setup-tier-note")!;
  const key = form.querySelector<HTMLInputElement>("#setup-key")!;
  const keyNote = form.querySelector<HTMLElement>("#setup-key-note")!;
  const test = dialog.querySelector<HTMLButtonElement>("#setup-test")!;
  const save = dialog.querySelector<HTMLButtonElement>("#setup-save")!;
  const result = form.querySelector<HTMLElement>("#setup-result")!;
  const invalid = dialog.querySelector<HTMLElement>("#setup-invalid")!;
  const invalidText = invalid.querySelector<HTMLElement>("#setup-invalid-text")!;
  const schemaPanel = dialog.querySelector<HTMLElement>("#setup-schema-panel")!;
  const schemaIssuesTitle = schemaPanel.querySelector<HTMLElement>("#setup-schema-issues-title")!;
  const schemaIssuesList = schemaPanel.querySelector<HTMLUListElement>("#setup-schema-issues-list")!;
  const file = dialog.querySelector<HTMLElement>("#setup-file")!;
  const fileHint = dialog.querySelector<HTMLElement>("#setup-file-hint")!;
  const warningsBox = dialog.querySelector<HTMLDetailsElement>("#setup-warnings")!;
  const warningsSummary = warningsBox.querySelector<HTMLElement>("#setup-warnings-summary")!;
  const warningsList = warningsBox.querySelector<HTMLElement>("#setup-warnings-list")!;
  const errorBox = dialog.querySelector<HTMLElement>("#setup-error")!;
  const cancel = dialog.querySelector<HTMLButtonElement>("#setup-cancel")!;
  const openFile = dialog.querySelector<HTMLButtonElement>("#setup-open-file")!;
  const folder = dialog.querySelector<HTMLButtonElement>("#setup-folder")!;
  const recheck = dialog.querySelector<HTMLButtonElement>("#setup-recheck")!;
  const reloadConfirm = dialog.querySelector<HTMLElement>("#setup-reload-confirm")!;
  const reloadCancel = dialog.querySelector<HTMLButtonElement>("#setup-reload-cancel")!;
  const reloadConfirmButton = dialog.querySelector<HTMLButtonElement>("#setup-reload-confirm-btn")!;

  let status: ConnectionStatus | undefined;
  let busy = false;
  let required = false;
  let editing = false;
  let dirty = false;
  let saveLabelState: "untested" | "tested" = "untested";

  const tr = (key: I18nKey, params?: TranslateParams) => t(getLocale(), key, params);

  function titleFor(current: ConnectionStatus): string {
    if (current.kind === "invalid-json" || current.kind === "invalid-schema") return tr("setup.titleBroken");
    return required ? tr("setup.titleConnect") : tr("ui.modelSettings");
  }

  function updateLabels(): void {
    protocol.placeholder = tr("setup.protocolPlaceholder");
    save.textContent = saveLabelState === "tested" ? tr("setup.saveAndContinue") : tr("setup.saveWithoutTest");
    fileHint.textContent = tr("setup.fileNotCreatedHint");
  }

  function setBusy(value: boolean): void {
    busy = value;
    for (const control of [protocol, address, model, key, test, save, folder, openFile, recheck, cancel, reloadCancel, reloadConfirmButton]) {
      control.disabled = value;
    }
    if (value) reloadConfirm.hidden = true;
  }

  function showError(error: unknown): void {
    errorBox.textContent = formatErrorMessage(error);
    errorBox.hidden = false;
    result.hidden = true;
  }

  function resetFeedback(): void {
    result.hidden = true;
    errorBox.hidden = true;
    saveLabelState = "untested";
    updateLabels();
  }

  function updateFields(): void {
    address.placeholder = protocol.value === "anthropic-messages"
      ? "https://api.anthropic.com" : "https://api.openai.com/v1";
    const retainsKey = status !== undefined && status.kind !== "invalid-json" && status.hasKey &&
      protocol.value !== "" && protocol.value === status.fields.protocol &&
      address.value.trim() !== "" && address.value.trim() === status.fields.baseURL;
    key.required = !retainsKey;
    keyNote.hidden = !retainsKey;
    key.placeholder = retainsKey ? tr("setup.keySavedPlaceholder") : "";
    const current = status;
    const showTierNote = current?.kind === "ready" && current.hasTiers;
    tierNote.hidden = !showTierNote;
    if (showTierNote && current?.kind === "ready") {
      tierNote.textContent = current.activeTier
        ? tr("setup.tierNoteActive", { tier: current.activeTier })
        : tr("setup.tierNoteBase");
    }
  }

  function renderInvalid(current: ConnectionStatus): void {
    invalid.hidden = current.kind !== "invalid-json";
    if (current.kind !== "invalid-json") return;
    invalidText.textContent = current.reason === "syntax"
      ? tr("setup.invalidJsonSyntax")
      : current.reason === "not-object"
        ? tr("setup.invalidJsonRoot")
        : tr("setup.invalidJsonRead");
  }

  function renderIssues(current: ConnectionStatus): void {
    const show = current.kind === "invalid-schema";
    schemaPanel.hidden = !show;
    if (current.kind !== "invalid-schema") return;
    schemaIssuesTitle.textContent = tr("setup.schemaIssuesTitle", { count: current.issues.length });
    schemaIssuesList.replaceChildren(...current.issues.map((issue) => {
      const item = document.createElement("li");
      if (issue.path) {
        const code = document.createElement("code");
        code.textContent = issue.path;
        item.append(code, document.createTextNode(`: ${issue.message}`));
      } else {
        item.textContent = issue.message;
      }
      return item;
    }));
  }

  function renderWarnings(current: ConnectionStatus): void {
    const groups: { label: string; items: readonly string[] }[] = [
      { label: tr("setup.warningSourceConfig"), items: current.settingsWarnings },
      { label: tr("setup.warningSourceMcp"), items: current.mcpWarnings },
      { label: tr("setup.warningSourceSkills"), items: current.skillWarnings },
    ];
    const total = groups.reduce((sum, group) => sum + group.items.length, 0);
    warningsBox.hidden = total === 0;
    warningsSummary.textContent = tr("setup.warningsSummary", { count: total });
    const rows: HTMLElement[] = [];
    for (const group of groups) {
      for (const text of group.items) {
        const row = document.createElement("p");
        row.className = "setup-warning-row";
        const tag = document.createElement("span");
        tag.className = "setup-warning-source";
        tag.textContent = group.label;
        row.append(tag, document.createTextNode(text));
        rows.push(row);
      }
    }
    warningsList.replaceChildren(...rows);
  }

  function refreshStatusTexts(): void {
    if (status === undefined) return;
    title.textContent = titleFor(status);
    renderInvalid(status);
    renderIssues(status);
    renderWarnings(status);
    fileHint.textContent = tr("setup.fileNotCreatedHint");
    updateFields();
  }

  function applyStatus(current: ConnectionStatus): void {
    status = current;
    required = !editing && current.kind !== "ready";
    dialog.toggleAttribute("data-required", required);
    cancel.hidden = required;
    reloadConfirm.hidden = true;
    resetFeedback();
    // Password input DOM value is always empty; only hasKey/placeholder reflect a saved key.
    key.value = "";
    file.textContent = current.file;
    file.title = current.file;
    fileHint.hidden = current.fileExists;

    const jsonBroken = current.kind === "invalid-json";
    form.hidden = jsonBroken;
    test.hidden = jsonBroken;
    save.hidden = jsonBroken;

    if (!jsonBroken) {
      protocol.value = current.fields.protocol ?? "";
      address.value = current.fields.baseURL ?? "";
      model.value = current.fields.model ?? "";
    }
    title.textContent = titleFor(current);
    refreshStatusTexts();
    dirty = false;
  }

  /** Read-only disk load ("重新读取"). Never writes config.json. */
  async function read(options: { fromReload?: boolean } = {}): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const current = await api.getConnection();
      // Initial startup on ready config, or startup-required recovery that now loads as ready:
      // close the dialog and unblock the shell without requiring another form save.
      if (!editing && current.kind === "ready") {
        status = current;
        if (dialog.open) dialog.close();
        onReady();
        return;
      }
      applyStatus(current);
      if (options.fromReload && current.kind === "ready") {
        result.textContent = tr("setup.rereadDone");
        result.hidden = false;
      }
      if (!dialog.open) dialog.showModal();
      setBusy(false);
      if (current.kind === "invalid-json") recheck.focus();
      else protocol.focus();
    } catch (error) {
      if (dialog.open) showError(error);
      else onError(error);
    } finally {
      setBusy(false);
    }
  }

  function requestReread(): void {
    if (busy) return;
    if (dirty) {
      reloadConfirm.hidden = false;
      reloadConfirmButton.focus();
      return;
    }
    void read({ fromReload: true });
  }

  async function submit(saveSettings: boolean): Promise<void> {
    if (busy || !status || status.kind === "invalid-json") return;
    if (!protocol.value) {
      showError(tr("setup.selectProtocolError"));
      protocol.focus();
      return;
    }
    if (!form.reportValidity()) return;
    const input: ConnectionInput = {
      protocol: protocol.value as ConnectionInput["protocol"],
      baseURL: address.value.trim(),
      model: model.value.trim(),
      ...(status.hasTiers ? { tier: status.activeTier } : {}),
      ...(key.value.trim() ? { apiKey: key.value } : {}),
    };
    if (!saveSettings) resetFeedback();
    else errorBox.hidden = true;
    setBusy(true);
    try {
      if (saveSettings) {
        const nextState = await api.saveConnection(status.revision, input);
        if (nextState === null && hasWorkspace()) {
          // User cancelled the pre-save budget compaction: disk and live session are unchanged.
          result.textContent = tr("setup.saveCancelled");
          result.hidden = false;
          errorBox.hidden = true;
          return;
        }
        dirty = false;
        dialog.close();
        onReady(nextState);
      } else {
        result.textContent = tr("setup.checking");
        result.hidden = false;
        const response = await api.testConnection(status.revision, input);
        if (response.ok) {
          result.textContent = tr("setup.reachable");
          saveLabelState = "tested";
          updateLabels();
        } else {
          result.hidden = true;
          showError(tr("setup.listingFailed", { error: response.error }));
        }
      }
    } catch (error) {
      if (!saveSettings) result.hidden = true;
      showError(error);
    } finally {
      setBusy(false);
      if (dialog.open) (saveSettings ? save : test).focus();
    }
  }

  form.addEventListener("input", () => {
    dirty = true;
    resetFeedback();
    updateFields();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit(true);
  });
  test.addEventListener("click", () => { void submit(false); });
  recheck.addEventListener("click", () => requestReread());
  reloadCancel.addEventListener("click", () => {
    reloadConfirm.hidden = true;
    recheck.focus();
  });
  reloadConfirmButton.addEventListener("click", () => {
    reloadConfirm.hidden = true;
    dirty = false;
    void read({ fromReload: true });
  });
  openFile.addEventListener("click", () => {
    void api.openConfig({ target: "config-file", action: "open" }).catch(showError);
  });
  folder.addEventListener("click", () => {
    void api.openConfig({ target: "config-dir", action: "open" }).catch(showError);
  });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => {
    if (required || busy) event.preventDefault();
  });
  dialog.addEventListener("close", () => { protocol.close(); key.value = ""; dirty = false; });

  updateLabels();
  return {
    start: read,
    open() {
      if (busy || dialog.open) return;
      editing = true;
      void read();
    },
    refreshLocale() {
      updateLabels();
      updateFields();
      // Closed dialog re-renders issues/warnings in applyStatus on its next open/read.
      if (dialog.open) refreshStatusTexts();
    },
  };
}
