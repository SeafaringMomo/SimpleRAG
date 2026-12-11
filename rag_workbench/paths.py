"""Filesystem anchors so nothing depends on the current working directory.

The project root is the directory that contains the `rag_workbench` package, so
running from the repository root, from a copy elsewhere, or through an
installed console script all resolve `web/`, `data/` and `logs/` identically.
"""
from __future__ import annotations

from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = PROJECT_ROOT / "web"
# The React frontend's build output. Static, produced by `npm run build` in
# `webui/`; the app falls back to the legacy `web/` shell when it is absent.
WEBUI_DIR = PROJECT_ROOT / "webui"
WEBUI_DIST = WEBUI_DIR / "dist"
DATA_DIR = PROJECT_ROOT / "data"
LOGS_DIR = PROJECT_ROOT / "logs"
ENV_FILE = PROJECT_ROOT / ".env"


def ensure_dirs() -> None:
    """Create runtime directories that must exist before the app starts."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
