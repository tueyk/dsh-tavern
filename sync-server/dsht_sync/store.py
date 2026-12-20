import hashlib
import json
import os
import re
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .errors import ServiceError

SCHEMA_VERSION = 1
CHUNK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def utc_iso(ms):
    dt = datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def validate_chunk_id(value):
    if not isinstance(value, str) or not CHUNK_ID_RE.fullmatch(value):
        raise ServiceError(400, "invalid_chunk_id", "块 ID 格式无效")
    return value


def validate_sha256(value):
    if not isinstance(value, str) or not SHA256_RE.fullmatch(value):
        raise ServiceError(400, "invalid_manifest_digest", "清单摘要格式无效")
    return value


def validate_snapshot_id(value):
    if not isinstance(value, str) or not UUID_RE.fullmatch(value):
        raise ServiceError(400, "invalid_snapshot_id", "快照 ID 格式无效")
    return value.lower()


class SyncStore:
    """SQLite index + content-addressed files. All mutations are serialized by one lock."""

    def __init__(
        self, data_dir, *, max_snapshots=10, gc_ttl_seconds=86400,
        max_chunk_bytes=4 * 1024 * 1024 + 64, max_manifest_bytes=8 * 1024 * 1024,
        max_chunk_ids_per_snapshot=50000,
    ):
        self.data_dir = Path(data_dir)
        self.chunks_dir = self.data_dir / "chunks"
        self.manifests_dir = self.data_dir / "manifests"
        self.tmp_dir = self.data_dir / "tmp"
        self.db_path = self.data_dir / "state.sqlite3"
        self.max_snapshots = int(max_snapshots)
        self.gc_ttl_seconds = int(gc_ttl_seconds)
        self.max_chunk_bytes = int(max_chunk_bytes)
        self.max_manifest_bytes = int(max_manifest_bytes)
        self.max_chunk_ids_per_snapshot = int(max_chunk_ids_per_snapshot)
        if self.max_snapshots < 1:
            raise ValueError("max_snapshots must be >= 1")
        for directory in (self.data_dir, self.chunks_dir, self.manifests_dir, self.tmp_dir):
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        # No task can be writing temp files before this store instance exists; any leftovers
        # are from a previous process that died mid-write and must never be served.
        for leftover in self.tmp_dir.iterdir():
            try:
                if leftover.is_file() or leftover.is_symlink():
                    leftover.unlink()
            except FileNotFoundError:
                pass
        self._lock = threading.RLock()
        self._db = sqlite3.connect(self.db_path, check_same_thread=False, timeout=30.0)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=FULL")
        self._db.execute("PRAGMA foreign_keys=ON")
        self._migrate()

    def close(self):
        with self._lock:
            self._db.close()

    def _migrate(self):
        with self._lock:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS vault(
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    record TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS chunks(
                    id TEXT PRIMARY KEY,
                    size INTEGER NOT NULL,
                    stored_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS manifests(
                    sha256 TEXT PRIMARY KEY,
                    size INTEGER NOT NULL,
                    stored_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS snapshots(
                    id TEXT PRIMARY KEY,
                    committed_at INTEGER NOT NULL,
                    manifest_sha256 TEXT NOT NULL,
                    manifest_size INTEGER NOT NULL,
                    chunk_count INTEGER NOT NULL,
                    cipher_bytes INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS snapshot_chunks(
                    snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
                    chunk_id TEXT NOT NULL,
                    PRIMARY KEY(snapshot_id, chunk_id)
                );
                CREATE INDEX IF NOT EXISTS snapshot_chunks_chunk_idx ON snapshot_chunks(chunk_id);
                """
            )
            row = self._db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
            if row is None:
                self._db.execute("INSERT INTO meta(key,value) VALUES('schema_version',?)", (str(SCHEMA_VERSION),))
                self._db.commit()
            elif int(row["value"]) != SCHEMA_VERSION:
                raise RuntimeError(f"unsupported store schema version: {row['value']}")

    def _chunk_path(self, chunk_id):
        return self.chunks_dir / chunk_id[:2] / chunk_id

    def _manifest_path(self, sha256):
        return self.manifests_dir / sha256[:2] / sha256

    def _atomic_write(self, target, data):
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        tmp_name = f"{target.name}.tmp-{os.getpid()}-{threading.get_ident()}-{uuid.uuid4().hex}"
        tmp_path = self.tmp_dir / tmp_name
        try:
            with open(tmp_path, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, target)
        finally:
            try:
                tmp_path.unlink()
            except FileNotFoundError:
                pass

    @staticmethod
    def _public_snapshot(row):
        return {
            "id": row["id"],
            "committedAt": utc_iso(int(row["committed_at"])),
            "manifestSha256": row["manifest_sha256"],
            "manifestSize": int(row["manifest_size"]),
            "chunkCount": int(row["chunk_count"]),
            "cipherBytes": int(row["cipher_bytes"]),
        }

    def put_vault(self, record):
        if not isinstance(record, dict):
            raise ServiceError(400, "invalid_vault", "vault 记录必须是 JSON 对象")
        if record.get("formatVersion") != 1 or not isinstance(record.get("vaultId"), str) or not record["vaultId"]:
            raise ServiceError(400, "invalid_vault", "vault 记录缺少格式版本或 ID")
        # Plaintext mode adds {"plaintext": true}; keep accepting legacy records so an
        # already-created dataset can be reused without a migration step.
        if record.get("plaintext") is not True:
            if not isinstance(record.get("kdf"), dict) or not isinstance(record.get("wrappedKey"), dict):
                raise ServiceError(400, "invalid_vault", "vault 记录缺少密钥字段")
        payload = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            exists = self._db.execute("SELECT 1 FROM vault WHERE id=1").fetchone()
            if exists:
                raise ServiceError(409, "vault_exists", "vault 已存在，不能覆盖")
            self._db.execute(
                "INSERT INTO vault(id,record,created_at) VALUES(1,?,?)",
                (payload, int(time.time() * 1000)),
            )
            self._db.commit()
        return record

    def get_vault(self):
        with self._lock:
            row = self._db.execute("SELECT record FROM vault WHERE id=1").fetchone()
        if row is None:
            return None
        return json.loads(row["record"])

    def put_chunk(self, chunk_id, data):
        chunk_id = validate_chunk_id(chunk_id)
        if not isinstance(data, (bytes, bytearray)):
            raise TypeError("chunk data must be bytes")
        data = bytes(data)
        if len(data) == 0:
            raise ServiceError(400, "empty_chunk", "块不能为空")
        if len(data) > self.max_chunk_bytes:
            raise ServiceError(413, "chunk_too_large", "块超过大小上限")
        with self._lock:
            path = self._chunk_path(chunk_id)
            row = self._db.execute("SELECT size FROM chunks WHERE id=?", (chunk_id,)).fetchone()
            if row is not None and path.is_file():
                return False
            self._atomic_write(path, data)
            now = int(time.time() * 1000)
            self._db.execute(
                "INSERT INTO chunks(id,size,stored_at) VALUES(?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET size=excluded.size, stored_at=excluded.stored_at",
                (chunk_id, len(data), now),
            )
            self._db.commit()
            return row is None

    def get_chunk(self, chunk_id):
        chunk_id = validate_chunk_id(chunk_id)
        with self._lock:
            row = self._db.execute("SELECT id FROM chunks WHERE id=?", (chunk_id,)).fetchone()
            if row is None:
                return None
            path = self._chunk_path(chunk_id)
            try:
                return path.read_bytes()
            except FileNotFoundError:
                return None

    def present_chunks(self, ids):
        if not isinstance(ids, list):
            raise ServiceError(400, "invalid_ids", "ids 必须是数组")
        if len(ids) > 1000:
            raise ServiceError(400, "too_many_ids", "一次最多查询 1000 个块")
        checked = [validate_chunk_id(value) for value in ids]
        present = []
        with self._lock:
            for chunk_id in checked:
                row = self._db.execute("SELECT 1 FROM chunks WHERE id=?", (chunk_id,)).fetchone()
                if row is not None and self._chunk_path(chunk_id).is_file():
                    present.append(chunk_id)
        return present

    def put_manifest(self, digest, data):
        digest = validate_sha256(digest)
        data = bytes(data)
        if len(data) == 0:
            raise ServiceError(400, "empty_manifest", "清单不能为空")
        if len(data) > self.max_manifest_bytes:
            raise ServiceError(413, "manifest_too_large", "清单超过大小上限")
        actual = hashlib.sha256(data).hexdigest()
        if actual != digest:
            raise ServiceError(400, "manifest_digest_mismatch", "清单内容与摘要不一致")
        with self._lock:
            row = self._db.execute("SELECT size FROM manifests WHERE sha256=?", (digest,)).fetchone()
            path = self._manifest_path(digest)
            if row is not None and path.is_file():
                return False
            self._atomic_write(path, data)
            self._db.execute(
                "INSERT INTO manifests(sha256,size,stored_at) VALUES(?,?,?) "
                "ON CONFLICT(sha256) DO UPDATE SET size=excluded.size, stored_at=excluded.stored_at",
                (digest, len(data), int(time.time() * 1000)),
            )
            self._db.commit()
            return row is None

    def get_manifest(self, digest):
        digest = validate_sha256(digest)
        with self._lock:
            try:
                return self._manifest_path(digest).read_bytes()
            except FileNotFoundError:
                return None

    def commit_snapshot(self, snapshot_id, manifest_sha256, chunk_ids, expected_evict=None):
        snapshot_id = validate_snapshot_id(snapshot_id)
        manifest_sha256 = validate_sha256(manifest_sha256)
        if not isinstance(chunk_ids, list):
            raise ServiceError(400, "invalid_chunk_ids", "chunkIds 必须是数组")
        if len(chunk_ids) > self.max_chunk_ids_per_snapshot:
            raise ServiceError(400, "too_many_chunk_ids", "块清单过长")
        unique_ids = sorted({validate_chunk_id(value) for value in chunk_ids})
        if expected_evict is not None:
            expected_evict = validate_snapshot_id(expected_evict)
        with self._lock:
            existing = self._db.execute("SELECT * FROM snapshots WHERE id=?", (snapshot_id,)).fetchone()
            if existing is not None:
                existing_ids = {
                    row["chunk_id"]
                    for row in self._db.execute(
                        "SELECT chunk_id FROM snapshot_chunks WHERE snapshot_id=?", (snapshot_id,)
                    ).fetchall()
                }
                if existing["manifest_sha256"] == manifest_sha256 and existing_ids == set(unique_ids):
                    return {
                        "snapshot": self._public_snapshot(existing),
                        "evicted": [],
                        "idempotent": True,
                    }
                raise ServiceError(409, "snapshot_conflict", "快照 ID 已存在且内容不同")

            manifest_row = self._db.execute(
                "SELECT size FROM manifests WHERE sha256=?", (manifest_sha256,)
            ).fetchone()
            if manifest_row is None or not self._manifest_path(manifest_sha256).is_file():
                raise ServiceError(404, "manifest_not_found", "清单尚未上传")

            missing = []
            chunk_bytes = 0
            for chunk_id in unique_ids:
                row = self._db.execute("SELECT size FROM chunks WHERE id=?", (chunk_id,)).fetchone()
                if row is None or not self._chunk_path(chunk_id).is_file():
                    missing.append(chunk_id)
                else:
                    chunk_bytes += int(row["size"])
            if missing:
                raise ServiceError(
                    404,
                    "chunk_missing",
                    "存在尚未上传的块",
                    {"missing": missing[:50], "missingCount": len(missing)},
                )

            rows = self._db.execute(
                "SELECT * FROM snapshots ORDER BY committed_at ASC, id ASC"
            ).fetchall()
            if len(rows) >= self.max_snapshots:
                if expected_evict is None:
                    raise ServiceError(
                        409,
                        "evict_required",
                        "云端已满，需要确认将淘汰的最旧快照",
                        {"oldest": self._public_snapshot(rows[0])},
                    )
                if expected_evict != rows[0]["id"]:
                    raise ServiceError(
                        409,
                        "evict_changed",
                        "最旧的快照已经变化，请刷新列表后重新确认",
                        {"oldest": self._public_snapshot(rows[0])},
                    )

            now_ms = int(time.time() * 1000)
            max_committed = max((int(row["committed_at"]) for row in rows), default=0)
            committed_at = max(now_ms, max_committed + 1)
            manifest_size = int(manifest_row["size"])
            cipher_bytes = chunk_bytes + manifest_size
            try:
                self._db.execute("BEGIN IMMEDIATE")
                self._db.execute(
                    "INSERT INTO snapshots(id,committed_at,manifest_sha256,manifest_size,chunk_count,cipher_bytes) "
                    "VALUES(?,?,?,?,?,?)",
                    (snapshot_id, committed_at, manifest_sha256, manifest_size, len(unique_ids), cipher_bytes),
                )
                self._db.executemany(
                    "INSERT INTO snapshot_chunks(snapshot_id,chunk_id) VALUES(?,?)",
                    [(snapshot_id, chunk_id) for chunk_id in unique_ids],
                )
                all_rows = self._db.execute(
                    "SELECT * FROM snapshots ORDER BY committed_at ASC, id ASC"
                ).fetchall()
                evicted_rows = []
                while len(all_rows) > self.max_snapshots:
                    oldest = all_rows.pop(0)
                    evicted_rows.append(oldest)
                    self._db.execute("DELETE FROM snapshots WHERE id=?", (oldest["id"],))
                self._db.commit()
            except Exception:
                self._db.rollback()
                raise
            new_row = self._db.execute("SELECT * FROM snapshots WHERE id=?", (snapshot_id,)).fetchone()
            return {
                "snapshot": self._public_snapshot(new_row),
                "evicted": [self._public_snapshot(row) for row in evicted_rows],
                "idempotent": False,
            }

    def list_snapshots(self):
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM snapshots ORDER BY committed_at ASC, id ASC"
            ).fetchall()
            return [self._public_snapshot(row) for row in rows]

    def get_snapshot(self, snapshot_id):
        snapshot_id = validate_snapshot_id(snapshot_id)
        with self._lock:
            row = self._db.execute("SELECT * FROM snapshots WHERE id=?", (snapshot_id,)).fetchone()
            return None if row is None else self._public_snapshot(row)

    def get_snapshot_manifest(self, snapshot_id):
        snapshot_id = validate_snapshot_id(snapshot_id)
        with self._lock:
            row = self._db.execute(
                "SELECT manifest_sha256 FROM snapshots WHERE id=?", (snapshot_id,)
            ).fetchone()
            if row is None:
                return None
            try:
                return self._manifest_path(row["manifest_sha256"]).read_bytes()
            except FileNotFoundError:
                return None

    def gc(self, now_ms=None):
        """Delete unreferenced chunks/manifests older than the configured TTL."""
        now_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
        cutoff = now_ms - self.gc_ttl_seconds * 1000
        removed_chunks = 0
        removed_manifests = 0
        removed_tmp = 0
        with self._lock:
            referenced_chunks = {
                row["chunk_id"] for row in self._db.execute("SELECT DISTINCT chunk_id FROM snapshot_chunks")
            }
            referenced_manifests = {
                row["manifest_sha256"] for row in self._db.execute("SELECT DISTINCT manifest_sha256 FROM snapshots")
            }
            for row in self._db.execute("SELECT id,stored_at FROM chunks").fetchall():
                if row["id"] in referenced_chunks or int(row["stored_at"]) > cutoff:
                    continue
                try:
                    self._chunk_path(row["id"]).unlink()
                except FileNotFoundError:
                    pass
                self._db.execute("DELETE FROM chunks WHERE id=?", (row["id"],))
                removed_chunks += 1
            for row in self._db.execute("SELECT sha256,stored_at FROM manifests").fetchall():
                if row["sha256"] in referenced_manifests or int(row["stored_at"]) > cutoff:
                    continue
                try:
                    self._manifest_path(row["sha256"]).unlink()
                except FileNotFoundError:
                    pass
                self._db.execute("DELETE FROM manifests WHERE sha256=?", (row["sha256"],))
                removed_manifests += 1
            self._db.commit()
            for entry in self.tmp_dir.iterdir():
                try:
                    if entry.is_file() and entry.stat().st_mtime * 1000 <= cutoff:
                        entry.unlink()
                        removed_tmp += 1
                except FileNotFoundError:
                    pass
        return {"chunks": removed_chunks, "manifests": removed_manifests, "tmp": removed_tmp}
