#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <local mcp-events-kit checkout> <commit>" >&2
  exit 1
fi

kit=$(cd -- "$1" && pwd -P)
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
destination="$repo/src/vendor/mcp-events-kit"

if [[ $(git -C "$kit" rev-parse --show-toplevel) != "$kit" ]]; then
  echo "Provide the root of the mcp-events-kit checkout." >&2
  exit 1
fi
status=$(git --no-optional-locks -C "$kit" status --porcelain --untracked-files=all)
if [[ -n "$status" ]]; then
  echo "The mcp-events-kit checkout must be clean." >&2
  exit 1
fi
sha=$(git -C "$kit" rev-parse --verify --end-of-options "$2^{commit}")

for directory in "$repo/src" "$repo/src/vendor" "$destination"; do
  if [[ -L "$directory" ]]; then
    echo "Refusing to write through a symlink: $directory" >&2
    exit 1
  fi
done

mkdir -p -- "$destination"
staging=$(mktemp -d "$destination/.import.XXXXXXXX")
trap 'rm -rf -- "$staging"' EXIT
git -C "$kit" archive "$sha" src | tar -x -C "$staging"
if [[ -L "$staging/src" ]]; then
  echo "Expected a source directory in commit $sha." >&2
  exit 1
fi

shopt -s nullglob
sources=("$staging"/src/*.ts)
if (( ${#sources[@]} == 0 )); then
  echo "No src/*.ts files found in commit $sha." >&2
  exit 1
fi
for source in "${sources[@]}"; do
  if [[ ! -f "$source" || -L "$source" ]]; then
    echo "Expected a regular TypeScript source file: $source" >&2
    exit 1
  fi
done
printf '%s\n' "$sha" > "$staging/VERSION"

# Never delete vendored files here: list any that the new kit commit no longer
# ships so a reviewer removes them by hand in the same PR.
for existing in "$destination"/*.ts; do
  [[ -e "$staging/src/$(basename -- "$existing")" ]] || echo "Stale vendored file (remove by hand): $existing" >&2
done
cp --remove-destination -- "${sources[@]}" "$staging/VERSION" "$destination/"
