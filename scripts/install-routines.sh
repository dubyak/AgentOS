#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 --target <directory> --command-dir <directory> [--apply]" >&2
}

target=""
command_dir=""
apply=false

while (( $# > 0 )); do
  case "$1" in
    --target)
      if (( $# < 2 )) || [[ -z "$2" ]]; then
        usage
        exit 2
      fi
      target="$2"
      shift 2
      ;;
    --command-dir)
      if (( $# < 2 )) || [[ -z "$2" ]]; then
        usage
        exit 2
      fi
      command_dir="$2"
      shift 2
      ;;
    --apply)
      apply=true
      shift
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

if [[ -z "$target" ]] || [[ ! -d "$target" ]] || [[ -z "$command_dir" ]] || [[ ! -d "$command_dir" ]]; then
  usage
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repository_root="$(cd "$script_dir/.." && pwd -P)"
routine_names=("slack-intake" "meeting-intake")
command_path="$command_dir/agentos"

for name in "${routine_names[@]}"; do
  echo "$repository_root/routines/$name/SKILL.md -> $target/$name/SKILL.md"
done
echo "$repository_root/scripts/agentos -> $command_path"

for name in "${routine_names[@]}"; do
  destination="$target/$name"
  if [[ -e "$destination" || -L "$destination" ]]; then
    echo "Refusing to overwrite existing destination: $destination" >&2
    exit 1
  fi
done
if [[ -e "$command_path" || -L "$command_path" ]]; then
  echo "Refusing to overwrite existing destination: $command_path" >&2
  exit 1
fi

if [[ "$apply" != true ]]; then
  echo "Dry run only; pass --apply to install these routines and command."
  exit 0
fi

for name in "${routine_names[@]}"; do
  destination="$target/$name"
  mkdir "$destination"
  cp "$repository_root/routines/$name/SKILL.md" "$destination/SKILL.md"
done
{
  echo '#!/usr/bin/env bash'
  echo 'set -euo pipefail'
  printf 'exec %q "$@"\n' "$repository_root/scripts/agentos"
} > "$command_path"
chmod 755 "$command_path"
