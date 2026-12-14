"""Public HTTPS transport for the explicitly launched datapack companion."""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import http.client
import io
import ipaddress
from pathlib import Path
from queue import Empty, Queue
import re
import socket
import ssl
from threading import Thread
from time import monotonic
from urllib.parse import urlsplit

from format import MAX_CATALOG_BYTES, MAX_PACKAGE_BYTES


_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_SEGMENT = re.compile(r"[A-Za-z0-9._~-]{1,128}")
_HASH = re.compile(r"[0-9a-f]{64}")
_PACKAGE_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_SIZE = re.compile(r"[0-9]{1,12}")
_NAT64 = (ipaddress.IPv6Network("64:ff9b::/96"), ipaddress.IPv6Network("64:ff9b:1::/48"))
_HEADER_BYTES = 64 * 1024
_CHUNK_BYTES = 128 * 1024
_IDLE_SECONDS = 15
_CATALOG_SECONDS = 30


def normalize_catalog_url(url: str) -> str:
    """Accept a canonical path on a public HTTPS domain. DNS is checked on fetch."""
    if not isinstance(url, str):
        raise ValueError("Enter a public HTTPS datapack URL.")
    url = url.strip()
    if (not url or len(url) > 2048 or not url.isascii()
            or any(ord(char) < 33 or ord(char) == 127 for char in url)
            or any(char in url for char in ("@", "?", "#", "\\", "%"))):
        raise ValueError("Enter a public HTTPS datapack URL without credentials, parameters, or a fragment.")
    try:
        parsed = urlsplit(url)
        host, port = parsed.hostname or "", parsed.port
    except ValueError:
        raise ValueError("Enter a public HTTPS datapack URL.") from None
    labels = host.split(".")
    if (parsed.scheme != "https" or port not in (None, 443)
            or parsed.netloc.lower() not in (host, f"{host}:443")
            or len(host) > 253 or len(labels) < 2 or labels[-1].isdigit()
            or labels[-1] in {"local", "localhost", "internal", "home", "lan"}
            or not all(label and _LABEL.fullmatch(label) for label in labels)
            or not parsed.path.startswith("/")
            or not all(_SEGMENT.fullmatch(part) and part not in (".", "..")
                       for part in parsed.path[1:].split("/"))):
        raise ValueError("Enter an HTTPS URL for a catalog file on a public domain.")
    return f"https://{host}{parsed.path}"


def _remaining(deadline: float) -> float:
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError
    return min(remaining, _IDLE_SECONDS)


def _public(address: str) -> bool:
    ip = ipaddress.ip_address(address)
    if not ip.is_global or ip.is_multicast or ip.is_reserved:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        return (not ip.is_site_local and ip.scope_id is None and ip.ipv4_mapped is None
                and ip.sixtofour is None and ip.teredo is None and not any(ip in net for net in _NAT64))
    return True


def _addresses(host: str, deadline: float) -> list[tuple]:
    # The system resolver's own timeout may outlive the bounded request.
    answer: Queue = Queue(maxsize=1)

    def resolve() -> None:
        try:
            answer.put(socket.getaddrinfo(host, 443, socket.AF_UNSPEC, socket.SOCK_STREAM, socket.IPPROTO_TCP))
        except OSError:
            answer.put([])

    Thread(target=resolve, daemon=True).start()
    try:
        records = answer.get(timeout=_remaining(deadline))
    except Empty:
        raise ValueError("The datapack domain lookup timed out.") from None
    if not records or len(records) > 64:
        raise ValueError("Could not resolve the datapack domain.")
    addresses = []
    for family, _, _, _, sockaddr in records:
        if family not in (socket.AF_INET, socket.AF_INET6) or not _public(sockaddr[0]):
            raise ValueError("The datapack domain does not resolve only to public addresses.")
        # Connect to the numeric address we checked. Never resolve the name a second time.
        address = str(ipaddress.ip_address(sockaddr[0]))
        endpoint = (family, (address, 443) if family == socket.AF_INET else (address, 443, 0, 0))
        if endpoint not in addresses:
            addresses.append(endpoint)
    return addresses


def _tls_context() -> ssl.SSLContext:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_default_certs(ssl.Purpose.SERVER_AUTH)
    return context


def _connect(host: str, deadline: float) -> ssl.SSLSocket:
    context = _tls_context()
    for family, address in _addresses(host, deadline):
        raw = socket.socket(family, socket.SOCK_STREAM, socket.IPPROTO_TCP)
        try:
            raw.settimeout(_remaining(deadline))
            raw.connect(address)
            raw.settimeout(_remaining(deadline))
            return context.wrap_socket(raw, server_hostname=host)
        except OSError:
            raw.close()
    raise ValueError("Could not make a verified HTTPS connection to the datapack.")


class _DeadlineReader(io.RawIOBase):
    """Keep one deadline even when headers or chunks arrive a byte at a time."""

    def __init__(self, sock: ssl.SSLSocket, deadline: float) -> None:
        super().__init__()
        self.sock = sock
        self.deadline = deadline
        self.limit = _HEADER_BYTES
        self.received = 0

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        remaining = self.limit - self.received
        if remaining <= 0:
            raise ValueError("The datapack response is too large.")
        self.sock.settimeout(_remaining(self.deadline))
        count = self.sock.recv_into(memoryview(buffer)[:remaining])
        self.received += count
        return count

    def makefile(self, mode: str) -> io.BufferedReader:
        if mode != "rb":
            raise ValueError("Invalid datapack response.")
        return io.BufferedReader(self)


def _length(headers, maximum: int, expected: int | None) -> None:
    encoding = headers.get_all("Content-Encoding", [])
    transfer = headers.get_all("Transfer-Encoding", [])
    lengths = headers.get_all("Content-Length", [])
    if ((encoding and [value.lower() for value in encoding] != ["identity"])
            or (transfer and ([value.lower() for value in transfer] != ["chunked"] or lengths))
            or len(lengths) > 1):
        raise ValueError("The datapack server returned unsupported response headers.")
    if lengths:
        if not _SIZE.fullmatch(lengths[0]):
            raise ValueError("The datapack server returned an invalid size.")
        size = int(lengths[0])
        if not 1 <= size <= maximum or (expected is not None and size != expected):
            raise ValueError("The datapack response size does not match the catalog.")


@contextmanager
def _response(url: str, maximum: int, seconds: int, *, expected: int | None = None):
    parsed = urlsplit(url)
    host = parsed.hostname
    assert host is not None
    deadline = monotonic() + seconds
    try:
        with _connect(host, deadline) as sock:
            sock.settimeout(_remaining(deadline))
            sock.sendall((f"GET {parsed.path} HTTP/1.1\r\nHost: {host}\r\n"
                          "Accept-Encoding: identity\r\nConnection: close\r\n\r\n").encode("ascii"))
            reader = _DeadlineReader(sock, deadline)
            with http.client.HTTPResponse(reader, method="GET") as response:
                response.begin()
                if response.status != 200:
                    raise ValueError("The datapack server did not return the requested file. Redirects are unavailable.")
                _length(response.headers, maximum, expected)
                # Includes chunk framing as well as decoded bytes.
                reader.limit = _HEADER_BYTES + maximum + max(_HEADER_BYTES, maximum // 8)
                yield response
    except (OSError, http.client.HTTPException):
        raise ValueError("The datapack transfer did not complete.") from None


def _chunks(response, maximum: int):
    total = 0
    while True:
        chunk = response.read1(min(_CHUNK_BYTES, maximum + 1 - total))
        if not chunk:
            return
        total += len(chunk)
        if total > maximum:
            raise ValueError("The datapack response exceeds its size limit.")
        yield chunk


def fetch_catalog(url: str) -> bytes:
    with _response(normalize_catalog_url(url), MAX_CATALOG_BYTES, _CATALOG_SECONDS) as response:
        expected = response.length
        body = b"".join(_chunks(response, MAX_CATALOG_BYTES))
    if not body or (expected is not None and len(body) != expected):
        raise ValueError("The datapack server sent an incomplete catalog.")
    return body


def fetch_package(url: str, row: dict, target: Path) -> None:
    """Stream one catalog-selected package into the caller's private staging folder."""
    url = normalize_catalog_url(url)
    package_id, version = row.get("id"), row.get("version")
    sha256, size = row.get("sha256"), row.get("bytes")
    if (not isinstance(package_id, str) or len(package_id) > 64 or not _PACKAGE_ID.fullmatch(package_id)
            or type(version) is not int or not 1 <= version <= 2**31 - 1
            or not isinstance(sha256, str) or not _HASH.fullmatch(sha256)
            or type(size) is not int or not 1 <= size <= MAX_PACKAGE_BYTES):
        raise ValueError("Invalid datapack package record.")
    relative = f"packs/{package_id}/{version}/{sha256}.zip"
    if row.get("path") != relative:
        raise ValueError("A datapack package must stay in the catalog's directory.")
    package_url = f"{url.rsplit('/', 1)[0]}/{relative}"
    digest, received, created = hashlib.sha256(), 0, False
    try:
        with _response(package_url, size, min(3600, 120 + size // 65_536), expected=size) as response:
            with target.open("xb") as stream:
                created = True
                for chunk in _chunks(response, size):
                    stream.write(chunk)
                    received += len(chunk)
                    digest.update(chunk)
        if received != size or digest.hexdigest() != sha256:
            raise ValueError("The downloaded package does not match the signed catalog.")
    except (OSError, ValueError):
        if created:
            target.unlink(missing_ok=True)
        raise
