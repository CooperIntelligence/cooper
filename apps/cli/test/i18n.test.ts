import { describe, expect, it } from "vitest";
import { parseSettings, resolveConfig, selectModelTier } from "@cooper/host";
import {
  en, isLanguageSetting, languageSettingLabel, resolveLocale, systemLocaleFrom, t, zh,
  type I18nKey,
} from "@cooper/host/i18n";
import { commandDescription } from "@cooper/host/commands";
import { BUILTIN_COMMANDS } from "@cooper/host/commands";
import { commandHelp, filterCommands, modeDescription, parseCommand } from "../src/commands.js";

function placeholders(text: string): string[] {
  return (text.match(/\{[a-zA-Z0-9_]+\}/g) ?? []).sort();
}

describe("UI dictionaries", () => {
  it("has non-empty Chinese copy for every English key with identical placeholders", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as I18nKey[]) {
      expect(typeof zh[key]).toBe("string");
      expect(zh[key].trim().length).toBeGreaterThan(0);
      expect(placeholders(zh[key]), key).toEqual(placeholders(en[key]));
      for (const text of [en[key], zh[key]]) {
        expect(text).not.toMatch(/[\u200b\ufeff]/u);
      }
    }
  });

  it("interpolates known parameters and leaves unknown placeholders literal", () => {
    expect(t("en", "ui.grantsCount", { count: 3 })).toBe("Grants · 3");
    expect(t("zh", "ui.grantsCount", { count: 3 })).toBe("授权 · 3");
    expect(t("zh", "approval.page", { current: 1, pages: 4 })).toBe("第 1/4 页");
    expect(t("en", "approval.page", { current: 1 })).toBe("Page 1/{pages}");
    expect(t("zh", "language.changed", { name: "中文" })).toBe("界面语言已切换为中文。");
  });
});

describe("locale resolution", () => {
  it("honors explicit zh/en over system locale and resolves auto for Chinese only", () => {
    expect(resolveLocale("zh", "en-US")).toBe("zh");
    expect(resolveLocale("en", "zh-CN")).toBe("en");
    for (const tag of ["zh", "zh-CN", "zh_TW", "ZH-Hans-CN"]) {
      expect(resolveLocale("auto", tag), tag).toBe("zh");
    }
    for (const tag of ["en-US", "ja-JP", "fr-FR", "C", "POSIX", "C.UTF-8", "", undefined]) {
      expect(resolveLocale("auto", tag), String(tag)).toBe("en");
    }
  });

  it("reads POSIX locale env vars in precedence order and skips C/POSIX values", () => {
    expect(systemLocaleFrom({ LC_ALL: "zh_CN.UTF-8", LANG: "en_US.UTF-8" }, "en-US")).toBe("zh_CN.UTF-8");
    expect(systemLocaleFrom({ LC_ALL: "C.UTF-8", LC_MESSAGES: "zh_TW.UTF-8", LANG: "en_US.UTF-8" }, "en-US")).toBe("zh_TW.UTF-8");
    expect(systemLocaleFrom({ LC_ALL: "C", LANG: "C" }, "zh-CN")).toBe("zh-CN");
    expect(systemLocaleFrom({ LANG: "POSIX" }, "C.UTF-8")).toBe("en-US");
  });

  it("validates settings and labels", () => {
    expect(isLanguageSetting("auto")).toBe(true);
    expect(isLanguageSetting("fr")).toBe(false);
    expect(languageSettingLabel("zh", "en")).toBe("中文");
    expect(languageSettingLabel("en", "zh")).toBe("English");
    expect(languageSettingLabel("auto", "zh")).toBe("自动（跟随系统）");
  });
});

describe("config language field", () => {
  const base = {
    protocol: "openai-chat",
    model: "test-model",
    baseURL: "https://api.example.com/v1",
    apiKey: "secret",
  };

  it("parses, defaults, and tracks language source without warnings", () => {
    const defaulted = resolveConfig(parseSettings(base, "config.json"));
    expect(defaulted.language).toBe("auto");
    expect(defaulted.sources.language).toBe("default");
    expect(defaulted.settingsWarnings).toEqual([]);

    const zhConfig = resolveConfig(parseSettings({ ...base, language: "zh" }, "config.json"));
    expect(zhConfig.language).toBe("zh");
    expect(zhConfig.sources.language).toBe("config");
    expect(zhConfig.settingsWarnings).toEqual([]);

    expect(() => parseSettings({ ...base, language: "fr" }, "config.json")).toThrow(/language/);
  });

  it("survives tier selection and never changes model-facing prompt text", () => {
    const config = selectModelTier(resolveConfig(parseSettings({ ...base, language: "zh", context: { window: 300_000 }, modelTiers: { fast: { model: "fast-model" } } }, "config.json")), "fast");
    expect(config.language).toBe("zh");
    expect(config.sources.language).toBe("config");
    const enConfig = selectModelTier(
      resolveConfig(parseSettings({ ...base, language: "en", context: { window: 300_000 }, modelTiers: { fast: { model: "fast-model" } } }, "config.json")),
      "fast",
    );
    expect(enConfig.model).toBe(config.model);
    expect(config.language).not.toBe(enConfig.language);
  });
});

describe("localized commands", () => {
  it("registers /language with alias /lang and localizes descriptions on demand", () => {
    expect(BUILTIN_COMMANDS.some((spec) => spec.name === "language")).toBe(true);
    expect(parseCommand("/lang zh")).toEqual({ kind: "command", name: "language", args: "zh" });
    expect(parseCommand("/LANGUAGE")).toEqual({ kind: "command", name: "language", args: "" });

    const spec = filterCommands("/language")[0]!;
    expect(commandDescription(spec, (key, params) => t("zh", key, params))).toContain("界面语言");
    expect(commandDescription(spec, (key, params) => t("en", key, params))).toContain("UI language");

    const zhHelp = commandHelp("plan", "zh");
    expect(zhHelp).toContain("命令列表 · 当前模式：plan（只读）");
    expect(zhHelp).toContain("显示命令帮助");
    expect(zhHelp).toContain("/language");
    expect(zhHelp).not.toContain("show this help");

    expect(commandHelp("plan")).toContain("current mode: plan (read-only)");
    expect(modeDescription("auto", "zh")).toContain("审核");
    expect(modeDescription("plan")).toBe("plan (read-only)");
  });

  it("keeps tier command description templates working with explicit params", () => {
    const tierSpec = filterCommands("/fast")[0]!;
    const enText = commandDescription(tierSpec, (key, params) => t("en", key, params));
    const zhText = commandDescription(tierSpec, (key, params) => t("zh", key, params));
    expect(enText).toContain("Fast");
    expect(zhText).toContain("Fast");
    expect(zhText).toContain("切换");
  });
});
