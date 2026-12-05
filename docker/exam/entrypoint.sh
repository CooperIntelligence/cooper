#!/bin/sh
set -eu

# Help/version must work before a provider is configured.
case "${1:-}" in
  --help|-h|--version)
    exec cooper "$@"
    ;;
esac

config="${HOME}/.cooper/config.json"

# A mounted config wins. Otherwise generate one from the environment. The
# image never bakes a provider credential into a layer.
if [ ! -f "$config" ]; then
  : "${COOPER_PROTOCOL:?set COOPER_PROTOCOL (openai-chat, openai-responses, or anthropic-messages)}"
  : "${COOPER_MODEL:?set COOPER_MODEL}"
  : "${COOPER_BASE_URL:?set COOPER_BASE_URL}"
  : "${COOPER_API_KEY:?set COOPER_API_KEY or mount /home/cooper/.cooper/config.json}"

  export COOPER_CONFIG_PATH="$config"
  node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const file = process.env.COOPER_CONFIG_PATH;
const config = {
  protocol: process.env.COOPER_PROTOCOL,
  model: process.env.COOPER_MODEL,
  baseURL: process.env.COOPER_BASE_URL,
  apiKey: process.env.COOPER_API_KEY,
};

const window = Number(process.env.COOPER_CONTEXT_WINDOW);
if (Number.isFinite(window) && window > 0) {
  config.context = { window };
}

fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
NODE
fi

exec cooper "$@"
