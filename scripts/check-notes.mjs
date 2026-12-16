#!/usr/bin/env node
/**
 * Mechanical checks for the Agent Notes contract in `.agents/notes/README.md`.
 * Semantic quality stays a review question; this keeps the corpus structurally
 * honest: layout, headers, required sections, links, archive seal, and pairs.
 *
 * Usage: node scripts/check-notes.mjs [--baseline <git-ref>]
 * With --baseline, archived seal entries from that ref must still exist with
 * unchanged hashes (use the pre-change commit in CI).
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const notesRoot = path.join(repoRoot, ".agents", "notes");
const LIFECYCLES = ["proposed", "implemented", "rejected"];
const CLASSES = ["feature", "bug-fix", "simplification", "architecture", "process", "testing"];
const NOTE_NAME = /^(\d{4})-(\d{2})-(\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const COUNTERPART_NAME = /^(\d{4})-(\d{2})-(\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z]{2}(?:-[A-Za-z]{2,4})?)\.md$/;
const ARCHIVED_LINE = /^Archived:\s+(\d{4}-\d{2}-\d{2})$/;
const DATE_LINE = /^\d{4}-\d{2}-\d{2}$/;
const errors = [];

function fail(relative, message) {
  errors.push(`${relative}: ${message}`);
}

function isDirectory(entry) {
  try {
    return fs.statSync(entry).isDirectory();
  } catch {
    return false;
  }
}

function isFile(entry) {
  try {
    return fs.statSync(entry).isFile();
  } catch {
    return false;
  }
}

function readText(file) {
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

// Seals bind the note's text, not the checkout's line endings: a working tree
// with CRLF (autocrlf, stale checkout) must hash the same as the LF manifest.
function hashContent(content) {
  const text = typeof content === "string" ? content : content.toString("utf8");
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

function hashFile(file) {
  return hashContent(fs.readFileSync(file));
}

function validDate(value) {
  if (!DATE_LINE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function codeMask(lines) {
  const mask = new Array(lines.length).fill(false);
  let fence = null;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trimStart();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (fence === null) {
      if (marker !== undefined) {
        fence = marker;
        mask[index] = true;
      }
    } else {
      mask[index] = true;
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) {
        const rest = trimmed.slice(marker.length).trim();
        if (rest === "") fence = null;
      }
    }
  }
  return mask;
}

function headingsOutsideFences(lines, mask) {
  const result = [];
  for (const [index, line] of lines.entries()) {
    if (mask[index]) continue;
    const match = /^(#{2,6})\s+(.+?)\s*$/.exec(line);
    if (match) result.push({ level: match[1].length, text: match[2], line: index + 1 });
  }
  return result;
}

function stripInlineCode(text) {
  return text.replace(/`[^`\n]*`/g, "");
}

function collectLinks(text) {
  const links = [];
  const pattern = /!?\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const match of text.matchAll(pattern)) links.push(match[1].replace(/^<|>$/g, ""));
  return links;
}

function checkNote(lifecycle, cls, name, file, archived) {
  const relative = path.relative(repoRoot, file).split(path.sep).join("/");
  const text = readText(file);
  const lines = text.split("\n");
  const mask = codeMask(lines);

  const titleMatch = /^# Agent Note:\s+\S.*$/.exec(lines[0] ?? "");
  if (!titleMatch) fail(relative, "first line must be `# Agent Note: <title>`");
  if (lines[1] !== "") fail(relative, "line 2 must be blank");

  const statusLine = lines[2] ?? "";
  if (lifecycle === "proposed") {
    if (statusLine !== "Status: proposed") fail(relative, "line 3 must be `Status: proposed`");
  } else if (lifecycle === "rejected") {
    if (!/^Status: rejected — \S.*$/.test(statusLine)) {
      fail(relative, "line 3 must be `Status: rejected — <why>`");
    }
  } else {
    if (statusLine !== "Status: implemented") fail(relative, "line 3 must be `Status: implemented`");
  }

  let headerEnd = 3;
  if (archived) {
    const archivedMatch = ARCHIVED_LINE.exec(lines[3] ?? "");
    if (!archivedMatch) fail(relative, "line 4 must be `Archived: YYYY-MM-DD`");
    else {
      if (!validDate(archivedMatch[1])) fail(relative, "Archived date is not a valid date");
      const filenameDate = NOTE_NAME.exec(name)?.[0] !== undefined
        ? `${name.slice(0, 10)}` : "";
      if (filenameDate && archivedMatch[1] < filenameDate) {
        fail(relative, "Archived date may not predate the filename date");
      }
    }
    if (lines[4] !== "") fail(relative, "line 5 must be blank");
    headerEnd = 5;
  } else {
    if (lines[3] !== "") fail(relative, "line 4 must be blank");
  }

  let statusCount = 0;
  let archivedCount = 0;
  for (const [index, line] of lines.entries()) {
    if (mask[index]) continue;
    if (/^Status:/.test(line)) {
      statusCount += 1;
      if (index !== 2) fail(relative, `Status: appears again on line ${index + 1}`);
    }
    if (/^Archived:/.test(line)) {
      archivedCount += 1;
      if (!archived || index !== 3) fail(relative, `unexpected Archived: line ${index + 1}`);
    }
  }
  if (statusCount !== 1) fail(relative, "Status: line must appear exactly once");
  if (archived && archivedCount !== 1) fail(relative, "Archived: line must appear exactly once");

  const bodyStart = lines.findIndex((line, index) => index >= headerEnd && line.trim() !== "");
  if (bodyStart === -1) {
    fail(relative, "body is empty");
    return;
  }
  if (lines[bodyStart] !== "## Problem") {
    fail(relative, "body must open with `## Problem`");
  }

  const headings = headingsOutsideFences(lines, mask).filter(({ level }) => level === 2);
  const positions = new Map();
  for (const [index, heading] of headings.entries()) {
    if (!positions.has(heading.text)) positions.set(heading.text, index);
  }
  const requireSection = (heading) => {
    if (!positions.has(heading)) fail(relative, `missing required section \`## ${heading}\``);
  };
  const requireOrder = (...sections) => {
    let previous = -1;
    for (const section of sections) {
      const position = positions.get(section);
      if (position === undefined) continue;
      if (position < previous) fail(relative, `section \`## ${section}\` is out of order`);
      previous = position;
    }
  };

  requireSection("Problem");
  if (lifecycle === "proposed") {
    requireSection("Proposal");
    requireSection("Alternatives considered");
    requireSection("Acceptance criteria");
    requireSection("Risks");
    requireOrder("Problem", "Proposal", "Alternatives considered", "Acceptance criteria", "Risks");
  } else if (lifecycle === "implemented" || lifecycle === "archived") {
    // Archived notes are frozen implemented notes: they keep the implemented skeleton.
    requireSection("Decision");
    requireSection("Alternatives considered");
    requireSection("Consequences");
    requireOrder("Problem", "Decision", "Alternatives considered", "Consequences");
    for (const banned of ["Proposal", "Plan", "Migration plan", "Acceptance criteria"]) {
      if (positions.has(banned)) fail(relative, `implemented note may not contain \`## ${banned}\``);
    }
  } else {
    requireSection("Proposal");
    requireSection("Alternatives considered");
    requireOrder("Problem", "Proposal", "Alternatives considered");
  }

  if (!archived) {
    const prose = lines.map((line, index) => mask[index] ? "" : line).join("\n");
    for (const raw of collectLinks(stripInlineCode(prose))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("#") || raw.startsWith("/")) continue;
      const target = raw.split("#")[0].split("?")[0];
      if (target === "") continue;
      let decoded = target;
      try {
        decoded = decodeURIComponent(target);
      } catch {
        fail(relative, `invalid link encoding: ${raw}`);
        continue;
      }
      const resolved = path.resolve(path.dirname(file), decoded);
      if (!fs.existsSync(resolved)) fail(relative, `broken relative link: ${raw}`);
    }
  }
}

function checkClassDirectory(base, cls, manifestFiles, archived) {
  const dir = path.join(base, cls);
  const relativeDir = path.relative(repoRoot, dir).split(path.sep).join("/");
  if (!isDirectory(dir)) {
    fail(relativeDir, "class entry must be a directory");
    return;
  }
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const relative = path.relative(repoRoot, full).split(path.sep).join("/");
    if (!isFile(full)) {
      fail(relative, "class directories may contain only regular files");
      continue;
    }
    // Pairing records are validated when their translated counterpart is read.
    if (name.endsWith(".i18n.yaml")) continue;
    const counterpart = COUNTERPART_NAME.exec(name);
    const note = NOTE_NAME.exec(name);
    if (note === null && counterpart === null) {
      fail(relative, "filename must be `yyyy-mm-dd-topic-title.md`");
      continue;
    }
    const dateText = name.slice(0, 10);
    if (!validDate(dateText)) {
      fail(relative, "filename date is not a valid date");
      continue;
    }
    if (counterpart !== null) {
      const baseName = name.slice(0, -`.${counterpart[5]}.md`.length) + ".md";
      const baseFile = path.join(dir, baseName);
      const pairFile = path.join(dir, `${name.slice(0, -`.${counterpart[5]}.md`.length)}.i18n.yaml`);
      if (!isFile(baseFile)) {
        fail(relative, `translated counterpart is missing its source ${baseName}`);
        continue;
      }
      if (!isFile(pairFile)) {
        fail(relative, `translated counterpart is missing its pairing record ${path.basename(pairFile)}`);
        continue;
      }
      const pairBase = path.basename(pairFile).slice(0, -".i18n.yaml".length);
      const expectedTranslation = `${pairBase}.${counterpart[5]}.md`;
      if (name !== expectedTranslation) {
        fail(relative, `pairing record name does not match counterpart (expected ${expectedTranslation})`);
      }
      const sourceLines = readText(baseFile).split("\n");
      const translationLines = readText(full).split("\n");
      const sourceMask = codeMask(sourceLines);
      const translationMask = codeMask(translationLines);
      const sourceHeadings = headingsOutsideFences(sourceLines, sourceMask).map(({ level, text }) => `${level}:${text}`);
      const translationHeadings = headingsOutsideFences(translationLines, translationMask).map(({ level, text }) => `${level}:${text}`);
      if (JSON.stringify(sourceHeadings) !== JSON.stringify(translationHeadings)) {
        fail(relative, "translated counterpart headings do not mirror the source");
      }
      if (sourceLines[2] !== translationLines[2]) {
        fail(relative, "translated counterpart status does not match the source");
      }
      if (archived && sourceLines[3] !== translationLines[3]) {
        fail(relative, "translated counterpart Archived line does not match the source");
      }
      const recordText = readText(pairFile);
      if (recordText.trim() === "") {
        fail(relative, "pairing record is empty");
      } else {
        for (const part of [baseFile, full]) {
          const hash = hashFile(part);
          if (!recordText.includes(hash)) {
            fail(relative, `pairing record does not bind ${path.basename(part)}`);
          }
        }
      }
      continue;
    }
    const lifecycle = archived ? "archived" : path.relative(notesRoot, base).split(path.sep)[0];
    checkNote(lifecycle, cls, name, full, archived);
    if (archived) {
      const key = `${cls}/${name}`;
      const hash = `sha256:${hashFile(full)}`;
      const sealed = manifestFiles[key];
      if (sealed === undefined) fail(relative, `missing archived/manifest.json entry for ${key}`);
      else if (sealed !== hash) fail(relative, `archived hash mismatch for ${key}`);
    }
  }
}

function checkManifest(archivedRoot, baselineRef) {
  const manifestPath = path.join(archivedRoot, "manifest.json");
  const relative = path.relative(repoRoot, manifestPath).split(path.sep).join("/");
  if (!isFile(manifestPath)) {
    fail(relative, "missing archive manifest");
    return {};
  }
  let manifest;
  try {
    manifest = JSON.parse(readText(manifestPath));
  } catch {
    fail(relative, "manifest is not valid JSON");
    return {};
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    fail(relative, "manifest must be an object");
    return {};
  }
  if (manifest.version !== 1) fail(relative, "manifest version must be 1");
  if (manifest.files === null || typeof manifest.files !== "object" || Array.isArray(manifest.files)) {
    fail(relative, "manifest files must be an object");
    return {};
  }
  const files = manifest.files;
  for (const [key, value] of Object.entries(files)) {
    const slash = key.indexOf("/");
    const cls = slash === -1 ? "" : key.slice(0, slash);
    const name = slash === -1 ? "" : key.slice(slash + 1);
    if (!CLASSES.includes(cls)) fail(relative, `invalid class in manifest key ${key}`);
    if (!NOTE_NAME.test(name) || !validDate(name.slice(0, 10))) {
      fail(relative, `invalid note path in manifest key ${key}`);
    }
    if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) {
      fail(relative, `invalid hash for ${key}`);
    }
    const full = path.join(archivedRoot, cls, name);
    if (!isFile(full)) fail(relative, `manifest entry has no artifact: ${key}`);
  }

  if (baselineRef !== undefined && baselineRef !== "") {
    let baselineText;
    try {
      baselineText = execFileSync("git", ["show", `${baselineRef}:.agents/notes/archived/manifest.json`], {
        cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // A repository without a baseline manifest (initial adoption) has nothing to compare.
      baselineText = null;
    }
    if (baselineText !== null) {
      try {
        const baseline = JSON.parse(baselineText);
        for (const [key, value] of Object.entries(baseline.files ?? {})) {
          if (files[key] === value) continue;
          if (files[key] === undefined) {
            fail(relative, `existing entry disappeared: ${key}`);
            continue;
          }
          // A seal entry that was already wrong at baseline may be repaired
          // only when the frozen file bytes are identical in both revisions.
          let baselineBytes;
          try {
            baselineBytes = execFileSync("git", ["show", `${baselineRef}:.agents/notes/archived/${key}`], {
              cwd: repoRoot, stdio: ["ignore", "pipe", "ignore"],
            });
          } catch {
            fail(relative, `existing entry disappeared: ${key}`);
            continue;
          }
          const baselineActual = `sha256:${hashContent(baselineBytes)}`;
          const currentPath = path.join(archivedRoot, key);
          const currentActual = isFile(currentPath)
            ? `sha256:${hashFile(currentPath)}`
            : undefined;
          const repaired = value !== baselineActual && files[key] === currentActual && currentActual === baselineActual;
          if (!repaired) fail(relative, `existing entry changed or disappeared: ${key}`);
        }
      } catch {
        // Ignore a malformed baseline; the current manifest is checked above.
      }
    }
  }
  return files;
}

function checkLayout() {
  if (!isDirectory(notesRoot)) {
    fail(".agents/notes", "missing notes root");
    return;
  }
  const rootEntries = fs.readdirSync(notesRoot).sort();
  const allowedRoot = new Set(["README.md", "AGENTS.md", ...LIFECYCLES, "archived"]);
  for (const entry of rootEntries) {
    if (!allowedRoot.has(entry)) fail(`.agents/notes/${entry}`, "stray entry in notes root");
  }
  for (const file of ["README.md", "AGENTS.md"]) {
    if (!isFile(path.join(notesRoot, file))) fail(`.agents/notes/${file}`, "missing contract file");
  }
  if (rootEntries.includes("INDEX.md") || fs.existsSync(path.join(notesRoot, "INDEX.md"))) {
    fail(".agents/notes/INDEX.md", "INDEX.md is not allowed");
  }

  const manifestArg = process.argv.indexOf("--baseline");
  const baselineRef = manifestArg === -1 ? undefined : process.argv[manifestArg + 1];
  const archivedRoot = path.join(notesRoot, "archived");
  let manifestFiles = {};
  if (!isDirectory(archivedRoot)) {
    fail(".agents/notes/archived", "missing archived root");
  } else {
    manifestFiles = checkManifest(archivedRoot, baselineRef);
    const allowedArchived = new Set(["AGENTS.md", "manifest.json", ...CLASSES]);
    for (const entry of fs.readdirSync(archivedRoot)) {
      if (!allowedArchived.has(entry)) fail(`.agents/notes/archived/${entry}`, "stray entry in archive root");
    }
    if (!isFile(path.join(archivedRoot, "AGENTS.md"))) fail(".agents/notes/archived/AGENTS.md", "missing archive contract");
    for (const cls of CLASSES) {
      const dir = path.join(archivedRoot, cls);
      if (!fs.existsSync(dir)) continue;
      checkClassDirectory(archivedRoot, cls, manifestFiles, true);
    }
  }

  for (const lifecycle of LIFECYCLES) {
    const dir = path.join(notesRoot, lifecycle);
    if (!isDirectory(dir)) {
      fail(`.agents/notes/${lifecycle}`, "missing lifecycle directory");
      continue;
    }
    for (const entry of fs.readdirSync(dir)) {
      if (!CLASSES.includes(entry)) {
        fail(`.agents/notes/${lifecycle}/${entry}`, "only the six fixed classes are allowed");
        continue;
      }
      checkClassDirectory(dir, entry, {}, false);
    }
  }
}

checkLayout();
if (errors.length > 0) {
  console.error(`Agent Notes check failed with ${errors.length} error(s):`);
  for (const error of errors.sort()) console.error(`  - ${error}`);
  process.exit(1);
}
console.log("Agent Notes check passed.");
