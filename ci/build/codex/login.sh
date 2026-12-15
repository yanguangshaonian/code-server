#!/usr/bin/env bash
# Run the official Codex login command with the same default home as code-server.
set -euo pipefail
sdk=$(dirname "$(realpath "$0")")
export CODEX_HOME="${CODEX_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/code-server/codex}"
binary=${CODE_SERVER_CODEX_BINARY:-"$sdk/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"}
if [[ $binary != /* || ! -f $binary || ! -x $binary ]]; then
  echo "Expected an absolute path to an executable Codex file: $binary" >&2
  exit 1
fi
umask 077
mkdir -p "$CODEX_HOME"
exec "$binary" login "$@"
