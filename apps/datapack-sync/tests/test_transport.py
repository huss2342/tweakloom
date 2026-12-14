from collections import deque
from datetime import datetime, timedelta, timezone
import hashlib
from pathlib import Path
import socket
import ssl
import sys
from threading import Thread
from time import monotonic

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    import transport
finally:
    sys.path.pop(0)


URL = "https://packs.example.test/feed/catalog.json"


@pytest.mark.parametrize("url", [
    "http://packs.example.test/catalog.json", "https://user@packs.example.test/catalog.json",
    "https://packs.example.test/catalog.json?query=hidden", "https://packs.example.test:444/catalog.json",
    "https://packs.example.test/catalog.json#", "https://packs.example.test/catalog.json?",
    "https://packs.example.test/%2e%2e/catalog.json", "https://packs.example.test/../catalog.json",
    "https://packs.example.test/x//catalog.json", "https://packs.example.test",
    "https://packs.example.test\\catalog.json", "https://packs.example.test/cat\talog.json",
    "https://127.0.0.1/catalog.json", "https://[::1]/catalog.json", "https://foo.local/catalog.json",
    "https://localhost/catalog.json", "https://pack's.example.test/catalog.json",
])
def test_catalog_url_parsing_refuses_unsupported_targets(url):
    with pytest.raises(ValueError):
        transport.fetch_catalog(url)


def test_canonical_source_keeps_catalog_directory():
    assert transport.normalize_catalog_url(" HTTPS://PACKS.example.test:443/feed/catalog.json  ") == URL


def answer(ip):
    if ":" in ip:
        return (socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, 443, 0, 0))
    return (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, 443))


@pytest.mark.parametrize("restricted", [
    "127.0.0.1", "10.0.0.1", "192.0.2.1", "224.0.0.1", "169.254.20.1", "::1", "fc00::1",
    "::ffff:127.0.0.1", "64:ff9b::7f00:1",
])
def test_mixed_dns_answers_fail_closed(monkeypatch, restricted):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *args: [answer("1.1.1.1"), answer(restricted)])
    with pytest.raises(ValueError, match="public addresses"):
        transport._addresses("packs.example.test", monotonic() + 1)


class FakeSocket:
    def __init__(self, reply):
        self.reply = memoryview(reply)
        self.offset = 0
        self.request = b""
        self.closed = False

    def settimeout(self, timeout):
        assert 0 < timeout <= transport._IDLE_SECONDS

    def recv_into(self, buffer):
        chunk = self.reply[self.offset:self.offset + len(buffer)]
        buffer[:len(chunk)] = chunk
        self.offset += len(chunk)
        return len(chunk)

    def sendall(self, payload):
        self.request += payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.closed = True


def response(body, headers=None, status="200 OK"):
    headers = f"Content-Length: {len(body)}\r\n" if headers is None else headers
    return f"HTTP/1.1 {status}\r\n{headers}\r\n".encode("ascii") + body


@pytest.fixture
def replies(monkeypatch):
    expected, used = deque(), []

    def connect(host, deadline):
        assert host == "packs.example.test"
        assert deadline > monotonic()
        instance = FakeSocket(expected.popleft())
        used.append(instance)
        return instance

    monkeypatch.setattr(transport, "_connect", connect)
    return expected, used


def row(body=b"fiction"):
    digest = hashlib.sha256(body).hexdigest()
    return {
        "id": "grove-map", "version": 1, "sha256": digest, "bytes": len(body),
        "path": f"packs/grove-map/1/{digest}.zip",
    }


def test_fetch_only_requests_catalog_then_a_selected_pack(replies, tmp_path):
    expected, used = replies
    expected.extend([response(b'{"catalog":"fiction"}'), response(b"fiction")])
    assert transport.fetch_catalog(URL) == b'{"catalog":"fiction"}'
    assert len(used) == 1
    assert used[0].request.startswith(b"GET /feed/catalog.json HTTP/1.1\r\n")
    output = tmp_path / "pack.zip"
    transport.fetch_package(URL, row(), output)
    assert output.read_bytes() == b"fiction"
    assert used[1].request.startswith(f"GET /feed/{row()['path']} HTTP/1.1\r\n".encode("ascii"))
    assert all(item.closed for item in used)
    assert not expected


@pytest.mark.parametrize("reply", [
    response(b"", "Location: https://other.example.test/catalog.json\r\n", "302 Found"),
    response(b"compressed", "Content-Encoding: gzip\r\n"),
    response(b"body", "Content-Length: 4\r\nContent-Length: 4\r\n"),
    response(b"short", "Content-Length: 999\r\n"),
    response(b"", f"Content-Length: {transport.MAX_CATALOG_BYTES + 1}\r\n"),
])
def test_fetch_rejects_redirect_encoding_and_incorrect_lengths(replies, reply):
    expected, used = replies
    expected.append(reply)
    with pytest.raises(ValueError):
        transport.fetch_catalog(URL)
    assert len(used) == 1 and used[0].closed


def test_chunked_payload_and_wire_size_limits(replies, monkeypatch):
    expected, _ = replies
    expected.append(response(b"4\r\ntest\r\n0\r\n\r\n", "Transfer-Encoding: chunked\r\n"))
    assert transport.fetch_catalog(URL) == b"test"
    monkeypatch.setattr(transport, "MAX_CATALOG_BYTES", 4)
    expected.append(response(b"5\r\nhello\r\n0\r\n\r\n", "Transfer-Encoding: chunked\r\n"))
    with pytest.raises(ValueError, match="size limit"):
        transport.fetch_catalog(URL)


@pytest.mark.parametrize("relative", ["https://other.example.test/pack.zip", "//other.example.test/pack.zip", "../pack.zip"])
def test_package_archive_stays_in_catalog_directory(replies, tmp_path, relative):
    _, used = replies
    output = tmp_path / "pack.zip"
    with pytest.raises(ValueError, match="catalog's directory"):
        transport.fetch_package(URL, dict(row(), path=relative), output)
    assert not used and not output.exists()


def test_package_checks_hash_and_never_overwrites(replies, tmp_path):
    expected, _ = replies
    output = tmp_path / "pack.zip"
    expected.append(response(b"corrupt"))
    with pytest.raises(ValueError, match="signed catalog"):
        transport.fetch_package(URL, row(), output)
    assert not output.exists()
    output.write_bytes(b"keep me")
    expected.append(response(b"fiction"))
    with pytest.raises(ValueError):
        transport.fetch_package(URL, row(), output)
    assert output.read_bytes() == b"keep me"


def test_deadline_applies_while_reading(monkeypatch):
    reader = transport._DeadlineReader(FakeSocket(b"payload"), deadline=100.0)
    monkeypatch.setattr(transport, "monotonic", lambda: 200.0)
    with pytest.raises(TimeoutError):
        reader.readinto(bytearray(8))


def test_tls_uses_vetted_endpoint_and_verifies_catalog_hostname(tmp_path, monkeypatch):
    host = "packs.example.test"
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=2)).not_valid_after(now + timedelta(minutes=2))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(host)]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    cert_path, key_path = tmp_path / "test-cert.pem", tmp_path / "test-key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                           serialization.NoEncryption()))
    server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_context.load_cert_chain(cert_path, key_path)
    client_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    client_context.load_verify_locations(cert_path)
    seen = []
    server_context.set_servername_callback(lambda sock, name, context: seen.append(name))
    monkeypatch.setattr(transport, "_tls_context", lambda: client_context)
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example.test:9999/")

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(5)
        address = listener.getsockname()
        monkeypatch.setattr(transport, "_addresses", lambda host, deadline: [(socket.AF_INET, address)])
        errors = []

        def serve():
            try:
                client, _ = listener.accept()
                with client:
                    client.settimeout(3)
                    with server_context.wrap_socket(client, server_side=True) as tls:
                        request = tls.recv(4096)
                        assert request.startswith(b"GET /feed/catalog.json HTTP/1.1\r\n")
                        tls.sendall(response(b"fictional catalog"))
            except Exception as error:
                errors.append(error)

        worker = Thread(target=serve)
        worker.start()
        try:
            assert transport.fetch_catalog(URL) == b"fictional catalog"
        finally:
            worker.join(timeout=6)
        assert not worker.is_alive() and not errors
        assert seen == [host]


def test_default_ssl_context_keeps_system_trust_and_hostname_checks():
    config = transport._tls_context()
    assert config.verify_mode == ssl.CERT_REQUIRED
    assert config.check_hostname is True
    assert config.minimum_version == ssl.TLSVersion.TLSv1_2
