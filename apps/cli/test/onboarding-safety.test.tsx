import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OnboardingResult } from "@cooper/host";
import { probeEndpoint } from "@cooper/host";
import { OnboardingApp, runOnboardingWithWarnings } from "../src/onboarding.js";

vi.mock("@cooper/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...host,
    probeEndpoint: vi.fn(async () => ({ ok: true as const })),
  };
});

const probeMock = vi.mocked(probeEndpoint);

function makeStreams() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 30 });
  const stderr = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  return {
    stdin, stdout, stderr,
    clear() { output = ""; },
    text: () => stripVTControlCharacters(output),
  };
}

const cleanups: (() => Promise<void>)[] = [];

async function mountWizard(existing: Partial<OnboardingResult>, onDone: (result: OnboardingResult | null) => void) {
  const s = makeStreams();
  const app = render(<OnboardingApp existing={existing} onDone={onDone} />, {
    stdin: s.stdin, stdout: s.stdout, stderr: s.stderr,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  let exited = false;
  const exitPromise = app.waitUntilExit().then(() => { exited = true; });
  const cleanup = async () => {
    try { app.unmount(); } catch { /* already unmounted */ }
    await exitPromise;
  };
  cleanups.push(cleanup);

  await vi.waitFor(() => expect(s.text()).toContain("Complete the provider settings"), { timeout: 2000 });

  const step = async (seq: string, expected?: string | RegExp): Promise<string> => {
    s.clear();
    s.stdin.write(seq);
    if (expected !== undefined) {
      await vi.waitFor(() => {
        const text = s.text();
        const ok = typeof expected === "string" ? text.includes(expected) : expected.test(text);
        if (!ok) throw new Error(`Expected ${String(expected)} after input ${JSON.stringify(seq)}; got:\n${text}`);
      }, { timeout: 2000, interval: 15 });
    }
    // Outlast Ink's 20ms lone-escape flush and let TextInput's useEffect-based
    // input subscriptions attach after a step commit before sending the next key.
    await new Promise((resolve) => setTimeout(resolve, 120));
    return s.text();
  };

  return {
    ...s,
    step,
    exited: () => exited,
    waitExit: () => exitPromise,
  };
}

beforeEach(() => {
  probeMock.mockReset();
  probeMock.mockResolvedValue({ ok: true });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

describe("onboarding keyScope safety", () => {
  it("keeps prefilled apiKey when protocol was missing and user just completes protocol and re-Enters baseURL", async () => {
    const onDone = vi.fn();
    const w = await mountWizard(
      { baseURL: "https://gw.example/v1", apiKey: "sk-prefill-secret-abc", model: "model-x" },
      onDone,
    );

    await w.step("\r", "Which protocol does your endpoint speak?");
    await w.step("\r", "Model name (as your endpoint expects it):");
    await w.step("\r", "Total context window in tokens");
    await w.step("\r", "Base URL:");
    const keyFrame = await w.step("\r", "API key (input hidden):");
    expect(keyFrame).toContain("Enter keeps the pre-filled key");
    expect(keyFrame).not.toContain("sk-prefill-secret-abc");

    await w.step("\r", "Model listing succeeded.");
    expect(probeMock).toHaveBeenCalledTimes(1);
    expect(probeMock).toHaveBeenCalledWith("openai-chat", "https://gw.example/v1", "sk-prefill-secret-abc");

    await w.step("\r");
    await w.waitExit();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone.mock.calls[0]![0]).toMatchObject({
      protocol: "openai-chat",
      model: "model-x",
      baseURL: "https://gw.example/v1",
      apiKey: "sk-prefill-secret-abc",
    });
  });

  it("clears prefilled apiKey only when user explicitly changes protocol or baseURL", async () => {
    const onDone1 = vi.fn();
    const w1 = await mountWizard(
      { baseURL: "https://gw.example/v1", apiKey: "sk-old-key", model: "m1" },
      onDone1,
    );
    await w1.step("\r", "Which protocol does your endpoint speak?");
    await w1.step("\x1b[B"); // ArrowDown to anthropic-messages
    await w1.step("\r", "Model name");
    await w1.step("\r", "Total context window");
    await w1.step("\r", "Base URL:");
    const keyFrame = await w1.step("\r", "API key (input hidden):");
    expect(keyFrame).toContain("Enter checks access to the models endpoint");
    expect(keyFrame).not.toContain("Enter keeps the pre-filled key");
    await w1.step("sk-new-key");
    await w1.step("\r", "Model listing succeeded.");
    expect(probeMock).toHaveBeenLastCalledWith("anthropic-messages", "https://gw.example/v1", "sk-new-key");
    expect(w1.text()).not.toContain("sk-old-key");

    // Changing baseURL away from the existing value also clears the prefilled key.
    const w2 = await mountWizard(
      { protocol: "openai-chat", baseURL: "https://gw.example/v1", apiKey: "sk-old-key2", model: "m1" },
      vi.fn(),
    );
    await w2.step("\r", "Which protocol");
    await w2.step("\r", "Model name");
    await w2.step("\r", "Total context window");
    await w2.step("\r", "Base URL:");
    await w2.step("/other");
    const baseFrame = await w2.step("\r", "API key (input hidden):");
    expect(baseFrame).not.toContain("Enter keeps the pre-filled key");
    await w2.step("sk-new-key-2");
    await w2.step("\r", "Model listing succeeded.");
    expect(probeMock).toHaveBeenLastCalledWith("openai-chat", "https://gw.example/v1/other", "sk-new-key-2");
  });
});

describe("onboarding Esc navigation", () => {
  it("Esc on step 2 returns to step 1 without quitting or calling onDone", async () => {
    const onDone = vi.fn();
    const w = await mountWizard({}, onDone);
    await w.step("\r", "Which protocol does your endpoint speak?");
    const backFrame = await w.step("\x1b", "Complete the provider settings");
    expect(backFrame).toContain("Complete the provider settings");
    expect(w.exited()).toBe(false);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("Esc walks back through later steps preserving model, baseURL, and apiKey answers", async () => {
    const onDone = vi.fn();
    const w = await mountWizard(
      { protocol: "openai-chat", model: "keep-model", baseURL: "https://gw.example/v1", apiKey: "sk-keep-answer" },
      onDone,
    );
    await w.step("\r", "Which protocol");
    await w.step("\r", "Model name");
    await w.step("\r", "Total context window");
    await w.step("\r", "Base URL:");
    await w.step("\r", "API key (input hidden):");

    await w.step("\x1b", "Base URL:");
    await w.step("\x1b", "Total context window");
    const modelFrame = await w.step("\x1b", "Model name");
    expect(modelFrame).toContain("keep-model");
    await w.step("\x1b", "Which protocol");
    await w.step("\x1b", "Complete the provider settings");
    expect(onDone).not.toHaveBeenCalled();
    expect(w.exited()).toBe(false);
  });

  it("first-step single Esc only shows a hint; two spaced Esc presses cancel cleanly", async () => {
    const onDone = vi.fn();
    const w = await mountWizard({}, onDone);

    const firstEsc = await w.step("\x1b", "Press Esc again");
    expect(firstEsc).toContain("Press Esc again");
    expect(onDone).not.toHaveBeenCalled();
    expect(w.exited()).toBe(false);

    // Leaving welcome resets the pending double-Esc state.
    await w.step("\r", "Which protocol");
    await w.step("\x1b", "Complete the provider settings");
    const againSingle = await w.step("\x1b", "Press Esc again");
    expect(againSingle).toContain("Press Esc again");
    expect(onDone).not.toHaveBeenCalled();

    // Second distinct Esc within window cancels via onDone(null) and exits Ink cleanly.
    w.stdin.write("\x1b");
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith(null), { timeout: 2000 });
    await w.waitExit();
  });

  it("pressing another non-Esc key on welcome clears the pending Esc hint without quitting", async () => {
    const onDone = vi.fn();
    const w = await mountWizard({}, onDone);
    await w.step("\x1b", "Press Esc again");

    const afterOtherKey = await w.step("x", "Complete the provider settings");
    expect(afterOtherKey).not.toContain("Press Esc again");
    expect(w.exited()).toBe(false);
    expect(onDone).not.toHaveBeenCalled();

    // Since the timer also reset, a following single Esc only shows the hint again.
    await w.step("\x1b", "Press Esc again");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("a single coalesced double-Esc chunk (\\x1b\\x1b) never quits on the first step", async () => {
    const onDone = vi.fn();
    const w = await mountWizard({}, onDone);
    w.clear();
    w.stdin.write("\x1b\x1b");
    await vi.waitFor(() => expect(stripVTControlCharacters(w.text())).toContain("Press Esc again"), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(onDone).not.toHaveBeenCalled();
    expect(w.exited()).toBe(false);
  });
});

describe("runOnboardingWithWarnings", () => {
  const incomplete = {
    settings: { baseURL: "https://gw.example/v1", apiKey: "sk-hidden" },
    warnings: ["first config warning", "second config warning"],
  };

  it("prints warnings via console.error before starting the onboarding render in a TTY", async () => {
    const order: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      order.push(`stderr:${String(args[0])}`);
    });
    const chosen: OnboardingResult = {
      protocol: "openai-chat", model: "m", apiKey: "sk-hidden", baseURL: "https://gw.example/v1",
    };
    const run = vi.fn(async (settings: Partial<OnboardingResult>) => {
      order.push("ink-render");
      expect(settings).toEqual(incomplete.settings);
      return chosen;
    });

    const result = await runOnboardingWithWarnings(incomplete, { isTTY: true, run });
    expect(result).toBe(chosen);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(order).toEqual([
      "stderr:warning: first config warning",
      "stderr:warning: second config warning",
      "ink-render",
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not print warnings from this helper outside a TTY", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn(async () => null);
    await expect(runOnboardingWithWarnings(incomplete, { isTTY: false, run })).resolves.toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
