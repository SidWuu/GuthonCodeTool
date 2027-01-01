#!/usr/bin/env python3
"""Smoke-check one installed tool entry without touching a real toolHome."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path


def run(command: list[str], *, input_text: str | None = None, timeout: int = 120) -> str:
    result = subprocess.run(
        command, input=input_text, capture_output=True, text=True, encoding="utf-8", timeout=timeout,
    )
    if result.returncode:
        raise RuntimeError(f"{' '.join(command[:2])} exited {result.returncode}: {result.stderr.strip()}")
    return result.stdout.strip()


def mcp_tools(command: list[str], home: str, *, read_only: bool, provider: str = "api",
              platform: bool = False) -> list[dict]:
    args = [*command, "mcp", "--home", home, "--", "--stdio", "--provider", provider]
    if read_only:
        args.append("--read-only")
    if platform:
        args.append("--enable-platform-tools")
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": "release-smoke", "version": "1"},
        }},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    ]
    output = run(args, input_text="\n".join(json.dumps(item) for item in messages) + "\n")
    responses = [json.loads(line) for line in output.splitlines() if line.strip()]
    by_id = {item.get("id"): item for item in responses if "id" in item}
    initialized = by_id.get(1, {}).get("result", {})
    if initialized.get("protocolVersion") != "2025-11-25":
        raise RuntimeError("MCP protocol negotiation did not return 2025-11-25")
    tools = by_id.get(2, {}).get("result", {}).get("tools")
    if provider == "auto":
        from providers.source_helper import SourceHelperMcpServer

        if initialized.get("serverInfo", {}).get("name") != "guthon-source-helper":
            raise RuntimeError("MCP auto provider did not identify as guthon-source-helper")
        server = SourceHelperMcpServer(
            home, "smoke", enable_writes=not read_only, enable_platform_tools=platform,
        )
        expected = {tool["name"] for tool in server.tools}
        if tools != server.tools:
            raise RuntimeError("MCP auto schemas, annotations or order differ from the source contract")
        if platform:
            routes = [(mode, native["name"]) for modes in server.routes.values()
                      for mode, choices in modes.items() for native in choices.values()]
            if len(routes) != 131 or len(set(routes)) != 131:
                raise RuntimeError("Expected 131 distinct provider routes")
    else:
        from providers.api.mcp_server import TOOLS, WRITE_TOOLS

        expected = {tool["name"] for tool in TOOLS + WRITE_TOOLS
                    if not read_only or tool["annotations"]["readOnlyHint"]}
    if not isinstance(tools, list) or {tool["name"] for tool in tools} != expected:
        raise RuntimeError(f"MCP {provider} tool inventory does not match the registered contract")
    if read_only and any(not item.get("annotations", {}).get("readOnlyHint") for item in tools):
        raise RuntimeError("Read-only MCP exposed a write tool")
    return tools


def resolve_entry(entry: Path) -> Path:
    """Accept either the launcher file or the macOS onedir folder that holds it."""

    if entry.is_dir():
        for name in ("GuthonCodeTool", "GuthonCodeTool.exe"):
            candidate = entry / name
            if candidate.is_file():
                return candidate
    return entry


def check_doctor(command: list[str], home: str) -> None:
    """Gate shipped resources, independently of the build host's optional services."""
    result = subprocess.run(
        [*command, "doctor", "--json", "--home", home],
        capture_output=True, text=True, encoding="utf-8", timeout=120,
    )
    if result.returncode not in (0, 1):
        raise RuntimeError(f"doctor exited {result.returncode}: {result.stderr.strip()}")
    payload = json.loads(result.stdout)
    checks = payload.get("data")
    if not isinstance(checks, list):
        raise RuntimeError(f"doctor returned no check results: {payload}")
    required = {"python", "config", "vscode-data"}
    passed = {item["name"] for item in checks if item["status"] == "PASS"}
    if required - passed:
        raise RuntimeError(f"doctor required checks failed or missing: {sorted(required - passed)}; {checks}")
    # Database drivers/credential stores and Bridge depend on the build host.
    # Keep their results visible without making them a resource-packaging gate.
    print("doctor: " + json.dumps(checks, ensure_ascii=False))


SMOKE_KEY = "smoke"


def check_guard_resolution(command: list[str], home: str, workspace: dict) -> None:
    """Exercise the standalone processes used by Guard, including their startup time."""
    expected = {"workspaceKey": SMOKE_KEY, "sourceMode": "api", "root": workspace["root"]}
    for selector in ({"workspace_key": SMOKE_KEY}, {"path": workspace["root"]}):
        try:
            output = run([*command, "workspace-resolve", "--home", home, "--stdin"],
                         input_text=json.dumps(selector), timeout=15)
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("workspace-resolve exceeded Guard's 15 second timeout") from error
        result = json.loads(output)
        if (not isinstance(result, dict) or result.get("ok") is not True or result.get("codeBuddyGuardInput") is not True
                or any(result.get(key) != value for key, value in expected.items())):
            raise RuntimeError(f"workspace-resolve returned an incorrect workspace for {selector}")


def isolated_user(home):
    # Never discover the developer's DBX binary, connections, or credential store.
    user = Path(home) / "isolated-user"
    user.mkdir(exist_ok=True)
    return {**os.environ, "HOME": str(user), "USERPROFILE": str(user), "DBX_DATA_DIR": str(user / "dbx"),
            "DBX_WEB_URL": "", "DBX_MCP_ALLOW_WRITES": "0"}


def feature_cases(home):
    """Use the public CI linter to exercise the packaged loader, including errors."""
    base = Path(home) / "var" / ".guthon"
    (base / "bin").mkdir(parents=True, exist_ok=True)
    fixture = Path(__file__).resolve().parents[1] / "tests/ci/fixtures/guard_lint.py"
    (base / "bin/guthon_lint.py").write_bytes(fixture.read_bytes())
    versions = {v: {"apis": ["$vs.util.equals"], "sources": []} for v in ("1.5", "2.0")}
    (base / "api-index.json").write_text(json.dumps({"schemaVersion": 2, "versions": versions}), encoding="utf-8")
    source = Path(home) / "var/example.gss"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_text("#set($ready = true);\n", encoding="utf-8")
    patch = Path(home) / "candidate.diff"
    patch.write_text("--- a/example.gss\n+++ b/example.gss\n@@ -0,0 +1 @@\n+#set($x = $map.keySet())\n", encoding="utf-8")
    return [
        ("workspace-dialect", ["set", "3.0.0"]),
        ("workspace-dialect", ["get"]),
        ("governance-status", []),
        ("database-target-list", []),
        ("project-health", []),
        ("impact-assess", ["--patch", str(patch)]),
        ("lint", ["--format", "json", "--target", str(source)]),
        ("lint", ["--mode", "incremental", "--patch", str(patch)]),
    ]


def check_feature(name, args, data):
    if data.get("workspaceKey") != SMOKE_KEY:
        raise RuntimeError(f"{name} returned a different workspace: {data}")
    if name == "workspace-dialect":
        valid = data["confirmed"] and data["platformVersion"] == "3.0.0" and data["dialect"] == "2.0"
    elif name == "governance-status":
        valid = "conflictCount" in data and "status" in data
    elif name == "database-target-list":
        valid = (data.get("ok") is True and data.get("configured") is False and data.get("targets") == []
                 and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", data.get("revision", "")))
    elif name == "project-health":
        valid = data["dialect"]["dialect"] == "2.0" and data["lint"]["executed"] and "index" in data
    elif name == "impact-assess":
        valid = data["executed"] and data["byRule"]["GUTHON001"]["count"] == 1 and bool(data["hotspots"])
    elif name == "lint" and "--patch" in args:
        valid = data["executed"] and data["status"] == "error" and data["findings"][0]["code"] == "GUTHON001"
    else:
        valid = data["executed"] and data["status"] == "clean" and data["checkedCount"] == 1
    if not valid:
        raise RuntimeError(f"{name} contract failure: {data}")


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="strict")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--entry", type=Path, required=True, help="Path to EXE, macOS app, pyz, or source CLI")
    parser.add_argument("--python", type=Path, help="Python path for a .py or .pyz entry; defaults to this interpreter")
    args = parser.parse_args()
    entry = resolve_entry(args.entry.expanduser().resolve())
    if not entry.is_file():
        parser.error("--entry must be an existing file or a folder containing GuthonCodeTool")
    if entry.suffix in {".py", ".pyz"}:
        python = (args.python or Path(sys.executable)).expanduser().absolute()
        if not python.is_file():
            parser.error("--python must be an existing file path")
        command = [str(python), str(entry)]
    else:
        if args.python:
            parser.error("--python is only valid with a .py or .pyz entry")
        command = [str(entry)]

    version = json.loads(run([*command, "version"]))
    if (not re.fullmatch(r"\d+\.\d+\.\d+", version.get("version") or "")
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", version.get("buildId") or "")):
        raise RuntimeError("Missing or invalid release version or backend build ID")
    api_help = run([*command, "help", "api"])
    if not all(argument in api_help for argument in ("upload-reviewed", "verify-upload", "--nexus-session")):
        raise RuntimeError("API CLI help does not expose the reviewed Nexus session upload and readback")
    with tempfile.TemporaryDirectory(prefix="guthon-release-smoke-") as home:
        run([*command, "self-test", "--home", home])
        run([*command, "setup", "--home", home, "--no-team-sync"])
        check_doctor(command, home)
        gov = json.loads(run([*command, "governance-status", "--home", home]))
        if gov.get("ok") is not True or "conflictCount" not in gov:
            raise RuntimeError(f"governance-status smoke returned unexpected payload: {gov}")
        lint_help = run([*command, "lint", "--help"])
        if "--mode" not in lint_help or "--guthon-version" not in lint_help:
            raise RuntimeError("lint --help does not expose 0.5.0 structured options")
        created = json.loads(run([*command, "workspace-create", "--home", home],
                                 input_text=json.dumps({"id": SMOKE_KEY, "name": "Smoke"})))
        check_guard_resolution(command, home, created["workspace"])
        for name, options in feature_cases(home):
            result = subprocess.run([*command, name, "--home", home, "--workspace", SMOKE_KEY, *options],
                                    capture_output=True, text=True, encoding="utf-8", timeout=120)
            expected_code = 1 if name == "lint" and "--patch" in options else 0
            if result.returncode != expected_code:
                raise RuntimeError(f"{name} exited {result.returncode}: {result.stderr} {result.stdout}")
            check_feature(name, options, json.loads(result.stdout))
        missing = subprocess.run([*command, "database-dbx-readonly", "--home", home, "--workspace", SMOKE_KEY,
                                  "--", "--list"], env=isolated_user(home), capture_output=True,
                                 text=True, encoding="utf-8", timeout=30)
        if missing.returncode != 1 or "CONNECTOR_UNAVAILABLE" not in missing.stderr or "dbx-mcp" not in missing.stderr:
            raise RuntimeError(f"Offline DBX fallback is missing: {missing.returncode} {missing.stderr}")
        all_tools = mcp_tools(command, home, read_only=False)
        readonly_tools = mcp_tools(command, home, read_only=True)
        routed_tools = mcp_tools(command, home, read_only=False, provider="auto")
        routed_readonly = mcp_tools(command, home, read_only=True, provider="auto")
        routed_platform = mcp_tools(command, home, read_only=False, provider="auto", platform=True)
        for inventory, budget in ((routed_readonly, 18), (routed_tools, 36), (routed_platform, 41)):
            names = {tool["name"] for tool in inventory}
            if len(names) != len(inventory) or len(names) != budget or not {
                "get_workspace_source_capabilities", "source_search", "source_read", "source_status",
            } <= names:
                raise RuntimeError(f"Unexpected source helper inventory ({len(inventory)}, budget {budget})")
        platform_only = {"api_upload_sources", "api_verify_source_upload",
                         "platform_query", "platform_prepare", "platform_apply"}
        apply_tool = next(t for t in routed_platform if t["name"] == "platform_apply")
        hints = apply_tool["annotations"]
        if (not {"platform_request", "sync_database_structure"} <= set(
                apply_tool["inputSchema"]["properties"]["action"]["enum"])
                or hints["readOnlyHint"] or not hints["openWorldHint"] or not hints["destructiveHint"]):
            raise RuntimeError("Platform operations are missing or incorrectly classified")
        local = {tool["name"] for tool in routed_tools}
        remote = {tool["name"] for tool in routed_platform}
        if remote - local != platform_only or not local <= remote or any(
            tool["name"] in platform_only for tool in routed_readonly
        ):
            raise RuntimeError("MCP platform tool boundary does not match --enable-platform-tools")
    print(f"PASS: {version['version']} · self-test · doctor resources · governance-status · "
          f"API MCP {len(all_tools)}/{len(readonly_tools)} tools · "
          f"guthon-source-helper {len(routed_tools)} local / {len(routed_readonly)} read-only / "
          f"{len(routed_platform)} platform-enabled tools / 131 routes · dialect, health, impact, lint, database targets, offline DBX · temporary toolHome")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
