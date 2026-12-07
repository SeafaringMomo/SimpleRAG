#!/usr/bin/env bash
# Build the standalone rag-mcp wheel.
#
# The wheel ships the two storage services, the gateway that fronts them and the
# /v1 REST surface. It is built from rag_mcp/ so the package set stays explicit
# and nothing from `simplerag` leaks in.
#
# Usage: scripts/build_rag_mcp_wheel.sh [output-dir]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="${PYTHON:-$ROOT/.venv/bin/python}"
OUT="${1:-$ROOT/rag_mcp/dist}"

if [ ! -x "$PYTHON" ]; then
  echo "python not found: $PYTHON" >&2
  exit 1
fi

# setuptools is the backend; it is present in the project venv, so the build
# needs no network and no extra tooling.
if ! "$PYTHON" -c "import setuptools" >/dev/null 2>&1; then
  echo "setuptools is missing from $PYTHON; install it with:" >&2
  echo "  uv pip install --python $PYTHON setuptools" >&2
  exit 1
fi

mkdir -p "$OUT"

"$PYTHON" - "$ROOT/rag_mcp" "$OUT" <<'PY'
import os
import sys

package_dir, out_dir = sys.argv[1], sys.argv[2]

# The build backend is imported from the interpreter running the project; no
# isolation environment is created, so this works offline.
site = os.path.join(os.path.dirname(os.path.dirname(sys.executable)),
                    "lib", f"python{sys.version_info.major}.{sys.version_info.minor}",
                    "site-packages")
if os.path.isdir(site) and site not in sys.path:
    sys.path.insert(0, site)

from setuptools import build_meta  # noqa: E402

os.chdir(package_dir)
name = build_meta.build_wheel(os.path.abspath(out_dir))
print(name)
PY

echo "wheel written to $OUT"
