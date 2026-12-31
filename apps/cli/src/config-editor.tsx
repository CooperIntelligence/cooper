import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { PromptInput, type PasteTargetRef } from "./prompt-input.js";
import { commandShellKinds } from "@cooper/core";
import { t, type I18nKey, type Language } from "@cooper/host/i18n";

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
  { name: "context.summaryModel" },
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

function fieldValue(values: Values, field: Field, locale: Language = "en"): string {
  const [name, property] = field.name.split(".", 2) as [string, string?];
  const value = property === undefined ? values[name] : section(values, name)[property];
  if (name === "apiKey") return typeof value === "string" && value !== "" ? t(locale, "status.value.set") : t(locale, "status.value.unset");
  if (field.kind === "shell") {
    const { kind, executable } = section(values, name);
    return [kind, executable].filter((part) => typeof part === "string").join(" ") || t(locale, "status.source.default");
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : t(locale, "status.source.default");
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
  } else if (field.kind === "number" && /^\d+$/.test(text)) {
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
            onChange={setInput}
            placeholder={fieldHint(field, locale) ?? (field.kind === "boolean" ? t(locale, "config.boolPlaceholder") : fieldValue(draft, field, locale))}
            mask={field.name === "apiKey" ? "*" : undefined}
            onSubmit={(value) => {
              setDraft((current) => editField(current, field, value));
              setInput("");
              setEditing(false);
            }}
            pasteTargetRef={pasteTargetRef}
          />
        </Box>
      ) : (
        <Text wrap="truncate-end"><Text color="cyan">{t(locale, "config.editorTitle", { name: field.name })}</Text>{"  "}{fieldValue(draft, field, locale)}</Text>
      )}
      <Text dimColor wrap="truncate-end">
        {editing
          ? t(locale, "config.keysEditing", {
            blankAction: t(locale, field.required ? "config.blankKeeps" : "config.blankResets"),
          })
          : t(locale, "config.keysBrowse")}
      </Text>
    </Box>
  );
}
