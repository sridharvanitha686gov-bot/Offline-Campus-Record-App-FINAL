"""One background worker. No network I/O while holding a SQLite transaction."""
import logging
import threading
from datetime import date, datetime, timezone
from urllib.parse import urlsplit

import httpx

from .database import FIELDS, identity


class CloudError(Exception):
    """Safe, actionable information for the local UI."""


def normalize(record):
    fields = {k: record[k] or "" for k in FIELDS}
    if (not fields["student"].strip() or fields["status"] not in ("Present", "Absent", "Late")
            or not isinstance(record["id"], int)):
        raise ValueError("Unexpected cloud row")
    date.fromisoformat(fields["date"])
    created = datetime.fromisoformat(record["created_at"].replace("Z", "+00:00"))
    return dict(fields, id=record["id"],
                created_at=created.astimezone(timezone.utc).isoformat(timespec="microseconds"))


class Supabase:
    """PostgREST client for the existing generated-bigint attendance table."""
    def __init__(self, url, key, transport=None):
        self.endpoint = url.rstrip("/") + "/rest/v1/attendance"
        self.project = urlsplit(url).hostname.split(".")[0]
        self.headers = {"apikey": key, "Prefer": "return=representation"}
        if key.startswith("eyJ"):
            self.headers["Authorization"] = "Bearer " + key
        self.transport = transport

    def client(self):
        return httpx.Client(headers=self.headers, timeout=6, transport=self.transport)

    def request(self, client, method, params=None, body=None):
        response = client.request(method, self.endpoint, params=params, json=body)
        if response.status_code in (401, 403):
            raise CloudError("Supabase denied access. Check the server credentials.")
        if response.status_code == 400 and body and body.get("status") == "Late":
            if response.json().get("code") == "23514":
                raise CloudError(f"Project {self.project} rejected Late. Apply the status update in Storage.")
        if not response.is_success:
            raise CloudError(f"Supabase returned HTTP {response.status_code}. Retry sync.")
        data = response.json()
        if not isinstance(data, list):
            raise CloudError("Supabase did not confirm the request.")
        return [normalize(row) for row in data]

    def download(self, client):
        params = {"order": "id.asc", "limit": 500, "select": "id,created_at," + ",".join(FIELDS)}
        while True:
            page = self.request(client, "GET", params)
            yield from page
            if len(page) < 500:
                break
            params["id"] = f"gt.{page[-1]['id']}"

    def send(self, client, db, row, cloud_rows):
        remote_id = row["remote_id"]
        body = {key: row[key] or None for key in FIELDS}
        expected = {}
        if remote_id is not None:
            # Pair the generated ID with its immutable creation timestamp. A reused
            # numeric ID in a different database must never authorize a mutation.
            expected = {remote_id:row["created_at"], **db.copies(remote_id)}
            params = {"id": f"eq.{remote_id}", "created_at": "eq." + row["created_at"]}
            if len(expected) > 1:
                # One PostgREST statement handles the identical copies together.
                pairs = [f"and(id.eq.{key},created_at.eq.{stamp})" for key,stamp in expected.items()]
                params = {"or": "(" + ",".join(pairs) + ")"}
            current = next((r for r in cloud_rows if r["id"] == remote_id), None)
            if current:
                params["status"] = "eq." + current["status"]
        if row["deleted"]:
            if remote_id is not None:
                removed = self.request(client, "DELETE", params)
                if {r["id"] for r in removed} != set(expected) and self.request(
                        client, "GET", {"id": "in.(" + ",".join(map(str,expected)) + ")"}):
                    raise CloudError("Cloud deletion was not confirmed.")
                cloud_rows[:] = [r for r in cloud_rows if r["id"] not in expected]
            db.confirm(row, remote_id)
            return

        if remote_id is None:
            if any(identity(r) == row["identity"] for r in cloud_rows):
                raise CloudError("A matching student, date and class already exist in Supabase. Resolve the duplicate.")
            body["created_at"] = row["created_at"]
            db.mark_attempt(row, body)
            result = self.request(client, "POST", body=body)
        else:
            result = self.request(client, "PATCH", params, body)

        if remote_id is None and len(result)==1:
            remote_id = result[0]["id"]
            expected = {remote_id:row["created_at"]}
        if (not expected or len(result) != len(expected)
                or {r["id"]:r["created_at"] for r in result} != expected
                or any(r[k] != row[k] for r in result for k in FIELDS)):
            raise CloudError("Cloud write was not confirmed. Check the remote record.")
        db.confirm(row, remote_id)
        cloud_rows[:] = [r for r in cloud_rows if r["id"] not in expected]
        cloud_rows.extend(result)


class Synchronizer:
    def __init__(self, db, cloud):
        self.db, self.cloud = db, cloud
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.state = {"online": None, "error": None, "syncing": False}

    def status(self):
        return {**self.db.counts(), **self.state, "sync_configured": bool(self.cloud),
                "backup_warning": self.db.recovery.warning,
                "project": self.cloud.project if self.cloud else None, "paused": self.db.paused(),
                "syncing": self.state["syncing"] or self.wake.is_set()}

    def request(self):
        if self.cloud:
            self.wake.set()

    def run(self):
        while not self.stopping.is_set():
            self.state = {**self.state, "syncing": True}
            self.wake.clear()
            self.sync_once()
            self.wake.wait(60)

    def stop(self):
        self.stopping.set()
        self.wake.set()

    def sync_once(self):
        with self.db.sync_lock:
            if self.db.paused():
                self.state = {"online": None, "error": "Sync paused after restore. Review Storage before resuming.", "syncing": False}
                return
            self._run_batch()

    def _run_batch(self):
        online, error = True, None
        received = uploaded = 0
        try:
            with self.cloud.client() as client:
                records = list(self.cloud.download(client))
                blocked, received = self.db.import_rows(records)
                if blocked:
                    error = "Conflicting entries need review in Storage."
                for row in self.db.pending():
                    if self.stopping.is_set():
                        return
                    if row["id"] in blocked:
                        continue
                    try:
                        self.cloud.send(client, self.db, row, records)
                        uploaded += 1
                    except CloudError as exc:
                        error = str(exc)  # One rejected entry must not block the others.
        except httpx.RequestError:
            online = False
            error = "Cloud unreachable. Saved locally and retrying automatically."
        except CloudError as exc:
            error = str(exc)
        except (ValueError, KeyError, TypeError, AttributeError):
            error = "Unexpected Supabase data. Check the attendance table format."
        except Exception:
            logging.exception("Cloud sync interrupted")
            error = "Sync interrupted. Check the server log."
        finally:
            if received or uploaded:
                self.db.protect()
            if not self.stopping.is_set():
                try:
                    self.db.log("Failed" if error else "Success", error or "Sync completed", uploaded, received)
                except Exception:
                    logging.exception("Could not record sync history")
                    error = "Could not save sync history."
            self.state = {"online": online, "error": error, "syncing": False}
