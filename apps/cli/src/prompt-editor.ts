import type { Key } from "ink";

export type EditorState = {
  text: string;
  cursor: number;
};

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

export function graphemeStarts(text: string): number[] {
  const starts: number[] = [];
  for (const segment of segmenter.segment(text)) starts.push(segment.index);
  return starts;
}

function prevBoundary(text: string, cursor: number): number {
  const at = clampCursor(text, cursor);
  let previous = 0;
  for (const start of graphemeStarts(text)) {
    if (start >= at) break;
    previous = start;
  }
  return previous;
}

function nextBoundary(text: string, cursor: number): number {
  const at = clampCursor(text, cursor);
  for (const start of graphemeStarts(text)) {
    if (start > at) return start;
  }
  return text.length;
}

export function moveCursor(state: EditorState, nextCursor: number): EditorState {
  const cursor = clampCursor(state.text, nextCursor);
  if (cursor === state.cursor) return state;
  return { text: state.text, cursor };
}

export function moveByGraphemes(state: EditorState, delta: number): EditorState {
  let cursor = state.cursor;
  const steps = Math.abs(Math.trunc(delta));
  for (let i = 0; i < steps; i += 1) {
    cursor = delta < 0 ? prevBoundary(state.text, cursor) : nextBoundary(state.text, cursor);
  }
  return moveCursor(state, cursor);
}

function isWordChar(char: string): boolean {
  return /[\p{L}\p{N}_]/u.test(char);
}

function wordBoundaryOffset(text: string, cursor: number, direction: -1 | 1): number {
  const segments = [...segmenter.segment(text)];
  const indexOfOffset = (offset: number) => segments.findIndex((s) => s.index === offset);

  if (direction < 0) {
    let index = segments.findLastIndex((s) => s.index < cursor);
    if (index < 0) return 0;
    while (index > 0 && !isWordChar(segments[index]!.segment.trim() || " ")) {
      index -= 1;
    }
    while (index > 0 && isWordChar(segments[index - 1]!.segment)) {
      index -= 1;
    }
    return segments[index]!.index;
  }

  const at = indexOfOffset(cursor);
  let index = at < 0 ? segments.length : at;
  while (index < segments.length && isWordChar(segments[index]!.segment)) index += 1;
  while (index < segments.length && !isWordChar(segments[index]!.segment) && segments[index]!.segment.trim() === "") index += 1;
  return index < segments.length ? segments[index]!.index : text.length;
}

export function moveByWords(state: EditorState, direction: -1 | 1): EditorState {
  return moveCursor(state, wordBoundaryOffset(state.text, state.cursor, direction));
}

export function lineStartOffset(text: string, cursor: number): number {
  const at = clampCursor(text, cursor);
  if (at === 0) return 0;
  return text.lastIndexOf("\n", at - 1) + 1;
}

export function lineEndOffset(text: string, cursor: number): number {
  const index = text.indexOf("\n", clampCursor(text, cursor));
  return index === -1 ? text.length : index;
}

export function insertText(state: EditorState, insertion: string): EditorState {
  if (!insertion) return state;
  const cursor = clampCursor(state.text, state.cursor);
  return {
    text: state.text.slice(0, cursor) + insertion + state.text.slice(cursor),
    cursor: cursor + insertion.length,
  };
}

export function deleteRange(state: EditorState, start: number, end: number): EditorState {
  const from = clampCursor(state.text, Math.min(start, end));
  const to = clampCursor(state.text, Math.max(start, end));
  if (from === to) return state;
  return {
    text: state.text.slice(0, from) + state.text.slice(to),
    cursor: from,
  };
}

export function deletePreviousGrapheme(state: EditorState): EditorState {
  return deleteRange(state, prevBoundary(state.text, state.cursor), state.cursor);
}

export function deleteNextGrapheme(state: EditorState): EditorState {
  return deleteRange(state, state.cursor, nextBoundary(state.text, state.cursor));
}

export function deletePreviousWord(state: EditorState): EditorState {
  return deleteRange(state, wordBoundaryOffset(state.text, state.cursor, -1), state.cursor);
}

export function deleteNextWord(state: EditorState): EditorState {
  return deleteRange(state, state.cursor, wordBoundaryOffset(state.text, state.cursor, 1));
}

export function sanitizePastedText(raw: string, multiline: boolean): string {
  const withoutAnsi = raw.replace(
    // eslint-disable-next-line no-control-regex
    /(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_])/g,
    "",
  );
  let text = withoutAnsi.replace(/\r\n?/g, "\n");
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
  text = text.replace(/\t/g, "  ");
  if (!multiline) text = text.replace(/\n+/g, " ");
  return text;
}

export type PromptKeyResult =
  | { kind: "edit"; state: EditorState }
  | { kind: "submit"; value: string }
  | null;

function insertNewline(state: EditorState): PromptKeyResult {
  const next = insertText(state, "\n");
  return { kind: "edit", state: next };
}

export function reducePromptKey(
  state: EditorState,
  input: string,
  key: Key,
  options: { multiline?: boolean } = {},
): PromptKeyResult {
  const multiline = options.multiline === true;
  const at = clampCursor(state.text, state.cursor);
  const current: EditorState = at === state.cursor ? state : { text: state.text, cursor: at };

  if (key.eventType === "release") return null;
  if (key.ctrl && input === "c") return null;
  if (key.escape || key.tab || key.upArrow || key.downArrow) return null;

  if (key.return) {
    if (multiline && (key.meta || key.shift)) return insertNewline(current);
    return { kind: "submit", value: current.text };
  }
  if (input === "\n" && (key.ctrl || !key.meta)) {
    return multiline ? insertNewline(current) : null;
  }

  if (key.leftArrow) {
    return { kind: "edit", state: key.meta || key.ctrl ? moveByWords(current, -1) : moveByGraphemes(current, -1) };
  }
  if (key.rightArrow) {
    return { kind: "edit", state: key.meta || key.ctrl ? moveByWords(current, 1) : moveByGraphemes(current, 1) };
  }
  if (key.home) return { kind: "edit", state: moveCursor(current, multiline ? lineStartOffset(current.text, current.cursor) : 0) };
  if (key.end) return { kind: "edit", state: moveCursor(current, multiline ? lineEndOffset(current.text, current.cursor) : current.text.length) };

  if (key.backspace) {
    return {
      kind: "edit",
      state: key.meta || key.ctrl ? deletePreviousWord(current) : deletePreviousGrapheme(current),
    };
  }
  if (key.delete) {
    return {
      kind: "edit",
      state: key.ctrl ? deleteNextWord(current) : deleteNextGrapheme(current),
    };
  }

  if (key.ctrl) {
    switch (input) {
      case "a":
        return { kind: "edit", state: moveCursor(current, multiline ? lineStartOffset(current.text, current.cursor) : 0) };
      case "e":
        return { kind: "edit", state: moveCursor(current, multiline ? lineEndOffset(current.text, current.cursor) : current.text.length) };
      case "u":
        return { kind: "edit", state: deleteRange(current, multiline ? lineStartOffset(current.text, current.cursor) : 0, current.cursor) };
      case "k":
        return { kind: "edit", state: deleteRange(current, current.cursor, multiline ? lineEndOffset(current.text, current.cursor) : current.text.length) };
      case "w":
        return { kind: "edit", state: deletePreviousWord(current) };
      case "b":
        return { kind: "edit", state: moveByGraphemes(current, -1) };
      case "f":
        return { kind: "edit", state: moveByGraphemes(current, 1) };
      case "j":
        return multiline ? insertNewline(current) : null;
      default:
        return null;
    }
  }

  if (key.meta) {
    switch (input) {
      case "b":
        return { kind: "edit", state: moveByWords(current, -1) };
      case "f":
        return { kind: "edit", state: moveByWords(current, 1) };
      case "d":
        return { kind: "edit", state: deleteNextWord(current) };
      default:
        return null;
    }
  }

  if (!input) return null;
  const cleaned = sanitizePastedText(input, multiline);
  if (!cleaned) return null;
  return { kind: "edit", state: insertText(current, cleaned) };
}
