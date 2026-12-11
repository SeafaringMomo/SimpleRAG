"""Knowledge-graph endpoints backed by LightRAG.

The Graph page reads the graph the LightRAG engine actually built: popular
entities (by degree), a fuzzy label search, and a bounded subgraph around one
entity. A native-engine document contributes no graph, so an empty graph is a
normal answer rather than an error — the page explains that instead of showing
a failure.

Everything here is read-only. The engine is synchronous (it owns its loop
thread), so each call runs in a worker thread and is bounded by a timeout.
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Query

router = APIRouter()
logger = logging.getLogger(__name__)

# A graph read must not hang the request loop; the engine blocks its caller
# while the store answers.
_GRAPH_TIMEOUT = 30


async def _call(fn, *args, **kwargs) -> Any:
    """Run a blocking engine call off the request loop."""
    from rag_workbench.services import lightrag_engine
    try:
        return await asyncio.wait_for(asyncio.to_thread(fn, *args, **kwargs),
                                      timeout=_GRAPH_TIMEOUT)
    except asyncio.TimeoutError:
        raise HTTPException(504, "Knowledge graph query timed out") from None
    except lightrag_engine.LightRAGUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc


@router.post("/api/graph/labels/popular")
async def popular_labels(limit: int = Query(60, ge=1, le=1000)):
    """Most connected entities first, so the page opens on something useful."""
    from rag_workbench.services import lightrag_engine
    try:
        labels = await _call(lightrag_engine.get_engine().popular_labels, limit)
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("LightRAG popular labels failed")
        raise HTTPException(502, f"LightRAG graph is unavailable: {exc}") from exc
    return {"labels": labels}


@router.post("/api/graph/labels/search")
async def search_labels(q: str = Query(..., max_length=200),
                        limit: int = Query(30, ge=1, le=100)):
    from rag_workbench.services import lightrag_engine
    try:
        labels = await _call(lightrag_engine.get_engine().search_labels, q, limit)
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("LightRAG label search failed")
        raise HTTPException(502, f"LightRAG graph is unavailable: {exc}") from exc
    return {"labels": labels}


@router.post("/api/graph/subgraph")
async def subgraph(label: str = Query(..., min_length=1, max_length=200),
                   max_depth: int = Query(2, ge=1, le=5),
                   max_nodes: int = Query(200, ge=1, le=2000)):
    """Nodes and edges around `label`; `*` means the whole graph.

    The response normalizes LightRAG's Pydantic objects into the plain shape the
    canvas renders, so the frontend never depends on LightRAG internals:
    `{nodes: [{id, label, type, properties}], edges: [{id, source, target,
    description, weight}], truncated, label}`.
    """
    from rag_workbench.services import lightrag_engine
    try:
        result = await _call(lightrag_engine.get_engine().graph, label, max_depth, max_nodes)
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("LightRAG subgraph failed label=%s", label)
        raise HTTPException(502, f"LightRAG graph is unavailable: {exc}") from exc
    return _normalize_graph(result, label)


def _normalize_graph(result: Any, label: str) -> dict:
    nodes = []
    for node in getattr(result, "nodes", None) or []:
        properties = dict(getattr(node, "properties", None) or {})
        labels = [x for x in (getattr(node, "labels", None) or []) if x]
        nodes.append({
            "id": str(getattr(node, "id", "")),
            "label": labels[0] if labels else properties.get("entity_id", ""),
            "type": properties.get("entity_type", "UNKNOWN"),
            "properties": properties,
        })
    edges = []
    for edge in getattr(result, "edges", None) or []:
        properties = dict(getattr(edge, "properties", None) or {})
        edges.append({
            "id": str(getattr(edge, "id", "")),
            "source": str(getattr(edge, "source", "")),
            "target": str(getattr(edge, "target", "")),
            "description": properties.get("description", ""),
            "keywords": properties.get("keywords", ""),
            "weight": properties.get("weight", 1.0),
        })
    return {"label": label, "nodes": nodes, "edges": edges,
            "truncated": bool(getattr(result, "is_truncated", False))}
