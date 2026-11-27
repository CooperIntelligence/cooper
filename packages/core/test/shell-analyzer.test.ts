import { describe, expect, it } from "vitest";
import { analyzeShell, type ShellAnalysis } from "../src/permission/shell.js";

const posix = (command: string) => analyzeShell(command, "posix");
const powershell = (command: string) => analyzeShell(command, "powershell");
const cmd = (command: string) => analyzeShell(command, "cmd");

function segments(result: ShellAnalysis): readonly string[] {
  if (!result.analyzable) throw new Error(`expected an analyzable command, got: ${result.reason}`);
  return result.segments;
}

describe("posix splitting", () => {
  it.each([
    ["git status", ["git status"]],
    ["npm test && npm run build", ["npm test", "npm run build"]],
    ["npm test || npm start", ["npm test", "npm start"]],
    ["ls; pwd", ["ls", "pwd"]],
    ["ls | head", ["ls", "head"]],
    ["ls & pwd", ["ls", "pwd"]],
    ["ls\npwd", ["ls", "pwd"]],
    ["git status\r\nls", ["git status", "ls"]],
    ["  ls  ", ["ls"]],
    ["ls;", ["ls"]],
  ])("splits %j", (command, expected) => {
    expect(segments(posix(command))).toEqual(expected);
  });

  it("keeps a separator inside double quotes", () => {
    expect(segments(posix('echo "a && b; c"'))).toEqual(['echo "a && b; c"']);
  });

  it("keeps a separator inside single quotes", () => {
    expect(segments(posix("echo 'a && b; c'"))).toEqual(["echo 'a && b; c'"]);
  });

  it("treats a backslash-escaped separator as text", () => {
    expect(segments(posix("echo a\\; b"))).toEqual(["echo a\\; b"]);
  });

  it("keeps an escaped double quote inside a double-quoted string", () => {
    expect(segments(posix('echo "a\\"b && c"'))).toEqual(['echo "a\\"b && c"']);
  });

  it("returns no segments for an empty command", () => {
    expect(segments(posix("   "))).toEqual([]);
  });
});

describe("posix refusal", () => {
  it.each([
    ["echo $HOME"],
    ["echo ${HOME}"],
    ["echo $(id)"],
    ["echo `id`"],
    ["echo \"$HOME\""],
    ["ls > out.txt"],
    ["ls >> out.txt"],
    ["cat < in.txt"],
    ["ls 2>&1"],
    ["(cd /tmp && ls)"],
    ["{ ls; }"],
    ["echo $((1 + 2))"],
  ])("refuses %j", (command) => {
    expect(posix(command).analyzable).toBe(false);
  });

  it("allows a dollar sign inside single quotes", () => {
    expect(segments(posix("echo '$HOME'"))).toEqual(["echo '$HOME'"]);
  });

  it.each([
    ["sudo ls"],
    ["bash -c 'ls'"],
    ["sh -c 'ls'"],
    ["node -e '1'"],
    ["python3 -c 'x'"],
    ["eval ls"],
    ["xargs rm"],
    ["cd /tmp"],
    ["ls && cd /tmp"],
    ["export FOO=bar"],
    ["source env.sh"],
    [". env.sh"],
    ["alias ll='ls -l'"],
    ["find . -exec rm {} \\;"],
    ["FOO=bar git status"],
    ["env FOO=bar git status"],
    ["if true; then ls; fi"],
    ["for x in a; do ls; done"],
    ["function f { ls; }"],
  ])("refuses hidden execution or state change in %j", (command) => {
    expect(posix(command).analyzable).toBe(false);
  });
});

describe("posix wrappers", () => {
  it.each([
    ["time git status", ["git status"]],
    ["nohup npm test", ["npm test"]],
    ["command git status", ["git status"]],
    ["! git status", ["git status"]],
    ["command time git status", ["git status"]],
  ])("strips wrappers in %j", (command, expected) => {
    expect(segments(posix(command))).toEqual(expected);
  });

  it("strips a wrapper addressed by an absolute path", () => {
    expect(segments(posix("/usr/bin/env git status"))).toEqual(["git status"]);
  });

  it.each([["time -p git status"], ["command -v git"], ["env -i git status"]])(
    "refuses wrapper options in %j",
    (command) => {
      expect(posix(command).analyzable).toBe(false);
    },
  );
});

describe("powershell splitting", () => {
  it.each([
    ["Get-ChildItem", ["Get-ChildItem"]],
    ["npm test; npm run build", ["npm test", "npm run build"]],
    ["Get-Content a.txt | Select-String x", ["Get-Content a.txt", "Select-String x"]],
    ["npm test && npm run build", ["npm test", "npm run build"]],
    ["Write-Host 'a;b'", ["Write-Host 'a;b'"]],
    ['Write-Host "a;b"', ['Write-Host "a;b"']],
    ["Write-Host 'cost: $5'", ["Write-Host 'cost: $5'"]],
  ])("splits %j", (command, expected) => {
    expect(segments(powershell(command))).toEqual(expected);
  });
});

describe("powershell refusal", () => {
  it.each([
    ["Write-Host $env:PATH"],
    ['Write-Host "$env:PATH"'],
    ["Write-Host (Get-Date)"],
    ["Write-Host @(1, 2)"],
    ["Write-Host `n"],
    ["Get-ChildItem > out.txt"],
    ["& 'C:\\tools\\x.exe'"],
    [". .\\script.ps1"],
    ["iex 'Get-ChildItem'"],
    ["Invoke-Expression 'Get-ChildItem'"],
    ["Set-Location C:\\"],
    ["cd C:\\"],
    ["Get-ChildItem --% | Where-Object x"],
  ])("refuses %j", (command) => {
    expect(powershell(command).analyzable).toBe(false);
  });
});

describe("cmd splitting", () => {
  it.each([
    ["dir", ["dir"]],
    ["dir && echo ok", ["dir", "echo ok"]],
    ["dir || echo failed", ["dir", "echo failed"]],
    ["dir | findstr x", ["dir", "findstr x"]],
    ['echo "a && b"', ['echo "a && b"']],
  ])("splits %j", (command, expected) => {
    expect(segments(cmd(command))).toEqual(expected);
  });

  it("does not treat single quotes as quoting in cmd", () => {
    expect(cmd("echo 'a && b'").analyzable).toBe(false);
  });
});

describe("cmd refusal", () => {
  it.each([
    ["echo %PATH%"],
    ["echo !PATH!"],
    ['echo "%PATH%"'],
    ['echo "!PATH!"'],
    ["dir > out.txt"],
    ["echo a ^& b"],
    ["cd C:\\"],
    ["set PATH=C:\\"],
    ["start notepad"],
    ["cmd /c dir"],
    ["powershell -Command dir"],
    ["call other.bat"],
    ["for %i in (*) do echo %i"],
    ["if exist x dir"],
    ["goto :eof"],
  ])("refuses %j", (command) => {
    expect(cmd(command).analyzable).toBe(false);
  });
});
