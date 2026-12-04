"""Compatibility entry point: `python app.py` and `uvicorn app:app` still work.

The FastAPI application lives in `simplerag.api.app`; this module re-exports it
so existing commands and bookmarklets do not have to change.
"""
from simplerag.api.app import app, main

__all__ = ["app", "main"]

if __name__ == "__main__":
    main()
