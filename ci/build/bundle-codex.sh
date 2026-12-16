#!/usr/bin/env bash
# Bundle the code-server runtime independently of VS Code's protocol generator.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
release=$(realpath -e -- "${RELEASE_PATH:-$root/release}")
[[ $release != / && $release != /tmp && $release != /var/tmp && $release != "$HOME" && $root != "$release" && $root != "$release/"* ]]
parent=$(realpath -e -- "$(dirname -- "${1:?缺少 SDK 输出目录.}")")
if [[ $parent != "$release/lib/vscode" || $(basename -- "$1") != codex-sdk ]]; then
  echo "SDK 输出必须是发布目录内的 lib/vscode/codex-sdk." >&2
  exit 1
fi

version=$(jq -er '.devDependencies["@openai/codex"]' "$root/package.json")
cli=$(realpath -e -- "$root/node_modules/@openai/codex")
native="$(dirname -- "$cli")/codex-linux-x64"
if [[ ! -d $native ]]; then
  native="$root/node_modules/@openai/codex-linux-x64"
fi
native=$(realpath -e -- "$native")
bin=vendor/x86_64-unknown-linux-musl/bin
# 更换随包版本时同步核对许可证和平台文件.
if [[ $version != 0.178.0 || $(jq -r .version "$cli/package.json") != "$version" ||
  $(jq -r .version "$native/package.json") != "$version-linux-x64" ]]; then
  echo "请核对 Codex 版本, LICENSE 和 NOTICE." >&2
  exit 1
fi
test -x "$native/$bin/codex"
test -x "$native/$bin/codex-code-mode-host"

out="$parent/codex-sdk"
scope="$out/node_modules/@openai"
# 重复打包仅同步这两个已知包, 不沿输出目录内的链接写出发布目录.
for target in "$parent" "$out" "$out/node_modules" "$scope" "$scope/codex" "$scope/codex-linux-x64"; do
  [[ ! -L $target && ( ! -e $target || ( -d $target && -O $target ) ) ]]
  if [[ -d $target ]] && mountpoint -q -- "$target"; then
    exit 1
  fi
done
for package in codex codex-linux-x64; do
  target="$scope/$package"
  if [[ -d $target ]]; then
    # 只允许更新同名 Codex 包, 避免清空误放在这里的目录.
    [[ -f $target/package.json && ! -L $target/package.json ]]
    [[ $(jq -r .name "$target/package.json") == "@openai/codex" ]]
    unexpected=$(find "$target" -xdev \( ! -uid "$(id -u)" -o ! \( -type f -o -type d \) -o \( -type f -links +1 \) -o -type d -exec mountpoint -q -- {} \; \) -print -quit)
    [[ -z $unexpected ]]
  fi
done
for name in LICENSE NOTICE login; do
  dest="$out/$name"
  [[ ! -L $dest && ( ! -e $dest || ( -f $dest && -O $dest && $(stat -c %h -- "$dest") == 1 ) ) ]]
done
mkdir -p -- "$scope/codex" "$scope/codex-linux-x64"
rsync -ax --delete --exclude=/node_modules/ -- "$cli/" "$scope/codex/"
rsync -ax --delete --exclude=/node_modules/ -- "$native/" "$scope/codex-linux-x64/"
install -m 644 -- "$root/ci/build/codex/LICENSE" "$root/ci/build/codex/NOTICE" "$out/"
install -m 755 -- "$root/ci/build/codex/login.sh" "$out/login"
