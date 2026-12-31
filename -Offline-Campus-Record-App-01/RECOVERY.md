# Campus Record disaster recovery

## Find the records

Open **Recovery** as an administrator at http://127.0.0.1:8081/#recovery. The screen shows the current database count, integrity check time, latest backup and browser queue.

| Location | Contents |
| --- | --- |
| `data/attendance.db` | The local register, directory, accounts and sync state |
| `data/attendance.db-wal` and `data/attendance.db-shm` | SQLite working files that may exist alongside the register. Keep them with the database. |
| `data/backups/` | Three recent automatic snapshots, up to 14 daily copies, manual downloads and safety copies |
| `data/recovery/<timestamp>/` | Original files preserved when the app replaces a damaged register |
| Browser profile | Pending browser-only records for the signed-in account on this exact site |
| Configured Supabase project | Attendance confirmed by sync. Local accounts, class lists and browser-only entries stay on the device. |

For Docker these paths are under the project folder on the host. For Windows they are beside CampusRecord.exe. If you use a custom CAMPUS_DB path, look beside that file.

## After a crash

1. Restart Campus Record using the original installation. Run only one server for that register. Use the same browser profile and address and sign in again if needed.
2. SQLite reopens committed changes and rolls back unfinished transactions. Browser-only entries retry when the same account reconnects. Keep site data until the browser queue is empty. Unsaved form input cannot be recovered this way.
3. If the main register is missing or damaged, startup checks local backups from newest to oldest. The first valid snapshot with an active administrator becomes the recovered register, including the accounts as of that backup. Old sessions are cleared. Sign in with an administrator account from the backup. Check **Recovery** for the source filename and any preserved originals.
4. Run **Check database**. Compare totals, dates and student lists with your latest records. After a restore, review pending edits and deletions before choosing **Storage & sync → Resume sync**. Review any conflicting cloud versions before making decisions.

## Retrieve a missing record

- In **Recovery → Recycle bin**, search for the student and choose **Restore** to undo an ordinary deletion.
- For an older copy, select **Recovery → Backups → Review**, search for the student, then choose **Retrieve** on the missing row. The app leaves active records alone, creates a safety copy and pauses sync. A retrieved row is pending until sync confirms it.
- Use **Restore full backup** only to replace the entire attendance list and the student directory available in the selected snapshot. An in-app restore preserves current accounts. The safety copy is listed with a `before-restore-` prefix.

## Prepare for disk failure

Use **Download backup** regularly and after important changes. Save the downloaded `manual-…db` file on a separate private drive. It includes student information, account names and password hashes, and excludes live sessions. Treat it as confidential. Keep the original filename. Local copies on the same disk can be lost together.

If the original device fails, extract a fresh Windows package on a trusted PC or prepare a fresh project folder. Before first launch, create `data/backups/` and copy the trusted download into that folder. Open the app and follow the checks above. Keep the same cloud project if you reconnect Supabase.

If no usable backup is found alongside a damaged database, the server stops with the original files preserved. Stop the server, copy the entire data folder to a safe location, put a verified download in `data/backups/`, and restart. A valid existing register takes priority over backups. Never erase a working register to force recovery.

Changes newer than the last surviving copy may be missing. Check pending browser entries in the original browser and confirmed attendance in the configured project. A disk failure can destroy browser-only entries. Cloud sync alone cannot recover every local field.
