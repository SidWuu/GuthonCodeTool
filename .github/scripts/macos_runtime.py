"""Build the release-only arm64 interpreter and verify the shipped single-file app."""

import hashlib
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tarfile
import tempfile
import zipfile


# Pin these together with their upstream checksums. Python.org supplies SHA-256,
# sqlite.org supplies SHA3-256 for its amalgamation.
PYTHON = "3.12.16"
SQLITE = "3550000"
MIN_MACOS = "11.0"


def download(url, digest):
    archive = Path(url.rsplit("/", 1)[-1])
    subprocess.run([
        "curl", "-q", "--fail", "--silent", "--show-error", "--location", "--retry", "2",
        "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15", "--max-time", "180",
        "--output", archive, url,
    ], check=True)
    algorithm, expected = digest.split(":")
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, algorithm).hexdigest() != expected:
            raise RuntimeError(f"Unexpected checksum for {archive}")
    return archive


def prepare():
    # Single-file apps extract every shared extension for each standalone Hook
    # request. Build standard extensions into libpython instead of relaxing Guard.
    root = Path(tempfile.mkdtemp(prefix="guthon-mac-", dir=os.environ["RUNNER_TEMP"])).resolve()
    os.chdir(root)
    python = download(f"https://www.python.org/ftp/python/{PYTHON}/Python-{PYTHON}.tar.xz",
                      "sha256:b5796915dc45ff745cfb4e990a7e7c93d6f546328a102ce31448d69ebc37575c")
    sqlite = download(f"https://www.sqlite.org/2026/sqlite-amalgamation-{SQLITE}.zip",
                      "sha3_256:d1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214")
    with tarfile.open(python) as source:
        source.extractall(filter="data")
    with zipfile.ZipFile(sqlite) as source:
        for name in ("sqlite3.c", "sqlite3.h", "sqlite3ext.h"):
            source.extract(f"{sqlite.stem}/{name}")

    # Use the SDK's liblzma and a pinned SQLite. A build-host Homebrew dylib
    # can require a newer macOS than the app itself.
    brew = Path(subprocess.check_output(["brew", "--prefix"], text=True).strip()) / "opt"
    prefix = root / "runtime"
    os.environ["MACOSX_DEPLOYMENT_TARGET"] = MIN_MACOS
    features = ["FTS3", "FTS3_PARENTHESIS", "FTS4", "FTS5", "MATH_FUNCTIONS", "RTREE"]
    subprocess.run(["clang", "-Os", "-g0", *(f"-DSQLITE_ENABLE_{f}" for f in features),
                    "-c", f"{sqlite.stem}/sqlite3.c", "-o", "sqlite3.o"], check=True)
    subprocess.run(["ar", "rcs", "libsqlite3.a", "sqlite3.o"], check=True)
    subprocess.run([
        root / f"Python-{PYTHON}/configure", f"--prefix={prefix}", "--enable-shared", "--without-static-libpython",
        "--disable-test-modules", "--with-ensurepip=no", "--with-pkg-config=no", "--with-lto=thin",
        f"--with-openssl={brew}/openssl@3",
    ], env={**os.environ, "CC": "clang", "CFLAGS": "-Os -g0", "MODULE_BUILDTYPE": "static",
            "LIBSQLITE3_CFLAGS": f"-I{root / sqlite.stem}", "LIBSQLITE3_LIBS": str(root / "libsqlite3.a"),
            "LIBLZMA_CFLAGS": f"-I{brew}/xz/include", "LIBLZMA_LIBS": "-llzma"}, check=True)
    # CPython's macOS shared-library target does not link MODLIBS by default.
    make = ["make", "-s", "-j2"]
    subprocess.run([*make, "Modules/expat/libexpat.a", "Modules/_decimal/libmpdec/libmpdec.a"], check=True)
    subprocess.run([*make, "SHLIBS=$(LIBS) $(MODLIBS)", "COMPILEALL_OPTS=-j2", "install"], check=True)
    executable = prefix / "bin/python3"
    subprocess.run([executable, "-I", "-c", (
        "import bz2, ctypes, hashlib, lzma, sqlite3, ssl, sys, zlib\n"
        "assert {'_sqlite3','_ssl','_lzma','_ctypes'} <= set(sys.builtin_module_names)\n"
        "db = sqlite3.connect('check.db')\n"
        "db.execute('CREATE VIRTUAL TABLE t USING fts5(body)')\n"
        "assert db.execute('PRAGMA auto_vacuum').fetchone() == (0,), 'baseline migration requires explicit compaction'\n"
        "db.close()"
    )], check=True)
    subprocess.run([executable, "-I", "-m", "ensurepip"], check=True)
    (prefix / "bin/python").symlink_to("python3")
    with open(os.environ["GITHUB_PATH"], "a", encoding="utf-8") as out:
        print(prefix / "bin", file=out)


def check_load_commands(name, commands):
    # LC_BUILD_VERSION also lists the linker version. Only the OS requirement counts.
    versions = re.findall(r"^\s*minos\s+([\d.]+)", commands, re.MULTILINE)
    versions.extend(re.findall(r"\bcmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version ([\d.]+)", commands))
    target = tuple(map(int, MIN_MACOS.split(".")))
    if not versions or any(tuple(map(int, v.split(".")[:2])) > target for v in versions):
        raise RuntimeError(f"{name} must support macOS {MIN_MACOS}: {versions}")
    for dependency in re.findall(r"^\s*(?:name|path)\s+(/.+?) \(offset ", commands, re.MULTILINE):
        if not dependency.startswith(("/usr/lib/", "/System/Library/")):
            raise RuntimeError(f"{name} references a non-system path: {dependency}")


def verify(app):
    from PyInstaller.archive.readers import CArchiveReader

    def check_file(name, path):
        commands = subprocess.check_output(["otool", "-arch", "arm64", "-l", path], text=True)
        check_load_commands(name, commands)
        subprocess.run(["codesign", "--verify", path], check=True)

    check_file(app.name, app)
    archive = CArchiveReader(str(app))
    with tempfile.TemporaryDirectory() as tmp:
        for name, row in archive.toc.items():
            if "lib-dynload/" in name:
                raise RuntimeError(f"Unexpected standalone standard library extension: {name}")
            if row[-1] == "b":
                library = Path(tmp) / "binary"
                library.write_bytes(archive.extract(name))
                check_file(name, library)


if __name__ == "__main__":
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise SystemExit("macOS arm64 required")
    if sys.argv[1:] == ["prepare"]:
        prepare()
    elif len(sys.argv) == 3 and sys.argv[1] == "verify":
        verify(Path(sys.argv[2]))
    else:
        raise SystemExit("Usage: macos_runtime.py prepare | verify <unpacked application>")
