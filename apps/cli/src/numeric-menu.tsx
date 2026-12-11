import React, { useState } from "react";
import { Text, useInput } from "ink";
import { wrapPreviewText } from "./preview.js";

export type NumericMenuOption = {
  number: string;
  label: string;
};

function menuText(options: readonly NumericMenuOption[], selected: number | null): string {
  return options
    .map((option, index) => `${selected === index ? "> " : ""}${option.number} ${option.label}`)
    .join(" · ");
}

export function numericMenuLineCount(
  options: readonly NumericMenuOption[],
  width: number,
  hint: string,
): number {
  const menuLines = [null, ...options.map((_, index) => index)]
    .map((selected) => wrapPreviewText(menuText(options, selected), width).length);
  return Math.max(1, ...menuLines)
    + (hint === "" ? 0 : wrapPreviewText(hint, width).length);
}

type NumericMenuConfig = {
  options: readonly NumericMenuOption[];
  width: number;
  hint: string;
  onChoose: (index: number) => void;
  onEscape: () => void;
  onInterrupt: () => void;
  onBrowse?: (direction: -1 | 1) => void;
};

/**
 * Shared numeric menu input and controls for confirmation panels.
 *
 * Normalize before matching so CJK full-width digits (`１`) behave like
 * ASCII digits. Only a single normalized character can trigger a shortcut;
 * paste/IME input with multiple characters is ignored.
 */
export function useNumericMenu({
  options,
  width,
  hint,
  onChoose,
  onEscape,
  onInterrupt,
  onBrowse,
}: NumericMenuConfig) {
  const [selected, setSelected] = useState<number | null>(null);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      setSelected(null);
      onInterrupt();
      return;
    }
    if ((key.ctrl || key.meta) && !key.escape) return;

    if (key.leftArrow || key.rightArrow) {
      onBrowse?.(key.leftArrow ? -1 : 1);
      return;
    }
    if (key.escape) {
      setSelected(null);
      onEscape();
      return;
    }
    if (key.upArrow || key.downArrow) {
      setSelected((current) => {
        if (current === null) return key.upArrow ? options.length - 1 : 0;
        const delta = key.upArrow ? -1 : 1;
        return (current + delta + options.length) % options.length;
      });
      return;
    }
    if (key.tab) {
      setSelected((current) => current === null ? 0 : (current + 1) % options.length);
      return;
    }
    if ((key.return || input === "\n") && selected !== null) {
      const index = selected;
      setSelected(null);
      onChoose(index);
      return;
    }

    const normalized = input.normalize("NFKC");
    if (normalized.length === 1) {
      const index = options.findIndex((option) => option.number === normalized);
      if (index >= 0) {
        setSelected(null);
        onChoose(index);
      }
    }
  });

  const controlLineCount = numericMenuLineCount(options, width, hint);

  const controls = (
    <>
      <Text wrap="wrap">
        {options.flatMap((option, index) => {
          const prefix = selected === index ? "> " : "";
          const segments = [
            { text: `${prefix}${option.number} ${option.label}`, selected: selected === index },
          ];
          if (index < options.length - 1) {
            segments.push({ text: " · ", selected: false });
          }
          return segments.map((segment, segmentIndex) => (
            <Text
              key={`${index}-${segmentIndex}`}
              color={segment.selected ? "cyan" : undefined}
              bold={segment.selected}
              dimColor={!segment.selected}
            >
              {segment.text}
            </Text>
          ));
        })}
      </Text>
      {hint === "" ? null : <Text dimColor wrap="wrap">{hint}</Text>}
    </>
  );

  return { selected, controls, controlLineCount };
}
