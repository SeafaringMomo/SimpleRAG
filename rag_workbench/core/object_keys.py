"""Object-key naming, kept in one place so every writer agrees.

The storage gateway validates object keys with a conservative ASCII pattern
(`[A-Za-z0-9._/-]`), which rejects the names real uploads carry: Chinese
characters, spaces, parentheses. Percent-encoding does not help either —
`%` is outside that pattern too (see `WORKBENCH-INTEGRATION-FINDINGS.md` B1 in
the rag-store checkout).

Until the gateway widens its rule, `safe_name` encodes anything that is not
already key-safe as unpadded base64url behind a `u_` marker, so the key is
reversible and every name is accepted. A name that is already safe is left
alone, which keeps the common case readable in the MinIO console.

Every writer (upload, conversion artifacts, ingest archive) must build its key
through these helpers; two spellings of the same name would make a stored
object unreachable from its reader.
"""
from __future__ import annotations

import base64
import os
import re

# The gateway's current whitelist, plus the marker our encoding uses.
_SAFE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_MARKER = "u_"


def _encode(name: str) -> str:
    payload = base64.urlsafe_b64encode(name.encode("utf-8")).decode("ascii")
    return _MARKER + payload.rstrip("=")


def _decode(segment: str) -> str:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding).decode("utf-8")


def safe_name(filename: str) -> str:
    """A single path segment that fits the gateway's key pattern, reversibly."""
    name = os.path.basename(filename or "file") or "file"
    return name if _SAFE.match(name) else _encode(name)


def document_key(doc_id: str, filename: str) -> str:
    """The original's key: `documents/<doc_id>/<encoded name>`."""
    return f"documents/{doc_id}/{safe_name(filename)}"


def artifact_key(doc_id: str, filename: str, suffix: str) -> str:
    """A derived artifact (`stem` + `suffix`) under `conversions/<doc_id>/`."""
    stem = os.path.splitext(os.path.basename(filename or ""))[0] or "document"
    return f"conversions/{doc_id}/{safe_name(stem)}{suffix}"


def display_name(key: str) -> str:
    """Recover the filename recorded in a key (for logs and diagnostics)."""
    segment = key.rsplit("/", 1)[-1]
    if not segment.startswith(_MARKER):
        return segment
    body = segment[len(_MARKER):]
    stem, suffix = os.path.splitext(body)
    try:
        return _decode(stem) + suffix
    except Exception:
        return segment


def chunkset_key(doc_id: str, name: str) -> str:
    """One of the four staged chunk-set artifacts under `chunksets/<doc_id>/`."""
    return f"chunksets/{doc_id}/{name}"
