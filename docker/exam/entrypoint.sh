#!/bin/sh
set -eu
umask 077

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

  mkdir -p "$(dirname "$config")"
  jq -n \
    --arg protocol "$COOPER_PROTOCOL" \
    --arg model "$COOPER_MODEL" \
    --arg baseURL "$COOPER_BASE_URL" \
    --arg apiKey "$COOPER_API_KEY" \
    --arg window "${COOPER_CONTEXT_WINDOW:-}" \
    '{
      protocol: $protocol,
      model: $model,
      baseURL: $baseURL,
      apiKey: $apiKey
    } + (if $window == "" then {} else { context: { window: ($window | tonumber) } } end)' \
    > "$config"
  chmod 600 "$config"
fi

exec cooper "$@"
