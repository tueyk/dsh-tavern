import base64
import errno
import hashlib
import http.client
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
import uuid

from dsht_sync.http_server import create_server
from dsht_sync.store import SyncStore

TOKEN = "test-token-not-a-secret"
BASE = "/cloud-save"


def chunk_id(n):
    digest = hashlib.sha256(f"chunk-{n}".encode()).digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


class SyncServerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="dsht-sync-test-")
        self.config = {
            "listen_host": "127.0.0.1",
            "listen_port": 0,
            "base_path": BASE,
            "token_sha256": hashlib.sha256(TOKEN.encode()).hexdigest(),
        }
        self.store = SyncStore(
            os.path.join(self.tmp, "data"),
            gc_ttl_seconds=0,
            max_chunk_bytes=1024,
            max_manifest_bytes=4096,
        )
        self.server = create_server(self.config, self.store)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.store.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def request(self, method, path, body=None, token=TOKEN, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        all_headers = dict(headers or {})
        if token is not None:
            all_headers["Authorization"] = "Bearer " + token
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body).encode()
        conn.request(method, path, body=body, headers=all_headers)
        response = conn.getresponse()
        raw = response.read()
        status = response.status
        conn.close()
        try:
            parsed = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            parsed = None
        return status, parsed, raw

    def vault(self):
        return {
            "formatVersion": 1,
            "vaultId": "11111111-1111-4111-8111-111111111111",
            "kdf": {"name": "scrypt", "N": 32768, "r": 8, "p": 1, "keyLen": 32, "salt": "AAAA"},
            "wrappedKey": {"alg": "AES-256-GCM", "nonce": "AAAA", "ciphertext": "AAAA"},
        }

    def upload_snapshot(self, snapshot_id, manifest, chunks, expected_evict=None):
        sha = hashlib.sha256(manifest).hexdigest()
        for chunk in chunks:
            cid, data = chunk
            status, _, _ = self.request("PUT", f"{BASE}/v1/chunks/{cid}", data)
            self.assertIn(status, (200, 201))
        status, _, raw = self.request("PUT", f"{BASE}/v1/manifests/{sha}", manifest)
        self.assertIn(status, (200, 201), raw)
        body = {"id": snapshot_id, "manifestSha256": sha, "chunkIds": [cid for cid, _ in chunks]}
        if expected_evict is not None:
            body["expectedEvict"] = expected_evict
        status, parsed, raw = self.request("POST", f"{BASE}/v1/snapshots", body)
        return status, parsed, raw

    def test_auth_health_and_meta(self):
        status, _, _ = self.request("GET", f"{BASE}/v1/meta", token=None)
        self.assertEqual(status, 401)
        status, _, _ = self.request("GET", f"{BASE}/v1/meta", token="wrong")
        self.assertEqual(status, 401)
        status, body, _ = self.request("GET", "/healthz", token=None)
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        status, body, _ = self.request("GET", f"{BASE}/v1/meta")
        self.assertEqual(status, 200)
        self.assertEqual(body["protocolVersion"], 1)
        self.assertEqual(body["maxSnapshots"], 10)
        status, _, _ = self.request("GET", "/not-cloud/v1/meta")
        self.assertEqual(status, 404)

    def test_vault_created_only_once(self):
        status, _, _ = self.request("GET", f"{BASE}/v1/vault")
        self.assertEqual(status, 404)
        status, body, _ = self.request("PUT", f"{BASE}/v1/vault", self.vault())
        self.assertEqual(status, 201)
        self.assertEqual(body["vault"]["vaultId"], self.vault()["vaultId"])
        status, _, _ = self.request("PUT", f"{BASE}/v1/vault", self.vault())
        self.assertEqual(status, 409)
        status, body, _ = self.request("GET", f"{BASE}/v1/vault")
        self.assertEqual(status, 200)
        self.assertEqual(body["vault"]["formatVersion"], 1)
        bad = self.vault()
        bad["kdf"] = "x"
        status, _, _ = self.request("PUT", f"{BASE}/v1/vault", bad)
        self.assertEqual(status, 400)

    def test_disk_full_returns_507_and_service_recovers(self):
        original = self.store._atomic_write

        def full_disk(target, data):
            raise OSError(errno.ENOSPC, "No space left on device")

        self.store._atomic_write = full_disk
        try:
            status, body, _ = self.request("PUT", f"{BASE}/v1/chunks/{chunk_id(90)}", b"chunk-data")
            self.assertEqual(status, 507)
            self.assertEqual(body["error"]["code"], "insufficient_storage")
        finally:
            self.store._atomic_write = original
        self.assertIsNone(self.store.get_chunk(chunk_id(90)))
        status, _, _ = self.request("PUT", f"{BASE}/v1/chunks/{chunk_id(90)}", b"chunk-data")
        self.assertEqual(status, 201)

    def test_startup_cleans_half_written_temp_files(self):
        data_dir = os.path.join(self.tmp, "restart-data")
        store = SyncStore(data_dir)
        store.close()
        leftover = os.path.join(data_dir, "tmp", "half-written.tmp")
        with open(leftover, "wb") as handle:
            handle.write(b"partial")
        store = SyncStore(data_dir)
        try:
            self.assertFalse(os.path.exists(leftover))
        finally:
            store.close()
        status, _, _ = self.request("PUT", f"{BASE}/v1/vault", b"{bad json")
        self.assertEqual(status, 400)

    def test_chunks_manifest_and_snapshot_round_trip(self):
        cid = chunk_id(1)
        chunk = b"encrypted-chunk-bytes"
        status, _, raw = self.request("PUT", f"{BASE}/v1/chunks/{cid}", chunk)
        self.assertEqual(status, 201, raw)
        status, _, _ = self.request("PUT", f"{BASE}/v1/chunks/{cid}", b"other-bytes")
        self.assertEqual(status, 200)
        status, _, raw = self.request("GET", f"{BASE}/v1/chunks/{cid}")
        self.assertEqual(status, 200)
        self.assertEqual(raw, chunk)
        status, body, _ = self.request("POST", f"{BASE}/v1/chunks/present", {"ids": [cid, chunk_id(2)]})
        self.assertEqual(status, 200)
        self.assertEqual(body["present"], [cid])
        manifest = b'{"format":"dsht-sync-snapshot","formatVersion":1}'
        sha = hashlib.sha256(manifest).hexdigest()
        status, _, _ = self.request("PUT", f"{BASE}/v1/manifests/{sha}", manifest)
        self.assertEqual(status, 201)
        status, _, _ = self.request("PUT", f"{BASE}/v1/manifests/{'0' * 64}", manifest)
        self.assertEqual(status, 400)
        sid = str(uuid.uuid4())
        status, body, raw = self.upload_snapshot(sid, manifest, [(cid, chunk)])
        self.assertEqual(status, 200, raw)
        self.assertEqual(body["snapshot"]["id"], sid)
        self.assertEqual(body["snapshot"]["chunkCount"], 1)
        self.assertEqual(body["evicted"], [])
        status, body, _ = self.request("GET", f"{BASE}/v1/snapshots")
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in body["snapshots"]], [sid])
        status, _, raw = self.request("GET", f"{BASE}/v1/snapshots/{sid}/manifest")
        self.assertEqual(status, 200)
        self.assertEqual(raw, manifest)
        status, _, _ = self.request("GET", f"{BASE}/v1/snapshots/{uuid.uuid4()}/manifest")
        self.assertEqual(status, 404)
        status, _, _ = self.request("GET", f"{BASE}/v1/chunks/{chunk_id(9)}")
        self.assertEqual(status, 404)

    def test_commit_rejects_missing_chunks_and_manifest(self):
        manifest = b"manifest-x"
        sha = hashlib.sha256(manifest).hexdigest()
        self.request("PUT", f"{BASE}/v1/manifests/{sha}", manifest)
        sid = str(uuid.uuid4())
        status, body, _ = self.request("POST", f"{BASE}/v1/snapshots", {
            "id": sid, "manifestSha256": sha, "chunkIds": [chunk_id(1)],
        })
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["code"], "chunk_missing")
        status, body, _ = self.request("POST", f"{BASE}/v1/snapshots", {
            "id": sid, "manifestSha256": "0" * 64, "chunkIds": [],
        })
        self.assertEqual(status, 404)

    def test_retention_requires_confirmation_and_evicts_oldest(self):
        shared_id = chunk_id(100)
        shared = b"shared-chunk"
        ids = []
        for i in range(11):
            sid = str(uuid.uuid4())
            ids.append(sid)
            unique_id = chunk_id(i)
            manifest = f"manifest-{i}".encode()
            chunks = [(shared_id, shared), (unique_id, f"unique-{i}".encode())]
            expected = None
            if i == 10:
                status, body, _ = self.upload_snapshot(sid, manifest, chunks)
                self.assertEqual(status, 409)
                self.assertEqual(body["error"]["code"], "evict_required")
                self.assertEqual(body["error"]["oldest"]["id"], ids[0])
                status, body, _ = self.upload_snapshot(sid, manifest, chunks, expected_evict=ids[1])
                self.assertEqual(status, 409)
                self.assertEqual(body["error"]["code"], "evict_changed")
                expected = ids[0]
            status, body, raw = self.upload_snapshot(sid, manifest, chunks, expected_evict=expected)
            self.assertEqual(status, 200, raw)
            if i == 10:
                self.assertEqual([item["id"] for item in body["evicted"]], [ids[0]])
        status, body, _ = self.request("GET", f"{BASE}/v1/snapshots")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["snapshots"]), 10)
        listed = [item["id"] for item in body["snapshots"]]
        self.assertNotIn(ids[0], listed)
        self.assertIn(ids[10], listed)
        self.store.gc(now_ms=int(time.time() * 1000) + 10_000)
        self.assertIsNone(self.store.get_chunk(chunk_id(0)))
        self.assertIsNotNone(self.store.get_chunk(shared_id))

    def test_commit_idempotency_and_conflict(self):
        manifest = b"idempotent-manifest"
        sha = hashlib.sha256(manifest).hexdigest()
        cid = chunk_id(5)
        status, body, raw = self.upload_snapshot(str(uuid.uuid4()), manifest, [(cid, b"chunk-data")])
        self.assertEqual(status, 200, raw)
        sid = body["snapshot"]["id"]
        status, again, _ = self.request("POST", f"{BASE}/v1/snapshots", {
            "id": sid, "manifestSha256": sha, "chunkIds": [cid],
        })
        self.assertEqual(status, 200)
        self.assertEqual(again["idempotent"], True)
        self.assertEqual(len(again["evicted"]), 0)
        other_manifest = b"other-manifest"
        other_sha = hashlib.sha256(other_manifest).hexdigest()
        self.request("PUT", f"{BASE}/v1/manifests/{other_sha}", other_manifest)
        status, body, _ = self.request("POST", f"{BASE}/v1/snapshots", {
            "id": sid, "manifestSha256": other_sha, "chunkIds": [cid],
        })
        self.assertEqual(status, 409)
        self.assertEqual(body["error"]["code"], "snapshot_conflict")

    def test_limits_and_validation(self):
        status, _, _ = self.request("PUT", f"{BASE}/v1/chunks/not-a-chunk-id", b"x")
        self.assertEqual(status, 400)
        cid = chunk_id(7)
        status, _, _ = self.request("PUT", f"{BASE}/v1/chunks/{cid}", b"x" * 1025)
        self.assertEqual(status, 413)
        status, _, _ = self.request("POST", f"{BASE}/v1/chunks/present", {"ids": [cid]}, token=None)
        self.assertEqual(status, 401)
        status, _, _ = self.request("DELETE", f"{BASE}/v1/snapshots")
        self.assertEqual(status, 405)
        status, _, _ = self.request("GET", f"{BASE}/v1/unknown")
        self.assertEqual(status, 404)
        status, _, _ = self.request("POST", f"{BASE}/v1/snapshots", {"id": "not-a-uuid"})
        self.assertEqual(status, 400)
        status, _, _ = self.request("POST", f"{BASE}/v1/vault", self.vault())
        self.assertEqual(status, 405)


if __name__ == "__main__":
    unittest.main()
