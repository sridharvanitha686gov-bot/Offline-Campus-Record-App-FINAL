"""Verify local SQLite snapshots before using them for disaster recovery."""
import logging
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException


class DamagedRegister(Exception):
    pass


def verify(db):
    db.execute("PRAGMA trusted_schema=OFF")
    if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise DamagedRegister("SQLite integrity check failed.")
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    required = {"id","remote_id","student","date","group_name","status","subject","notes","identity",
                "created_at","deleted","revision","sync_status","attempted_body"}
    columns = {r[1] for r in db.execute("PRAGMA table_info(attendance)")}
    if "attendance" not in tables or not required.issubset(columns):
        raise DamagedRegister("The file does not contain a Campus Record register.")
    return tables


class Recovery:
    def __init__(self, path):
        self.path = Path(path).resolve()
        self.folder = self.path.parent / "backups"
        self.checked = None
        self.previous_check_failed = False
        self.warning = None

    def files(self):
        paths = [p for p in self.folder.glob("*.db")
                 if re.fullmatch(r"(?:daily|manual|auto|before-[a-z]+)-[0-9-]+\.db",p.name)
                 and not p.is_symlink() and p.is_file() and p.resolve().parent == self.folder.resolve()]
        return sorted(paths,key=lambda p:p.stat().st_mtime_ns,reverse=True)

    def source(self, name):
        for path in self.files():
            if name == path.name:
                return path
        raise HTTPException(404,"Backup not found.")

    def check(self):
        self.previous_check_failed = True
        with closing(sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True)) as db:
            verify(db)
        self.checked = datetime.now(timezone.utc).isoformat()
        self.previous_check_failed = False

    def open_backup(self, name):
        path = self.source(name)
        db = None
        try:
            db = sqlite3.connect(path.as_uri()+"?mode=ro&immutable=1",uri=True)
            db.row_factory = sqlite3.Row
            verify(db)
            return db
        except (DamagedRegister,sqlite3.Error) as exc:
            if db is not None:
                db.close()
            raise HTTPException(422,"Backup failed validation. Choose another snapshot.") from exc

    def prepare(self):
        """Run before opening a writable register. Never replace a locked or inaccessible file."""
        present = self.path.exists()
        if present:
            try:
                self.check()
                return
            except sqlite3.DatabaseError as exc:
                if (getattr(exc,"sqlite_errorcode",0) & 255) not in (sqlite3.SQLITE_CORRUPT,sqlite3.SQLITE_NOTADB):
                    raise
            except DamagedRegister:
                pass
        candidates = self.files()
        sidecars = [Path(str(self.path)+s) for s in ("-wal","-shm","-journal")]
        if not present and not candidates and not any(p.exists() for p in sidecars):
            return  # First installation.
        # Use a new file in the same directory for the final atomic replacement.
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        quarantine = self.path.parent / "recovery" / stamp
        stage = self.path.with_name("recovery-"+uuid4().hex+".partial")
        for candidate in candidates:
            try:
                source = self.open_backup(candidate.name)
            except HTTPException:
                logging.warning("Skipping invalid recovery copy %s",candidate.name)
                continue
            with closing(source):
                # Automatic recovery needs a valid administrator. An older anonymous
                # snapshot must never reset access to a configured register.
                try:
                    if not source.execute("SELECT 1 FROM accounts WHERE role='admin' AND active=1").fetchone():
                        continue
                    source.execute("SELECT digest FROM sessions LIMIT 1")
                    source.execute("SELECT key,value FROM metadata LIMIT 1")
                except sqlite3.Error:
                    continue
                with closing(sqlite3.connect(stage)) as dst:
                    source.backup(dst)
                    dst.execute("PRAGMA journal_mode=DELETE")
                    dst.execute("PRAGMA trusted_schema=OFF")
                    dst.execute("DELETE FROM sessions")
                    dst.execute("DELETE FROM metadata WHERE key='last_synced'")
                    dst.executemany("INSERT OR REPLACE INTO metadata VALUES (?,?)", [
                        ("paused","1"), ("recovered_from",candidate.name),
                        ("recovered_at",datetime.now(timezone.utc).isoformat()),
                        ("recovery_folder",("data/recovery/"+stamp) if present or any(p.exists() for p in sidecars) else ""),
                    ])
                    dst.commit()
                    verify(dst)
            originals = [p for p in [self.path,*sidecars] if p.exists()]
            if originals:
                quarantine.mkdir(parents=True,exist_ok=False)
            moved = []
            try:
                for old in originals:
                    old.replace(quarantine/old.name)
                    moved.append(old)
                stage.replace(self.path)
            except OSError:
                for old in reversed(moved):
                    (quarantine/old.name).replace(old)
                raise
            self.check()
            logging.warning("Recovered register from %s. Cloud sync paused.",candidate.name)
            return
        raise RuntimeError("No verified backup with an active administrator. Original files were preserved. "
                           "Place a trusted Campus Record backup in data/backups and restart.")
