import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.database import Register
from backend.main import create_app
from tests.test_api import ENTRY, PATH, sign_in


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = self.root / "attendance.db"

    def seed(self):
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            key = client.post(PATH,json=ENTRY).json()["id"]
            client.post(PATH,json=dict(ENTRY,student="Second",status="Late")).raise_for_status()
            return key

    def test_lost_database_reopens_latest_copy_paused(self):
        self.seed()
        self.path.rename(self.root/"unavailable.db")
        with TestClient(create_app(self.path)) as client:
            self.assertFalse(client.get("/api/auth/state").json()["setup"])
            sign_in(client)
            self.assertEqual(len(client.get(PATH).json()),2)
            self.assertTrue(client.get("/api/status").json()["paused"])
            status = client.get("/api/admin/storage").json()["recovery"]
            self.assertTrue(status["recovered_from"].startswith("auto-"))
            self.assertEqual(status["count"],2)
            self.assertEqual(client.post("/api/admin/verify").json()["count"],2)

    def test_corruption_skips_bad_copy_and_preserves_original(self):
        self.seed()
        db = Register(self.path)
        db.backup()
        db.recovery.files()[0].write_bytes(b"broken backup")
        self.path.write_bytes(b"damaged register")
        db.initialize()
        self.assertEqual(len(db.records()),2)
        self.assertEqual(db.counts()["pending_count"],2)
        self.assertTrue(db.paused())
        original = next((self.root/"recovery").glob("*/attendance.db"))
        self.assertEqual(original.read_bytes(),b"damaged register")
        self.assertEqual(db.recovery_status()["recovery_folder"],"data/recovery/"+original.parent.name)
        with db.connect() as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM sessions").fetchone()[0],0)

    def test_no_usable_copy_keeps_damaged_database(self):
        self.path.write_bytes(b"unreadable data")
        with self.assertRaises(RuntimeError):
            Register(self.path).initialize()
        self.assertEqual(self.path.read_bytes(),b"unreadable data")

    def test_retrieve_one_without_overwriting_other_changes(self):
        key = self.seed()
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            params={"name":client.post("/api/admin/backup").json()["name"]}
            other=client.post(PATH,json=dict(ENTRY,student="New")).json()
            client.delete(PATH+"/"+key).raise_for_status()
            preview=client.get("/api/admin/preview",params=params).json()
            self.assertEqual([r["id"] for r in preview["records"] if r["retrievable"]],[key])
            url="/api/admin/retrieve/"+key
            client.post(url,params=params).raise_for_status()
            self.assertTrue(client.get("/api/status").json()["paused"])
            records=client.get(PATH).json()
            self.assertEqual(len(records),3)
            self.assertIn(other["id"],[r["id"] for r in records])
            self.assertEqual(client.post(url,params=params).status_code,409)
            self.assertEqual(client.get("/api/admin/preview?name=../attendance.db").status_code,404)
            corrupt=self.root/"backups"/params["name"]
            corrupt.write_bytes(b"invalid backup")
            self.assertEqual(client.get("/api/admin/preview",params=params).status_code,422)
            self.assertEqual(client.post("/api/admin/restore",params=params).status_code,422)
            self.assertEqual(len(client.get(PATH).json()),3)

    def test_download_integrity_and_role_restrictions(self):
        self.seed()
        with TestClient(create_app(self.path)) as client:
            sign_in(client)
            result=client.post("/api/admin/download")
            result.raise_for_status()
            self.assertIn("manual-",result.headers["content-disposition"])
            target=self.root/"export.db"
            target.write_bytes(result.content)
            conn=sqlite3.connect(target)
            try:
                self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0],"ok")
                self.assertEqual(conn.execute("SELECT count(*) FROM sessions").fetchone()[0],0)
                self.assertEqual(conn.execute("SELECT count(*) FROM attendance").fetchone()[0],2)
            finally:
                conn.close()
            faculty={"username":"teacher","password":"Class-test-123"}
            client.post("/api/auth/users",json=faculty).raise_for_status()
            client.post("/api/auth/login",json=faculty).raise_for_status()
            for method,path in [("POST","download"),("POST","verify"),("GET","preview"),("POST","retrieve/"+str(uuid4()))]:
                self.assertEqual(client.request(method,"/api/admin/"+path).status_code,403)

    def test_forced_process_exit_preserves_committed_data(self):
        self.seed()
        # Abrupt exit with an open SQLite transaction. Only the committed change survives.
        program="""import os, sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
connection.execute("PRAGMA journal_mode=WAL")
connection.execute("UPDATE attendance SET notes='committed'")
connection.commit()
connection.execute("DELETE FROM attendance")
os._exit(27)
"""
        result=subprocess.run([sys.executable,"-c",program,str(self.path)],check=False,timeout=20)
        self.assertEqual(result.returncode,27)
        self.assertTrue(Path(str(self.path)+"-wal").exists())
        db=Register(self.path)
        db.initialize()
        self.assertEqual([r["notes"] for r in db.records()],["committed","committed"])
        self.assertFalse(db.paused())
        self.assertNotIn("recovered_from",db.recovery_status())

    def test_rotates_automatic_copies_and_warns_when_unavailable(self):
        db=Register(self.path)
        db.initialize()
        key=str(uuid4())
        db.save(ENTRY,key,create=True)
        for n in range(4):
            db.save(dict(ENTRY,notes=str(n)),key)
        self.assertEqual(len(list(db.backups.glob("auto-*.db"))),3)
        with self.assertLogs(level="ERROR"), patch.object(db,"backup",side_effect=OSError("storage full")):
            db.save(dict(ENTRY,notes="retained"),key)
        self.assertEqual(db.records()[0]["notes"],"retained")
        self.assertTrue(db.recovery.warning)
        db.protect()
        self.assertIsNone(db.recovery.warning)
