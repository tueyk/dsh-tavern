import argparse
import json
import logging
import signal
import sys

from .http_server import create_server
from .store import SyncStore


def load_config(path):
    with open(path, "r", encoding="utf-8") as handle:
        config = json.load(handle)
    if not isinstance(config, dict):
        raise ValueError("config must be a JSON object")
    config.setdefault("listen_host", "127.0.0.1")
    config.setdefault("listen_port", 9451)
    config.setdefault("base_path", "/cloud-save")
    config.setdefault("data_dir", "/var/lib/dsht-sync")
    config.setdefault("max_snapshots", 10)
    config.setdefault("gc_ttl_seconds", 86400)
    token_hash = config.get("token_sha256")
    if not isinstance(token_hash, str) or len(token_hash) != 64 or any(c not in "0123456789abcdef" for c in token_hash):
        raise ValueError("config.token_sha256 must be 64 lowercase hex characters")
    if not isinstance(config["base_path"], str) or not config["base_path"].startswith("/"):
        raise ValueError("config.base_path must be an absolute path prefix")
    config["base_path"] = config["base_path"].rstrip("/")
    return config


def main(argv=None):
    parser = argparse.ArgumentParser(description="dsht-sync cloud-save archive server")
    parser.add_argument("--config", required=True, help="path to config JSON")
    parser.add_argument("--gc-interval", type=int, default=3600, help="GC interval in seconds")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config = load_config(args.config)
    store = SyncStore(
        config["data_dir"],
        max_snapshots=config["max_snapshots"],
        gc_ttl_seconds=config["gc_ttl_seconds"],
    )
    server = create_server(config, store)

    def stop(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while True:
            server.timeout = min(max(args.gc_interval, 1), 3600)
            server.handle_request()
            try:
                removed = store.gc()
                if any(removed.values()):
                    logging.getLogger("dsht_sync").info("gc %s", removed)
            except Exception:
                logging.getLogger("dsht_sync").exception("gc failed")
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        store.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
