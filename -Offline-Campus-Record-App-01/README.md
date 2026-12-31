# Campus Record

[Open attendance](http://127.0.0.1:8081/) · [Local API](http://127.0.0.1:8081/docs) · [Connection status](http://127.0.0.1:8081/api/status)

FastAPI serves the dashboard and the API from one origin. Attendance is committed to SQLite before any cloud request. A background worker syncs with Supabase when configured. The browser can also queue new entries during an outage of the local server.

## First launch and access

Open the local app and create the first **administrator**. Choose a username of 3–40 letters, digits, dots, dashes or underscores and a password of 10–128 characters. There are no default credentials. Keep the password safe. Select your initials to add another administrator or faculty account, disable accounts or sign out. Sessions last up to 12 hours.

Faculty can view the register, mark and edit attendance, run reports and request sync. Administrators also manage students and accounts, delete and restore records, review conflicts and manage backups. Accounts, student names and class lists stay in this local register. The cloud attendance table uses the ID in the student field for registered students.

## Dashboard

- **Attendance** lists the register. Click a total to filter by status, click a column heading to sort, or select a student to see their notes and storage details. The summary cards count the whole register. CSV export includes all matching rows across pages.
- **Add attendance** opens the entry form. If you filter by class or date first, the form uses those values. The pencil edits a record and the bin asks for confirmation before deletion.
- **Students** lets administrators register unique student IDs, edit names and classes, and archive or reactivate students. Use a registered ID when taking attendance. Existing free-text entries are preserved.
- **Mark class** loads the active class list. Choose the date and subject, mark everyone present and change individual statuses as needed. Already marked students are skipped. A connected batch of up to 500 students is saved in one SQLite transaction.
- **Reports** provides a monthly calendar, class filter, low-attendance list and PDF and Excel downloads. The rate is (Present + Late) divided by the number of recorded entries. Unmarked sessions are excluded. Rates strictly below 75% are flagged. Select a calendar date to view the matching entries. The summary cards and daily chart follow the month and class filters. Select a status to see matching records.
- **Storage** shows the SQLite count, browser queue, pending deletions and last successful sync. Select **Sync now** to retry cloud sync.
- **Recovery** is the administrator workspace for database checks, backup downloads, record retrieval and full restores. Follow the [disaster recovery guide](RECOVERY.md) if the server won't start. The app keeps the latest three automatic and 14 daily snapshots plus manual and safety copies in `data/backups`. Review recovered entries before choosing **Resume sync** in Storage. Existing cloud data can return during reconciliation.
- **Recycle bin** in Recovery lets administrators restore deleted records. If the cloud deletion already completed, the restored entry is uploaded again.
- Use the theme control in the sidebar or mobile header. The browser remembers this preference when storage is available.

The dashboard bundles Inter, Roboto, ExcelJS 4.4.0 and pdfmake 0.2.20 locally. See [Inter licensing](inter-license.txt) and the licenses in [vendor](vendor/).

## Windows app

Double-click `CampusRecord.exe` in this project to use the existing local configuration. If the Docker service is already running, the launcher opens it. For another PC, extract `CampusRecord-Windows.zip` to a writable folder and follow `START-HERE.txt`. The archive contains no credentials or records. The standalone app starts a local browser dashboard and can run without Python or Docker.

To recreate the executable from source on Windows, install `backend/requirements.txt` and `pyinstaller==6.22.3` in the same environment. Run `python build_windows.py`. The build runs an isolated SQLite and API check before creating the ZIP. Repeat it with `./CampusRecord.exe --self-test`.

## Run with Docker on Windows

From the folder containing `docker-compose.yml`, start Docker Desktop and run

```powershell
docker compose up -d --build --wait
```

Use **http://127.0.0.1:8081/** every time. A plain static server cannot serve the API and may expose private project files. Use `docker compose ps` to check the service and `docker compose down` to stop it. After the first build, `docker compose up -d --no-build` works without internet.

### Run without Docker

Use Python 3.12 or later. Stop the container first. Only run one server and one worker per register.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r backend/requirements.txt
.\.venv\Scripts\python.exe -m uvicorn backend.main:app --host 127.0.0.1 --port 8081
```

The last command starts the app offline after installation. Stop with Ctrl+C. Both startup methods use `data/attendance.db`. To back up the full register, including pending changes, stop the server and copy the entire `data` folder. CSV export includes only visible entries.

## Configure cloud sync

With no credentials the app runs in local-only mode. To enable sync, put the project's HTTPS URL and a server-side Supabase secret in `backend/.env` using the names in [the example](backend/.env.example). Keep that file private. Restart the Python process or run `docker compose up -d --force-recreate` after changing it.

- **Existing attendance table** — If the table accepts only Present and Absent, have the project's database owner run [the Late migration](supabase/migrations/202612290001_attendance_status.sql) in the Supabase SQL Editor. Click **Sync now** to retry the pending entries. No re-entry is needed.
- **Full SQL setup for new or existing projects** — Run [the entire setup](supabase/schema.sql) in the SQL Editor. This includes the Late rule, enables row level security and grants attendance access to the server role. It expects the app's existing column types when upgrading an existing register. Use a separate SQLite database for a different cloud project.
- **Single local register** — Use a trusted device. Sign-in protects the local API. Keep the loopback binding and protect the database, backup files, browser profile and device. Cached records remain readable to someone with access to those files. Do not expose it to a public network.

## Working online and offline

| Situation | Expected result |
| --- | --- |
| Server running, internet available | Save to SQLite. Pending becomes Synced after Supabase confirms the write. |
| Server running, no internet | View, create, edit, delete, filter and export normally. Pending changes survive restarts. |
| Local server stopped | After service worker installation, reload the same signed-in tab within its session. View the last snapshot, export reports and queue new single or class entries. New sign-ins, saved-row edits and management need the local API. |
| Local server restored | Keep the tab open or sign in to the same account at the same address. Queued records replay individually with stable IDs. Use **Retry connection** to check immediately. |
| Browser storage blocked | SQLite reads and writes still work while the server is available. If both storage and the server are unavailable, the form retains the unsaved input. |
| Cloud error | Check the banner and [status endpoint](http://127.0.0.1:8081/api/status). Correct the issue and retry sync. |

The worker checks at startup, after changes, on a manual sync and every minute. The dashboard checks the local service every ten seconds, more often during sync. The Pending total includes queued deletions. Cloud inserts are matched by creation timestamp and original payload after an uncertain response. Local edits made during a request remain pending until their own revision is confirmed.

The app imports new cloud records and refreshes cloud edits on synced records. It preserves local pending changes. Deletions should be made in the app. Removing a row directly in Supabase does not erase the SQLite copy. Storage shows the last 50 attempts. When remote and local edits disagree, the entry waits for administrator review. Choose the correct copy or give genuinely separate sessions distinct subjects. A safety backup is taken first.

Identical remote attendance fields are grouped for counting. The app keeps each cloud ID and timestamp, shows the extra count and leaves the cloud data intact during import. Subsequent edits or deletions apply to all identical copies in the group. Differing notes or marks require review. If the connected project rejects Late, the pending mark remains Late locally while other records continue to sync. Storage links to that exact project's SQL Editor and displays the migration.

**Keep browser data until all browser-only entries reach SQLite.** Clearing site data or switching browser profiles, hosts or ports can make the queue unavailable. The previous preview's sample data and test-only storage are excluded from cloud sync.

## HTTP API

The health endpoint `GET /api/health` is public. Use `GET /api/auth/state`, `POST /api/auth/setup` on first launch, or `POST /api/auth/login` with username and password. Retain the returned cookie for API calls. Use `POST /api/auth/logout` when done. See [the local API reference](http://127.0.0.1:8081/docs) for the full request models.

| Method | Route | Purpose |
| --- | --- | --- |
| GET, POST, PUT | `/api/students` | View and maintain the class list |
| POST | `/api/bulk` | Create attendance for registered students |
| GET | `/api/sync/history` | View the latest sync attempts |
| GET | `/api/admin/storage` | Review cloud conflicts, recovery details, backups and deleted entries |
| POST | `/api/admin/verify`, `/api/admin/backup`, `/api/admin/download` | Check the database, create a snapshot or download a fresh backup |
| GET | `/api/admin/preview?name=…` | Inspect a verified snapshot and identify missing records |
| POST | `/api/admin/retrieve/{id}?name=…`, `/api/admin/restore?name=…` | Retrieve one missing record or restore the register and pause sync |
| GET | `/api/attendance` | List active SQLite rows, latest dates first |
| POST | `/api/attendance` | Create a pending record with an optional UUID for safe retry |
| PUT | `/api/attendance/{id}?revision=1` | Replace entry fields and increment its revision |
| DELETE | `/api/attendance/{id}?revision=1` | Hide the row and queue cloud deletion |
| GET | `/api/status` | Check connection, pending counts, last successful sync and errors |
| POST | `/api/sync` | Request a background sync. Returns 202 when accepted or 503 when unconfigured |

Use `student`, `date` (YYYY-MM-DD) and `status` (Present, Absent or Late). Optional fields are `group_name`, `subject` and `notes`. Duplicate student, date, class and subject combinations and stale revisions return 409. Invalid fields return 422. The original `GET /attendance` and `POST /attendance` array responses remain available.

## Tests

Run these commands after installing the Python dependencies. The browser test also needs Node.js and Playwright. Both suites use disposable databases with cloud access disabled or simulated.

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
npm install --no-save playwright@1
npx playwright install chromium
$env:CAMPUS_PYTHON = (Resolve-Path .venv/Scripts/python.exe).Path
node tests/browser.cjs
```

To run the optional **live** round trip, stop other app instances first. With the configured project online, run `.\.venv\Scripts\python.exe -m tests.live_sync --live`. It creates a uniquely named synthetic student in a temporary SQLite register, checks automatic upload after an outage, creates a second identical test copy, checks grouped edits and removes both test rows.

[GitHub Actions](.github/workflows/campus.yml) runs the offline tests and Docker health check on pushes and pull requests. A manual workflow run also builds a downloadable image archive without the database or credentials.

## Website

The home page is at http://127.0.0.1:8081/. The attendance register is at /app and the help guide at /help. Legacy dashboard bookmarks redirect to /app with their section preserved.
