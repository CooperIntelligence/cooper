import { Dropdown } from "./dropdown.js";
import { t, type I18nKey, type Language, type TranslateParams } from "@cooper/host/i18n";
import { formatErrorMessage } from "./errors.js";
import type { ConnectionInput, ConnectionStatus, DesktopApi, DesktopState } from "./ipc.js";

export function bindModelSetup(
  api: DesktopApi,
  onReady: (state?: DesktopState | null) => void,
  onError: (error: unknown) => void,
  getLocale: () => Language = () => "en",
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
  const file = invalid.querySelector("#setup-file")!;
  const folder = dialog.querySelector<HTMLButtonElement>("#setup-folder")!;
  const recheck = dialog.querySelector<HTMLButtonElement>("#setup-recheck")!;
  const errorBox = dialog.querySelector<HTMLElement>("#setup-error")!;
  const cancel = dialog.querySelector<HTMLButtonElement>("#setup-cancel")!;
  const reload = dialog.querySelector<HTMLButtonElement>("#setup-reload")!;

  let status: ConnectionStatus | undefined;
  let busy = false;
  let required = false;
  let editing = false;
  let saveLabelState: "untested" | "tested" = "untested";

  const tr = (key: I18nKey, params?: TranslateParams) => t(getLocale(), key, params);

  function updateLabels(): void {
    protocol.placeholder = tr("setup.protocolPlaceholder");
    save.textContent = saveLabelState === "tested" ? tr("setup.saveAndContinue") : tr("setup.saveWithoutTest");
  }

  function setBusy(value: boolean): void {
    busy = value;
    for (const control of [protocol, address, model, key, test, save, folder, recheck, reload, cancel]) {
      control.disabled = value;
    }
  }

  function showError(error: unknown): void {
    const message = formatErrorMessage(error);
    errorBox.textContent = message;
    errorBox.hidden = false;
    // Match the English host error codes (host error strings are locale-stable).
    reload.hidden = status?.kind === "invalid" || !/config\.json changed|Reopen model settings/.test(message);
  }

  function resetFeedback(): void {
    result.hidden = true;
    errorBox.hidden = true;
    reload.hidden = true;
    saveLabelState = "untested";
    updateLabels();
  }

  function updateFields(): void {
    address.placeholder = protocol.value === "anthropic-messages"
      ? "https://api.anthropic.com" : "https://api.openai.com/v1";
    const retainsKey = status?.kind !== "invalid" && status?.hasKey &&
      protocol.value === status.fields.protocol && address.value.trim() === status.fields.baseURL;
    key.required = !retainsKey;
    keyNote.hidden = !retainsKey;
    key.placeholder = retainsKey ? tr("setup.keyPlaceholderSet") : "";
    const current = status;
    const showTierNote = current !== undefined && current.kind !== "invalid" && current.hasTiers;
    tierNote.hidden = !showTierNote;
    if (showTierNote && current !== undefined) {
      tierNote.textContent = current.activeTier
        ? tr("setup.tierNoteActive", { tier: current.activeTier })
        : tr("setup.tierNoteBase");
    }
  }

  async function read(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const current = await api.getConnection();
      status = current;
      required = !editing && current.kind !== "ready";
      if (!editing && !required) {
        if (dialog.open) dialog.close();
        onReady();
        return;
      }
      dialog.toggleAttribute("data-required", required);
      cancel.hidden = required;
      resetFeedback();
      key.value = "";
      const broken = current.kind === "invalid";
      title.textContent = broken ? tr("setup.titleBroken") : required ? tr("setup.titleConnect") : tr("ui.modelSettings");
      form.hidden = broken;
      invalid.hidden = !broken;
      for (const control of [test, save]) control.hidden = broken;
      for (const control of [folder, recheck]) control.hidden = !broken;
      if (broken) {
        file.textContent = current.file;
        showError(current.message);
      } else {
        protocol.value = current.fields.protocol ?? "";
        address.value = current.fields.baseURL ?? "";
        model.value = current.fields.model ?? "";
        updateFields();
      }
      if (!dialog.open) dialog.showModal();
      setBusy(false);
      (broken ? recheck : protocol).focus();
    } catch (error) {
      if (dialog.open) showError(error);
      else onError(error);
    } finally {
      setBusy(false);
    }
  }

  async function submit(saveSettings: boolean): Promise<void> {
    if (busy || !status || status.kind === "invalid") return;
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
        const state = await api.saveConnection(status.revision, input);
        dialog.close();
        onReady(state);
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
    resetFeedback();
    updateFields();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit(true);
  });
  test.addEventListener("click", () => { void submit(false); });
  recheck.addEventListener("click", () => { void read(); });
  reload.addEventListener("click", () => { void read(); });
  folder.addEventListener("click", () => { void api.openConfigFolder().catch(showError); });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => {
    if (required || busy) event.preventDefault();
  });
  dialog.addEventListener("close", () => { protocol.close(); key.value = ""; });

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
      if (status !== undefined) {
        const broken = status.kind === "invalid";
        title.textContent = broken ? tr("setup.titleBroken") : required ? tr("setup.titleConnect") : tr("ui.modelSettings");
      }
    },
  };
}
