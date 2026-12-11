"""Object keys: one reversible spelling for user filenames.

The gateway's key pattern is ASCII-only, so every writer encodes the filename
instead of refusing it. These tests pin the encoding (a stored key must decode
back to the name it came from) and that the result fits the gateway's pattern.
"""
from __future__ import annotations

import re

from rag_workbench.core import object_keys

# Mirrors `rag_store/sdk/validation.py:OBJECT_KEY_PATTERN`.
GATEWAY_KEY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,1023}$")


def test_ascii_names_are_left_readable() -> None:
    assert object_keys.document_key("d1", "report.v2.pdf") == "documents/d1/report.v2.pdf"


def test_a_chinese_name_is_encoded_reversibly_and_fits_the_gateway() -> None:
    key = object_keys.document_key("d1", "报告 (1).pdf")

    assert GATEWAY_KEY.match(key), key
    assert key != "documents/d1/报告 (1).pdf"
    assert object_keys.display_name(key) == "报告 (1).pdf"


def test_a_space_alone_forces_encoding() -> None:
    key = object_keys.document_key("d1", "my report.pdf")

    assert " " not in key
    assert object_keys.display_name(key) == "my report.pdf"


def test_a_directory_in_the_name_cannot_escape_the_document_folder() -> None:
    key = object_keys.document_key("d1", "../../etc/passwd")

    assert key == "documents/d1/passwd"


def test_artifacts_keep_the_stem_and_their_suffix() -> None:
    key = object_keys.artifact_key("d1", "报告 1.md", ".json")

    assert GATEWAY_KEY.match(key)
    assert key.endswith(".json")


def test_the_chunkset_artifact_key_is_doc_scoped() -> None:
    assert object_keys.chunkset_key("d1", "chunks.jsonl") == "chunksets/d1/chunks.jsonl"
