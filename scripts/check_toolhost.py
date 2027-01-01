#!/usr/bin/env python3
"""Smoke-test a CLI or zipapp ToolHost with a disposable toolHome."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import tempfile
import zipfile

from check_release_smoke import SMOKE_KEY, check_feature, feature_cases, isolated_user


def check_build(ready, version, reference_pyz=None):
    identity = (ready.get("version"), ready.get("buildId"))
    if (not re.fullmatch(r"\d+\.\d+\.\d+", identity[0] or "")
            or not re.fullmatch(r"sha256:[a-f0-9]{64}", identity[1] or "")
            or identity != (version.get("version"), version.get("buildId"))):
        raise RuntimeError("ToolHost handshake and version command must identify the same build")
    if reference_pyz:
        with zipfile.ZipFile(reference_pyz) as archive:
            expected = (archive.read("VERSION").decode("utf-8").strip(),
                        json.loads(archive.read("BUILD_INFO.json"))["buildId"])
        if identity != expected:
            raise RuntimeError(f"Native and Python builds differ: {identity} != {expected}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference-pyz", help="Require the same version and public build ID as this release's zipapp")
    parser.add_argument("command", nargs="+")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="guthon-toolhost-check-") as home:
        subprocess.run([*args.command, "setup", "--home", home, "--no-team-sync"],
                       check=True, capture_output=True, timeout=120)
        requests = [{"command": "workspaces", "requestKind": "read"} for _ in range(3)]
        requests.append({"command": "workspace-create", "requestKind": "write",
                         "input": {"id": SMOKE_KEY, "name": "Smoke"}})
        for name, options in feature_cases(home):
            kind = "write" if name == "workspace-dialect" and options[0] == "set" else "read"
            requests.append({"command": name, "workspaceKey": SMOKE_KEY, "requestKind": kind, "args": options})
        negative = {}
        for options, expected in [(["--list"], "CONNECTOR_UNAVAILABLE"),
                                  (["--save", "--environment", "test"], "INVALID_REQUEST")]:
            negative[len(requests)] = expected
            requests.append({"command": "database-dbx-readonly", "workspaceKey": SMOKE_KEY,
                             "requestKind": "read", "args": options})
        requests.append({"command": "version", "requestKind": "read"})
        frames = "".join(json.dumps({**item, "id": str(i)}) + "\n" for i, item in enumerate(requests))
        process = subprocess.run([*args.command, "serve", "--stdio", "--home", home],
                                 input=frames, env=isolated_user(home), capture_output=True, text=True, encoding="utf-8", timeout=120)
        if process.returncode:
            raise RuntimeError(f"ToolHost exited with {process.returncode}: {process.stderr}")
        ready, *replies = [json.loads(line) for line in process.stdout.splitlines()]
        required = {"lint-structured-v1", "api-source-review-v1"}
        if (ready.get("protocolVersion") != 1 or not required.issubset(ready.get("capabilities", []))
                or not ready.get("buildId") or len(replies) != len(requests)):
            raise RuntimeError(f"ToolHost handshake or reply count mismatch: {ready}, {replies}")
        for i, (request, response) in enumerate(zip(requests, replies)):
            if i in negative:
                if (response.get("id") != str(i) or response.get("ok") is not False
                        or response.get("error", {}).get("code") != negative[i]):
                    raise RuntimeError(f"Unexpected DBX error or request kind: {response}")
                continue
            if response.get("id") != str(i) or response.get("ok") is not True:
                raise RuntimeError(f"ToolHost request failed: {response}")
            data = response["result"]
            if i < 3:
                if data.get("workspaces") != []:
                    raise RuntimeError("Expected an empty initial registry")
            elif i == 3:
                if data["workspace"]["workspaceKey"] != SMOKE_KEY:
                    raise RuntimeError("Unexpected fixture identity")
            elif request["command"] == "version":
                check_build(ready, data, args.reference_pyz)
            else:
                check_feature(request["command"], request["args"], data)
    print("ToolHost identity:", ready["version"], ready["buildId"])
    print("ToolHost smoke: ok · workspace-dialect, governance-status, project-health, impact-assess, lint, database-target-list, DBX read/write boundary")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
