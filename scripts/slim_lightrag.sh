#!/usr/bin/env bash
# Trim the LightRAG checkout down to the modules the workbench imports.
#
# `LightRAG/` is checked in (see VENDOR.md), so this script is the repeatable way
# to re-trim it after replacing the tree with a fresh upstream copy. It keeps only
# the logic: the package itself, its chunker, parser, storage backends and
# extension points. The server stack, web UI, tests and docs are not used — the
# workbench imports `lightrag` directly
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
  "lightrag_webui"
  "tests"
  "examples"
  "docs"
  "scripts"
  "reproduce"
  "lightrag/evaluation"
  "lightrag/tools"
  "lightrag/kg/deprecated"
  "lightrag/llm/deprecated"
  "lightrag_hku.egg-info"
  "uv.lock"
  "requirements-offline.txt"
  "requirements-offline-llm.txt"
  "requirements-offline-smart-heading.txt"
  "requirements-offline-storage.txt"
)

# Everything under lightrag/api except `__init__.py`. The three LLM adapters
# (`lightrag/llm/openai.py`, `ollama.py`, `anthropic.py`) import
# `__api_version__` from that package, so deleting it breaks `import lightrag`.
API_STATIC="lightrag/api/static"
API_MODULES=(
  "lightrag/api/amazon_s3.py"
  "lightrag/api/azure_openai.py"
  "lightrag/api/config.py"
  "lightrag/api/gunicorn_config.py"
  "lightrag/api/lightrag_server.py"
  "lightrag/api/run_with_gunicorn.py"
  "lightrag/api/ui_customization.py"
  "lightrag/api/utils_api.py"
)

failure=0
for item in "${REMOVE[@]}" "$API_STATIC" "${API_MODULES[@]}"; do
  target="$CHECKOUT/$item"
  [[ -e "$target" ]] || continue
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "would remove $item"
  else
    rm -rf -- "$target"
    echo "removed $item"
  fi
done

# Any remaining api subpackages (routers/, runtime_validation.py, ...).
if [[ -d "$CHECKOUT/lightrag/api" ]]; then
  while IFS= read -r entry; do
    name="$(basename "$entry")"
    [[ "$name" == "__init__.py" || "$name" == "__pycache__" ]] && continue
    if [[ $DRY_RUN -eq 1 ]]; then
      echo "would remove lightrag/api/$name"
    else
      rm -rf -- "$entry"
      echo "removed lightrag/api/$name"
    fi
  done < <(find "$CHECKOUT/lightrag/api" -mindepth 1 -maxdepth 1)
fi

if [[ $DRY_RUN -eq 1 ]]; then
  echo "dry run: nothing removed"
else
  echo "LightRAG trimmed; runtime modules under $CHECKOUT/lightrag remain."
  # A stale .pyc tree would keep deleted modules importable-looking and add
  # megabytes of noise to the repository.
  find "$CHECKOUT" -name __pycache__ -type d -prune -exec rm -rf -- {} + 2>/dev/null || true
fi
exit "$failure"
