"""Short-lived libtorrent worker. Invoked only after review and peer consent."""
import ipaddress
import json
import os
import sys
import time

import libtorrent as lt


def public_filter():
    rules = lt.ip_filter()
    for cidr in ("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
                 "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
                 "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "::/0"):
        network = ipaddress.ip_network(cidr)
        rules.add_rule(str(network.network_address), str(network.broadcast_address), 1)
    return rules


def options():
    return {"enable_dht": False, "enable_lsd": False, "enable_upnp": False, "enable_natpmp": False,
            "listen_interfaces": "0.0.0.0:0", "listen_system_port_fallback": False,
            "no_connect_privileged_ports": True, "ssrf_mitigation": True, "apply_filter_to_dht": True,
            "dht_restrict_routing_ips": True, "dht_restrict_search_ips": True, "connections_limit": 60,
            "enable_incoming_tcp": False, "enable_incoming_utp": False,
            "alert_queue_size": 128, "user_agent": "Tweakloom", "anonymous_mode": True}


def parameters(raw, indexes, directory):
    params = lt.add_torrent_params()
    params.ti = lt.torrent_info(raw)
    if params.ti.name() != "tweakloom" or not indexes or list(params.ti.trackers()) or params.ti.web_seeds():
        raise ValueError("Unexpected peer job.")
    params.save_path = directory
    flags = lt.torrent_flags
    params.flags = ((params.flags | flags.apply_ip_filter | flags.disable_lsd | flags.disable_pex |
                     flags.override_trackers | flags.override_web_seeds | flags.default_dont_download)
                    & ~(flags.paused | flags.auto_managed))
    priorities = [0] * params.ti.num_files()
    for i in indexes:
        if type(i) is not int or not 0 <= i < len(priorities):
            raise ValueError("Invalid file index.")
        priorities[i] = 4
    params.file_priorities = priorities
    return params


def download(session, params):
    handle = session.add_torrent(params)
    try:
        last, high = time.monotonic(), -1
        next_lookup = last + 45
        while True:
            state = handle.status()
            print("peer", state.total_wanted_done, file=sys.stderr, flush=True)
            now = time.monotonic()
            if state.errc.value() or now - last > 240:
                raise RuntimeError("Peer transfer stalled or failed.")
            if state.is_finished and state.total_wanted and state.total_wanted_done == state.total_wanted:
                return
            if state.total_wanted_done > high:
                high, last = state.total_wanted_done, now
                next_lookup = now + 45
            elif now >= next_lookup:
                # A cold DHT or a changed VPN endpoint can miss the first
                # lookup. Retry within the stall deadline without extending it.
                handle.force_dht_announce()
                next_lookup = now + 60
            time.sleep(0.5)
    finally:
        handle.pause()
        session.remove_torrent(handle)


def main():
    indexes = json.loads(sys.stdin.buffer.readline(100000))
    params = parameters(sys.stdin.buffer.read(8 * 1024**2 + 1), indexes, os.getcwd())
    session = lt.session(options())
    session.set_ip_filter(public_filter())
    session.apply_settings({"enable_dht": True})
    download(session, params)


if __name__ == "__main__":
    main()
