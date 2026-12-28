#!/bin/sh
set -eu

if_unset=0
quiet=0

for arg in "$@"; do
  case "$arg" in
    --if-unset) if_unset=1 ;;
    --quiet) quiet=1 ;;
    *)
      echo "Usage: $0 [--if-unset] [--quiet]" >&2
      exit 2
      ;;
  esac
done

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(git -C "$script_dir" rev-parse --show-toplevel 2>/dev/null || true)

if [ -z "$repo_root" ] || [ ! -d "$repo_root/.githooks" ]; then
  if [ "$if_unset" -eq 1 ]; then
    exit 0
  fi
  echo "install-hooks: could not find a git repository root with .githooks/." >&2
  exit 1
fi

current=$(git -C "$repo_root" config --get core.hooksPath 2>/dev/null || true)

if [ "$current" = ".githooks" ]; then
  if [ "$quiet" -eq 0 ]; then
    echo "core.hooksPath is already .githooks (pre-commit and pre-push active)."
  fi
  exit 0
fi

if [ "$if_unset" -eq 1 ] && [ -n "$current" ]; then
  exit 0
fi

git -C "$repo_root" config core.hooksPath .githooks
if [ "$quiet" -eq 0 ]; then
  echo "Configured core.hooksPath=.githooks (pre-commit and pre-push active)."
fi
