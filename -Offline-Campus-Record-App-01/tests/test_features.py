import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from backend.main import create_app
from tests import test_api as core

class Features(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)/"attendance.db"
        self.client = self.enterContext(TestClient(create_app(self.path)))
        self.login = {"username":"owner","password":"Test only example 12"}

    def setup_admin(self):
        self.assertEqual(self.client.post("/api/auth/setup",json=self.login).status_code,201)

    def test_auth_access(self):
        c=self.client
        self.assertTrue(c.get("/api/auth/state").json()["setup"])
        for url in ["/api/status","/api/attendance","/attendance","/api/students","/api/admin/storage"]:
            self.assertEqual(c.get(url).status_code,401)
        self.assertEqual(c.post("/api/auth/setup",json=self.login,headers={"Origin":"https://other.test"}).status_code,403)
        self.setup_admin()
        self.assertEqual(c.post("/api/auth/setup",json=self.login).status_code,409)
        faculty = dict(self.login,username="faculty")
        user=c.post("/api/auth/users",json=faculty).json()
        self.assertEqual(user["role"],"faculty")
        self.assertEqual(c.post("/api/auth/logout").status_code,200)
        self.assertEqual(c.post("/api/auth/login",json=dict(faculty,password="wrongpassword")).status_code,401)
        c.post("/api/auth/login",json=faculty).raise_for_status()
        self.assertEqual(c.post(core.PATH,json=core.ENTRY).status_code,201)
        self.assertEqual(c.get("/api/auth/users").status_code,403)
        self.assertEqual(c.post("/api/admin/backup").status_code,403)
        self.assertEqual(c.post("/api/students",json={}).status_code,403)
        self.assertEqual(c.delete(core.PATH+"/"+str(uuid4())).status_code,403)
        token=c.cookies.get("campus_session")
        c.post("/api/auth/login",json=self.login).raise_for_status()
        c.put("/api/auth/users/"+user["account_id"]+"?active=false").raise_for_status()
        c.cookies.clear()
        c.cookies.set("campus_session",token)
        self.assertEqual(c.get(core.PATH).status_code,401)

    def test_students_and_atomic_bulk(self):
        self.setup_admin()
        c=self.client
        for name in ["CS01","CS02"]:
            c.post("/api/students",json=dict(student_id=name,name=name+" Example",group_name="CS")).raise_for_status()
        self.assertEqual(c.post("/api/students",json=dict(student_id="cs01",name="Other",group_name="CS")).status_code,409)
        entries=[dict(core.ENTRY,id=str(uuid4()),student=i) for i in ("CS01","CS02")]
        self.assertEqual(c.post("/api/bulk",json=[entries[0],dict(entries[1],student="Unknown")]).status_code,409)
        self.assertEqual(c.get(core.PATH).json(),[])
        for _ in range(2):
            self.assertEqual(c.post("/api/bulk",json=entries).status_code,201)
        self.assertEqual(len(c.get(core.PATH).json()),2)

    def test_backup_restore_and_bin(self):
        self.setup_admin()
        c=self.client
        key=c.post(core.PATH,json=core.ENTRY).json()["id"]
        snapshot=c.post("/api/admin/backup").json()["name"]
        c.delete(core.PATH+"/"+key).raise_for_status()
        self.assertEqual(len(c.get("/api/admin/storage").json()["bin"]),1)
        c.post("/api/admin/undelete/"+key).raise_for_status()
        self.assertEqual(len(c.get(core.PATH).json()),1)
        c.put(core.PATH+"/"+key,json=dict(core.ENTRY,student="changed")).raise_for_status()
        self.assertEqual(c.post("/api/admin/restore",params={"name":"../attendance.db"}).status_code,404)
        c.post("/api/admin/restore",params={"name":snapshot}).raise_for_status()
        self.assertEqual(c.get(core.PATH).json()[0]["student"],core.ENTRY["student"])
        self.assertTrue(c.get("/api/status").json()["paused"])
        self.assertTrue(any(r["name"].startswith("before-restore-") for r in c.get("/api/admin/storage").json()["backups"]))
        c.post("/api/admin/resume").raise_for_status()
        self.assertFalse(c.get("/api/status").json()["paused"])


class SyncIssues(unittest.TestCase):
    def setUp(self):
        self.harness=core.TestSync()
        self.harness.setUp()
        self.addCleanup(self.harness.doCleanups)
        self.db,self.worker,self.remote=self.harness.db,self.harness.worker,self.harness.remote
        self.remote[1]=dict(core.ENTRY,id=1,created_at="2026-10-01T18:30:00Z")

    def test_duplicate_cloud_rows_are_preserved(self):
        self.remote[2]=dict(self.remote[1],id=2,status="Absent",created_at="2026-10-01T18:31:00Z")
        self.worker.sync_once()
        self.assertEqual(len(self.db.records()),1)
        self.assertIsNone(self.worker.status()["last_synced"])
        self.assertEqual(self.db.history()[0]["result"],"Failed")
        conflict=self.db.conflicts()[0]
        self.assertEqual(conflict["remote"]["status"],"Absent")
        self.worker.sync_once()
        self.db.resolve(conflict["id"],"separate","Second session")
        self.worker.sync_once()
        self.assertEqual(len(self.db.records()),2)
        self.assertFalse(self.db.conflicts())
        self.assertEqual(self.remote[2]["subject"],"Second session")
        self.assertEqual(self.db.history()[0]["result"],"Success")

    def test_divergence_local_wins_only_after_review(self):
        self.worker.sync_once()
        key=self.db.records()[0]["id"]
        self.db.save(dict(core.ENTRY,notes="offline"),key)
        self.remote[1]["notes"]="other"
        self.worker.sync_once()
        self.assertEqual(self.remote[1]["notes"],"other")
        self.assertEqual(self.db.pending()[0]["notes"],"offline")
        self.db.resolve(self.db.conflicts()[0]["id"],"local")
        self.worker.sync_once()
        self.assertEqual(self.remote[1]["notes"],"offline")
        self.assertFalse(self.db.pending())

    def test_conflicting_new_entry_and_missing_remote(self):
        self.db.save(dict(core.ENTRY,status="Late"),str(uuid4()),create=True)
        self.worker.sync_once()
        self.db.resolve(self.db.conflicts()[0]["id"],"cloud")
        self.assertEqual(self.db.records()[0]["status"],"Present")
        self.remote.clear()
        self.worker.sync_once()
        self.assertEqual(self.db.conflicts()[0]["kind"],"missing")
        self.db.resolve(self.db.conflicts()[0]["id"],"local")
        self.worker.sync_once()
        self.assertEqual(len(self.remote),1)
        self.assertFalse(self.db.conflicts())

    def test_reenter_same_session_before_reconnecting(self):
        self.worker.sync_once()
        key=self.db.records()[0]["id"]
        self.db.save(None,key,delete=True)
        self.db.save(dict(core.ENTRY,status="Late"),str(uuid4()),create=True)
        self.worker.sync_once()
        self.assertEqual(len(self.remote),1)
        self.assertEqual(self.db.records()[0]["status"],"Late")
        self.assertFalse(self.db.conflicts())
        self.assertFalse(self.db.pending())

    def test_matching_cloud_copies_count_once_and_keep_all_ids(self):
        self.remote[3]=dict(self.remote[1],id=3,created_at="2026-10-01T18:32:00Z")
        self.remote[2]=dict(self.remote[1],id=2,created_at="2026-10-01T18:31:00Z")
        self.worker.sync_once()
        self.assertEqual(len(self.db.records()),1)
        self.assertEqual(self.db.records()[0]["extra_copies"],2)
        self.assertEqual(self.worker.status()["extra_copies"],2)
        self.assertFalse(self.db.conflicts())
        self.assertEqual(set(self.remote),{1,2,3})
        key=self.db.records()[0]["id"]
        self.db.save(dict(core.ENTRY,status="Late"),key)
        self.worker.sync_once()
        self.assertEqual([r["status"] for r in self.remote.values()],["Late"]*3)
        self.assertFalse(self.db.pending())
        self.db.save(None,key,delete=True)
        self.worker.sync_once()
        self.assertFalse(self.remote)
        self.assertEqual(self.worker.status()["extra_copies"],0)

    def test_copy_that_changes_is_quarantined(self):
        self.remote[2]=dict(self.remote[1],id=2,created_at="2026-10-01T18:31:00Z")
        self.worker.sync_once()
        self.remote[2]["notes"]="New reason"
        self.db.save(dict(core.ENTRY,status="Late"),self.db.records()[0]["id"])
        self.worker.sync_once()
        self.assertEqual(self.worker.status()["extra_copies"],0)
        self.assertTrue(self.db.records()[0]["needs_review"])
        self.assertEqual(self.db.conflicts()[0]["kind"],"duplicate")
        self.assertEqual(self.remote[1]["status"],"Present")
        self.assertEqual(self.remote[2]["notes"],"New reason")

    def test_restore_synced_deletion(self):
        self.worker.sync_once()
        key=self.db.records()[0]["id"]
        self.db.save(None,key,delete=True)
        self.worker.sync_once()
        self.assertFalse(self.remote)
        self.db.undelete(key)
        self.worker.sync_once()
        self.assertEqual(len(self.remote),1)
        self.assertEqual(self.db.records()[0]["sync_status"],"Synced")
