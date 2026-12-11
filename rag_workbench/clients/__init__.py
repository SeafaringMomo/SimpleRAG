"""Outbound adapters.

Everything the application needs from Milvus and MinIO goes through here; the
later MCP phase swaps the implementation for gateway calls without touching
`rag_workbench.services`.
"""
