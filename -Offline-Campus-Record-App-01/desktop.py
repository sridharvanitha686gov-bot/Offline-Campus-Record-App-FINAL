"""Windows launcher for the same local register as Docker and Uvicorn."""
import argparse
import secrets
import asyncio
import json
import os
import sys
import tempfile
import webbrowser
from pathlib import Path

import httpx
import uvicorn
from dotenv import load_dotenv

HOME = Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent


def existing_register(url):
    try:
        result = httpx.get(url + "api/health", timeout=2, trust_env=False)
    except httpx.ConnectError:
        return False
    if result.is_success and result.json().get("service") == "campus-record":
        return True
    raise RuntimeError("Another application is using this port.")


async def serve(port, self_test):
    from backend.main import app

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, access_log=False))
    task = asyncio.create_task(server.serve())
    while not server.started:
        if task.done():
            return await task
        await asyncio.sleep(0.05)
    actual_port = server.servers[0].sockets[0].getsockname()[1]
    url = f"http://127.0.0.1:{actual_port}/"
    if self_test:
        try:
            async with httpx.AsyncClient(base_url=url, trust_env=False) as client:
                for asset in ("", "app.js", "attendance-service.js", "style.css", "sw.js", "campus.svg",
                              "hall.svg", "inter.woff2", "inter-license.txt","campus.js","reports.js","campus.css","vendor/exceljs.min.js","vendor/pdfmake.min.js","vendor/vfs_fonts.js"):
                    (await client.get(asset)).raise_for_status()
                (await client.post("api/auth/setup", json={"username":"self-test","password":secrets.token_urlsafe()})).raise_for_status()
                status = (await client.get("api/status")).raise_for_status().json()
                if status["sync_configured"]:
                    raise RuntimeError("Self-test requires an isolated database.")
                entry = {"student": "Self-test", "date": "2026-01-01", "status": "Late"}
                saved = (await client.post("api/attendance", json=entry)).raise_for_status().json()
                rows = (await client.get("api/attendance")).raise_for_status().json()
                if len(rows) != 1 or rows[0]["id"] != saved["id"] or rows[0]["sync_status"] != "Pending":
                    raise RuntimeError("SQLite round trip failed.")
                verified = (await client.post("api/admin/verify")).raise_for_status().json()
                assert verified["count"] == 1
                backup = (await client.post("api/admin/backup")).raise_for_status().json()
                preview = (await client.get("api/admin/preview", params=backup)).raise_for_status().json()
                assert preview["records"][0]["id"] == saved["id"]
                print("PASS packaged dashboard, offline SQLite, backup and record retrieval preview")
        finally:
            server.should_exit = True
            await task
    else:
        print(f"Campus Record is running at {url}\nKeep this window open. Press Ctrl+C to stop.")
        webbrowser.open(url)
        await task


def main():
    parser = argparse.ArgumentParser(description="Campus Record")
    parser.add_argument("--self-test", action="store_true", help="Verify the app using temporary offline data")
    args = parser.parse_args()
    if args.self_test:
        with tempfile.TemporaryDirectory() as folder:
            os.environ.update(SUPABASE_URL="", SUPABASE_KEY="", CAMPUS_DB=str(Path(folder) / "test.db"))
            asyncio.run(serve(0, True))
        return
    url = "http://127.0.0.1:8081/"
    if existing_register(url):
        print("Opening the running Campus Record server.")
        webbrowser.open(url)
        return
    load_dotenv(HOME / "backend" / ".env")
    os.environ.setdefault("CAMPUS_DB", str(HOME / "data" / "attendance.db"))
    asyncio.run(serve(8081, False))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (OSError, RuntimeError, httpx.HTTPError, json.JSONDecodeError) as error:
        print(f"Could not start Campus Record. {error}", file=sys.stderr)
        if not sys.argv[1:] and sys.stdin.isatty():
            input("Press Enter to close.")
        sys.exit(1)
