#!/usr/bin/env bash
# Run the official Codex login command with the same default home as code-server.
set -euo pipefail
sdk=$(dirname "$(realpath "$0")")
export CODEX_HOME="${CODEX_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/code-server/codex}"
umask 077
mkdir -p "$CODEX_HOME"
exec "$sdk/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex" login "$@"
