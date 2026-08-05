#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 --target <directory> [--apply]" >&2
}

if (( $# != 2 && $# != 3 )) || [[ "$1" != "--target" ]] || [[ -z "$2" ]]; then
  usage
  exit 2
fi

target="$2"
apply=false
if (( $# == 3 )); then
  if [[ "$3" != "--apply" ]]; then
    usage
    exit 2
  fi
  apply=true
fi

target_check="$target"
while [[ "$target_check" != "/" && "$target_check" == */ ]]; do
  target_check="${target_check%/}"
done

if [[ -L "$target_check" || ! -d "$target_check" ]]; then
  echo "Target must be an existing real directory: $target" >&2
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repository_root="$(cd "$script_dir/.." && pwd -P)"
source_path="$repository_root/routines/openclaw-article/SKILL.md"
destination="$target/agentos-article"

echo "$source_path -> $destination/SKILL.md"

if [[ -e "$destination" || -L "$destination" ]]; then
  echo "Refusing to overwrite existing destination: $destination" >&2
  exit 1
fi

if [[ "$apply" != true ]]; then
  echo "Dry run only; pass --apply to install this skill."
  exit 0
fi

mkdir "$destination"
cp -- "$source_path" "$destination/SKILL.md"
