#!/usr/bin/env bash
# Trim the LightRAG checkout down to the modules the workbench imports.
#
# `LightRAG/` is git-ignored and re-cloned whole, so this script is the
# repeatable way to keep only the logic: the package itself, its chunker,
# parser, storage backends and prompts. The server stack, web UI, tests and
# docs are not used — the workbench imports `lightrag` directly
# (`rag_workbench/services/lightrag_runtime.py`) and has its own frontend.
#
# Safe to re-run. Pass --dry-run to see what would be removed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECKOUT="$ROOT/LightRAG"
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

if [[ ! -f "$CHECKOUT/lightrag/__init__.py" ]]; then
  echo "error: no LightRAG checkout at $CHECKOUT" >&2
  exit 1
fi

# Directories that exist only to serve the upstream server or its developers.
REMOVE=(
  "lightrag/api"
  "lightrag_webui"
  "tests"
  "examples"
  "docs"
  "scripts"
  "reproduce"
  "lightrag_hku.egg-info"
)

for item in "${REMOVE[@]}"; do
  target="$CHECKOUT/$item"
  if [[ -e "$target" ]]; then
    if [[ $DRY_RUN -eq 1 ]]; then
      echo "would remove $item"
    else
      rm -rf -- "$target"
      echo "removed $item"
    fi
  fi
done

# Keep the packaging metadata: the package is still importable from the
# checkout, and the metadata documents the upstream version.
if [[ $DRY_RUN -eq 0 ]]; then
  echo "LightRAG trimmed; runtime modules under $CHECKOUT/lightrag remain."
fi
