import path from "node:path";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, shell, type IpcMainInvokeEvent } from "electron";
import { cooperBuildChannel, type ModelTier } from "@cooper/core";
import { probeEndpoint, userConfigFile } from "@cooper/host";
import { t } from "@cooper/host/i18n";
import { DesktopConnection } from "./connection.js";
import { DraftStore } from "./drafts.js";
import type { DesktopEvent } from "./ipc.js";
import { webLink } from "./links.js";
import { DesktopRuntime } from "./runtime.js";
import { DESKTOP_CHROME_COLORS } from "./theme.js";

const internal = cooperBuildChannel === "internal";
if (internal) {
  app.setName("Cooper Desktop Internal");
  const userData = path.join(app.getPath("appData"), "Cooper Desktop Internal");
  mkdirSync(userData, { recursive: true });
  app.setPath("userData", userData);
  if (process.platform === "win32") app.setAppUserModelId("Cooper.Desktop.Internal");
}

function openWindow(): void {
  const page = path.join(__dirname, "index.html");
  const pageUrl = pathToFileURL(page).href;
  const icon = path.join(__dirname, "assets", "cooper-icon-512.png");
  const windows = process.platform === "win32";
  const chromeColors = () => nativeTheme.shouldUseDarkColors ? DESKTOP_CHROME_COLORS.dark : DESKTOP_CHROME_COLORS.light;
  app.dock?.setIcon(icon);
  const window = new BrowserWindow({
    title: internal ? `Cooper Desktop Internal · ${app.getVersion()}` : "Cooper Desktop",
    width: 1150, height: 790, minWidth: 690, minHeight: 510,
    icon,
    show: false,
    backgroundColor: chromeColors().background,
    ...(windows ? {
      titleBarStyle: "hidden",
      titleBarOverlay: { height: 40, color: chromeColors().background, symbolColor: chromeColors().symbol },
    } as const : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  const menu = windows ? Menu.buildFromTemplate([
    { id: "file", role: "fileMenu" },
    { id: "edit", role: "editMenu" },
    { id: "view", role: "viewMenu" },
    { id: "window", role: "windowMenu" },
  ]) : null;
  if (menu) {
    window.setMenu(menu);
    window.setMenuBarVisibility(false);
  }
  if (windows) {
    nativeTheme.on("updated", () => {
      if (window.isDestroyed()) return;
      const colors = chromeColors();
      window.setBackgroundColor(colors.background);
      window.setTitleBarOverlay({ height: 40, color: colors.background, symbolColor: colors.symbol });
    });
  }
  const emit = (event: DesktopEvent) => {
    if (!window.isDestroyed()) window.webContents.send("cooper:event", event);
  };
  const drafts = new DraftStore(path.join(app.getPath("userData"), "drafts"), (key, error) => {
    emit({ type: "draft-error", key, message: `Could not save draft: ${String(error)}` });
  });
  const runtime = new DesktopRuntime(emit, drafts, undefined, undefined, async ({ message }) => {
    const locale = runtime.locale();
    const { response } = await dialog.showMessageBox(window, {
      type: "question",
      title: t(locale, "dialog.compactTitle"),
      message: t(locale, "dialog.compactMessage"),
      detail: t(locale, "dialog.compactDetail", { detail: message }),
      buttons: [t(locale, "dialog.compactConfirm"), t(locale, "ui.cancel")],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    return response === 0;
  }, { systemLocale: () => app.getLocale(), autoTitle: true });
  const connection = new DesktopConnection();
  const currentTierParam = (): ModelTier | null | undefined => {
    const value = runtime.getState()?.modelTier;
    return value === undefined ? undefined : value === "base" ? null : value as ModelTier;
  };

  function handle(channel: string, handler: (...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== pageUrl) {
        throw new Error("Untrusted desktop request.");
      }
      return handler(...args);
    });
  }

  handle("cooper:state", () => runtime.getState());
  handle("cooper:config", () => connection.read(currentTierParam()));
  handle("cooper:config-test", (revision, input) => {
    const { config } = connection.prepare(revision, input);
    return probeEndpoint(config.protocol, config.baseURL, config.apiKey);
  });
  handle("cooper:config-save", (revision, input) => {
    const { config, document, values, tier } = connection.prepare(revision, input);
    return runtime.saveConnection(config, document, values, tier);
  });
  handle("cooper:config-folder", async () => {
    const error = await shell.openPath(path.dirname(userConfigFile()));
    if (error) throw new Error("Could not open the Cooper configuration directory.");
  });
  handle("cooper:menu", (id, x, y) => {
    const submenu = typeof id === "string" ? menu?.getMenuItemById(id)?.submenu : undefined;
    if (!submenu || typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Invalid menu request.");
    }
    const zoom = window.webContents.getZoomFactor();
    const { width, height } = window.getContentBounds();
    submenu.popup({ window, x: Math.max(0, Math.min(width - 1, Math.round(x * zoom))),
      y: Math.max(0, Math.min(height - 1, Math.round(y * zoom))) });
  });
  handle("cooper:open", async () => {
    const selection = await dialog.showOpenDialog(window, { properties: ["openDirectory"] });
    const directory = selection.filePaths[0];
    return selection.canceled || !directory ? null : runtime.openWorkspace(directory);
  });
  handle("cooper:new", () => runtime.newChat());
  handle("cooper:restore", (id) => {
    if (typeof id !== "string") throw new Error("Invalid session.");
    return runtime.newChat(id);
  });
  handle("cooper:mode", (mode) => {
    if (mode !== "ask" && mode !== "plan" && mode !== "auto" && mode !== "acceptEdits") throw new Error("Unsupported permission mode.");
    return runtime.setMode(mode);
  });
  handle("cooper:tier", (tier) => {
    if (typeof tier !== "string") throw new Error("Unsupported model tier.");
    return runtime.setModelTier(tier);
  });
  handle("cooper:language", (language) => {
    if (typeof language !== "string") throw new Error("Invalid language.");
    return runtime.setLanguage(language);
  });
  handle("cooper:grants-clear", () => runtime.clearGrants());
  handle("cooper:draft", (key, text) => {
    if (typeof key !== "string" || typeof text !== "string") throw new Error("Invalid draft.");
    runtime.saveDraft(key, text);
  });
  handle("cooper:draft-edit", (key) => {
    if (typeof key !== "string") throw new Error("Invalid draft.");
    return runtime.keepEditingDraft(key);
  });
  handle("cooper:submit", (key, input) => {
    if (typeof key !== "string" || typeof input !== "string") throw new Error("Invalid composer submission.");
    return runtime.submit(key, input);
  });
  handle("cooper:continue", (turnId) => {
    if (typeof turnId !== "string") throw new Error("Invalid continuation request.");
    return runtime.continueTurn(turnId);
  });
  handle("cooper:stop", (runId) => {
    if (runId !== undefined && typeof runId !== "string") throw new Error("Invalid run.");
    runtime.stop(runId);
  });
  handle("cooper:approve", (id, outcome) => {
    if (typeof id !== "string" || (outcome !== "allow" && outcome !== "allow-session" && outcome !== "deny")) {
      throw new Error("Invalid approval.");
    }
    return runtime.approve(id, outcome);
  });
  handle("cooper:link", (url) => {
    const address = typeof url === "string" ? webLink(url) : undefined;
    if (!address) throw new Error("Invalid web link.");
    return shell.openExternal(address);
  });
  handle("cooper:copy", (text) => {
    if (typeof text !== "string" || text.length > 1_000_000) throw new Error("Invalid clipboard text.");
    return clipboard.writeText(text);
  });

  window.webContents.on("will-navigate", (event) => event.preventDefault());
  if (internal) window.on("page-title-updated", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  window.once("ready-to-show", () => window.show());
  let closing = false;
  app.on("before-quit", (event) => {
    if (closing) return;
    event.preventDefault();
    closing = true;
    void runtime.dispose().catch((error) => console.error(error)).finally(() => app.quit());
  });
  void window.loadFile(page);
}

app.on("window-all-closed", () => app.quit());
void app.whenReady().then(openWindow);
