import type { I18nKey } from "@cooper/host/i18n";

export type StaticTextProp = "textContent" | "title" | "aria-label" | "placeholder";
export type UiTextBinding = { id: string; prop: StaticTextProp; key: I18nKey };

/**
 * Static DOM chrome labels in index.html. Keeping this table pure lets tests
 * verify every target id exists without a DOM implementation.
 */
export const UI_TEXT_BINDINGS: readonly UiTextBinding[] = [
  { id: "toggle-sidebar", prop: "aria-label", key: "ui.toggleSidebar" },
  { id: "toggle-sidebar-top", prop: "aria-label", key: "ui.toggleSidebar" },
  { id: "titlebar-menu-file", prop: "textContent", key: "ui.fileMenu" },
  { id: "titlebar-menu-edit", prop: "textContent", key: "ui.editMenu" },
  { id: "titlebar-menu-view", prop: "textContent", key: "ui.viewMenu" },
  { id: "titlebar-menu-window", prop: "textContent", key: "ui.windowMenu" },

  { id: "sidebar-workspace-label", prop: "textContent", key: "ui.workspace" },
  { id: "open-workspace", prop: "title", key: "ui.openWorkspaceTitle" },
  { id: "conversations-heading", prop: "textContent", key: "ui.conversations" },
  { id: "new-chat", prop: "title", key: "ui.newConversation" },
  { id: "new-chat", prop: "aria-label", key: "ui.newConversation" },
  { id: "sessions", prop: "aria-label", key: "ui.conversations" },
  { id: "sessions-empty", prop: "textContent", key: "ui.noConversations" },
  { id: "model-settings-label", prop: "textContent", key: "ui.modelSettings" },

  { id: "empty-title", prop: "textContent", key: "ui.emptyTitle" },
  { id: "starter-explain", prop: "textContent", key: "ui.starterExplain" },
  { id: "starter-tests", prop: "textContent", key: "ui.starterTests" },
  { id: "starter-review", prop: "textContent", key: "ui.starterReview" },
  { id: "conversation", prop: "aria-label", key: "ui.conversationAria" },
  { id: "messages", prop: "aria-label", key: "ui.messagesAria" },
  { id: "new-conversation-title", prop: "textContent", key: "ui.newConversation" },
  { id: "refresh-run", prop: "textContent", key: "ui.refresh" },
  { id: "continue-turn", prop: "textContent", key: "ui.continue" },

  { id: "approval-preview", prop: "aria-label", key: "approval.previewAria" },
  { id: "stop-approval", prop: "textContent", key: "approval.stopRun" },
  { id: "stop-approval", prop: "title", key: "approval.stopRunHint" },
  { id: "approval-key-hint", prop: "textContent", key: "approval.enterToApprove" },
  { id: "deny", prop: "textContent", key: "approval.deny" },
  { id: "allow-session", prop: "textContent", key: "approval.allowSession" },
  { id: "allow-session", prop: "title", key: "approval.allowSessionHint" },
  { id: "allow", prop: "textContent", key: "approval.approve" },
  { id: "session-confirm-text", prop: "textContent", key: "approval.sessionGrantBody" },
  { id: "cancel-session-grant", prop: "textContent", key: "approval.back" },
  { id: "confirm-session-grant", prop: "textContent", key: "approval.confirmSessionGrant" },

  { id: "command-menu-list", prop: "aria-label", key: "ui.commandsAria" },
  { id: "menu-hint-nav", prop: "textContent", key: "ui.menuNavigate" },
  { id: "menu-hint-select", prop: "textContent", key: "ui.menuSelect" },
  { id: "menu-hint-dismiss", prop: "textContent", key: "ui.menuDismiss" },
  { id: "pending-draft-text", prop: "textContent", key: "ui.pendingDraftText" },
  { id: "keep-editing", prop: "textContent", key: "ui.keepEditing" },
  { id: "prompt", prop: "placeholder", key: "ui.promptPlaceholder" },
  { id: "prompt", prop: "aria-label", key: "ui.promptAria" },
  { id: "approvals-label", prop: "textContent", key: "ui.approvalsLabel" },
  { id: "composer-settings", prop: "aria-label", key: "ui.sendShortcut" },
  { id: "composer-settings", prop: "title", key: "ui.sendShortcut" },
  { id: "send-with-label", prop: "textContent", key: "ui.sendWith" },
  { id: "language-label", prop: "textContent", key: "language.label" },
  { id: "model-tier", prop: "aria-label", key: "ui.modelTier" },
  { id: "stop", prop: "aria-label", key: "ui.stopAria" },
  { id: "stop", prop: "title", key: "ui.stopAria" },
  { id: "send", prop: "aria-label", key: "ui.sendAria" },

  { id: "clear-grants", prop: "textContent", key: "ui.clearGrants" },
  { id: "close-command-output", prop: "textContent", key: "ui.close" },

  { id: "setup-protocol-label", prop: "textContent", key: "setup.protocolLabel" },
  { id: "setup-address-label", prop: "textContent", key: "setup.addressLabel" },
  { id: "setup-model-label", prop: "textContent", key: "setup.modelIdLabel" },
  { id: "setup-key-label", prop: "textContent", key: "setup.keyLabel" },
  { id: "setup-key-note", prop: "textContent", key: "setup.keyNote" },
  { id: "setup-file-label", prop: "textContent", key: "setup.fileLabel" },
  { id: "setup-schema-hint", prop: "textContent", key: "setup.schemaHint" },
  { id: "setup-open-file", prop: "textContent", key: "setup.openConfigFile" },
  { id: "setup-folder", prop: "textContent", key: "setup.openConfigFolder" },
  { id: "setup-recheck", prop: "textContent", key: "setup.rereadConfig" },
  { id: "setup-cancel", prop: "textContent", key: "ui.cancel" },
  { id: "setup-reload-cancel", prop: "textContent", key: "ui.cancel" },
  { id: "setup-reload-confirm-text", prop: "textContent", key: "setup.reloadDiscardConfirm" },
  { id: "setup-reload-confirm-btn", prop: "textContent", key: "setup.reloadConfirmButton" },
  { id: "setup-test", prop: "textContent", key: "setup.testConnection" },
  { id: "setup-save", prop: "textContent", key: "setup.saveWithoutTest" },
];
