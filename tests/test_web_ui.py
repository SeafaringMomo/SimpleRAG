"""Static UI checks that a browser would otherwise be the first to catch.

The frontend has no build step, so a typo in an import specifier or a stylesheet
link is only found when a page fails to load. These tests walk the shipped
files: every ES module import resolves, every `<link rel="stylesheet">` exists,
and every module registers the view its section declares.
"""
from __future__ import annotations

import re

import pytest

from fastapi.testclient import TestClient

from rag_workbench.api.app import app
from rag_workbench.paths import WEB_DIR

IMPORT_RE = re.compile(r"""\bimport\s+(?:[^'"]*?\bfrom\s*)?['"](\.[^'"]+)['"]""")
MODULE_ENTRY_RE = re.compile(r"window\.Workbench\.register\(\s*['\"]([^'\"]+)['\"]")
STYLESHEET_RE = re.compile(r"""<link[^>]+rel=["']stylesheet["'][^>]+href=["']([^"']+)["']""")


def web_files() -> list:
    return sorted(WEB_DIR.glob('*.js'))


@pytest.mark.parametrize('path', web_files(), ids=lambda p: p.name)
def test_every_module_import_resolves(path) -> None:
    for specifier in IMPORT_RE.findall(path.read_text(encoding='utf-8')):
        target = (path.parent / specifier).resolve()
        assert target.is_file(), f'{path.name} imports missing {specifier}'


def test_index_links_only_existing_stylesheets() -> None:
    html = (WEB_DIR / 'index.html').read_text(encoding='utf-8')
    for href in STYLESHEET_RE.findall(html):
        name = href.rsplit('/', 1)[-1]
        assert (WEB_DIR / name).is_file(), f'index.html links missing {href}'


def test_every_section_with_a_module_is_registered() -> None:
    """`app.js` imports a module per view; each must register that view name."""
    html = (WEB_DIR / 'index.html').read_text(encoding='utf-8')
    sections = set(re.findall(r'<section id="([^"]+)" class="view', html))
    # The shell renders `overview` itself and `convert` is registered under the
    # view name while its file is `conversions.js`, so the set is explicit.
    expected = {'overview', 'documents', 'graph', 'convert', 'chat', 'usage', 'storage'}
    assert sections <= expected, f'unexpected sections: {sections - expected}'
    registered = set()
    for path in web_files():
        registered.update(MODULE_ENTRY_RE.findall(path.read_text(encoding='utf-8')))
    # `app.js` is the one place that knows which file backs which view; the
    # check reads that list rather than guessing from file names.
    pairs = re.findall(r"\['([a-z]+)', '([a-z]+)'\]", (WEB_DIR / 'app.js').read_text(encoding='utf-8'))
    expected_views = {view for view, _ in pairs}
    assert expected_views == expected - {'overview'}, f'shell loads {expected_views}'
    missing = expected_views - registered
    assert not missing, f'views without a registering module: {sorted(missing)}'


def test_the_root_serves_the_react_build_or_the_legacy_shell() -> None:
    """`/` prefers the built React UI; without a build it falls back to `web/`.

    The build is a `dist/` artifact that is git-ignored, so the fallback path is
    what a fresh checkout gets. Both must answer 200 and return the entry document,
    never a JSON 404.
    """
    from rag_workbench.paths import WEBUI_DIST
    response = TestClient(app).get('/')
    assert response.status_code == 200
    assert 'text/html' in response.headers['content-type']
    if (WEBUI_DIST / 'index.html').is_file():
        assert '<div id="root">' in response.text
    else:
        assert 'web/app.js' in response.text


def test_a_client_route_returns_the_react_shell_but_an_api_typo_stays_404() -> None:
    """Deep links belong to the client router; unknown API paths do not."""
    from rag_workbench.paths import WEBUI_DIST
    client = TestClient(app)
    if (WEBUI_DIST / 'index.html').is_file():
        deep_link = client.get('/settings/qa')
        assert deep_link.status_code == 200
        assert '<div id="root">' in deep_link.text
    api_typo = client.get('/api/definitely-not-a-route')
    assert api_typo.status_code == 404
    assert api_typo.headers['content-type'].startswith('application/json')


def test_config_reports_the_app_version_for_the_header() -> None:
    """/api/config feeds the header's version badge; without the key it shows '—'."""
    from rag_workbench.api import runtime
    response = TestClient(app).get('/api/config')
    assert response.status_code == 200
    assert response.json()['version'] == runtime.APP_VERSION
