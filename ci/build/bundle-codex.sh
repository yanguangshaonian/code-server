#!/usr/bin/env bash
# Bundle the same native SDK the VS Code protocol types were generated from.
# Resolve pnpm's real package location, but don't copy symlinks into the release.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
out=${1:?expected output SDK directory}
version=$(jq -er '.devDependencies["@openai/codex"]' "$root/lib/vscode/package.json")
cli=$(realpath "$root/lib/vscode/node_modules/@openai/codex")
native="$(dirname "$cli")/codex-linux-x64"
if [[ ! -d "$native" ]]; then
  native="$root/lib/vscode/node_modules/@openai/codex-linux-x64"
fi

# Require a license review when refreshing the pinned distribution.
if [[ $version != 0.170.0 ]] || [[ $(jq -r .version "$cli/package.json") != "$version" ]] ||
  [[ $(jq -r .version "$native/package.json") != "$version-linux-x64" ]]; then
  echo "Check the Codex SDK version, LICENSE and NOTICE before packaging" >&2
  exit 1
fi

bin=vendor/x86_64-unknown-linux-musl/bin
test -x "$native/$bin/codex"
test -x "$native/$bin/codex-code-mode-host"
scope="$out/node_modules/@openai"
mkdir -p "$scope/codex" "$scope/codex-linux-x64"
rsync -aL --delete --exclude=/node_modules/ "$cli/" "$scope/codex/"
rsync -aL --delete --exclude=/node_modules/ "$native/" "$scope/codex-linux-x64/"
cp "$root/ci/build/codex/"{LICENSE,NOTICE} "$out/"
install -m 755 "$root/ci/build/codex/login.sh" "$out/login"
