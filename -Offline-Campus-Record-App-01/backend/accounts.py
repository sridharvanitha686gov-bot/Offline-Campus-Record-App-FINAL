"""Local accounts, suitable for a single trusted, loopback-only workstation."""
import hashlib
import hmac
import secrets
import time
from collections import deque
from threading import Lock
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

COOKIE = "campus_session"
TTL = 12 * 3600


class Credentials(BaseModel):
    username: str = Field(pattern=r"^[a-zA-Z0-9_.-]{3,40}$")
    password: str = Field(min_length=10, max_length=128)


class Account(Credentials):
    role: Literal["admin", "faculty"] = "faculty"


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def derive(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=3, maxmem=64*1024*1024)


def install_accounts(app, register):
    api = APIRouter(prefix="/api/auth")
    failures = deque()
    auth_lock = Lock()

    def identify(request):
        digest = token_hash(request.cookies.get(COOKIE, ""))
        with register.connect() as db:
            row = db.execute("""
                SELECT a.username, a.role, s.expires, a.account_id
                FROM sessions s JOIN accounts a ON a.account_id=s.account_id
                WHERE s.digest=? AND s.expires>? AND a.active=1
            """, (digest, time.time())).fetchone()
            return dict(row) if row else None

    def admin(request):
        if request.state.user["role"] != "admin":
            raise HTTPException(403, "An administrator account is required.")

    @app.middleware("http")
    async def restrict(request: Request, call_next):
        path = request.url.path.rstrip("/")
        if request.method not in ("GET", "HEAD"):
            origin = request.headers.get("origin")
            if origin and (urlsplit(origin).netloc != request.headers.get("host") or
                           urlsplit(origin).scheme != request.url.scheme):
                return JSONResponse({"detail": "Use the local app to submit this request."}, 403)
        if path == "/attendance" or path.startswith("/api/"):
            if path not in ("/api/health", "/api/auth/setup", "/api/auth/login", "/api/auth/state"):
                request.state.user = identify(request)
                if not request.state.user:
                    return JSONResponse({"detail": "Sign in again to continue."}, 401)
                if request.state.user["role"] != "admin" and (
                    request.method == "DELETE" or path.startswith("/api/admin/") or
                    path.startswith("/api/auth/users") or
                    (path.startswith("/api/students") and request.method != "GET")
                ):
                    return JSONResponse({"detail": "An administrator account is required."}, 403)
        response = await call_next(request)
        if path.startswith("/api/") or path == "/attendance":
            response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        return response

    def create(data, role, first=False):
        if not data.password.strip():
            raise HTTPException(422, "Choose a non-blank password.")
        salt = secrets.token_bytes(16)
        digest = derive(data.password, salt)
        with register.connect(write=True, protect=True) as db:
            if first and db.execute("SELECT 1 FROM accounts").fetchone():
                raise HTTPException(409, "The administrator is already set up. Sign in instead.")
            account_id = secrets.token_hex(16)
            result = db.execute("""INSERT OR IGNORE INTO accounts(account_id, username, role, salt, digest)
                                   VALUES(?,?,?,?,?)""", (account_id, data.username, role, salt, digest))
            if not result.rowcount:
                raise HTTPException(409, "That username is already in use.")
            return {"account_id": account_id, "username": data.username, "role": role}

    def session(user, response):
        token = secrets.token_urlsafe(32)
        expires = int(time.time()) + TTL
        with register.connect(write=True) as db:
            db.execute("DELETE FROM sessions WHERE expires<=?", (time.time(),))
            db.execute("INSERT INTO sessions VALUES(?,?,?)",
                       (token_hash(token), user["account_id"], expires))
        response.set_cookie(COOKIE, token, max_age=TTL, httponly=True, samesite="strict", path="/")
        return {**user, "expires": expires}

    @api.get("/state")
    def state(request: Request):
        with register.connect() as db:
            setup = not db.execute("SELECT 1 FROM accounts").fetchone()
        return {"setup": setup, "user": identify(request)}

    @api.post("/setup", status_code=201)
    def setup(data: Credentials, response: Response):
        return session(create(data, "admin", first=True), response)

    @api.post("/login")
    def login(data: Credentials, response: Response):
        with auth_lock:
            while failures and failures[0] < time.monotonic() - 60:
                failures.popleft()
            if len(failures) >= 8:
                raise HTTPException(429, "Too many attempts. Try again in one minute.")
            with register.connect() as db:
                row = db.execute("SELECT * FROM accounts WHERE username=? AND active=1", (data.username,)).fetchone()
            digest = derive(data.password, row["salt"] if row else bytes(16))
            if not row or not hmac.compare_digest(row["digest"], digest):
                failures.append(time.monotonic())
                raise HTTPException(401, "Incorrect username or password.")
            failures.clear()
            return session({k:row[k] for k in ("account_id","username","role")}, response)

    @api.post("/logout")
    def logout(request: Request, response: Response):
        with register.connect(write=True) as db:
            db.execute("DELETE FROM sessions WHERE digest=?", (token_hash(request.cookies[COOKIE]),))
        response.delete_cookie(COOKIE, path="/")
        return {"signed_out": True}

    @api.get("/users")
    def users(request: Request):
        admin(request)
        with register.connect() as db:
            return [dict(r) for r in db.execute("SELECT account_id,username,role,active FROM accounts ORDER BY username")]

    @api.post("/users", status_code=201)
    def add_user(request: Request, data: Account):
        admin(request)
        return create(data, data.role)

    @api.put("/users/{account_id}")
    def toggle(request: Request, account_id: str, active: bool):
        admin(request)
        if account_id == request.state.user["account_id"]:
            raise HTTPException(409, "You cannot disable your own account.")
        with register.connect(write=True, protect=True) as db:
            if not db.execute("UPDATE accounts SET active=? WHERE account_id=?", (active, account_id)).rowcount:
                raise HTTPException(404, "Account not found.")
            db.execute("DELETE FROM sessions WHERE account_id=?", (account_id,))
        return {"active":active}

    app.include_router(api)
