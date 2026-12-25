"""One upload-only swarm, no Web UI, credentials, writable downloads or host ports."""
import base64
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import stat
import time

ROOT = Path("/export")
DESCRIPTOR = ROOT / "library.torrent"
PORT = Path("/run/forward/port")
MAX = 8 * 1024**2


def authenticate(raw, publisher):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    # Check the pinned publisher before a native decoder ever sees these bytes.
    header = re.match(rb"d1:c([1-9][0-9]{0,6}):", raw)
    if (not header or len(raw) > MAX or raw[-72:-65] != b"e1:s64:" or raw[-1:] != b"e"):
        raise ValueError("Unknown torrent.")
    envelope = json.loads(raw[header.end():header.end() + int(header[1])])
    public = bytes.fromhex(envelope["public_key"])
    if hashlib.sha256(public).hexdigest() != publisher:
        raise ValueError("Publisher mismatch.")
    key = Ed25519PublicKey.from_public_bytes(public)
    key.verify(raw[-65:-1], b"Tweakloom signed torrent v1\0" + raw[:-71])
    payload = base64.b64decode(envelope["catalog"], validate=True)
    key.verify(bytes.fromhex(envelope["signature"]), payload)
    return json.loads(payload)


def validate_files(metadata, catalog, directory):
    if set(metadata) != {b"info", b"c", b"s"}:
        raise ValueError("Unexpected torrent extensions.")
    info = metadata[b"info"]
    if set(info) != {b"name", b"piece length", b"pieces", b"files"} or info[b"name"] != b"tweakloom":
        raise ValueError("Unexpected file layout.")
    expected = []
    rows = catalog["packages"]
    for i, row in enumerate(rows):
        components = [b"packs", row["id"].encode("ascii"), str(row["version"]).encode(),
                      row["sha256"].encode() + b".zip"]
        if (not re.fullmatch(rb"[a-z0-9-]{1,64}", components[1]) or not components[2].isdigit()
                or not re.fullmatch(rb"[a-f0-9]{64}\.zip", components[3])):
            raise ValueError("Invalid archive path.")
        current = directory / "tweakloom"
        for component in components:
            if not stat.S_ISDIR(current.lstat().st_mode):
                raise ValueError("Redirected directory.")
            current /= component.decode("ascii")
        file = current.lstat()
        if not stat.S_ISREG(file.st_mode) or file.st_nlink != 1 or file.st_size != row["bytes"]:
            raise ValueError("Missing or linked archive.")
        expected.append({b"path": components, b"length": row["bytes"]})
        pad = -row["bytes"] % 1048576
        if pad and i + 1 < len(rows):
            expected.append({b"attr": b"p", b"path": [b".pad", f"{i}-{pad}".encode()], b"length": pad})
    if not rows or info[b"piece length"] != 1048576 or info[b"files"] != expected:
        raise ValueError("Manifest mismatch.")


def tunnel():
    index = socket.if_nametoindex("tun0")
    port = int(PORT.read_text("ascii").strip())
    if not index or not 1024 <= port <= 65535:
        raise ValueError("VPN port unavailable.")
    return index, port


def upload_parameters(lt, raw):
    # Staging verifies the signed SHA-256 of every archive. On reconnect, let
    # libtorrent check each requested piece before its first upload instead
    # of rereading the entire export. Never supply pre-verified piece bits.
    args = lt.add_torrent_params()
    args.ti = lt.torrent_info(raw)
    args.save_path = str(ROOT)
    flags = lt.torrent_flags
    args.flags = ((args.flags | flags.seed_mode | flags.apply_ip_filter | flags.upload_mode |
                   flags.disable_pex | flags.disable_lsd | flags.override_trackers |
                   flags.override_web_seeds) & ~(flags.auto_managed | flags.paused))
    return args


def start(lt, raw, port):
    config = {"listen_interfaces": f"tun0:{port}", "outgoing_interfaces": "tun0",
              "listen_system_port_fallback": False, "max_retry_port_bind": 0,
              "enable_dht": False, "enable_lsd": False, "enable_natpmp": False, "enable_upnp": False,
              "connections_limit": 60, "seeding_outgoing_connections": False,
              "anonymous_mode": True, "ssrf_mitigation": True, "no_connect_privileged_ports": True,
              "dht_restrict_routing_ips": True, "dht_restrict_search_ips": True,
              "enable_outgoing_tcp": False, "enable_outgoing_utp": False, "user_agent": "Tweakloom"}
    session = lt.session(config)
    active = session.get_settings()
    if "apply_filter_to_dht" in active:
        session.apply_settings({"apply_filter_to_dht": True})
    if any(active.get(k) != v for k, v in config.items()):
        raise RuntimeError("Unusable VPN binding.")
    rules = lt.ip_filter()
    for prefix in ("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
                   "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
                   "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
                   "203.0.113.0/24", "224.0.0.0/3", "::/0"):
        network = ipaddress.ip_network(prefix)
        rules.add_rule(str(network.network_address), str(network.broadcast_address), 1)
    session.set_ip_filter(rules)
    args = upload_parameters(lt, raw)
    session.apply_settings({"enable_dht": True})
    handle = session.add_torrent(args)
    return session, handle


def main():
    import libtorrent as lt
    publisher = os.environ["PUBLISHER"]
    if not re.fullmatch("[a-f0-9]{64}", publisher):
        raise ValueError("Set the publisher fingerprint.")
    session, stamp, revision = None, None, 0
    try:
        while True:
            endpoint = tunnel()
            info = DESCRIPTOR.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX:
                raise ValueError("Invalid seed descriptor.")
            current = endpoint, info.st_ino, info.st_mtime_ns, info.st_size
            if stamp != current:
                session = handle = None
                with DESCRIPTOR.open("rb") as f:
                    raw = f.read(MAX + 1)
                catalog = authenticate(raw, publisher)
                if catalog["revision"] < revision:
                    raise ValueError("Older seed revision.")
                validate_files(lt.bdecode(raw), catalog, ROOT)
                if tunnel() != endpoint:
                    raise ValueError("Tunnel changed.")
                session, handle = start(lt, raw, endpoint[1])
                revision, stamp = catalog["revision"], current
                print("Checking signed generation", revision)
                reported = uploaded = False
                discovery = None
                milestone = next_stats = 0
            state = handle.status()
            if state.errc.value():
                raise RuntimeError("Seed storage unavailable.")
            if not state.is_seeding:
                # A bad piece makes libtorrent leave seed mode. Stop this
                # session instead of advertising a partial export.
                if reported or state.state == lt.torrent_status.downloading:
                    raise RuntimeError("Seed verification failed.")
                progress = state.progress_ppm // 100000 * 10
                if progress > milestone and progress < 100:
                    milestone = progress
                    print(f"Verified {progress}%")
            if state.is_seeding and not reported:
                if not session.is_listening() or session.listen_port() != endpoint[1]:
                    raise RuntimeError("VPN listener unavailable.")
                print("Seeding generation", revision)
                handle.force_dht_announce()
                reported = True
            # Keep diagnostics independent of peer identities, file names and paths.
            if reported and time.monotonic() >= next_stats:
                session.post_dht_stats()
                next_stats = time.monotonic() + 30
            for alert in session.pop_alerts():
                if isinstance(alert, lt.dht_stats_alert):
                    active = state.announcing_to_dht and any(b["num_nodes"] for b in alert.routing_table)
                    if active != discovery:
                        # The first announcement can precede DHT bootstrap.
                        if active:
                            handle.force_dht_announce()
                        print("Peer discovery connected" if active else "Waiting for peer discovery")
                        discovery = active
            if state.total_payload_upload and not uploaded:
                print("First upload confirmed")
                uploaded = True
            time.sleep(2)
    finally:
        if session is not None:
            session.pause()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Seed stopped. Check VPN, forwarded port, publisher and approved export.") from None
