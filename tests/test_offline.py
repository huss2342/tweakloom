"""Tweakloom makes no network requests; downloads happen only through Sync (.sync).

Guards, so new code cannot quietly add an outside call:
- runtime Python (src/trainerctl, tools) imports no network API;
- app, shell and page JavaScript opens no connection and names no remote host;
- maintenance scripts download nothing;
- generated pages emit only local references, under a policy with no network source;
- a catalog build and page render of a fictional library opens no socket.
"""
from __future__ import annotations

import ast
from html.parser import HTMLParser
from pathlib import Path
import re
import socket
import subprocess

import pytest

from trainerctl import cli
from trainerctl.dashboard import render_dashboard
from trainerctl.mirror_browser import render_browser
from trainerctl.mirror_catalog import MirrorCatalog
from trainerctl.mirror_maps import render_map_page

from test_mirror_maps import make_mirror, map_row


ROOT = Path(__file__).resolve().parents[1]

NETWORK_MODULES = frozenset({
    'socket', 'ssl', 'socketserver', 'http.client', 'http.server', 'http.cookiejar', 'urllib.request',
    'urllib3', 'requests', 'httpx', 'aiohttp', 'ftplib', 'smtplib', 'poplib', 'imaplib', 'telnetlib',
    'xmlrpc.client', 'xmlrpc.server', 'webbrowser', 'websocket', 'websockets',
})
SCRIPT_DOWNLOAD = re.compile(
    r'Invoke-WebRequest|Invoke-RestMethod|\biwr\b|\birm\b|Net\.WebClient|WebClient\(|Start-BitsTransfer|'
    r'\bbitsadmin\b|\bcurl(?:\.exe)?\b|\bwget\b|DownloadFile|DownloadString', re.I)
JS_NETWORK = re.compile(
    r"require\(\s*['\"](?:node:)?(?:http|https|net|tls|dgram|dns)['\"]\s*\)|from\s+['\"](?:node:)?"
    r"(?:http|https|net|tls|dgram|dns)['\"]|\bfetch\s*\(|XMLHttpRequest|new\s+WebSocket|EventSource|"
    r"sendBeacon|importScripts|\bnet\.(?:request|fetch)\b|crashReporter|autoUpdater")
REMOTE_LITERAL = re.compile(r"\b(?:https?|wss?|ftp)://", re.I)
# XML namespace identifiers are names, not requests.
NAMESPACE = re.compile(r"http://www\.w3\.org/(?:2000/svg|1999/xhtml|1999/xlink|XML/1998/namespace)")
NETWORK_SCHEME = re.compile(r"^\s*(?:(?:https?|wss?|ftp):|//)", re.I)
URL_ATTRIBUTES = frozenset({'src', 'href', 'srcset', 'poster', 'action', 'formaction', 'data', 'background',
                           'cite', 'longdesc', 'ping', 'manifest', 'xlink:href', 'icon'})
CSS_URL = re.compile(r"url\(\s*['\"]?\s*([^'\")\s]+)|@import\s+(?:url\()?\s*['\"]?([^'\")\s;]+)", re.I)


def relative(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def python_runtime_files():
    files = [*sorted((ROOT / 'src/trainerctl').rglob('*.py')), *sorted((ROOT / 'tools').rglob('*.py'))]
    return [path for path in files if '__pycache__' not in path.parts]


def network_imports(path: Path) -> set[str]:
    found = set()
    for node in ast.walk(ast.parse(path.read_text(encoding='utf-8-sig'), filename=str(path))):
        if isinstance(node, ast.Import):
            names = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            names = [node.module, *(f'{node.module}.{alias.name}' for alias in node.names)]
        else:
            continue
        found.update(name for name in names if name in NETWORK_MODULES or name.split('.')[0] in NETWORK_MODULES)
    return found


def test_runtime_python_imports_no_network_api():
    offenders = {relative(path): sorted(network_imports(path)) for path in python_runtime_files()
                 if network_imports(path)}
    assert offenders == {}, 'Tweakloom makes no network requests; downloads belong in .sync'


def test_the_cover_fetcher_moved_to_sync():
    assert not (ROOT / 'tools/fetch_covers.py').exists()
    assert not (ROOT / 'tools/commands/Fetch Covers.cmd').exists()
    assert not (ROOT / 'apps/workbench/desktop/library-art.cjs').exists()


def app_script_files():
    workbench = ROOT / 'apps/workbench'
    return [*sorted((workbench / 'desktop').glob('*.cjs')), *sorted((workbench / 'shell').glob('*.js')),
            *sorted((workbench / 'shell').glob('*.html')), *sorted((workbench / 'shell').glob('*.css')),
            *sorted((ROOT / 'src/trainerctl/ui').glob('*.js')), *sorted((ROOT / 'src/trainerctl/ui').glob('*.css'))]


# Exact network-API matches allowed in one file each: local IPC only, each pinned by its own
# test. Empty today: the Cheat Engine pipe is served by the Rust host, not by Node.
JS_EXEMPT: dict[str, set[str]] = {}


def test_app_and_page_scripts_open_no_connection_and_name_no_remote_host():
    offenders = []
    for path in app_script_files():
        text = path.read_text(encoding='utf-8')
        for match in JS_NETWORK.finditer(text):
            if match.group(0) in JS_EXEMPT.get(relative(path), ()):
                continue
            offenders.append(f'{relative(path)}: {match.group(0)}')
        for match in REMOTE_LITERAL.finditer(NAMESPACE.sub('', text)):
            line = text.count('\n', 0, match.start()) + 1
            offenders.append(f'{relative(path)}:{line}: remote URL literal')
    assert offenders == []
    assert any(path.name == 'offline.cjs' for path in app_script_files()), 'the session network lock exists'
    for name, matches in JS_EXEMPT.items():
        text = (ROOT / name).read_text(encoding='utf-8')
        assert all(match in text for match in matches), f'stale exemption {name}'


def test_cheat_engine_link_is_a_local_named_pipe_only():
    # Multi-mod's Cheat Engine bridge: one one-time local named pipe to the owner's own
    # Cheat Engine. The shipped Rust host serves it (--pipe-relay) because a Node pipe
    # server cannot refuse network (SMB) clients; Node only relays bytes over stdio.
    path = ROOT / 'apps/workbench/desktop/ce-bridge.cjs'
    text = path.read_text(encoding='utf-8')
    assert r"const LOCAL_PIPE = /^\\\\\.\\pipe\\tweakloom-ce-" in text, 'only \\\\.\\pipe\\tweakloom-ce-<uuid>'
    assert 'if (!LOCAL_PIPE.test(address))' in text and "'--pipe-relay'" in text
    for pattern in (r"require\(\s*['\"](?:node:)?(?:net|http|https|http2|tls|dgram|dns)['\"]", r'\bnet\.connect\b',
                    r'createConnection', r'createServer', r'\.listen\(\s*(?:\d|\{)', r'127\.0\.0\.1', r'\blocalhost\b'):
        assert not re.search(pattern, text), f'ce-bridge.cjs: {pattern}'
    others = [relative(item) for item in (ROOT / 'apps/workbench/desktop').glob('*.cjs')
              if re.search(r"require\(\s*['\"](?:node:)?net['\"]", item.read_text(encoding='utf-8'))]
    assert others == [], 'no desktop module serves or opens raw sockets'
    relay = (ROOT / 'apps/trainer-host/src/pipe_relay.rs').read_text(encoding='utf-8')
    for required in ('PIPE_REJECT_REMOTE_CLIENTS', 'FILE_FLAG_FIRST_PIPE_INSTANCE', 'const MAX_INSTANCES: u32 = 1;',
                     'MAX_INSTANCES,', r'format!(r"\\.\pipe\{name}")', 'strip_prefix("tweakloom-ce-")'):
        assert required in relay, f'pipe_relay.rs: {required}'
    for pattern in (r'std::net', r'\bTcpStream\b', r'\bTcpListener\b', r'\bUdpSocket\b', r'\bWSA[A-Za-z]*\b',
                    r'Networking::WinSock', r'\bsocket\s*\('):
        assert not re.search(pattern, relay), f'pipe_relay.rs: {pattern}'
    lua = (ROOT / 'apps/workbench/desktop/ce-bridge.lua').read_text(encoding='utf-8')
    for pattern in (r'\bio\.open\b', r'\bio\.popen\b', r'\bos\.execute\b', r'\bsocket\b', r'\bhttps?\b',
                    r'\bloadstring\b', r'\bdofile\b'):
        assert not re.search(pattern, lua, re.I), f'ce-bridge.lua: {pattern}'
    pipes = [argument.split(',')[0].strip() for argument in re.findall(r'connectToPipe\(([^)]*)\)', lua)]
    assert pipes and set(pipes) <= {'PIPE', r"'\\\\.\\pipe\\' .. PIPE"}, f'ce-bridge.lua connects to {pipes}'


def test_trainer_helper_link_is_loopback_only():
    # The one socket in the app: an HTTP/2 link to the local trainer helper.
    path = ROOT / 'apps/workbench/desktop/tophat-protocol.cjs'
    text = path.read_text(encoding='utf-8')
    assert "require('node:http2')" in text
    assert "server.listen(port, '127.0.0.1')" in text
    assert "!== '127.0.0.1') throw" in text
    others = [relative(item) for item in (ROOT / 'apps/workbench/desktop').glob('*.cjs')
              if item != path and re.search(r"require\(\s*['\"](?:node:)?http2['\"]", item.read_text(encoding='utf-8'))]
    assert others == []


def test_native_hosts_open_no_sockets():
    # The shipped native helpers (Rust and C#) talk to Tweakloom over stdio and local pipes only.
    pattern = re.compile(r'std::net|\bTcpStream\b|\bTcpListener\b|\bUdpSocket\b|\bWSAStartup\b|Networking::WinSock'
                         r'|\breqwest\b|\bureq\b|\bhyper::|WinHttp|URLDownloadToFile|InternetOpen|System\.Net')
    skip = {'tests', 'target', 'node_modules', 'bin', 'obj'}
    sources = [path for folder in ('trainer-host', 'trainerlib-host', 'trainer-input')
               for suffix in ('*.rs', '*.cs', '*.c', '*.cpp', '*.h')
               for path in (ROOT / 'apps' / folder).rglob(suffix)
               if not skip & set(path.relative_to(ROOT / 'apps' / folder).parts)]
    assert sources, 'native host sources found'
    offenders = [f'{relative(path)}: {match.group(0)}' for path in sources
                 for match in pattern.finditer(path.read_text(encoding='utf-8', errors='replace'))]
    assert offenders == []


def test_maintenance_scripts_download_nothing():
    scripts = [ROOT / 'build.cmd', *sorted((ROOT / 'tools/commands').glob('*.cmd')), *sorted((ROOT / 'tools').glob('*.ps1'))]
    offenders = [f'{relative(path)}: {match.group(0)}' for path in scripts
                 for match in SCRIPT_DOWNLOAD.finditer(path.read_text(encoding='utf-8-sig'))]
    assert offenders == []


class PageReferences(HTMLParser):
    """Every URL a page asks the browser to load, and its content policy."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.urls, self.policies, self._tag = [], [], None

    def handle_starttag(self, tag, attrs):
        self._tag = tag
        values = dict(attrs)
        if tag == 'meta' and (values.get('http-equiv') or '').lower() == 'content-security-policy':
            self.policies.append(values.get('content') or '')
        for name, value in attrs:
            name = name.lower()
            if value is None:
                continue
            if name == 'srcset':
                self.urls.extend(part.strip().split(' ')[0] for part in value.split(','))
            elif name in URL_ATTRIBUTES:
                self.urls.append(value)
            elif name == 'style':
                self.urls.extend(css_urls(value))

    def handle_data(self, data):
        if self._tag == 'style':
            self.urls.extend(css_urls(data))

    def handle_endtag(self, tag):
        self._tag = None


def css_urls(text: str) -> list[str]:
    return [first or second for first, second in CSS_URL.findall(text)]


def assert_offline_page(html: str, name: str):
    page = PageReferences()
    page.feed(html)
    remote = [url for url in page.urls if NETWORK_SCHEME.match(url)]
    assert remote == [], f'{name} asks the browser for remote URLs'
    assert page.policies, f'{name} declares a content security policy'
    for policy in page.policies:
        sources = [token for directive in policy.split(';') for token in directive.split()[1:]]
        assert not [token for token in sources if '://' in token or token.rstrip(':').lower() in
                    {'http', 'https', 'ws', 'wss', 'ftp', '*'}], f'{name}: {policy}'
        assert re.search(r"\bconnect-src 'none'|default-src 'none'", policy), f'{name}: {policy}'


def test_the_guards_recognise_network_code(tmp_path: Path):
    sample = tmp_path / 'sample.py'
    sample.write_text('import urllib.request\nfrom http import client\nimport socket as s\n', encoding='utf-8')
    assert network_imports(sample) >= {'urllib.request', 'http.client', 'socket'}
    for snippet in ("require('node:https')", "fetch('page.json')", 'new WebSocket(url)', 'net.request({})'):
        assert JS_NETWORK.search(snippet), snippet
    assert REMOTE_LITERAL.search("img.src = 'https://cdn.example.invalid/a.png'")
    assert not REMOTE_LITERAL.search(NAMESPACE.sub('', "createElementNS('http://www.w3.org/2000/svg', 'svg')"))
    assert SCRIPT_DOWNLOAD.search('Invoke-WebRequest -Uri $source')
    policy = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'
    for body in ('<img src="https://example.invalid/a.png">', '<div style="background:url(//example.invalid/a)">',
                 '<img srcset="a.png 1x, https://example.invalid/b.png 2x">'):
        with pytest.raises(AssertionError):
            assert_offline_page(policy + body, 'sample')
    with pytest.raises(AssertionError):
        assert_offline_page('<meta http-equiv="Content-Security-Policy" content="img-src https:">', 'sample')


@pytest.fixture
def built(tmp_path: Path) -> MirrorCatalog:
    # The fictional mirror keeps remote tile and pin URLs as data.
    catalog = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / 'out', root=tmp_path)
    catalog.build(maps_mode='deep')
    return catalog


def test_generated_pages_load_only_local_files(built: MirrorCatalog, tmp_path: Path):
    source = '\n'.join(path.read_text(encoding='utf-8') for path in built.mirror_root.rglob('*.json'))
    assert REMOTE_LITERAL.search(source), 'the fixture carries remote URLs as data'
    assert_offline_page(render_browser(built), 'library page')
    for source_map_id in ('696', '700'):
        assert_offline_page(render_map_page(built, map_row(built, source_map_id), mirror_root=built.mirror_root),
                            f'map page {source_map_id}')
    assert_offline_page(render_dashboard([], tmp_path), 'dashboard')
    for name in ('missing.html', 'overlay.html', 'datapacks.html'):
        assert_offline_page((ROOT / 'apps/workbench/shell' / name).read_text(encoding='utf-8'), name)


def test_catalog_build_and_page_render_open_no_socket(tmp_path: Path, monkeypatch):
    attempts = []

    def refuse(name):
        def blocked(*args, **kwargs):
            attempts.append(name)
            raise OSError(f'network refused in test: {name}')
        return blocked

    monkeypatch.setattr(socket.socket, 'connect', refuse('connect'))
    monkeypatch.setattr(socket.socket, 'connect_ex', refuse('connect_ex'))
    monkeypatch.setattr(socket, 'create_connection', refuse('create_connection'))
    monkeypatch.setattr(socket, 'getaddrinfo', refuse('getaddrinfo'))
    monkeypatch.setattr(subprocess, 'Popen', refuse('subprocess'))
    mirror = make_mirror(tmp_path)
    out, page = tmp_path / 'out', tmp_path / 'out' / 'browser.html'
    common = ['--root', str(tmp_path), 'mirror-index']
    paths = ['--mirror', str(mirror), '--output', str(out), '--maps', 'deep']
    assert cli.main([*common, 'build', *paths]) == 0
    assert cli.main([*common, 'browse', *paths, '--page', str(page)]) == 0
    assert page.is_file() and attempts == []
    assert_offline_page(page.read_text(encoding='utf-8'), 'rendered library page')
