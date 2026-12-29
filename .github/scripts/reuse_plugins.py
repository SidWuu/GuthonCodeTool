"""Reuse unchanged Chrome and database skill archives from a signed stable release."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile


PLUGINS = {
    "GuthonCodeTool-chrome.zip": Path("plugins/GuthonBridge/extension"),
    "guthon-database-query-verify.zip": Path("skills/guthon-database-query-verify"),
}


def check_archive(archive, source):
    expected = {p.relative_to(source.parent).as_posix(): p for p in source.rglob("*")
                if p.is_file() and not p.name.endswith(".DS_Store")
                and not (source.name == "extension" and p.name.endswith(".test.js"))}
    with ZipFile(archive) as zipped:
        names = [item.filename for item in zipped.infolist() if not item.is_dir()]
        if not expected or sorted(names) != sorted(expected):
            raise SystemExit(f"Cannot reuse {archive.name}: packaged file list changed")
        for name, path in expected.items():
            if path.is_symlink() or zipped.read(name) != path.read_bytes():
                raise SystemExit(f"Cannot reuse {archive.name}: {name} changed")


def reuse(tag):
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
        raise SystemExit("Expected a stable vX.Y.Z tag")
    previous = json.loads(subprocess.check_output(
        ["gh", "release", "view", tag, "--json", "isDraft,isPrerelease,tagName"]))
    if previous["isDraft"] or previous["isPrerelease"] or previous["tagName"] != tag:
        raise SystemExit("Only stable releases may be reused")
    with TemporaryDirectory() as folder:
        subprocess.run(["gh", "release", "download", tag, "--dir", folder], check=True)
        verification = subprocess.check_output([
            "node", "scripts/verify_release.mjs", "--release-dir", folder, "--version", tag[1:],
            "--trust-file", "plugins/GuthonNexus/gushen-vscode-completion/data/release-trust.json",
        ])
        verified = json.loads(verification)["verifiedFiles"]
        for name, source in PLUGINS.items():
            if name not in verified:
                raise SystemExit(f"Missing signed checksum for {name}")
            check_archive(Path(folder) / name, source)
        for name in PLUGINS:
            shutil.copyfile(Path(folder) / name, name)
            print(f"Reused {name} from {tag} after signature and source verification")


if __name__ == "__main__":
    reuse(sys.argv[1])
