import os
import sqlite3
import threading
from contextlib import asynccontextmanager
from datetime import date as Date
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4
import logging

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .accounts import install_accounts
from .recovery import DamagedRegister
from .database import Register
from .sync import Supabase, Synchronizer

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / "backend" / ".env")


class Attendance(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    student: str = Field(min_length=1, max_length=120)
    date: Date
    status: Literal["Present", "Absent", "Late"]
    group_name: str = Field("", max_length=60)
    subject: str = Field("", max_length=80)
    notes: str = Field("", max_length=300)

    @field_validator("date", mode="before")
    @classmethod
    def check_date(cls, value):
        if not isinstance(value, str) or len(value) != 10 or Date.fromisoformat(value).isoformat() != value:
            raise ValueError("Use YYYY-MM-DD")
        return value

    @field_validator("group_name", "subject", "notes", mode="before")
    @classmethod
    def empty_optional(cls, value):
        return "" if value is None else value


class NewAttendance(Attendance):
    id: UUID = Field(default_factory=uuid4)


class Student(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    student_id: str = Field(pattern=r"^[a-zA-Z0-9_.-]{1,40}$")
    name: str = Field(min_length=1,max_length=120)
    group_name: str = Field(min_length=1,max_length=60)
    active: bool = True


class Decision(BaseModel):
    choice: Literal["local","cloud","separate"]
    subject: str = Field("",max_length=80)


def create_app(path, cloud=None):
    db = Register(path)
    sync = Synchronizer(db, cloud)

    @asynccontextmanager
    async def lifespan(app):
        db.initialize()
        stop_backups = threading.Event()

        def scheduled_backup():
            while not stop_backups.wait(3600):
                try:
                    db.daily_backup()
                except Exception:
                    logging.exception("Daily register backup failed")

        backups = threading.Thread(target=scheduled_backup, daemon=True)
        backups.start()
        if cloud:
            sync.stopping.clear()
            worker = threading.Thread(target=sync.run, daemon=True)
            worker.start()
        try:
            yield
        finally:
            stop_backups.set()
            backups.join(timeout=3)
            if cloud:
                sync.stop()
                worker.join(timeout=8)

    app = FastAPI(title="Campus Record", lifespan=lifespan)
    install_accounts(app, db)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"])

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc):
        if request.url.path.startswith("/api/auth/"):
            return JSONResponse(status_code=422,content={"detail":
                "Use a valid username (3â€“40 characters), role and password (10â€“128 characters)."})
        return await request_validation_exception_handler(request,exc)

    @app.exception_handler(OSError)
    async def disk_error(request: Request, exc):
        return JSONResponse(status_code=503, content={"detail":"Cannot access local storage. Check free space and permissions."})

    @app.exception_handler(DamagedRegister)
    @app.exception_handler(sqlite3.Error)
    async def database_error(request: Request, exc):
        return JSONResponse(status_code=503, content={"detail": "SQLite is unavailable. Check disk space and database access."})

    @app.get("/api/health")
    def health():
        with db.connect() as connection:
            connection.execute("SELECT 1 FROM attendance LIMIT 1")
        return {"service":"campus-record"}

    @app.get("/api/students")
    def students():
        return db.students()

    @app.post("/api/students",status_code=201)
    def register(student: Student):
        return db.register(student.model_dump(),False)

    @app.put("/api/students")
    def update_student(student: Student):
        return db.register(student.model_dump(),True)

    @app.post("/api/bulk",status_code=201)
    def bulk(entries: list[NewAttendance]):
        if not 1 <= len(entries) <= 500:
            raise HTTPException(422,"Submit 1 to 500 students at a time.")
        result = db.bulk([entry.model_dump(mode="json") for entry in entries])
        sync.request()
        return result

    @app.get("/api/sync/history")
    def history():
        return db.history()

    @app.get("/api/admin/storage")
    def storage():
        with db.mutations:
            return {"bin":db.recycle(),"backups":db.list_backups(),"conflicts":db.conflicts(),
                    "recovery":db.recovery_status()}

    @app.post("/api/admin/verify")
    def verify_database():
        try:
            db.recovery.check()
        except (sqlite3.Error, DamagedRegister) as exc:
            raise HTTPException(503,"Verification failed. Stop the server and preserve the data folder before restarting.") from exc
        return db.recovery_status()

    @app.get("/api/admin/preview")
    def preview(name: str):
        return db.preview(name)

    @app.post("/api/admin/retrieve/{key}")
    def retrieve(key: UUID, name: str):
        return db.retrieve(name,str(key))

    @app.post("/api/admin/download")
    def download():
        name = db.backup("manual")
        return FileResponse(db.recovery.source(name),filename=name,media_type="application/octet-stream")

    @app.post("/api/admin/undelete/{key}")
    def undelete(key: UUID):
        result = db.undelete(str(key))
        sync.request()
        return result

    @app.post("/api/admin/backup")
    def backup():
        return {"name":db.backup()}

    @app.post("/api/admin/restore")
    def restore(name: str):
        return db.restore(name)

    @app.post("/api/admin/resume")
    def resume():
        db.resume()
        sync.request()
        return {"resumed":True}

    @app.post("/api/admin/conflicts/{key}")
    def resolve(key: UUID, data: Decision):
        result = db.resolve(str(key),data.choice,data.subject.strip())
        sync.request()
        return result

    @app.get("/api/status")
    def status():
        return sync.status()

    @app.post("/api/sync", status_code=202)
    def synchronize():
        if db.paused():
            raise HTTPException(409,"An administrator must resume sync after restore.")
        if not cloud:
            raise HTTPException(503, "Cloud sync is not configured. SQLite remains available.")
        sync.request()
        return sync.status()

    @app.get("/attendance", include_in_schema=False)
    @app.get("/api/attendance")
    def records():
        return db.records()

    @app.post("/api/attendance", status_code=201)
    def add(record: NewAttendance):
        result = db.save(record.model_dump(mode="json", exclude={"id"}), str(record.id), create=True)
        sync.request()
        return result

    @app.post("/attendance", include_in_schema=False)
    def legacy_add(record: NewAttendance):
        return [add(record)]

    @app.put("/api/attendance/{key}")
    def edit(key: UUID, record: Attendance, revision: int | None = None):
        result = db.save(record.model_dump(mode="json"), str(key), revision=revision)
        sync.request()
        return result

    @app.delete("/api/attendance/{key}")
    def delete(key: UUID, revision: int | None = None):
        result = db.save(None, str(key), revision=revision, delete=True)
        sync.request()
        return result

    @app.get("/app", include_in_schema=False)
    def index():
        return FileResponse(ROOT / "index.html", headers={"Cache-Control": "no-cache"})

    @app.get("/", include_in_schema=False)
    def home():
        return FileResponse(ROOT / "home.html", headers={"Cache-Control":"no-cache"})

    @app.get("/help", include_in_schema=False)
    def help_page():
        return FileResponse(ROOT / "help.html", headers={"Cache-Control":"no-cache"})

    app.mount("/vendor",StaticFiles(directory=ROOT / "vendor"),name="vendor")

    @app.get("/{asset}", include_in_schema=False)
    def static_file(asset: str):
        if asset not in {"home.html","help.html","website.css","website.js","demo.js","register.webmanifest","campus-scene.png","campus.js", "campus.css", "reports.js","index.html", "style.css", "app.js", "attendance-service.js", "sw.js", "campus.svg",
                          "hall.svg", "inter.woff2", "inter-license.txt"}:
            raise HTTPException(404)
        return FileResponse(ROOT / asset, headers={"Cache-Control": "no-cache"})

    return app


url, key = os.getenv("SUPABASE_URL"), os.getenv("SUPABASE_KEY")
app = create_app(os.getenv("CAMPUS_DB") or ROOT / "data" / "attendance.db",
                 Supabase(url, key) if url and key else None)
