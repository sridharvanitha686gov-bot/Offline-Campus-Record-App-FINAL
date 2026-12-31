"""SQLite is the source of truth. A pending row doubles as its durable sync job."""
import json
import logging
import threading
import sqlite3
from contextlib import contextmanager, nullcontext, closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException

from .recovery import Recovery, DamagedRegister, verify

FIELDS = ("student", "date", "status", "group_name", "subject", "notes")
PUBLIC = "id, student, date, status, group_name, subject, notes, sync_status, revision, created_at"


def now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def body_json(data):
    return json.dumps({k: data[k] or "" for k in FIELDS}, sort_keys=True)


def identity(data):
    return json.dumps([data[k].strip().casefold() for k in ("student", "group_name", "subject")]
                      + [data["date"]])


class Register:
    def __init__(self, path):
        self.path = Path(path)
        self.recovery = Recovery(self.path)
        self.backups = self.recovery.folder
        self.mutations = threading.RLock()
        self.sync_lock = threading.Lock()

    @contextmanager
    def connect(self, write=False, protect=False):
        with (self.mutations if write else nullcontext()):
            with closing(sqlite3.connect(self.path, timeout=5, uri=True)) as db, db:
                db.row_factory = sqlite3.Row
                if write:
                    db.execute("PRAGMA synchronous=FULL")
                    db.execute("BEGIN IMMEDIATE")
                yield db
            if protect:
                self.protect()

    def initialize(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.recovery.prepare()
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS attendance (
                    id TEXT PRIMARY KEY NOT NULL,
                    student TEXT NOT NULL, date TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('Present','Absent','Late')),
                    group_name TEXT NOT NULL, subject TEXT NOT NULL, notes TEXT NOT NULL,
                    identity TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    sync_status TEXT NOT NULL DEFAULT 'Pending'
                        CHECK(sync_status IN ('Synced','Pending')),
                    revision INTEGER NOT NULL DEFAULT 1,
                    deleted INTEGER NOT NULL DEFAULT 0,
                    remote_id INTEGER UNIQUE,
                    attempted_body TEXT
                );
                CREATE UNIQUE INDEX IF NOT EXISTS unique_entry ON attendance(identity)
                    WHERE deleted=0;
                CREATE INDEX IF NOT EXISTS queue ON attendance(sync_status);
                CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE IF NOT EXISTS students (
                    student_id TEXT PRIMARY KEY COLLATE NOCASE, name TEXT NOT NULL,
                    group_name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS accounts (
                    account_id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    role TEXT NOT NULL CHECK(role IN ('admin','faculty')),
                    salt BLOB NOT NULL, digest BLOB NOT NULL, active INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    digest TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sync_log (
                    at TEXT NOT NULL, result TEXT NOT NULL, detail TEXT NOT NULL,
                    uploaded INTEGER NOT NULL, received INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS cloud_copies (
                    remote_id INTEGER PRIMARY KEY, primary_id INTEGER NOT NULL, created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS copy_group ON cloud_copies(primary_id);
                CREATE TABLE IF NOT EXISTS conflicts (
                    id TEXT PRIMARY KEY, local_id TEXT NOT NULL, revision INTEGER NOT NULL,
                    kind TEXT NOT NULL, message TEXT NOT NULL, remote TEXT
                );
            """)
            columns = {r["name"] for r in db.execute("PRAGMA table_info(attendance)")}
            for column in ("cloud_body", "deleted_at"):
                if column not in columns:
                    db.execute(f"ALTER TABLE attendance ADD COLUMN {column} TEXT")
            for r in db.execute("SELECT * FROM attendance WHERE sync_status='Synced' AND cloud_body IS NULL AND deleted=0"):
                db.execute("UPDATE attendance SET cloud_body=? WHERE id=?", (body_json(r),r["id"]))
        self.recovery.check()
        self.daily_backup()
        if not any(p.name.startswith("auto-") for p in self.recovery.files()):
            self.protect()

    def daily_backup(self):
        try:
            self.backup("daily")
        except (OSError, sqlite3.Error, DamagedRegister):
            self.recovery.warning = "Daily backup failed. Check disk space and permissions."
            logging.exception("Daily register backup failed")

    def protect(self):
        # The transaction already committed. A failed second copy must not make
        # clients repeat a successful save.
        try:
            self.backup("auto")
            self.recovery.warning = None
        except (OSError, sqlite3.Error, DamagedRegister):
            self.recovery.warning = "Automatic backup failed. Check storage and create a manual backup."
            logging.exception("Automatic register backup failed")

    def records(self):
        with self.connect() as db:
            return [dict(r) for r in db.execute(
                f"""SELECT {PUBLIC},
                    (SELECT count(*) FROM cloud_copies WHERE primary_id=attendance.remote_id) AS extra_copies,
                    EXISTS(SELECT 1 FROM conflicts WHERE local_id=attendance.id) AS needs_review
                    FROM attendance WHERE deleted=0 ORDER BY date DESC, created_at DESC"""
            )]

    def counts(self):
        with self.connect() as db:
            return dict(db.execute("""
                SELECT count(*) pending_count, coalesce(sum(deleted),0) pending_deletions,
                    (SELECT count(*) FROM conflicts) conflict_count,
                    (SELECT count(*) FROM cloud_copies) extra_copies,
                    (SELECT value FROM metadata WHERE key='last_synced') last_synced
                FROM attendance WHERE sync_status='Pending'
            """).fetchone())

    def save(self, data, key, **options):
        with self.connect(write=True, protect=True) as db:
            return self._save(db, data, key, **options)

    def _save(self, db, data, key, *, create=False, revision=None, delete=False):
        row = db.execute(f"SELECT {PUBLIC}, deleted FROM attendance WHERE id=?", (key,)).fetchone()
        if create and row:
            if not row["deleted"] and all(row[k] == data[k] for k in FIELDS):
                return dict(row)  # Retry after a lost POST response.
            raise HTTPException(409, "This record was already changed. Refresh before retrying.")
        if not create:
            if not row or row["deleted"]:
                raise HTTPException(404, "Record no longer exists.")
            if revision is not None and revision != row["revision"]:
                raise HTTPException(409, "This entry changed. Refresh and reopen it before editing.")
        if delete:
            db.execute("""UPDATE attendance SET deleted=1, revision=revision+1,
                          deleted_at=?, sync_status='Pending' WHERE id=?""", (now(),key))
        else:
            values = dict(data, identity=identity(data), id=key, created_at=now())
            try:
                if create:
                    db.execute("""
                        INSERT INTO attendance(id, student, date, status, group_name,
                            subject, notes, identity, created_at)
                        VALUES (:id,:student,:date,:status,:group_name,:subject,:notes,
                            :identity,:created_at)
                    """, values)
                else:
                    db.execute("""
                        UPDATE attendance SET student=:student, date=:date, status=:status,
                            group_name=:group_name, subject=:subject, notes=:notes,
                            identity=:identity, revision=revision+1, sync_status='Pending'
                        WHERE id=:id
                    """, values)
            except sqlite3.IntegrityError as exc:
                raise HTTPException(409, "Attendance already exists for this student, date, class and subject. Edit the existing entry.") from exc
        return dict(db.execute(f"SELECT {PUBLIC}, deleted FROM attendance WHERE id=?", (key,)).fetchone())

    def pending(self):
        with self.connect() as db:
            return [dict(r) for r in db.execute(
                "SELECT * FROM attendance WHERE sync_status='Pending' ORDER BY deleted DESC, rowid"
            )]

    def copies(self, primary):
        with self.connect() as db:
            return {r["remote_id"]:r["created_at"] for r in db.execute(
                "SELECT * FROM cloud_copies WHERE primary_id=?", (primary,))}

    def mark_attempt(self, row, body):
        # Persist the exact original insert before sending, even if a later edit changes it.
        with self.connect(write=True) as db:
            db.execute("UPDATE attendance SET attempted_body=? WHERE id=?",
                       (json.dumps(body), row["id"]))

    def confirm(self, row, remote_id):
        with self.connect(write=True) as db:
            if row["deleted"]:
                db.execute("DELETE FROM cloud_copies WHERE primary_id=?", (remote_id,))
            # An edit may have arrived during the HTTP request. Keep its newer revision pending.
            db.execute("""
                UPDATE attendance SET remote_id=?, attempted_body=NULL, cloud_body=?,
                    sync_status=CASE WHEN revision=? THEN 'Synced' ELSE 'Pending' END
                WHERE id=?
            """, (None if row["deleted"] else remote_id,
                  None if row["deleted"] else body_json(row), row["revision"], row["id"]))


    def bulk(self, entries):
        with self.connect(write=True, protect=True) as db:
            result = []
            seen = set()
            for entry in entries:
                key = entry.pop("id")
                if identity(entry) in seen:
                    raise HTTPException(409, "Duplicate student in batch.")
                seen.add(identity(entry))
                student = db.execute("SELECT * FROM students WHERE student_id=? AND active=1",
                                     (entry["student"],)).fetchone()
                if not student or student["group_name"] != entry["group_name"]:
                    raise HTTPException(409, "Class list changed. Reload the register before marking attendance.")
                result.append(self._save(db, entry, key, create=True))
            return result

    def students(self):
        with self.connect() as db:
            return [dict(r) for r in db.execute("SELECT * FROM students ORDER BY group_name, name COLLATE NOCASE")]

    def register(self, data, edit):
        with self.connect(write=True, protect=True) as db:
            if edit:
                if not db.execute("""UPDATE students SET name=:name, group_name=:group_name, active=:active
                                     WHERE student_id=:student_id""",data).rowcount:
                    raise HTTPException(404, "Student not found.")
            else:
                if not db.execute("""INSERT OR IGNORE INTO students(student_id,name,group_name)
                                     VALUES (:student_id,:name,:group_name)""",data).rowcount:
                    raise HTTPException(409,"Student ID already registered.")
        return data

    def recycle(self):
        with self.connect() as db:
            return [dict(r) for r in db.execute(
                f"SELECT {PUBLIC},deleted_at FROM attendance WHERE deleted=1 ORDER BY deleted_at DESC")]

    def undelete(self, key):
        with self.sync_lock, self.connect(write=True, protect=True) as db:
            try:
                result = db.execute("""
                    UPDATE attendance SET deleted=0, deleted_at=NULL, revision=revision+1,
                        remote_id=CASE WHEN sync_status='Synced' THEN NULL ELSE remote_id END,
                        sync_status='Pending' WHERE id=? AND deleted=1
                """, (key,))
            except sqlite3.IntegrityError as exc:
                raise HTTPException(409, "A matching active entry already exists. Edit it before restoring.") from exc
            if not result.rowcount:
                raise HTTPException(404, "Deleted record not found.")
        return {"restored": True}

    def backup(self, kind="manual"):
        with self.mutations:
            self.backups.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d" if kind=="daily" else "%Y%m%d-%H%M%S-%f")
            target = self.backups / f"{kind}-{stamp}.db"
            if target.exists():
                return target.name
            tmp = target.with_suffix("."+uuid4().hex+".partial")
            with self.connect() as src, closing(sqlite3.connect(tmp)) as dst:
                src.backup(dst)
                dst.execute("PRAGMA journal_mode=DELETE")
                dst.execute("DELETE FROM sessions")
                dst.commit()
                verify(dst)
            tmp.replace(target)
            if kind=="auto":
                for old in [p for p in self.recovery.files() if p.name.startswith("auto-")][3:]:
                    old.unlink()
            if kind=="daily":
                for old in sorted(self.backups.glob("daily-????????.db"))[:-14]:
                    old.unlink()
            return target.name

    def list_backups(self):
        return [{"name":p.name, "bytes":p.stat().st_size, "created":p.stat().st_mtime}
                for p in self.recovery.files()]

    def recovery_status(self):
        with self.connect() as db:
            metadata = dict(db.execute("SELECT key,value FROM metadata WHERE key IN "
                                       "('recovered_at','recovered_from','recovery_folder')"))
            return {**metadata,"checked":self.recovery.checked,"warning":self.recovery.warning,
                    "check_failed":self.recovery.previous_check_failed,
                    "count":db.execute("SELECT count(*) FROM attendance WHERE deleted=0").fetchone()[0]}

    def preview(self, name):
        with self.mutations, closing(self.recovery.open_backup(name)) as snapshot, self.connect() as db:
            current = {r["id"]: r for r in db.execute("SELECT id,deleted,identity FROM attendance")}
            active = {r["identity"] for r in current.values() if not r["deleted"]}
            records = []
            for r in snapshot.execute(f"SELECT {PUBLIC},identity FROM attendance WHERE deleted=0 ORDER BY date DESC"):
                loaded = current.get(r["id"])
                can_retrieve = (not loaded or loaded["deleted"]) and r["identity"] not in active
                records.append({**dict(r),"retrievable":bool(can_retrieve)})
            return {"records":records,"name":name}

    def retrieve(self, name, key):
        with self.sync_lock, self.mutations:
            with closing(self.recovery.open_backup(name)) as snapshot:
                record = snapshot.execute("SELECT * FROM attendance WHERE deleted=0 AND id=?", (key,)).fetchone()
                if not record:
                    raise HTTPException(404,"That record is not in the selected backup.")
                data = {field:record[field] for field in FIELDS}
            self.backup("before-retrieval")
            with self.connect(write=True,protect=True) as db:
                row = db.execute("SELECT * FROM attendance WHERE id=?", (key,)).fetchone()
                if db.execute("SELECT 1 FROM attendance WHERE deleted=0 AND (id=? OR identity=?)",
                              (key,identity(data))).fetchone():
                    raise HTTPException(409,"An active record already exists. No data was overwritten.")
                if row:
                    if row["sync_status"]=="Pending" and row["remote_id"] and row["identity"]!=identity(data):
                        raise HTTPException(409,"Review the pending deletion before retrieving an older version.")
                    db.execute("""UPDATE attendance SET deleted=0,deleted_at=NULL,
                                  remote_id=CASE WHEN sync_status='Synced' THEN NULL ELSE remote_id END
                                  WHERE id=?""",(key,))
                    self._save(db,data,key)
                else:
                    self._save(db,data,key,create=True)
                db.execute("INSERT OR REPLACE INTO metadata VALUES ('paused','1')")
            return {"retrieved":key}

    def restore(self, name):
        with self.sync_lock, self.mutations:
            source = self.recovery.source(name)
            with closing(self.recovery.open_backup(name)):
                pass
            safety = self.backup("before-restore")
            # Only restore register data, never credentials or sessions. A restore
            # cannot silently replace a current user's access or change projects.
            with self.connect(write=True, protect=True) as db:
                db.execute("PRAGMA trusted_schema=OFF")
                db.execute("ATTACH DATABASE ? AS saved", (source.as_uri()+"?mode=ro",))
                if db.execute("PRAGMA saved.integrity_check").fetchone()[0] != "ok":
                    raise HTTPException(422, "That backup failed its integrity check.")
                tables = {r[0] for r in db.execute("SELECT name FROM saved.sqlite_master WHERE type='table'")}
                if "attendance" not in tables:
                    raise HTTPException(422,"Backup has no register.")
                saved_columns = {r[1] for r in db.execute("PRAGMA saved.table_info(attendance)")}
                columns = ",".join(r[1] for r in db.execute("PRAGMA main.table_info(attendance)") if r[1] in saved_columns)
                db.execute("DELETE FROM main.attendance")
                db.execute(f"INSERT INTO main.attendance({columns}) SELECT {columns} FROM saved.attendance")
                if "students" in tables:
                    db.execute("DELETE FROM main.students")
                    db.execute("INSERT INTO main.students SELECT * FROM saved.students")
                db.execute("DELETE FROM main.cloud_copies")
                if "cloud_copies" in tables:
                    db.execute("INSERT INTO main.cloud_copies SELECT * FROM saved.cloud_copies")
                db.execute("DELETE FROM main.conflicts")
                db.execute("DELETE FROM main.metadata WHERE key='last_synced'")
                db.execute("INSERT OR REPLACE INTO main.metadata VALUES ('paused','1')")
                db.execute("UPDATE main.attendance SET revision=revision+1")
                db.executemany("INSERT OR REPLACE INTO main.metadata VALUES (?,?)", [
                    ("recovered_from",name),("recovered_at",now()),("recovery_folder","")
                ])
            return {"safety": safety}

    def paused(self):
        with self.connect() as db:
            return bool(db.execute("SELECT 1 FROM metadata WHERE key='paused'").fetchone())

    def resume(self):
        with self.connect(write=True) as db:
            db.execute("DELETE FROM metadata WHERE key='paused'")

    def history(self):
        with self.connect() as db:
            return [dict(r) for r in db.execute("SELECT * FROM sync_log ORDER BY rowid DESC LIMIT 50")]

    def log(self, result, detail, uploaded, received):
        with self.connect(write=True) as db:
            at = now()
            if result == "Success":
                db.execute("INSERT OR REPLACE INTO metadata VALUES ('last_synced', ?)", (at,))
            db.execute("INSERT INTO sync_log VALUES (?,?,?,?,?)", (at,result,detail,uploaded,received))
            db.execute("DELETE FROM sync_log WHERE rowid <= (SELECT max(rowid)-250 FROM sync_log)")

    def import_rows(self, rows):
        """Merge unchanged copies, quarantine ambiguous versions, retain both sides for review."""
        blocked, count = set(), 0
        by_id = {row["id"]:row for row in rows}
        with self.connect(write=True) as db:
            previous = {(r["local_id"],r["revision"],r["kind"],r["remote"]):r["id"]
                        for r in db.execute("SELECT * FROM conflicts")}
            db.execute("DELETE FROM conflicts")

            def conflict(local, remote, kind, message):
                blocked.add(local["id"])
                content = json.dumps(remote, sort_keys=True) if remote else None
                key = (local["id"], local["revision"], kind, content)
                cid = previous.get(key, str(uuid4()))
                db.execute("INSERT INTO conflicts VALUES (?,?,?,?,?,?)",
                           (cid,local["id"],local["revision"],kind,message,content))

            # Reattach an insert whose reply was lost, even after a later local edit.
            for local in db.execute("SELECT * FROM attendance WHERE attempted_body IS NOT NULL").fetchall():
                body = json.loads(local["attempted_body"])
                matches = [r for r in rows if r["created_at"]==body["created_at"] and body_json(r)==body_json(body)]
                if len(matches)==1:
                    db.execute("UPDATE attendance SET remote_id=?, cloud_body=?, attempted_body=NULL WHERE id=?",
                               (matches[0]["id"],body_json(matches[0]),local["id"]))
                elif len(matches)>1:
                    conflict(local,matches[0],"duplicate","Multiple copies of an unconfirmed upload. Review the cloud rows.")

            # Group only byte-equivalent attendance fields. Keep the original cloud
            # IDs and timestamps. Differing marks or notes still require review.
            linked_ids = {r[0] for r in db.execute("SELECT remote_id FROM attendance WHERE remote_id IS NOT NULL")}
            groups = {}
            for remote in rows:
                groups.setdefault(body_json(remote), []).append(remote)
            db.execute("DELETE FROM cloud_copies")
            copies = set()
            for group in groups.values():
                if len(group) < 2:
                    continue
                linked_group = [r for r in group if r["id"] in linked_ids]
                if len(linked_group) > 1:
                    continue
                primary = linked_group[0] if linked_group else group[0]
                for remote in group:
                    if remote["id"] != primary["id"]:
                        copies.add(remote["id"])
                        db.execute("INSERT INTO cloud_copies VALUES (?,?,?)",
                                   (remote["id"],primary["id"],remote["created_at"]))

            for local in db.execute("SELECT * FROM attendance WHERE remote_id IS NOT NULL AND deleted=0").fetchall():
                if local["remote_id"] not in by_id:
                    conflict(local,None,"missing","The cloud entry was removed. Re-upload or move the local copy to the bin.")

            for row in rows:
                if row["id"] in copies:
                    continue
                linked = db.execute("SELECT * FROM attendance WHERE remote_id=?", (row["id"],)).fetchone()
                other = db.execute("SELECT * FROM attendance WHERE identity=? AND deleted=0",
                                   (identity(row),)).fetchone()
                if linked and linked["created_at"] != row["created_at"]:
                    conflict(linked,row,"reused","Cloud ID has a different creation time. Check the project and record.")
                    continue
                if (linked and linked["sync_status"]=="Pending" and linked["cloud_body"]==body_json(row)
                        and (linked["deleted"] or linked["identity"]!=identity(row))):
                    # Deletions and reviewed moves release this identity before a replacement uploads.
                    continue
                if other and (not linked or linked["id"] != other["id"]):
                    if linked and linked["deleted"]:
                        conflict(linked,row,"diverged","The cloud entry changed before the queued deletion.")
                        blocked.add(other["id"])
                        continue
                    if linked or other["remote_id"] is not None:
                        conflict(other,row,"duplicate","Two cloud entries share a student, class, subject and date. Separate them or correct the cloud entries.")
                        if linked:
                            blocked.add(linked["id"])
                        continue
                    if body_json(other) != body_json(row):
                        conflict(other,row,"collision","A local entry and a new cloud entry disagree.")
                        continue
                    db.execute("""UPDATE attendance SET remote_id=?,created_at=?,cloud_body=?,attempted_body=NULL,
                                  sync_status='Synced' WHERE id=?""",
                               (row["id"],row["created_at"],body_json(row),other["id"]))
                    count += 1
                    continue
                values = dict(row,identity=identity(row),body=body_json(row))
                if not linked:
                    db.execute("""
                        INSERT INTO attendance(id,remote_id,student,date,status,group_name,subject,notes,
                                               identity,created_at,sync_status,cloud_body)
                        VALUES (:local_id,:id,:student,:date,:status,:group_name,:subject,:notes,
                                :identity,:created_at,'Synced',:body)
                    """, dict(values,local_id=str(uuid4())))
                    count += 1
                elif linked["sync_status"] == "Pending":
                    if not linked["deleted"] and body_json(linked)==values["body"]:
                        db.execute("UPDATE attendance SET sync_status='Synced',cloud_body=:body WHERE remote_id=:id", values)
                    elif linked["cloud_body"] != values["body"]:
                        conflict(linked,row,"diverged","Both the local and the cloud copy changed.")
                elif body_json(linked) != values["body"]:
                    db.execute("""UPDATE attendance SET student=:student,date=:date,status=:status,
                                group_name=:group_name,subject=:subject,notes=:notes,identity=:identity,
                                cloud_body=:body, revision=revision+1 WHERE remote_id=:id""",values)
                    count += 1
        return blocked, count

    def conflicts(self):
        with self.connect() as db:
            result = []
            for r in db.execute("SELECT * FROM conflicts"):
                local = db.execute(f"SELECT {PUBLIC},deleted FROM attendance WHERE id=?", (r["local_id"],)).fetchone()
                result.append({**dict(r),"remote":json.loads(r["remote"]) if r["remote"] else None,
                               "local":dict(local) if local else None})
            return result

    def resolve(self, conflict_id, choice, subject=""):
        with self.sync_lock, self.mutations:
            self.backup("before-resolution")
            with self.connect(write=True, protect=True) as db:
                issue = db.execute("SELECT * FROM conflicts WHERE id=?", (conflict_id,)).fetchone()
                if not issue:
                    raise HTTPException(409,"This conflict changed. Refresh to review it.")
                key = issue["local_id"]
                local = db.execute("SELECT * FROM attendance WHERE id=?", (key,)).fetchone()
                if not local or local["revision"]!=issue["revision"]:
                    raise HTTPException(409,"The local entry changed. Sync and review again.")
                remote = json.loads(issue["remote"]) if issue["remote"] else None
                if issue["kind"]=="duplicate":
                    if choice!="separate" or not subject or subject.casefold()==remote["subject"].casefold():
                        raise HTTPException(409,"Choose a distinct subject for the second cloud entry.")
                    owner=db.execute("SELECT * FROM attendance WHERE remote_id=?", (remote["id"],)).fetchone()
                    if owner and (owner["sync_status"]=="Pending" or owner["created_at"]!=remote["created_at"]):
                        raise HTTPException(409,"Correct the duplicate in Supabase first.")
                    new_id = owner["id"] if owner else str(uuid4())
                    self._save(db,dict(remote,subject=subject),new_id,create=not owner)
                    db.execute("UPDATE attendance SET remote_id=?,created_at=?,cloud_body=? WHERE id=?",
                               (remote["id"],remote["created_at"],body_json(remote),new_id))
                elif issue["kind"]=="reused" or choice=="separate":
                    raise HTTPException(409,"Review the affected entries in Supabase first.")
                elif remote is None:
                    db.execute("""UPDATE attendance SET deleted=?, deleted_at=?, remote_id=NULL, cloud_body=NULL,
                                  sync_status=?,revision=revision+1 WHERE id=?""",
                               (choice=="cloud", now() if choice=="cloud" else None,
                                "Synced" if choice=="cloud" else "Pending",key))
                else:
                    if choice=="cloud":
                        if local["deleted"]:
                            if db.execute("SELECT 1 FROM attendance WHERE identity=? AND deleted=0",
                                          (identity(remote),)).fetchone():
                                raise HTTPException(409, "Move or remove the replacement entry before restoring this copy.")
                            db.execute("UPDATE attendance SET deleted=0,deleted_at=NULL WHERE id=?", (key,))
                        self._save(db,remote,key)
                    db.execute("""UPDATE attendance SET remote_id=?,created_at=?,cloud_body=?,attempted_body=NULL,
                                  sync_status=?, revision=revision+1 WHERE id=?""",
                               (remote["id"],remote["created_at"],body_json(remote),
                                "Synced" if choice=="cloud" else "Pending",key))
                db.execute("DELETE FROM conflicts WHERE local_id=?", (key,))
        return {"resolved":True}
