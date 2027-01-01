import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { PromptInput, type PasteTargetRef } from "./prompt-input.js";
import { commandShellKinds, resolveContextWindow } from "@cooper/core";
import { parseSettings, resolveConfig, type Config } from "@cooper/host";
import { t, type I18nKey, type Language } from "@cooper/host/i18n";
import { resolveStartupMode } from "./args.js";

type Values = Record<string, unknown>;
type Field = {
  name: string;
  kind?: "number" | "boolean" | "shell";
  required?: boolean;
};

const FIELDS: readonly Field[] = [
  { name: "model", required: true },
  { name: "protocol", required: true },
  { name: "baseURL", required: true },
  { name: "apiKey", required: true },
  { name: "maxOutputTokens", kind: "number" },
  { name: "showReasoning", kind: "boolean" },
  { name: "mode" },
  { name: "shell", kind: "shell" },
  { name: "context.window", kind: "number" },
  { name: "context.reserveOutputTokens", kind: "number" },
  { name: "context.compact", kind: "boolean" },
  { name: "language" },
];

const FIELD_HINT_KEYS: Record<string, I18nKey> = {
  protocol: "config.hint.protocol",
  baseURL: "config.hint.baseURL",
  apiKey: "config.hint.apiKey",
  mode: "config.hint.mode",
};

function fieldHint(field: Field, locale: Language): string | undefined {
  const key = FIELD_HINT_KEYS[field.name];
  if (key) return t(locale, key);
  if (field.kind === "shell") {
    return t(locale, "config.hint.shellExecutable", { shells: commandShellKinds.join("/") });
  }
  if (field.name === "language") return "auto | zh | en";
  return undefined;
}

export function configFieldIndex(name: string): number {
  return name === "" ? 0 : FIELDS.findIndex((field) => field.name.toLowerCase() === name.toLowerCase());
}

function section(values: Values, name: string): Values {
  const value = values[name];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Values
    : {};
}

let cachedDefaultConfig: Config | undefined;

/** Resolve defaults from host/core logic once, rather than duplicating literal values. */
function defaultConfig(): Config {
  cachedDefaultConfig ??= resolveConfig(parseSettings({
    protocol: "openai-chat",
    model: "cooper-default-probe",
    baseURL: "https://example.invalid/v1",
    apiKey: "default-probe",
  }, "config.json"), { showReasoning: false });
  return cachedDefaultConfig;
}

function defaultFieldValue(field: Field, values: Values, locale: Language): string {
  const defaults = defaultConfig();
  switch (field.name) {
    case "maxOutputTokens": return String(defaults.maxOutputTokens);
    case "showReasoning": return String(defaults.showReasoning);
    case "mode": return resolveStartupMode(undefined, defaults.defaultMode).mode;
    case "shell": return defaults.shell.kind;
    case "context.window": {
      const model = values.model;
      return String(resolveContextWindow(typeof model === "string" ? model : "").window);
    }
    case "context.reserveOutputTokens": return String(defaults.context.reserveOutputTokens);
    case "context.compact": return String(defaults.context.enabled);
    case "language": return defaults.language;
    default: return t(locale, "status.value.unset");
  }
}

function fieldValue(values: Values, field: Field, locale: Language = "en"): string {
  const [name, property] = field.name.split(".", 2) as [string, string?];
  const value = property === undefined ? values[name] : section(values, name)[property];
  if (name === "apiKey") return typeof value === "string" && value !== "" ? t(locale, "status.value.set") : t(locale, "status.value.unset");
  if (field.kind === "shell") {
    const { kind, executable } = section(values, name);
    return [kind, executable].filter((part) => typeof part === "string").join(" ") || defaultFieldValue(field, values, locale);
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : defaultFieldValue(field, values, locale);
}

function fieldInputError(field: Field, raw: string, locale: Language): string | null {
  const text = raw.trim();
  if (text === "") return null;
  if (field.kind === "number" &&
      (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) <= 0)) {
    return t(locale, "config.invalidPositiveInteger", { name: field.name });
  }
  if (field.kind === "boolean" && text !== "true" && text !== "false") {
    return t(locale, "config.invalidBoolean", { name: field.name });
  }
  return null;
}

function editField(values: Values, field: Field, input: string): Values {
  const text = input.trim();
  if (text === "" && field.required) return values;

  const [name, property] = field.name.split(".", 2) as [string, string?];
  const next = { ...values };
  const target = property === undefined ? next : { ...section(values, name) };
  const key = property ?? name;
  if (text === "") {
    delete target[key];
  } else if (field.kind === "number" && /^\d+$/.test(text) && Number(text) > 0) {
    target[key] = Number(text);
  } else if (field.kind === "boolean" && (text === "true" || text === "false")) {
    target[key] = text === "true";
  } else if (field.kind === "shell") {
    const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(text);
    target[key] = { ...section(values, name), kind: match?.[1], executable: match?.[2] };
  } else {
    target[key] = text;
  }
  if (property !== undefined) next[name] = target;
  return next;
}

export function ConfigEditor({ initial, initialIndex, onSave, onCancel, pasteTargetRef, locale = "en" }: {
  initial: Values;
  initialIndex: number;
  onSave: (values: Values) => void;
  onCancel: () => void;
  pasteTargetRef: PasteTargetRef;
  locale?: Language;
}) {
  const [draft, setDraft] = useState(initial);
  const [index, setIndex] = useState(initialIndex);
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fields = FIELDS;
  const field = fields[index]!;

  useInput((char, key) => {
    if (key.ctrl && char === "c") {
      onCancel();
      return;
    }
    if (key.escape) {
      if (editing) {
        setInput("");
        setError(null);
        setEditing(false);
      } else {
        onCancel();
      }
      return;
    }
    if (editing) return;
    if (key.upArrow) setIndex((current) => (current + fields.length - 1) % fields.length);
    else if (key.downArrow) setIndex((current) => (current + 1) % fields.length);
    else if (key.return) {
      setInput("");
      setError(null);
      setEditing(true);
    } else if (key.ctrl && char === "s") onSave(draft);
  });

  return (
    <Box flexDirection="column">
      {editing ? (
        <Box height={1} overflow="hidden">
          <Text color="cyan">{field.name}{" > "}</Text>
          <PromptInput
            value={input}
            onChange={(next) => {
              setInput(next);
              if (error !== null) setError(null);
            }}
            placeholder={fieldHint(field, locale) ?? (field.kind === "boolean" ? t(locale, "config.boolPlaceholder") : fieldValue(draft, field, locale))}
            mask={field.name === "apiKey" ? "*" : undefined}
            onSubmit={(value) => {
              const problem = fieldInputError(field, value, locale);
              if (problem !== null) {
                setError(problem);
                return;
              }
              setDraft((current) => editField(current, field, value));
              setInput("");
              setError(null);
              setEditing(false);
            }}
            pasteTargetRef={pasteTargetRef}
          />
        </Box>
      ) : (
        <Text wrap="truncate-end"><Text color="cyan">{t(locale, "config.editorTitle", { name: field.name })}</Text>{"  "}{fieldValue(draft, field, locale)}</Text>
      )}
      {editing && error !== null ? (
        <Text color="red" wrap="truncate-end">{error}</Text>
      ) : (
        <Text dimColor wrap="truncate-end">
          {editing
            ? t(locale, "config.keysEditing", {
              blankAction: t(locale, field.required ? "config.blankKeeps" : "config.blankResets"),
            })
            : t(locale, "config.keysBrowse")}
        </Text>
      )}
    </Box>
  );
}
