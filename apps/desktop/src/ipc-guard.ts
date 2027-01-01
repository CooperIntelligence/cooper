import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";

export type TrustedHandle = (channel: string, handler: (...args: unknown[]) => unknown) => void;

/**
 * Registers ipcMain.handle channels that only accept invokes from the app's own
 * main frame at the packaged page URL (same check main.ts has always applied).
 */
export function createTrustedHandle(
  ipcMainLike: Pick<IpcMain, "handle">,
  window: Pick<BrowserWindow, "isDestroyed" | "webContents">,
  pageUrl: string,
): TrustedHandle {
  return function handle(channel, handler) {
    ipcMainLike.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== pageUrl) {
        throw new Error("Untrusted desktop request.");
      }
      return handler(...args);
    });
  };
}
