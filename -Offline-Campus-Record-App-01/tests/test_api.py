import json
import re
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from backend.database import Register
from backend.main import create_app
from backend.sync import Supabase, Synchronizer

ENTRY = {"student": "Example", "date": "2026-10-01", "status": "Present",
         "group_name": "CS", "subject": "AI", "notes": ""}
PATH = "/api/attendance"


def sign_in(client):
    state=client.get("/api/auth/state").json()
    endpoint="setup" if state["setup"] else "login"
    result=client.post("/api/auth/"+endpoint,json={"username":"tester","password":"Temporary-test-2026"})
    result.raise_for_status()


class TestAPI(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "records.db"

    def test_local_crud_and_restart(self):
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            self.assertEqual(client.get(PATH).json(), [])
            result = client.post(PATH, json=ENTRY)
            self.assertEqual(result.status_code, 201)
            row = result.json()
            self.assertEqual(row["sync_status"], "Pending")
            self.assertEqual(client.post("/api/sync").status_code, 503)
            self.assertEqual(client.get("/api/status").json()["pending_count"], 1)
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            self.assertEqual(client.get(PATH).json()[0]["id"], row["id"])
            url = PATH + "/" + row["id"]
            updated = client.put(url + "?revision=1", json=dict(ENTRY, status="Late")).json()
            self.assertEqual((updated["status"], updated["revision"]), ("Late", 2))
            self.assertEqual(client.put(url + "?revision=1", json=ENTRY).status_code, 409)
            self.assertEqual(client.delete(url + "?revision=1").status_code, 409)
            self.assertTrue(client.delete(url + "?revision=2").json()["deleted"])
            self.assertEqual(client.delete(url).status_code, 404)
            self.assertEqual(client.get(PATH).json(), [])
            self.assertEqual(client.get("/api/status").json()["pending_deletions"], 1)
            self.assertEqual(client.post(PATH, json=ENTRY).status_code, 201)

    def test_validation(self):
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            for change in [dict(student="  "), dict(date="2025-02-29"), dict(date=0),
                           dict(status="missing"), dict(notes="x"*301), dict(sync_status="Synced")]:
                self.assertEqual(client.post(PATH, json=ENTRY | change).status_code, 422)
            self.assertEqual(client.post(PATH, json=dict(ENTRY, notes=None)).json()["notes"], "")

    def test_duplicates_and_idempotent_replay(self):
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            data = dict(ENTRY, id=str(uuid4()))
            for _ in range(2):
                self.assertEqual(client.post(PATH, json=data).json()["id"], data["id"])
            self.assertEqual(client.post(PATH, json=dict(data, status="Absent")).status_code, 409)
            self.assertEqual(client.post(PATH, json=dict(ENTRY, student=" eXample ")).status_code, 409)
            self.assertEqual(client.post(PATH, json=dict(ENTRY, subject="Physics")).status_code, 201)
            self.assertEqual(len(client.get(PATH).json()), 2)

    def test_legacy_endpoints_and_static_files(self):
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            data = client.post("/attendance", json=ENTRY).json()
            self.assertEqual(client.get("/attendance").json()[0]["id"], data[0]["id"])
            for path in ["/", "/style.css", "/app.js", "/sw.js", "/campus.svg",
                         "/attendance-service.js", "/openapi.json", "/hall.svg", "/inter.woff2", "/inter-license.txt","/campus.js","/reports.js","/campus.css","/vendor/exceljs.min.js"]:
                self.assertEqual(client.get(path).status_code, 200)
            for path in ["/backend/.env", "/.git/config", "/data/attendance.db", "/README.md"]:
                self.assertEqual(client.get(path).status_code, 404)


class TestSync(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Register(Path(folder.name) / "records.db")
        self.db.initialize()
        self.remote = {}
        self.offline = self.lost_reply = self.reject_late = self.malformed = False
        self.on_insert = None
        cloud = Supabase("https://example.invalid", "fake", httpx.MockTransport(self.handle))
        self.worker = Synchronizer(self.db, cloud)
        self.key = str(uuid4())

    def handle(self, req):
        if self.offline:
            raise httpx.ConnectError("offline")
        if self.malformed:
            return httpx.Response(200, json={"unexpected": True})
        if req.url.params.get("or"):
            keys=[int(k) for k in re.findall(r"id\.eq\.(\d+)",req.url.params["or"])]
            assert keys and len(set(keys)) == len(keys)
            for key in keys:
                assert "created_at.eq." in req.url.params["or"]
                assert req.url.params["status"]=="eq."+self.remote[key]["status"]
            if req.method=="DELETE":
                return httpx.Response(200,json=[self.remote.pop(k) for k in keys])
            assert req.method=="PATCH"
            for key in keys:
                self.remote[key].update(json.loads(req.content))
            return httpx.Response(200,json=[self.remote[k] for k in reversed(keys)])
        key = int(req.url.params.get("id", "eq.0")[3:])
        if req.method == "GET":
            return httpx.Response(200, json=list(self.remote.values()))
        if req.method == "DELETE":
            return httpx.Response(200, json=[self.remote.pop(key)] if key in self.remote else [])
        data = json.loads(req.content)
        if self.reject_late and data["status"] == "Late":
            return httpx.Response(400, json={"code": "23514"})
        if req.method == "POST":
            key = max(self.remote, default=0) + 1
            self.remote[key] = dict(data, id=key)
            if self.on_insert:
                self.on_insert()
            if self.lost_reply:
                raise httpx.ReadTimeout("reply lost")
        elif req.method == "PATCH":
            self.remote[key].update(data)
        return httpx.Response(200, json=[self.remote[key]])

    def test_offline_reconnect_update_delete(self):
        self.db.save(ENTRY, self.key, create=True)
        self.offline = True
        self.worker.sync_once()
        self.assertFalse(self.worker.status()["online"])
        self.assertEqual(len(self.db.pending()), 1)
        self.offline = False
        self.worker.sync_once()
        self.assertEqual(self.db.records()[0]["sync_status"], "Synced")
        self.assertTrue(self.worker.status()["last_synced"])
        self.db.save(dict(ENTRY, status="Absent"), self.key)
        self.worker.sync_once()
        self.assertEqual(self.remote[1]["status"], "Absent")
        self.db.save(None, self.key, delete=True)
        self.worker.sync_once()
        self.assertEqual((self.db.pending(), self.db.records(), self.remote), ([], [], {}))

    def test_lost_response_edit_then_retry(self):
        self.db.save(ENTRY, self.key, create=True)
        self.lost_reply = True
        self.worker.sync_once()
        self.assertEqual(len(self.remote), 1)
        self.assertEqual(len(self.db.pending()), 1)
        self.db.save(dict(ENTRY, status="Late"), self.key)
        self.lost_reply = False
        self.worker.sync_once()
        self.assertEqual(len(self.remote), 1)
        self.assertEqual(self.remote[1]["status"], "Late")
        self.assertEqual(self.db.pending(), [])

    def test_edit_during_inflight_request(self):
        self.db.save(ENTRY, self.key, create=True)
        self.on_insert = lambda: self.db.save(dict(ENTRY, notes="changed"), self.key)
        self.worker.sync_once()
        self.assertEqual(len(self.db.pending()), 1)
        self.worker.sync_once()
        self.assertEqual(self.remote[1]["notes"], "changed")
        self.assertEqual(self.db.pending(), [])

    def test_rejected_row_does_not_block_others(self):
        self.db.save(dict(ENTRY, status="Late"), self.key, create=True)
        self.db.save(dict(ENTRY, student="Second"), str(uuid4()), create=True)
        self.reject_late = True
        self.worker.sync_once()
        self.assertIn("Late", self.worker.status()["error"])
        self.assertEqual(len(self.db.pending()), 1)
        self.assertEqual(self.remote[1]["student"], "Second")
        self.reject_late = False
        self.worker.sync_once()
        self.assertEqual(len(self.remote), 2)
        self.assertEqual(self.db.pending(), [])

    def test_import_and_invalid_response(self):
        self.remote[7] = dict(ENTRY, id=7, created_at="2026-10-01T12:30:00Z")
        self.worker.sync_once()
        self.worker.sync_once()
        self.assertEqual(len(self.db.records()), 1)
        self.db.save(dict(ENTRY, student="Other"), self.key, create=True)
        self.malformed = True
        self.worker.sync_once()
        self.assertEqual(len(self.db.pending()), 1)
        self.assertTrue(self.worker.status()["error"])

    def test_refresh_cloud_edit_without_overwriting_local_change(self):
        self.remote[7] = dict(ENTRY, id=7, created_at="2026-10-01T12:30:00Z")
        self.worker.sync_once()
        self.remote[7]["status"] = "Absent"
        self.worker.sync_once()
        row = self.db.records()[0]
        self.assertEqual((row["status"], row["revision"]), ("Absent", 2))
        self.db.save(dict(ENTRY, status="Late"), row["id"])
        self.worker.sync_once()
        self.assertEqual(self.remote[7]["status"], "Late")

    def test_delete_before_first_sync(self):
        self.db.save(ENTRY, self.key, create=True)
        self.db.save(None, self.key, delete=True)
        self.worker.sync_once()
        self.assertEqual(self.remote, {})
        self.assertEqual(self.db.pending(), [])
