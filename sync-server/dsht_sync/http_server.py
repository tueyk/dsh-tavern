import hashlib
import hmac
import json
import logging
import errno
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from . import PROTOCOL_VERSION, __version__
from .errors import ServiceError
from .store import CHUNK_ID_RE, SHA256_RE, UUID_RE, validate_chunk_id

LOG = logging.getLogger("dsht_sync")
JSON_LIMIT = 2 * 1024 * 1024
VAULT_LIMIT = 64 * 1024
CHUNK_PATH_RE = re.compile(r"^/chunks/([^/]+)$")
MANIFEST_PATH_RE = re.compile(r"^/manifests/([^/]+)$")
SNAPSHOT_MANIFEST_PATH_RE = re.compile(
    r"^/snapshots/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/manifest$"
)
SNAPSHOT_PATH_RE = re.compile(
    r"^/snapshots/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$"
)


class SyncHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, config, store):
        self.config = config
        self.store = store
        super().__init__(address, SyncHandler)


class SyncHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "dsht-sync"

    def log_message(self, fmt, *args):
        LOG.info("%s %s", self.command, self.path)

    @property
    def store(self):
        return self.server.store

    @property
    def config(self):
        return self.server.config

    def do_GET(self):
        self._dispatch("GET")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_POST(self):
        self._dispatch("POST")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def do_OPTIONS(self):
        self._method_not_allowed("GET, PUT, POST")

    def _dispatch(self, method):
        self._body_read = False
        try:
            path = urlsplit(self.path).path
            if method == "GET" and path == "/healthz":
                self._send_json(200, {"ok": True, "service": "dsht-sync", "version": __version__})
                return
            base = self.config["base_path"].rstrip("/")
            if not path.startswith(base + "/v1/"):
                self._send_error(404, "not_found", "接口不存在")
                self._close_if_unread_body()
                return
            self._authenticate()
            sub = path[len(base + "/v1"):]
            self._route(method, sub)
            if method in ("PUT", "POST") and not self._body_read:
                self._close_if_unread_body()
        except ServiceError as error:
            self._send_error(error.status, error.code, error.message, error.extra)
            if error.status in (400, 401, 413):
                self.close_connection = True
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except OSError as error:
            if error.errno in (errno.ENOSPC, errno.EDQUOT):
                LOG.error("storage full while handling %s %s: %s", method, self.path, error)
                try:
                    self._send_error(507, "insufficient_storage", "服务端磁盘空间不足，请稍后重试")
                except OSError:
                    pass
                self.close_connection = True
            else:
                LOG.exception("request handling failed")
                try:
                    self._send_error(500, "internal_error", "服务端内部错误")
                except OSError:
                    pass
                self.close_connection = True
        except Exception:
            LOG.exception("request handling failed")
            try:
                self._send_error(500, "internal_error", "服务端内部错误")
            except OSError:
                pass
            self.close_connection = True

    def _authenticate(self):
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            raise ServiceError(401, "unauthorized", "需要 Bearer 访问令牌")
        token = header[len("Bearer "):].strip()
        if not token:
            raise ServiceError(401, "unauthorized", "需要 Bearer 访问令牌")
        supplied = hashlib.sha256(token.encode("utf-8")).hexdigest()
        expected = self.config.get("token_sha256", "")
        if not isinstance(expected, str) or not hmac.compare_digest(supplied, expected):
            raise ServiceError(401, "unauthorized", "访问令牌无效")

    def _route(self, method, sub):
        if sub == "/meta":
            self._require_method(method, "GET")
            self._send_json(200, {
                "ok": True,
                "protocolVersion": PROTOCOL_VERSION,
                "serverVersion": __version__,
                "maxSnapshots": self.store.max_snapshots,
                "maxChunkBytes": self.store.max_chunk_bytes,
                "maxManifestBytes": self.store.max_manifest_bytes,
                "maxJsonBytes": JSON_LIMIT,
            })
            self._close_if_unread_body()
            return
        if sub == "/vault":
            if method == "GET":
                self._close_if_unread_body()
                record = self.store.get_vault()
                if record is None:
                    raise ServiceError(404, "vault_not_found", "vault 尚未创建")
                self._send_json(200, {"ok": True, "vault": record})
                return
            if method == "PUT":
                body = self._read_body(VAULT_LIMIT)
                record = self._parse_json(body)
                stored = self.store.put_vault(record)
                self._send_json(201, {"ok": True, "vault": stored})
                return
            self._method_not_allowed("GET, PUT")
        if sub == "/chunks/present":
            self._require_method(method, "POST")
            body = self._parse_json(self._read_body(JSON_LIMIT))
            if not isinstance(body, dict) or not isinstance(body.get("ids"), list):
                raise ServiceError(400, "invalid_request", "请求需要 ids 数组")
            present = self.store.present_chunks(body["ids"])
            self._send_json(200, {"ok": True, "present": present})
            return
        match = CHUNK_PATH_RE.fullmatch(sub)
        if match:
            chunk_id = validate_chunk_id(match.group(1))
            if method == "GET":
                self._close_if_unread_body()
                data = self.store.get_chunk(chunk_id)
                if data is None:
                    raise ServiceError(404, "chunk_not_found", "块不存在")
                self._send_bytes(200, data, "application/octet-stream")
                return
            if method == "PUT":
                data = self._read_body(self.store.max_chunk_bytes)
                created = self.store.put_chunk(chunk_id, data)
                self._send_json(201 if created else 200, {"ok": True, "id": chunk_id})
                return
            self._method_not_allowed("GET, PUT")
        match = MANIFEST_PATH_RE.fullmatch(sub)
        if match:
            digest = match.group(1)
            if not SHA256_RE.fullmatch(digest):
                raise ServiceError(400, "invalid_manifest_digest", "清单摘要格式无效")
            if method == "PUT":
                data = self._read_body(self.store.max_manifest_bytes)
                created = self.store.put_manifest(digest, data)
                self._send_json(201 if created else 200, {"ok": True, "sha256": digest})
                return
            self._method_not_allowed("PUT")
        if sub == "/snapshots":
            if method == "GET":
                self._close_if_unread_body()
                self._send_json(200, {"ok": True, "snapshots": self.store.list_snapshots()})
                return
            if method == "POST":
                body = self._parse_json(self._read_body(JSON_LIMIT))
                if not isinstance(body, dict):
                    raise ServiceError(400, "invalid_request", "请求必须是 JSON 对象")
                result = self.store.commit_snapshot(
                    body.get("id"),
                    body.get("manifestSha256"),
                    body.get("chunkIds"),
                    body.get("expectedEvict"),
                )
                result["ok"] = True
                self._send_json(200, result)
                return
            self._method_not_allowed("GET, POST")
        match = SNAPSHOT_MANIFEST_PATH_RE.fullmatch(sub)
        if match:
            self._require_method(method, "GET")
            self._close_if_unread_body()
            snapshot_id = match.group(1).lower()
            data = self.store.get_snapshot_manifest(snapshot_id)
            if data is None:
                raise ServiceError(404, "snapshot_not_found", "快照或清单不存在")
            self._send_bytes(200, data, "application/octet-stream")
            return
        match = SNAPSHOT_PATH_RE.fullmatch(sub)
        if match:
            self._require_method(method, "GET")
            self._close_if_unread_body()
            snapshot_id = match.group(1).lower()
            record = self.store.get_snapshot(snapshot_id)
            if record is None:
                raise ServiceError(404, "snapshot_not_found", "快照不存在")
            self._send_json(200, {"ok": True, "snapshot": record})
            return
        raise ServiceError(404, "not_found", "接口不存在")

    def _require_method(self, method, allowed):
        if method not in allowed.split(", "):
            self._method_not_allowed(allowed)

    def _method_not_allowed(self, allowed):
        raise ServiceError(405, "method_not_allowed", "请求方法不允许", {"allow": allowed})

    def _read_body(self, limit):
        if self._body_read:
            raise ServiceError(400, "body_already_read", "请求体已读取")
        if self.headers.get("Transfer-Encoding"):
            raise ServiceError(400, "invalid_request", "不支持分块传输请求体")
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise ServiceError(411, "length_required", "缺少 Content-Length")
        try:
            length = int(raw_length)
        except ValueError:
            raise ServiceError(400, "invalid_request", "Content-Length 无效")
        if length < 0:
            raise ServiceError(400, "invalid_request", "Content-Length 无效")
        if length > limit:
            self._body_read = True
            raise ServiceError(413, "payload_too_large", "请求体超过大小上限")
        data = self.rfile.read(length)
        if len(data) != length:
            raise ServiceError(400, "invalid_request", "请求体不完整")
        self._body_read = True
        return data

    def _parse_json(self, data):
        try:
            return json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ServiceError(400, "invalid_json", "请求体不是有效 JSON")

    def _close_if_unread_body(self):
        length = self.headers.get("Content-Length")
        if length and length != "0" and not self._body_read:
            self.close_connection = True

    def _send_body(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _send_json(self, status, payload, extra=None):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self._send_body(status, body, "application/json; charset=utf-8")

    def _send_bytes(self, status, data, content_type):
        self._send_body(status, data, content_type)

    def _send_error(self, status, code, message, extra=None):
        payload = {"ok": False, "error": {"code": code, "message": message}}
        if extra:
            payload["error"].update(extra)
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        try:
            self._send_body(status, body, "application/json; charset=utf-8")
        except OSError:
            pass


def create_server(config, store):
    host = config.get("listen_host", "127.0.0.1")
    port = int(config.get("listen_port", 9451))
    return SyncHTTPServer((host, port), config, store)
