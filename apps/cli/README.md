# Cooper Code

Cooper Code is an AI coding agent for your terminal. Ask it to explore a codebase, edit files, run tests, or work through a task in a saved conversation.

## Install

Requires Node.js 22.12.0 or later.

```bash
npm install -g @cooper-intelligence/cooper-code
cooper
```

On first launch, choose a protocol and enter your model ID, endpoint, and API key. Cooper supports OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages. The setup wizard saves your settings to `~/.cooper/config.json`.

## Usage

```bash
cooper --mode plan                  # explore a project with read-only tools
cooper --mode auto                  # accept edits; an independent reviewer judges commands, web, and MCP
cooper -p "Explain the entry point" # get an answer for a script
cooper --sessions                   # find a saved conversation
cooper --help
```

Interactive `ask` mode lets you review file diffs, commands, web requests, and MCP calls before approving them. `acceptEdits` accepts workspace file edits; `auto` asks an independent reviewer to judge commands, web requests, and MCP calls, and denies anything it cannot decide. Headless runs have no approver: reads are allowed; `plan` rejects writes, commands, web requests, and MCP calls before rules apply; `ask` denies gated actions unless a rule allows them; `--mode auto` enables the reviewer. On Windows, approved commands run as the current Windows user. Both the native installer and the npm package use the host shell (system Windows PowerShell by default, configurable via `shell`); neither bundles PowerShell 7. All four modes work on every platform.

Use `/help` in the interactive UI to see available commands.

[Project repository](https://github.com/CooperIntelligence/cooper) · [MIT License](https://github.com/CooperIntelligence/cooper/blob/main/LICENSE)
