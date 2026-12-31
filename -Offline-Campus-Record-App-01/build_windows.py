"""Create the standalone Windows executable and a portable, data-free archive."""
import subprocess
import sys
import time
from shutil import copyfile
from tempfile import mkdtemp
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parent
EXE = ROOT / "CampusRecord.exe"
ARCHIVE = ROOT / "CampusRecord-Windows.zip"
ASSETS = ("home.html","help.html","website.css","website.js","demo.js","register.webmanifest","campus-scene.png","index.html", "style.css", "attendance-service.js", "app.js", "campus.svg", "sw.js",
          "hall.svg", "inter.woff2", "inter-license.txt","campus.js","campus.css","reports.js")


def main():
    if sys.platform != "win32":
        raise SystemExit("Use Windows to build the Windows executable.")
    (ROOT / "build").mkdir(exist_ok=True)
    stage = Path(mkdtemp(prefix="release-", dir=ROOT / "build"))
    candidate = stage / EXE.name
    subprocess.run([
        sys.executable, "-m", "PyInstaller", "--noconfirm", "--onefile", "--noupx",
        "--name", "CampusRecord", "--specpath", "build", "--workpath", "build/work",
        "--distpath", str(stage), "--log-level", "WARN",
        *[f"--add-data={ROOT / asset}:." for asset in ASSETS], f"--add-data={ROOT / 'vendor'}:vendor", "desktop.py"
    ], cwd=ROOT, check=True)
    # Catch stale bundled scripts even if an incremental build or a concurrent edit
    # produced a binary that can start normally.
    from PyInstaller.archive.readers import CArchiveReader
    binary = CArchiveReader(str(candidate))
    for name in ASSETS:
        if binary.extract(name) != (ROOT / name).read_bytes():
            raise RuntimeError(f"Bundled asset out of date: {name}. Rebuild before distribution.")
    subprocess.run([str(candidate), "--self-test"], cwd=ROOT, check=True, timeout=90)
    package = stage / ARCHIVE.name
    with ZipFile(package, "w", ZIP_DEFLATED) as archive:
        archive.write(candidate, EXE.name)
        for name in ("START-HERE.txt", "RECOVERY.md", "inter-license.txt", "backend/.env.example", "supabase/schema.sql",
                     "supabase/migrations/202612290001_attendance_status.sql", "vendor/Roboto-LICENSE.txt",
                     "vendor/pdfmake-LICENSE.txt", "vendor/exceljs-LICENSE.txt"):
            archive.write(ROOT / name, name)
    publish(candidate, package)


def publish(candidate, package):
    # Publish the tested archive independently of any running copy of the launcher.
    with ZipFile(package) as archive:
        if archive.testzip() or archive.read(EXE.name) != candidate.read_bytes():
            raise RuntimeError("The portable archive failed verification.")
    package.replace(ARCHIVE)
    print(f"Created {ARCHIVE}")
    staged = candidate.parent / "CampusRecord.new"
    copyfile(candidate, staged)
    for attempt in range(15):
        try:
            staged.replace(EXE)
            print(f"Updated {EXE}")
            return
        except PermissionError:
            if attempt < 14:
                time.sleep(1)
    print(f"Windows has the previous launcher open. The latest build is available in {ARCHIVE}.")


if __name__ == "__main__":
    main()
