#!/bin/sh
set -eu

if [ -z "${CCR_OPENCODE_API_KEY:-}" ] && [ -n "${OPENCODE_API_KEY:-}" ]; then
  export CCR_OPENCODE_API_KEY="$OPENCODE_API_KEY"
fi
unset OPENCODE_API_KEY

codex_home="${CODEX_HOME:-$HOME/.codex}"
opencode_config_home="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$codex_home" "$opencode_config_home"
ln -sf /app/AGENTS.global.md "$codex_home/AGENTS.md"
ln -sf /app/AGENTS.global.md "$opencode_config_home/AGENTS.md"
node /usr/local/bin/configure-opencode.mjs "$opencode_config_home/opencode.json"

if [ -z "${CODEX_BASE_URL:-}" ] && [ -n "${CODEX_API_KEY:-}" ]; then
  printf '%s\n' "$CODEX_API_KEY" | codex login --with-api-key >/dev/null
fi

exec "$@"
