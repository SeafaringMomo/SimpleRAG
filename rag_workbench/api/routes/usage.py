"""Usage ledger and recent-error routes.

Both read local state only: the SQLite usage ledger and the log file. Error
summaries are redacted before they leave the process — a provider exception can
carry a prompt fragment, a URL or a credential.
"""
from __future__ import annotations

import re

from fastapi import APIRouter

from rag_workbench.config import settings
from rag_workbench.core.usage_store import usage_summary

router = APIRouter()

_ERROR_LINE = re.compile(
    r"^(\S+\s+\S+)\s+(ERROR|CRITICAL)\s+([^ ]+)(?:\s+\[[^]]+\])?\s+(.*)$")
_SECRET = re.compile(r"(api[_-]?key|token|authorization)\s*[:=]\s*\S+", re.I)


@router.get("/api/usage")
async def usage():
    return usage_summary()


@router.get("/api/logs/recent-errors")
async def recent_errors(limit: int = 50):
    limit = max(1, min(limit, 200))
    try:
        with open(settings.log_path, "r", encoding="utf-8") as log_file:
            lines = log_file.readlines()
    except FileNotFoundError:
        return {"path": settings.log_path, "errors": []}
    errors = []
    for line in lines:
        if " ERROR " not in line and " CRITICAL " not in line:
            continue
        match = _ERROR_LINE.match(line.rstrip())
        if match:
            # Exception messages can contain prompts, URLs, or provider details.
            if "Traceback" in match.group(4):
                summary = "Exception recorded; see local log file for details."
            else:
                summary = _SECRET.sub(r"\1=[redacted]", match.group(4))
            errors.append({"time": match.group(1), "level": match.group(2),
                           "logger": match.group(3), "summary": summary[:180]})
        else:
            errors.append({"summary": "Error recorded; see local log file for details."})
    return {"path": settings.log_path, "errors": errors[-limit:]}
