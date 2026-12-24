import type { Key } from "ink";
import { describe, expect, it } from "vitest";
import {
  insertText,
  moveByGraphemes,
  reducePromptKey,
  sanitizePastedText,
  type EditorState,
} from "../src/prompt-editor.js";

function key(overrides: Partial<Key> = {}): Key {
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageDown: false,
    pageUp: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    super: false,
    hyper: false,
    capsLock: false,
    numLock: false,
    ...overrides,
  };
}

function typeText(state: EditorState, text: string): EditorState {
  let current = state;
  for (const char of [...text]) {
    const result = reducePromptKey(current, char, key(), { multiline: true });
    if (result?.kind !== "edit") throw new Error(`Expected edit for ${char}`);
    current = result.state;
  }
  return current;
}

describe("prompt editor state machine", () => {
  it("never moves the cursor past either end of the text", () => {
    let state: EditorState = { text: "abcd", cursor: 4 };
    for (let i = 0; i < 5; i += 1) {
      const result = reducePromptKey(state, "", key({ rightArrow: true }), { multiline: true });
      expect(result?.kind).toBe("edit");
      if (result?.kind === "edit") state = result.state;
      expect(state.cursor).toBe(4);
    }
    for (let i = 0; i < 8; i += 1) {
      const result = reducePromptKey(state, "", key({ leftArrow: true }), { multiline: true });
      if (result?.kind === "edit") state = result.state;
    }
    expect(state).toEqual({ text: "abcd", cursor: 0 });
  });

  it("applies sequential backspaces deterministically from state transitions", () => {
    let state: EditorState = { text: "hello world", cursor: 11 };
    for (let i = 0; i < 5; i += 1) {
      const result = reducePromptKey(state, "\x7f", key({ backspace: true }), {});
      if (result?.kind !== "edit") throw new Error("Expected edit");
      state = result.state;
    }
    expect(state).toEqual({ text: "hello ", cursor: 6 });
  });

  it("keeps emoji and multi-codepoint graphemes whole on movement and backspace", () => {
    let state = insertText({ text: "", cursor: 0 }, "😀😀");
    state = moveByGraphemes(state, -1);
    expect(state.cursor).toBe(2);

    let deleted: EditorState = { text: "😀😀", cursor: 4 };
    for (let i = 0; i < 2; i += 1) {
      const r = reducePromptKey(deleted, "\x7f", key({ backspace: true }), {});
      if (r?.kind === "edit") deleted = r.state;
    }
    expect(deleted).toEqual({ text: "", cursor: 0 });

    state = { text: "😀", cursor: 2 };
    const left = reducePromptKey(state, "", key({ leftArrow: true }), {});
    if (left?.kind !== "edit") throw new Error("Expected edit");
    const inserted = reducePromptKey(left.state, "X", key(), {});
    if (inserted?.kind !== "edit") throw new Error("Expected edit");
    expect(inserted.state.text).toBe("X😀");

    const family = "👨‍👩‍👧";
    let familyState = insertText({ text: "", cursor: 0 }, family);
    familyState = moveByGraphemes(familyState, -1);
    expect(familyState.cursor).toBe(0);
    const endFamily = moveByGraphemes(familyState, 1);
    expect(endFamily.cursor).toBe(family.length);
    const backspaceFamily = reducePromptKey(endFamily, "\x7f", key({ backspace: true }), {});
    expect(backspaceFamily).toEqual({ kind: "edit", state: { text: "", cursor: 0 } });
  });

  it("handles Ctrl/Alt keys without inserting their letter names", () => {
    const edit = (state: EditorState, input: string, k: Partial<Key>, multiline = true) => {
      const result = reducePromptKey(state, input, key(k), { multiline });
      return result?.kind === "edit" ? result.state : null;
    };

    expect(edit({ text: "hello", cursor: 5 }, "u", { ctrl: true }, false)).toEqual({ text: "", cursor: 0 });
    expect(edit({ text: "hello", cursor: 5 }, "w", { ctrl: true }, false)).toEqual({ text: "", cursor: 0 });
    expect(edit({ text: "abc", cursor: 3 }, "a", { ctrl: true })).toEqual({ text: "abc", cursor: 0 });
    expect(edit({ text: "abc", cursor: 0 }, "e", { ctrl: true })).toEqual({ text: "abc", cursor: 3 });
    expect(edit({ text: "abc", cursor: 1 }, "p", { ctrl: true })).toBeNull();
    expect(edit({ text: "abc", cursor: 1 }, "v", { ctrl: true })).toBeNull();
    expect(edit({ text: "foo bar", cursor: 7 }, "b", { meta: true })).toEqual({ text: "foo bar", cursor: 4 });
    expect(edit({ text: "abc", cursor: 3 }, "x", { meta: true })).toBeNull();
  });

  it("submits on plain Enter and inserts newlines via Ctrl+J, Shift+Enter and Alt+Enter in multiline", () => {
    const state = { text: "ab", cursor: 2 };
    expect(reducePromptKey(state, "\r", key({ return: true }), { multiline: true })).toEqual({ kind: "submit", value: "ab" });

    for (const result of [
      reducePromptKey(state, "\n", key({ ctrl: true }), { multiline: true }),
      reducePromptKey(state, "\r", key({ return: true, shift: true }), { multiline: true }),
      reducePromptKey(state, "\r", key({ return: true, meta: true }), { multiline: true }),
    ]) {
      expect(result).toEqual({ kind: "edit", state: { text: "ab\n", cursor: 3 } });
    }

    expect(reducePromptKey(state, "\n", key({ ctrl: true }), { multiline: false })).toBeNull();
  });

  it("resolves line start and end inside multiline text including a leading newline", () => {
    const leading = { text: "\nabc", cursor: 0 };
    const homeAtStart = reducePromptKey(leading, "", key({ home: true }), { multiline: true });
    expect(homeAtStart).toEqual({ kind: "edit", state: { text: "\nabc", cursor: 0 } });
    const secondLine = { text: "one\ntwo", cursor: 6 };
    const lineStart = reducePromptKey(secondLine, "a", key({ ctrl: true }), { multiline: true });
    expect(lineStart).toEqual({ kind: "edit", state: { text: "one\ntwo", cursor: 4 } });
  });

  it("ignores Kitty release events", () => {
    expect(reducePromptKey({ text: "", cursor: 0 }, "a", key({ eventType: "release" }), {})).toBeNull();
  });

  it("sanitizes pasted text, normalizes line endings and expands tabs", () => {
    expect(sanitizePastedText("a\r\nb\rc\tend", true)).toBe("a\nb\nc  end");
    expect(sanitizePastedText("a\r\nb", false)).toBe("a b");
    expect(sanitizePastedText("\x1b[2Jhello\x03\x1b]0;title\x07 world", true)).toBe("hello world");
  });
});
