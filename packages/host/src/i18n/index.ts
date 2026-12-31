import { en, type I18nKey } from "./en.js";
import { zh } from "./zh.js";

export type { I18nKey } from "./en.js";
export { en } from "./en.js";
export { zh } from "./zh.js";

export const LANGUAGES = ["zh", "en"] as const;
/** Closed set of shipped UI languages. */
export type Language = (typeof LANGUAGES)[number];
export type LanguageSetting = "auto" | Language;
export const LANGUAGE_SETTINGS: readonly LanguageSetting[] = ["auto", "zh", "en"];

export type TranslateParams = Record<string, string | number>;
export type TranslateFn = (key: I18nKey, params?: TranslateParams) => string;

export function isLanguageSetting(value: unknown): value is LanguageSetting {
  return value === "auto" || value === "zh" || value === "en";
}

function isNeutralLocaleTag(tag: string): boolean {
  const normalized = tag.trim().toLowerCase();
  return normalized === "" || normalized === "c" || normalized === "posix" || normalized.startsWith("c.");
}

/**
 * Pure locale resolution: explicit `zh`/`en` win; `auto` maps Chinese locale tags
 * to `zh` and every other (or missing/neutral C/POSIX) tag to `en`.
 */
export function resolveLocale(preference: LanguageSetting, systemLocale?: string): Language {
  if (preference !== "auto") return preference;
  const tag = systemLocale?.trim();
  if (!tag || isNeutralLocaleTag(tag)) return "en";
  const normalized = tag.replace(/_/g, "-").toLowerCase();
  const primary = normalized.split("-")[0];
  return primary === "zh" ? "zh" : "en";
}

/**
 * Resolve a system locale tag from POSIX env vars and Intl's default locale.
 * Pure inputs keep this usable from any host without hidden process state.
 */
export function systemLocaleFrom(
  env: Record<string, string | undefined>,
  intlLocale: string,
): string {
  for (const candidate of [env.LC_ALL, env.LC_MESSAGES, env.LANG]) {
    if (candidate && !isNeutralLocaleTag(candidate)) return candidate;
  }
  return isNeutralLocaleTag(intlLocale) ? "en-US" : intlLocale;
}

function interpolate(template: string, params?: TranslateParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}

export function t(locale: Language, key: I18nKey, params?: TranslateParams): string {
  const table: Record<I18nKey, string> = locale === "zh" ? zh : en;
  return interpolate(table[key] ?? en[key], params);
}

export function createTranslator(locale: Language): TranslateFn {
  return (key, params) => t(locale, key, params);
}

/** Display name for a preference setting in the given UI locale. */
export function languageSettingLabel(setting: LanguageSetting, uiLocale: Language): string {
  if (setting === "zh") return "中文";
  if (setting === "en") return "English";
  return t(uiLocale, "language.autoLabel");
}
