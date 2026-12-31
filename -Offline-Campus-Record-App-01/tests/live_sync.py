"""Opt-in smoke test. Only the random, synthetic student created here is modified."""
import sys
import tempfile
import time
import uuid
from datetime import date
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from backend.main import create_app, key, url
from tests.test_api import sign_in
from backend.sync import Supabase


def wait_for_sync(client):
    for _ in range(150):
        status = client.get("/api/status").json()
        if not status["syncing"] and status["online"] is not None:
            assert not status["error"], status["error"]
            assert not status["pending_count"]
            return
        time.sleep(0.2)
    raise TimeoutError("Cloud sync timed out")


def deny_network(request):
    raise httpx.ConnectError("Simulated internet outage")


def main():
    assert url and key, "Set the project's Supabase credentials first"
    cloud = Supabase(url, key)
    disconnected = Supabase(url, key, httpx.MockTransport(deny_network))
    student = "Campus smoke test " + uuid.uuid4().hex
    entry = dict(student=student, date=date.today().isoformat(), status="Present",
                 group_name="Test", subject="Offline retry", notes="Synthetic test")
    params = {"student": "eq." + student}
    path = "/api/attendance"
    with tempfile.TemporaryDirectory() as tmp, cloud.client() as remote:
        db = Path(tmp) / "smoke.db"
        assert not cloud.request(remote, "GET", params)
        try:
            with TestClient(create_app(db, disconnected)) as client:
                sign_in(client)
                result = client.post(path, json=entry)
                assert result.status_code == 201
                assert result.json()["sync_status"] == "Pending"
                target = path + "/" + result.json()["id"]
                print("PASS save to SQLite with no internet")
            with TestClient(create_app(db, cloud)) as client:
                sign_in(client)
                wait_for_sync(client)
                rows = client.get(path).json()
                assert any(r["student"] == student and r["sync_status"] == "Synced" for r in rows)
                matches = cloud.request(remote, "GET", params)
                assert len(matches) == 1 and matches[0]["status"] == "Present"
                print("PASS automatic recovery and Supabase confirmation")
                # A second identical synthetic copy exercises grouped updates on PostgREST.
                cloud.request(remote, "POST", body=entry)
                client.post("/api/sync").raise_for_status()
                wait_for_sync(client)
                group = [r for r in client.get(path).json() if r["student"]==student]
                assert len(group) == 1 and group[0]["extra_copies"] == 1
                print("PASS matching cloud copies counted once")
                assert client.put(target, json=dict(entry, status="Absent")).status_code == 200
                wait_for_sync(client)
                matches = cloud.request(remote, "GET", params)
                assert len(matches) == 2 and all(m["status"] == "Absent" for m in matches)
                print("PASS edit in SQLite and update in Supabase")
                assert client.delete(target).status_code == 200
                wait_for_sync(client)
                assert not cloud.request(remote, "GET", params)
                print("PASS delete and confirm synthetic entry removed")
        finally:
            if cloud.request(remote, "GET", params):
                cloud.request(remote, "DELETE", params)
                assert not cloud.request(remote, "GET", params)


if __name__ == "__main__":
    if sys.argv[1:] != ["--live"]:
        sys.exit("Use --live to test against the configured Supabase project.")
    main()
