import { Text, useInput } from "ink";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  clampCursor,
  graphemeStarts,
  insertText,
  reducePromptKey,
  sanitizePastedText,
  type EditorState,
} from "./prompt-editor.js";

export type PasteTargetRef = React.RefObject<((text: string) => void) | null>;

export type PromptInputProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  placeholder?: string;
  mask?: string;
  multiline?: boolean;
  wrap?: "wrap" | "truncate-end";
  isActive?: boolean;
  pasteTargetRef: PasteTargetRef;
};

export function PromptInput({
  value,
  onChange,
  onSubmit,
  placeholder = "",
  mask,
  multiline = false,
  wrap = "wrap",
  isActive = true,
  pasteTargetRef,
}: PromptInputProps) {
  const [, setTick] = useState(0);
  const stateRef = useRef<EditorState>({ text: value, cursor: value.length });
  const lastPropValueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;

  if (lastPropValueRef.current !== value) {
    lastPropValueRef.current = value;
    if (stateRef.current.text !== value) {
      stateRef.current = { text: value, cursor: value.length };
    }
  }

  const commit = useCallback((next: EditorState) => {
    const prev = stateRef.current;
    if (prev.text === next.text && prev.cursor === next.cursor) return;
    stateRef.current = next;
    if (prev.text !== next.text) {
      lastPropValueRef.current = next.text;
      onChangeRef.current(next.text);
    }
    setTick((tick) => tick + 1);
  }, []);

  const handlePaste = useCallback((raw: string) => {
    const cleaned = sanitizePastedText(raw, multiline);
    if (!cleaned) return;
    commit(insertText(stateRef.current, cleaned));
  }, [commit, multiline]);

  useEffect(() => {
    if (!isActive) return undefined;
    pasteTargetRef.current = handlePaste;
    return () => {
      if (pasteTargetRef.current === handlePaste) pasteTargetRef.current = null;
    };
  }, [isActive, pasteTargetRef, handlePaste]);

  useInput((input, key) => {
    const result = reducePromptKey(stateRef.current, input, key, { multiline });
    if (!result) return;
    if (result.kind === "submit") {
      onSubmitRef.current?.(result.value);
      return;
    }
    commit(result.state);
  }, { isActive });

  const text = stateRef.current.text;
  const cursor = clampCursor(text, stateRef.current.cursor);
  const starts = graphemeStarts(text);
  const gIndex = cursor >= text.length
    ? starts.length
    : Math.max(0, starts.findIndex((start) => start === cursor));

  let body: React.ReactNode;
  if (text.length === 0) {
    if (placeholder.length > 0) {
      const chars = [...placeholder];
      body = (
        <>
          <Text inverse>{chars[0]}</Text>
          <Text dimColor>{chars.slice(1).join("")}</Text>
        </>
      );
    } else {
      body = <Text inverse>{" "}</Text>;
    }
  } else if (mask) {
    const m = mask[0] ?? "*";
    const before = m.repeat(gIndex);
    const remaining = starts.length - gIndex;
    const after = remaining > 0 ? m.repeat(remaining - 1) : "";
    const cursorGlyph = remaining > 0 ? m : " ";
    body = (
      <>
        {before}
        <Text inverse>{cursorGlyph}</Text>
        {after}
      </>
    );
  } else if (cursor >= text.length) {
    body = (
      <>
        {text}
        <Text inverse>{" "}</Text>
      </>
    );
  } else {
    const currentChar = text.slice(cursor, starts[gIndex + 1] ?? text.length);
    const after = text.slice(starts[gIndex + 1] ?? text.length);
    body = currentChar === "\n"
      ? (
          <>
            {text.slice(0, cursor)}
            <Text inverse>{" "}</Text>
            {"\n"}
            {after}
          </>
        )
      : (
          <>
            {text.slice(0, cursor)}
            <Text inverse>{currentChar}</Text>
            {after}
          </>
        );
  }

  return <Text wrap={wrap}>{body}</Text>;
}
