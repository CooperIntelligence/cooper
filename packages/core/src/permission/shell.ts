export type ShellFlavor = "posix" | "powershell" | "cmd";

export type ShellAnalysis =
  | { analyzable: true; segments: string[] }
  | { analyzable: false; reason: string };

const posixKeywords = new Set([
  "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done",
  "case", "esac", "in", "select", "function",
]);
const powershellKeywords = new Set([
  "if", "else", "elseif", "foreach", "for", "while", "do", "until", "switch",
  "try", "catch", "finally", "function", "filter", "class", "enum", "using",
  "begin", "process", "end", "param", "trap",
]);
const cmdKeywords = new Set(["call", "for", "if", "goto", "setlocal", "endlocal"]);
const refusedCommands = new Set([
  "sh", "bash", "dash", "zsh", "ksh", "fish", "csh", "tcsh", "pwsh",
  "powershell", "cmd", "node", "deno", "bun", "python", "python3", "perl",
  "ruby", "php", "lua", "tclsh", "osascript", "eval", "exec", "xargs", "iex",
  "Invoke-Expression", "Start-Process", "Start-Job", "wsl", "ssh", "sudo",
  "cd", "pushd", "popd", "export", "unset", "source", ".", "alias", "unalias",
  "set", "shopt", "hash", "trap", "umask", "Set-Location", "Set-Item",
  "Set-Variable", "Remove-Variable", "New-Variable", "Import-Module", "chdir",
  "setx", "start",
]);
const windowsRefusedCommands = new Set(
  Array.from(refusedCommands, (name) => name.toLowerCase()),
);
const posixWrappers = new Set(["!", "time", "nohup", "command", "builtin", "env"]);
const findActions = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

type Quote = "'" | '"' | undefined;

function startsQuote(character: string, flavor: ShellFlavor): character is "'" | '"' {
  return character === '"' || (character === "'" && flavor !== "cmd");
}

function escapesNext(character: string, next: string | undefined, quote: Quote, flavor: ShellFlavor): boolean {
  return flavor === "posix" && character === "\\" && (
    quote === undefined || (quote === '"' && next !== undefined && '"\\$`'.includes(next))
  );
}

function separatorWidth(character: string, next: string | undefined): number {
  if (character === "|" || character === "&") return character === next ? 2 : 1;
  return character === ";" || character === "\n" ? 1 : 0;
}

function atTokenBoundary(character: string | undefined): boolean {
  return character === undefined || /\s/.test(character) || separatorWidth(character, undefined) > 0;
}

function* segmentWords(segment: string, flavor: ShellFlavor): Generator<
  { start: number; raw: string; value: string }, void
> {
  let start = 0;
  let value = "";
  let quote: Quote;

  for (let index = 0; index < segment.length; index++) {
    const character = segment.charAt(index);
    const next = segment[index + 1];
    if (escapesNext(character, next, quote, flavor)) {
      if (next !== undefined && next !== "\n") value += next;
      index++;
    } else if (quote !== undefined) {
      if (character !== quote) {
        value += character;
      } else if (flavor === "powershell" && next === quote) {
        value += quote;
        index++;
      } else {
        quote = undefined;
      }
    } else if (startsQuote(character, flavor)) {
      quote = character;
    } else if (/\s/.test(character)) {
      if (start < index) yield { start, raw: segment.slice(start, index), value };
      start = index + 1;
      value = "";
    } else {
      value += character;
    }
  }

  if (start < segment.length) yield { start, raw: segment.slice(start), value };
}

function posixBasename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

function inspectSegment(segment: string, flavor: ShellFlavor): { segment: string } | { reason: string } {
  const tokens = segmentWords(segment, flavor);
  let word = tokens.next().value;

  if (flavor === "posix") {
    while (word) {
      const wrapper = posixBasename(word.value);
      if (!posixWrappers.has(wrapper)) break;
      word = tokens.next().value;
      if (word?.value.startsWith("-") || (wrapper === "env" && word && assignment.test(word.value))) {
        return { reason: "Wrapper options or environment assignments" };
      }
    }
    const rawWord = word?.raw.replace(/\\\n/g, "");
    if (rawWord && assignment.test(rawWord)) return { reason: "Environment assignment" };
    if (rawWord && posixKeywords.has(rawWord)) return { reason: "POSIX block keyword" };
  }

  if (!word) return { segment: "" };
  const name = flavor === "posix"
    ? posixBasename(word.value)
    : word.value.slice(Math.max(word.value.lastIndexOf("/"), word.value.lastIndexOf("\\")) + 1)
      .toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/, "");

  if (flavor === "powershell" && powershellKeywords.has(word.value.toLowerCase())) {
    return { reason: "PowerShell block keyword" };
  }
  if (flavor === "cmd" && cmdKeywords.has(name)) {
    return { reason: "cmd block keyword" };
  }
  if ((flavor === "posix" ? refusedCommands : windowsRefusedCommands).has(name)) {
    return { reason: "Command can execute indirectly or change shell state" };
  }
  if (name === "find") {
    for (const argument of tokens) {
      if (findActions.has(argument.value)) return { reason: "Find can execute another command" };
    }
  }
  return { segment: segment.slice(word.start).trim() };
}

export function analyzeShell(command: string, flavor: ShellFlavor): ShellAnalysis {
  const rawSegments: string[] = [];
  let start = 0;
  let quote: Quote;

  for (let index = 0; index < command.length; index++) {
    const character = command.charAt(index);
    const next = command[index + 1];

    if (escapesNext(character, next, quote, flavor)) {
      if (next === undefined) return { analyzable: false, reason: "Unfinished escape" };
      index++;
      continue;
    }
    if (flavor === "cmd" && ("%!".includes(character) || (quote === undefined && "^()'".includes(character)))) {
      return { analyzable: false, reason: "Unsupported cmd syntax" };
    }
    if (quote !== undefined) {
      if (character === quote) {
        quote = undefined;
      } else if (quote === '"' && flavor !== "cmd" && (character === "$" || character === "`")) {
        return { analyzable: false, reason: "Expansion or substitution in double quotes" };
      }
      continue;
    }
    if (startsQuote(character, flavor)) {
      quote = character;
      continue;
    }

    if (character === "`" || (character === "$" && (flavor !== "cmd" || next === "(" || next === "{"))) {
      return { analyzable: false, reason: "Expansion or substitution" };
    }
    if (character === "<" || character === ">") {
      return { analyzable: false, reason: "Redirection" };
    }
    if (flavor !== "cmd" && "(){}".includes(character)) {
      return { analyzable: false, reason: "Shell control syntax" };
    }

    const width = separatorWidth(character, next);
    if (flavor === "powershell") {
      if (character === "@" || (character === "&" && width === 1)) {
        return { analyzable: false, reason: "PowerShell call or script syntax" };
      }
      if (character === "-" && command.startsWith("--%", index) &&
        atTokenBoundary(command[index - 1]) && atTokenBoundary(command[index + 3])) {
        return { analyzable: false, reason: "PowerShell stop-parsing token" };
      }
    }
    if (width > 0) {
      rawSegments.push(command.slice(start, index));
      index += width - 1;
      start = index + 1;
    }
  }

  if (quote !== undefined) return { analyzable: false, reason: "Unterminated quote" };
  rawSegments.push(command.slice(start));

  const segments: string[] = [];
  for (const rawSegment of rawSegments) {
    const result = inspectSegment(rawSegment, flavor);
    if ("reason" in result) return { analyzable: false, reason: result.reason };
    if (result.segment) segments.push(result.segment);
  }
  return { analyzable: true, segments };
}
