"""M1 backend tests: C1 durable receipts, dialect resolver, lint runner, governance integrity, project health, and impact assessment."""

from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from common import config_store, doctor, gusen_hub, legacy_source, lint_runner, team_governance, workspace_config, workspace_dialect
from common.runtime_paths import runtime_home_context
from providers.api import index as api_index_mod
from providers.source_helper import SourceHelperMcpServer

_CI_DIR = str(Path(__file__).resolve().parent)
if _CI_DIR not in sys.path:
    sys.path.insert(0, _CI_DIR)
from test_provider_regressions import LegacyDatabaseWorkspaceCase


REPO_ROOT = Path(__file__).resolve().parents[2]
CLI = REPO_ROOT / "scripts" / "guthon_tool.py"
TEAM_CANDIDATES = (
    REPO_ROOT.parent.parent / "guthon-team",
    REPO_ROOT.parent / "guthon-team",
)
REAL_TEAM_ROOT = next(
    (p for p in TEAM_CANDIDATES if (p / "plugins/guthon-guard/scripts/guthon_workspace.py").is_file()),
    None,
)

# Minimal self-contained Guard 0.6.0-compatible linter fixture used only when guthon-team is absent (e.g. CI).
_SYNTHETIC_GUARD_LINT = '''#!/usr/bin/env python3
from __future__ import annotations
import argparse, json, re, sys
from dataclasses import asdict, dataclass
from pathlib import Path

SUPPORTED_SUFFIXES = {".gss", ".java", ".js", ".sql", ".vm"}
GUTHON_DIALECT_BY_VERSION = {"1.5": "1.5", "2.0": "2.0", "3.0.0": "2.0"}
API_CALL_RE = re.compile(r"(?:\\$vs\\.[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)+|SQLTools\\.[A-Za-z_][A-Za-z0-9_]*)\\s*(?=\\()")

@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    column: int
    code: str
    severity: str
    message: str

@dataclass(frozen=True)
class ApiCatalog:
    versions: dict
    explicit_version: str | None = None
    def select(self, _source):
        if self.explicit_version:
            return self.versions[self.explicit_version], self.explicit_version
        return set.intersection(*self.versions.values()), None

def load_api_catalog(path, *, guthon_version=None, workspace_key=None):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    versions = {k: set(v["apis"]) for k, v in data["versions"].items()}
    mapped = GUTHON_DIALECT_BY_VERSION.get(guthon_version) if guthon_version else None
    return ApiCatalog(versions, mapped)

def lint_text(text, path="<memory>", api_index=None, structural=True, incremental=False, *, source_path=None):
    lines = text.replace("\\r\\n", "\\n").split("\\n")
    apis, _dialect = api_index.select(source_path or path) if isinstance(api_index, ApiCatalog) else (set(api_index or ()), None)
    findings = []
    depth = max_depth = 0
    max_depth_line = 1
    func_start = None
    is_proc = any(re.match(r"^\\s*@DECLARE_PROCEDURE\\b", l) for l in lines)
    if structural and is_proc and len(lines) > 1500:
        findings.append(Finding(str(path), 1, 1, "GUTHON016", "warning", f"过程包共 {len(lines)} 行"))
    for idx, line in enumerate(lines, 1):
        if ".keySet(" in line:
            findings.append(Finding(str(path), idx, 1, "GUTHON001", "error", "禁止调用 keySet()"))
        for m in API_CALL_RE.finditer(line):
            api = m.group(0).strip()
            if apis and api not in apis:
                sev = "error" if incremental else "warning"
                findings.append(Finding(str(path), idx, m.start() + 1, "GUTHON006", sev, f"权威 API 索引中不存在 {api}"))
        if len(line) > 400:
            findings.append(Finding(str(path), idx, 401, "GUTHON018", "warning", f"单行 {len(line)} 字符"))
        if structural:
            stripped = line.lstrip()
            if stripped.startswith("#function"):
                func_start = idx
            elif stripped.startswith("#if") or stripped.startswith("#foreach"):
                depth += 1
                if depth > max_depth:
                    max_depth, max_depth_line = depth, idx
            elif stripped.startswith("#end"):
                if depth > 0:
                    depth -= 1
                elif func_start is not None:
                    if idx - func_start + 1 > 300:
                        findings.append(Finding(str(path), func_start, 1, "GUTHON017", "warning", "方法过长"))
                    func_start = None
    if structural and max_depth > 6:
        findings.append(Finding(str(path), max_depth_line, 1, "GUTHON015", "warning", f"嵌套 {max_depth} 层"))
    return findings

def lint_patch_additions(additions, api_index=None, *, cwd=None, originals=None):
    out = []
    for rel, lines in additions.items():
        if Path(rel).suffix.lower() not in SUPPORTED_SUFFIXES:
            continue
        out.extend(lint_text("\\n".join(lines), rel, api_index=api_index, structural=False, incremental=True))
    return out

def lint_sql_indentation(before, candidate, path):
    if Path(path).suffix.lower() not in {".gss", ".java", ".vm"}:
        return []
    out = []
    in_sql = False
    for idx, line in enumerate(candidate.splitlines(), 1):
        if "`" in line:
            in_sql = not in_sql
            continue
        if in_sql and line.strip() and (len(line) - len(line.lstrip(" "))) % 4 != 0:
            out.append(Finding(str(path), idx, 1, "GUTHON014", "error", "SQL 缩进需为 4 的倍数"))
    return out

def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("paths", nargs="*")
    p.add_argument("--changed", action="store_true")
    p.add_argument("--staged", action="store_true")
    p.add_argument("--repo", type=Path, default=Path.cwd())
    p.add_argument("--scope-from", type=Path, default=Path.cwd())
    p.add_argument("--api-index", type=Path)
    p.add_argument("--guthon-version")
    p.add_argument("--format", choices=("text", "json"), default="text")
    p.add_argument("--quiet", action="store_true")
    args = p.parse_args(argv)
    index_path = args.api_index or (args.repo / ".guthon/api-index.json")
    if not index_path.is_file():
        print(f"guthon-lint: GUTHON901 API 索引不存在：{index_path}", file=sys.stderr)
        return 2
    cat = load_api_catalog(index_path, guthon_version=args.guthon_version)
    files = []
    for item in args.paths:
        target = Path(item)
        if target.is_dir():
            files.extend(f for f in target.rglob("*") if f.is_file() and f.suffix.lower() in SUPPORTED_SUFFIXES)
        elif target.is_file():
            files.append(target)
    findings = []
    for f in files:
        findings.extend(lint_text(f.read_text(encoding="utf-8"), f, api_index=cat, structural=True))
    if findings:
        if args.format == "json":
            print(json.dumps([asdict(x) for x in findings], ensure_ascii=False))
        else:
            for x in findings:
                print(f"{x.path}:{x.line}:{x.column}: {x.code} {x.severity} {x.message}")
        return 1 if any(x.severity == "error" for x in findings) else 0
    if not args.quiet:
        print(f"guthon-lint: PASS checked={len(files)} mode=worktree api={args.guthon_version or \'per-source/common\'}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
'''


def _install_governance_bundle(space_root: Path, *, configure_git: bool = True) -> dict:
    """Install real Guard 0.6.0 bundle when guthon-team exists, else deterministic CI fixture."""
    if REAL_TEAM_ROOT is not None:
        installer = REAL_TEAM_ROOT / "plugins/guthon-guard/scripts/guthon_workspace.py"
        cmd = [sys.executable, "-X", "utf8", "-B", str(installer), "init", "--workspace", str(space_root)]
        if not configure_git:
            cmd.append("--no-git-hook")
        completed = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", timeout=60)
        if completed.returncode != 0:
            raise AssertionError(f"Real Guard install failed: {completed.stdout}\n{completed.stderr}")
        return {"realGuard": True, "teamRoot": REAL_TEAM_ROOT}

    # Self-contained CI fixture matching Guard 0.6.0 schema v2
    guthon_dir = space_root / ".guthon"
    (guthon_dir / "bin").mkdir(parents=True, exist_ok=True)
    (space_root / "tools").mkdir(parents=True, exist_ok=True)
    (space_root / "docs").mkdir(parents=True, exist_ok=True)

    agents_body = "# Guthon Team Rules\n"
    agents_block = (
        "<!-- BEGIN GUTHON TEAM RULES -->\n"
        + agents_body.rstrip("\n")
        + "\n<!-- END GUTHON TEAM RULES -->"
    )
    agents_full = "Local note\n\n" + agents_block + "\n"
    (space_root / "AGENTS.md").write_text(agents_full, encoding="utf-8")
    doc_text = "# Baseline\n"
    (space_root / "docs/GUSHEN_DEVELOPMENT_BASELINE.md").write_text(doc_text, encoding="utf-8")

    api_index_payload = {
        "schemaVersion": 2,
        "versions": {
            "1.5": {
                "sources": [],
                "apis": [
                    "$vs.util.getMapKeys",
                    "$vs.util.equals",
                    "$vs.util.setToList",
                    "$vs.dbTools.callProc",
                    "$vs.dbTools.select",
                    "SQLTools.nvl",
                ],
            },
            "2.0": {
                "sources": [],
                "apis": [
                    "$vs.util.getMapKeys",
                    "$vs.util.equals",
                    "$vs.util.setToList",
                    "$vs.dbTools.globalTransContinue",
                    "$vs.dbTools.select",
                    "SQLTools.nvl",
                ],
            },
        },
    }
    api_index_bytes = (json.dumps(api_index_payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    config_bytes = b'{\n  "schemaVersion": 1,\n  "enabled": true,\n  "apiIndex": "api-index.json"\n}\n'
    linter_bytes = _SYNTHETIC_GUARD_LINT.encode("utf-8")
    wrapper_bytes = b"#!/bin/sh\nexit 0\n"

    (guthon_dir / "config.json").write_bytes(config_bytes)
    (guthon_dir / "api-index.json").write_bytes(api_index_bytes)
    linter_path = guthon_dir / "bin/guthon_lint.py"
    linter_path.write_bytes(linter_bytes)
    linter_path.chmod(0o755)
    for rel in ("tools/guthon-lint", "tools/guthon-python"):
        p = space_root / rel
        p.write_bytes(wrapper_bytes)
        p.chmod(0o755)

    bootstrap_files = {
        ".guthon/config.json": hashlib.sha256(config_bytes).hexdigest(),
        ".guthon/api-index.json": hashlib.sha256(api_index_bytes).hexdigest(),
        ".guthon/bin/guthon_lint.py": hashlib.sha256(linter_bytes).hexdigest(),
        "tools/guthon-lint": hashlib.sha256(wrapper_bytes).hexdigest(),
        "tools/guthon-python": hashlib.sha256(wrapper_bytes).hexdigest(),
    }
    if configure_git:
        pre_commit = space_root / ".githooks/pre-commit"
        pre_commit.parent.mkdir(parents=True, exist_ok=True)
        pre_bytes = b"#!/bin/sh\nexit 0\n"
        pre_commit.write_bytes(pre_bytes)
        pre_commit.chmod(0o755)
        bootstrap_files[".githooks/pre-commit"] = hashlib.sha256(pre_bytes).hexdigest()
        subprocess.run(["git", "-C", str(space_root), "config", "core.hooksPath", ".githooks"], check=True)

    (guthon_dir / "standards-lock.json").write_text(
        json.dumps(
            {
                "schemaVersion": 2,
                "standardsVersion": "2026.12.12.2",
                "syncedAt": "2026-12-12T00:00:00+00:00",
                "source": "fixture",
                "rulesDirectory": "docs",
                "agentBlockHash": hashlib.sha256(agents_block.encode("utf-8")).hexdigest(),
                "files": {
                    "AGENTS.md": hashlib.sha256(agents_full.encode("utf-8")).hexdigest(),
                    "docs/GUSHEN_DEVELOPMENT_BASELINE.md": hashlib.sha256(doc_text.encode("utf-8")).hexdigest(),
                },
            },
            ensure_ascii=False,
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )
    (guthon_dir / "bootstrap-lock.json").write_text(
        json.dumps(
            {
                "schemaVersion": 2,
                "standardsVersion": "2026.12.12.2",
                "pluginVersion": "0.6.0",
                "installedAt": "2026-12-12T00:00:00+00:00",
                "files": bootstrap_files,
            },
            ensure_ascii=False,
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )
    return {"realGuard": False, "teamRoot": None}


def _toolhost_call(home: Path, request: dict) -> dict:
    proc = subprocess.run(
        [sys.executable, str(CLI), "serve", "--stdio", "--home", str(home)],
        input=json.dumps(request, ensure_ascii=False) + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=True,
    )
    frames = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    results = [f for f in frames if f.get("type") == "result"]
    assert len(results) == 1, f"Expected 1 result frame, got {frames}"
    return results[0]


class M1DialectAndLintTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve() / "tool-home"
        self.home.mkdir()
        config_store.initialize(self.home)
        self.space = self.home / "var"
        with runtime_home_context(self.home):
            self.ws_a = workspace_config.create_workspace(
                self.home, {"id": "alpha", "name": "Alpha"}, gusen_hub
            )["workspace"]
            self.ws_b = workspace_config.create_workspace(
                self.home, {"id": "beta", "name": "Beta"}, gusen_hub
            )["workspace"]
        self.bundle = _install_governance_bundle(self.space, configure_git=True)

    def test_dialect_priority_mapping_and_multi_workspace_isolation(self):
        # 1. Default unspecified -> common-set, confirmed=False
        d_unspec = workspace_dialect.resolve_workspace_dialect(self.home, "alpha")
        self.assertEqual(d_unspec["workspaceKey"], "alpha")
        self.assertIsNone(d_unspec["dialect"])
        self.assertIsNone(d_unspec["platformVersion"])
        self.assertFalse(d_unspec["confirmed"])
        self.assertEqual(d_unspec["source"], "unspecified")
        self.assertEqual(d_unspec["fallbackMode"], "common-set")
        self.assertTrue(d_unspec["apiIndexAvailable"])
        self.assertEqual(d_unspec["availableDialects"], ["1.5", "2.0"])

        # 2. API last-login.json -> unconfirmed, 3.0.0 -> 2.0; mismatched key ignored
        login_dir_a = Path(self.ws_a["contextDir"]) / "api"
        login_dir_a.mkdir(parents=True, exist_ok=True)
        (login_dir_a / "last-login.json").write_text(
            json.dumps({"workspaceKey": "alpha", "mainVersion": "3.0.0", "dateVersion": "20260101"}),
            encoding="utf-8",
        )
        login_dir_b = Path(self.ws_b["contextDir"]) / "api"
        login_dir_b.mkdir(parents=True, exist_ok=True)
        # Wrong workspaceKey inside beta's last-login must NOT leak
        (login_dir_b / "last-login.json").write_text(
            json.dumps({"workspaceKey": "alpha", "mainVersion": "1.5", "dateVersion": ""}),
            encoding="utf-8",
        )
        d_login_a = workspace_dialect.resolve_workspace_dialect(self.home, "alpha")
        self.assertEqual(d_login_a["platformVersion"], "3.0.0")
        self.assertEqual(d_login_a["dialect"], "2.0")
        self.assertFalse(d_login_a["confirmed"])
        self.assertEqual(d_login_a["source"], "api-last-login")
        self.assertEqual(d_login_a["fallbackMode"], "exact")
        # beta stays unspecified (no cross-contamination!)
        self.assertEqual(workspace_dialect.resolve_workspace_dialect(self.home, "beta")["source"], "unspecified")

        # 3. Workspace config guthonVersion overrides api-last-login and is confirmed
        config_store.mutate(self.home, lambda doc: doc["workspaces"]["alpha"].update({"guthonVersion": "1.5"}))
        d_cfg = workspace_dialect.resolve_workspace_dialect(self.home, "alpha")
        self.assertEqual(d_cfg["dialect"], "1.5")
        self.assertEqual(d_cfg["source"], "workspace-config")
        self.assertTrue(d_cfg["confirmed"])

        # 4. api-versions.json overrides workspace-config; isolated per workspaceKey
        updated_a = workspace_dialect.set_workspace_dialect(self.home, "alpha", "3.0.0")
        self.assertEqual(updated_a["platformVersion"], "3.0.0")
        self.assertEqual(updated_a["dialect"], "2.0")
        self.assertEqual(updated_a["source"], "api-versions.json")
        self.assertTrue(updated_a["confirmed"])
        # beta still unspecified
        self.assertIsNone(workspace_dialect.resolve_workspace_dialect(self.home, "beta")["dialect"])
        # set beta to 1.5 without touching alpha
        updated_b = workspace_dialect.set_workspace_dialect(self.home, "beta", "1.5")
        self.assertEqual(updated_b["dialect"], "1.5")
        self.assertEqual(workspace_dialect.resolve_workspace_dialect(self.home, "alpha")["dialect"], "2.0")

        # 5. Explicit arg overrides everything (including 3.* -> 2.0)
        d_explicit = workspace_dialect.resolve_workspace_dialect(self.home, "beta", guthon_version="3.2.1")
        self.assertEqual(d_explicit["dialect"], "2.0")
        self.assertEqual(d_explicit["platformVersion"], "3.2.1")
        self.assertEqual(d_explicit["source"], "explicit")
        self.assertTrue(d_explicit["confirmed"])

        # 6. load_api_index_symbols verifies 1.5, 2.0, and common intersection
        syms_15 = workspace_dialect.load_api_index_symbols(self.home, "1.5")
        syms_20 = workspace_dialect.load_api_index_symbols(self.home, "2.0")
        syms_common = workspace_dialect.load_api_index_symbols(self.home, None)
        self.assertIn("$vs.dbTools.callProc", syms_15)
        self.assertNotIn("$vs.dbTools.globalTransContinue", syms_15)
        self.assertIn("$vs.dbTools.globalTransContinue", syms_20)
        self.assertNotIn("$vs.dbTools.callProc", syms_20)
        self.assertNotIn("$vs.dbTools.callProc", syms_common)
        self.assertNotIn("$vs.dbTools.globalTransContinue", syms_common)
        self.assertIn("$vs.util.getMapKeys", syms_common)

        # 7. workspace_summary, workspace_agent_context, and MCP capabilities expose dialect
        with runtime_home_context(self.home):
            cfg = gusen_hub.load_config()
            ws = gusen_hub.resolve_workspace(cfg, "alpha")
            self.assertEqual(gusen_hub.workspace_summary(cfg, ws)["dialect"]["dialect"], "2.0")
            self.assertEqual(gusen_hub.workspace_agent_context(cfg, ws)["dialect"]["dialect"], "2.0")
        server = SourceHelperMcpServer(self.home, "fixture", enable_writes=False)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})
        caps = server.handle({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": "get_workspace_source_capabilities", "arguments": {"workspaceKey": "alpha"}},
        })["result"]["structuredContent"]["data"]
        self.assertEqual(caps["dialect"]["dialect"], "2.0")
        self.assertEqual(caps["dialect"]["source"], "api-versions.json")

    def test_dialect_api_matrix_and_full_vs_incremental_rules(self):
        checkout = Path(self.ws_a["checkoutPath"])
        checkout.mkdir(parents=True, exist_ok=True)
        call_proc_file = checkout / "proc_15.vm"
        global_trans_file = checkout / "proc_20.vm"
        call_proc_file.write_text("#set($r = $vs.dbTools.callProc('p_test', $args))\n#return($r)\n", encoding="utf-8")
        global_trans_file.write_text("$vs.dbTools.globalTransContinue()\n", encoding="utf-8")

        # 1.5: callProc clean, globalTransContinue warns in full mode and errors in incremental mode
        r15_ok = lint_runner.run_workspace_lint(self.home, workspace_key="alpha", targets=[call_proc_file], mode="full", guthon_version="1.5")
        self.assertEqual(r15_ok["status"], "clean")
        self.assertTrue(r15_ok["ok"])
        self.assertTrue(r15_ok["executed"])

        r15_warn = lint_runner.run_workspace_lint(self.home, workspace_key="alpha", targets=[global_trans_file], mode="full", guthon_version="1.5")
        self.assertEqual(r15_warn["status"], "warning")
        self.assertTrue(r15_warn["ok"])
        self.assertEqual(r15_warn["warningCount"], 1)
        self.assertEqual(r15_warn["findings"][0]["code"], "GUTHON006")

        # 2.0 and 3.0.0 -> 2.0: globalTransContinue clean, callProc warns
        for ver in ("2.0", "3.0.0"):
            r20_ok = lint_runner.run_workspace_lint(self.home, workspace_key="alpha", targets=[global_trans_file], mode="full", guthon_version=ver)
            self.assertEqual(r20_ok["status"], "clean", ver)
            r20_warn = lint_runner.run_workspace_lint(self.home, workspace_key="alpha", targets=[call_proc_file], mode="full", guthon_version=ver)
            self.assertEqual(r20_warn["status"], "warning", ver)
            self.assertEqual(r20_warn["findings"][0]["code"], "GUTHON006")

        # Unspecified (common set): BOTH warn in full mode
        r_common = lint_runner.run_workspace_lint(self.home, workspace_key="alpha", targets=[call_proc_file, global_trans_file], mode="full")
        self.assertEqual(r_common["dialect"]["fallbackMode"], "common-set")
        self.assertEqual(r_common["status"], "warning")
        self.assertEqual(r_common["warningCount"], 2)

        # Incremental mode upgrades unknown platform API to error AND checks SQL indentation (GUTHON014)
        patch_unknown_api = (
            "--- a/proc_20.vm\n"
            "+++ b/proc_20.vm\n"
            "@@ -1,1 +1,2 @@\n"
            " #set($x = 1)\n"
            "+$vs.dbTools.globalTransContinue()\n"
        )
        inc_err = lint_runner.run_workspace_lint(
            self.home, workspace_key="alpha", mode="incremental", guthon_version="1.5", patch_text=patch_unknown_api
        )
        self.assertEqual(inc_err["status"], "error")
        self.assertFalse(inc_err["ok"])
        self.assertEqual(inc_err["exitCode"], 1)
        self.assertTrue(any(f["code"] == "GUTHON006" and f["severity"] == "error" for f in inc_err["findings"]))

        patch_sql_indent = (
            "--- a/sql_indent.vm\n"
            "+++ b/sql_indent.vm\n"
            "@@ -1,3 +1,4 @@\n"
            " #set($sql = `\n"
            "     SELECT 1\n"
            "+  FROM dual\n"
            " `)\n"
        )
        inc_sql = lint_runner.run_workspace_lint(
            self.home, workspace_key="alpha", mode="incremental", guthon_version="2.0", patch_text=patch_sql_indent
        )
        self.assertEqual(inc_sql["status"], "error")
        self.assertTrue(any(f["code"] == "GUTHON014" for f in inc_sql["findings"]))

    def test_parser_handles_both_guard_060_pass_text_and_target_json_and_all_five_states(self):
        # 1. Legacy Guard 0.6.0 PASS text on --format json
        legacy = lint_runner.parse_guard_lint_output(
            "guthon-lint: PASS checked=7 mode=worktree api=2.0\n", "", 0
        )
        self.assertEqual(legacy["status"], "clean")
        self.assertTrue(legacy["ok"])
        self.assertEqual(legacy["checkedCount"], 7)
        self.assertEqual(legacy["guardOutputFormat"], "legacy-pass-text")

        # 2. Target Guard contract: empty JSON array []
        modern = lint_runner.parse_guard_lint_output("[]\n", "", 0)
        self.assertEqual(modern["status"], "clean")
        self.assertTrue(modern["ok"])
        self.assertEqual(modern["guardOutputFormat"], "json")

        # 3. Warning JSON array (exit 0)
        warn = lint_runner.parse_guard_lint_output(
            json.dumps([{"path": "a.vm", "line": 2, "column": 1, "code": "GUTHON006", "severity": "warning", "message": "warn"}]),
            "",
            0,
        )
        self.assertEqual(warn["status"], "warning")
        self.assertTrue(warn["ok"])
        self.assertEqual(warn["warningCount"], 1)
        self.assertEqual(warn["errorCount"], 0)

        # 4. Error JSON array (exit 1)
        err = lint_runner.parse_guard_lint_output(
            json.dumps([{"path": "a.vm", "line": 1, "column": 1, "code": "GUTHON001", "severity": "error", "message": "bad"}]),
            "",
            1,
        )
        self.assertEqual(err["status"], "error")
        self.assertFalse(err["ok"])
        self.assertEqual(err["errorCount"], 1)

        # 5. Env error (exit 2 / GUTHON901)
        env_err = lint_runner.parse_guard_lint_output("", "guthon-lint: GUTHON901 API 索引损坏\n", 2)
        self.assertEqual(env_err["status"], "env-error")
        self.assertFalse(env_err["ok"])

        # 6. not-executed (missing workspace / missing linter): NEVER ok or clean!
        bad_ws = lint_runner.run_workspace_lint(self.home, workspace_key="nonexistent", mode="full")
        self.assertEqual(bad_ws["status"], "not-executed")
        self.assertFalse(bad_ws["executed"])
        self.assertFalse(bad_ws["ok"])

        with tempfile.TemporaryDirectory() as raw_tmp:
            empty_home = Path(raw_tmp).resolve()
            config_store.initialize(empty_home)
            uninstalled = lint_runner.run_workspace_lint(empty_home, mode="full")
            self.assertEqual(uninstalled["status"], "not-executed")
            self.assertFalse(uninstalled["executed"])
            self.assertFalse(uninstalled["ok"])

    def test_full_lint_rejects_missing_target_before_checking_other_files(self):
        checkout = Path(self.ws_a["checkoutPath"])
        checkout.mkdir(parents=True, exist_ok=True)
        valid = checkout / "valid.vm"
        valid.write_text("#set($value = 1)\n", encoding="utf-8")
        (self.space / "missing.vm").write_text("#set($other = 2)\n", encoding="utf-8")
        result = lint_runner.run_workspace_lint(
            self.home, workspace_key="alpha", mode="full", targets=[valid, "missing.vm"],
        )
        self.assertFalse(result["ok"])
        self.assertFalse(result["executed"])
        self.assertEqual(result["status"], "env-error")
        self.assertEqual(result["exitCode"], 2)
        self.assertEqual(result["checkedCount"], 0)
        self.assertIn("missing.vm", result["reason"])

    def test_toolhost_lint_returns_structured_json_on_exit_code_1_and_2(self):
        checkout = Path(self.ws_a["checkoutPath"])
        checkout.mkdir(parents=True, exist_ok=True)
        bad_file = checkout / "bad.vm"
        bad_file.write_text("#set($keys = $map.keySet())\n", encoding="utf-8")

        # Exit code 1 (error finding): ToolHost must return ok=True with structured lint result, NOT RuntimeError!
        resp_err = _toolhost_call(
            self.home,
            {
                "id": "lint-err",
                "command": "lint",
                "requestKind": "read",
                "workspaceKey": "alpha",
                "args": ["--mode", "full", "--format", "json", "--target", str(bad_file)],
            },
        )
        self.assertTrue(resp_err["ok"], resp_err)
        self.assertEqual(resp_err["result"]["status"], "error")
        self.assertEqual(resp_err["result"]["exitCode"], 1)
        self.assertFalse(resp_err["result"]["ok"])
        self.assertTrue(any(f["code"] == "GUTHON001" for f in resp_err["result"]["findings"]))

        # Exit code 2 (env-error / not-executed): ToolHost also returns structured JSON dict
        resp_missing = _toolhost_call(
            self.home,
            {
                "id": "lint-missing",
                "command": "lint",
                "requestKind": "read",
                "workspaceKey": "alpha",
                "args": ["--mode", "full", "--format", "json", "--target", str(checkout / "does-not-exist.vm")],
            },
        )
        self.assertTrue(resp_missing["ok"], resp_missing)
        self.assertEqual(resp_missing["result"]["status"], "env-error")
        self.assertEqual(resp_missing["result"]["exitCode"], 2)

        # CLI workspace-dialect set & get via ToolHost
        set_resp = _toolhost_call(
            self.home,
            {
                "id": "dialect-set",
                "command": "workspace-dialect",
                "requestKind": "write",
                "workspaceKey": "alpha",
                "args": ["set", "--version", "3.0.0"],
            },
        )
        self.assertTrue(set_resp["ok"], set_resp)
        self.assertEqual(set_resp["result"]["dialect"], "2.0")
        self.assertEqual(set_resp["result"]["platformVersion"], "3.0.0")

        get_resp = _toolhost_call(
            self.home,
            {
                "id": "dialect-get",
                "command": "workspace-dialect",
                "requestKind": "read",
                "workspaceKey": "alpha",
                "args": ["get"],
            },
        )
        self.assertTrue(get_resp["ok"], get_resp)
        self.assertEqual(get_resp["result"]["dialect"], "2.0")
        self.assertEqual(get_resp["result"]["source"], "api-versions.json")


class M1GovernanceAndHealthTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.home = self.root / "tool-home"
        self.home.mkdir()
        config_store.initialize(self.home)
        self.space = self.home / "var"
        with runtime_home_context(self.home):
            self.ws = workspace_config.create_workspace(
                self.home, {"id": "demo", "name": "Demo"}, gusen_hub
            )["workspace"]

    def test_uninstalled_governance_is_clean_skip_in_doctor(self):
        gov = team_governance.inspect_team_governance(self.home)
        self.assertFalse(gov["installed"])
        self.assertEqual(gov["status"], "not-installed")
        self.assertEqual(gov["governance"], "not-installed")

        with runtime_home_context(self.home):
            checks = {c["name"]: c for c in doctor.run_checks()}
        self.assertEqual(checks["team-governance"]["status"], "SKIP")
        self.assertEqual(checks["team-governance"]["code"], "GOVERNANCE_NOT_INSTALLED")

    def test_governance_ready_conflict_corrupted_hook_runtime_and_non_git(self):
        _install_governance_bundle(self.space, configure_git=True)
        gov = team_governance.inspect_team_governance(self.home)
        self.assertTrue(gov["installed"])
        self.assertEqual(gov["status"], "ready")
        self.assertEqual(gov["governance"], "ready")
        self.assertTrue(gov["linter"]["valid"])
        self.assertTrue(gov["apiIndex"]["valid"])
        self.assertTrue(gov["gitHook"]["ready"])

        with runtime_home_context(self.home):
            checks = {c["name"]: c for c in doctor.run_checks()}
        self.assertEqual(checks["team-governance"]["status"], "PASS")
        self.assertEqual(checks["team-governance"]["code"], "GOVERNANCE_READY")

        # Stale hook-runtime.json (plugin version mismatch) -> warning
        hook_runtime_path = self.space / ".guthon/hook-runtime.json"
        hook_runtime_path.write_text(
            json.dumps({"schemaVersion": 1, "event": "SessionStart", "pluginVersion": "0.1.0", "ready": True, "observedAt": "2026-01-01T00:00:00Z"}),
            encoding="utf-8",
        )
        gov_stale = team_governance.inspect_team_governance(self.home)
        self.assertEqual(gov_stale["status"], "warning")
        self.assertTrue(gov_stale["hookRuntime"]["stale"])
        self.assertFalse(gov_stale["hookRuntime"]["versionMatchesBootstrap"])

        # Matching hook-runtime.json -> ready again
        hook_runtime_path.write_text(
            json.dumps({"schemaVersion": 1, "event": "SessionStart", "pluginVersion": gov["pluginVersion"], "ready": True, "observedAt": "2026-12-12T00:00:00Z"}),
            encoding="utf-8",
        )
        gov_fresh = team_governance.inspect_team_governance(self.home)
        self.assertEqual(gov_fresh["status"], "ready")
        self.assertFalse(gov_fresh["hookRuntime"]["stale"])

        # Version drift against local team_source -> updateAvailable=True, warning
        fake_team = self.root / "fake-team"
        fake_team.mkdir()
        (fake_team / "standards.json").write_text(
            json.dumps({"schemaVersion": 1, "standardsVersion": "2099.01.01.1", "files": {}}),
            encoding="utf-8",
        )
        gov_drift = team_governance.inspect_team_governance(self.home, team_source=fake_team)
        self.assertTrue(gov_drift["updateAvailable"])
        self.assertEqual(gov_drift["publishedStandardsVersion"], "2099.01.01.1")
        self.assertEqual(gov_drift["status"], "warning")

        # Manual modification conflict (read-only: file must stay untouched)
        baseline_doc = self.space / "docs/GUSHEN_DEVELOPMENT_BASELINE.md"
        if not baseline_doc.is_file():
            baseline_doc = self.space / "rules/GUSHEN_DEVELOPMENT_BASELINE.md"
        original_doc = baseline_doc.read_text(encoding="utf-8")
        modified_doc = original_doc + "\n<!-- manual edit -->\n"
        baseline_doc.write_text(modified_doc, encoding="utf-8")
        gov_conflict = team_governance.inspect_team_governance(self.home)
        self.assertEqual(gov_conflict["status"], "conflict")
        self.assertTrue(any("GUSHEN_DEVELOPMENT_BASELINE.md" in c for c in gov_conflict["conflicts"]))
        self.assertEqual(baseline_doc.read_text(encoding="utf-8"), modified_doc)
        with runtime_home_context(self.home):
            checks = {c["name"]: c for c in doctor.run_checks()}
        self.assertEqual(checks["team-governance"]["status"], "WARN")
        baseline_doc.write_text(original_doc, encoding="utf-8")

        # Corrupted linter bundle (delete guthon_lint.py) -> corrupted / doctor FAIL
        linter_file = self.space / ".guthon/bin/guthon_lint.py"
        saved_linter = linter_file.read_bytes()
        linter_file.unlink()
        gov_corrupt = team_governance.inspect_team_governance(self.home)
        self.assertEqual(gov_corrupt["status"], "corrupted")
        with runtime_home_context(self.home):
            checks = {c["name"]: c for c in doctor.run_checks()}
        self.assertEqual(checks["team-governance"]["status"], "FAIL")
        self.assertEqual(checks["team-governance"]["code"], "GOVERNANCE_BUNDLE_CORRUPTED")
        linter_file.write_bytes(saved_linter)

        # Non-Git workspace tolerance
        nongit_home = self.root / "nongit-home"
        (nongit_home / "var").mkdir(parents=True)
        _install_governance_bundle(nongit_home / "var", configure_git=False)
        gov_nongit = team_governance.inspect_team_governance(nongit_home)
        self.assertFalse(gov_nongit["gitHook"]["isGitRepo"])
        self.assertTrue(gov_nongit["gitHook"]["ready"])
        self.assertEqual(gov_nongit["status"], "ready")

    def test_project_health_aggregates_index_dialect_governance_and_pending_ops(self):
        _install_governance_bundle(self.space, configure_git=True)
        workspace_dialect.set_workspace_dialect(self.home, "demo", "2.0")
        with runtime_home_context(self.home):
            cfg = gusen_hub.load_config()
            ws = gusen_hub.resolve_workspace(cfg, "demo")
            api_index_mod.rebuild(ws)

        healthy = team_governance.workspace_project_health(self.home, "demo")
        self.assertEqual(healthy["workspaceKey"], "demo")
        self.assertEqual(healthy["sourceMode"], "api")
        self.assertEqual(healthy["dialect"]["dialect"], "2.0")
        self.assertEqual(healthy["governance"]["status"], "ready")
        self.assertTrue(healthy["index"]["ready"])
        self.assertEqual(healthy["pendingOperations"]["count"], 0)
        self.assertEqual(healthy["status"], "healthy")

        # Add pending API unverified upload + module param latch + DATABASE PLATFORM_UNKNOWN publication
        op_dir = Path(self.ws["contextDir"]) / "api/operations/op123"
        op_dir.mkdir(parents=True, exist_ok=True)
        (op_dir / "record.json").write_text(
            json.dumps({
                "operationId": "op123",
                "kind": "upload",
                "stage": "PARTIAL",
                "paths": ["datasources/ds1/p.vm"],
                "results": [{"path": "datasources/ds1/p.vm", "stage": "UNKNOWN"}],
            }),
            encoding="utf-8",
        )
        latch_dir = Path(self.ws["contextDir"]) / "api/module-upload-pending"
        latch_dir.mkdir(parents=True, exist_ok=True)
        (latch_dir / "abc.json").write_text(
            json.dumps({"operationId": "modop1", "workspaceKey": "demo"}),
            encoding="utf-8",
        )
        pub_dir = self.space / "nexus/bridge/database-publication"
        pub_dir.mkdir(parents=True, exist_ok=True)
        (pub_dir / "dbop1.json").write_text(
            json.dumps({"operationId": "dbop1", "workspaceKey": "demo", "state": "PLATFORM_UNKNOWN", "sourcePath": "p/raw.json"}),
            encoding="utf-8",
        )
        # Verified one should NOT be counted
        (pub_dir / "dbop2.json").write_text(
            json.dumps({"operationId": "dbop2", "workspaceKey": "demo", "state": "PLATFORM_UNKNOWN", "sourcePath": "p2/raw.json"}),
            encoding="utf-8",
        )
        (pub_dir / "dbop2.json.verified").write_text("{}", encoding="utf-8")

        unhealthy = team_governance.workspace_project_health(self.home, "demo")
        self.assertEqual(unhealthy["pendingOperations"]["count"], 3)
        kinds = {item["kind"] for item in unhealthy["pendingOperations"]["items"]}
        self.assertEqual(kinds, {"api-upload", "api-module-parameter-latch", "database-publication"})
        self.assertEqual(unhealthy["status"], "error")

        # Verify via ToolHost project-health & governance-status commands
        th_health = _toolhost_call(
            self.home,
            {"id": "ph-1", "command": "project-health", "requestKind": "read", "workspaceKey": "demo", "args": []},
        )
        self.assertTrue(th_health["ok"], th_health)
        self.assertEqual(th_health["result"]["status"], "error")
        self.assertEqual(th_health["result"]["pendingOperations"]["count"], 3)

        th_gov = _toolhost_call(
            self.home,
            {"id": "gov-1", "command": "governance-status", "requestKind": "read", "workspaceKey": "", "args": []},
        )
        self.assertTrue(th_gov["ok"], th_gov)
        self.assertEqual(th_gov["result"]["status"], "ready")

    def test_impact_assess_detects_complexity_hotspots_GUTHON015_to_018(self):
        _install_governance_bundle(self.space, configure_git=True)
        workspace_dialect.set_workspace_dialect(self.home, "demo", "2.0")

        # Build synthetic index.db containing fragments that trigger GUTHON015, GUTHON016, GUTHON017, GUTHON018, and GUTHON001
        index_path = Path(self.ws["index"]["path"])
        index_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(index_path)
        with conn:
            conn.executescript("""
                CREATE TABLE gusen_source_record (
                    record_id INTEGER PRIMARY KEY, scope_id TEXT, source_table TEXT,
                    source_id TEXT, source_alias_id TEXT, fun_id TEXT, source_name TEXT,
                    source_path TEXT, local_path TEXT, status TEXT
                );
                CREATE TABLE gusen_source_fragment (
                    fragment_id INTEGER PRIMARY KEY, source_record_id INTEGER,
                    fragment_type TEXT, json_pointer TEXT, label TEXT, language TEXT,
                    line_count INTEGER
                );
                CREATE TABLE source_body_content (
                    body_id INTEGER PRIMARY KEY, source_record_id INTEGER,
                    json_pointer TEXT, content TEXT
                );
            """)
            # Fragment 1: deep nesting (GUTHON015) + long line (GUTHON018) + keySet error (GUTHON001)
            nested_lines = ["#if($a)"] * 7 + ["#set($k = $map.keySet())", "#set($s = '" + "x" * 420 + "')"] + ["#end"] * 7
            nested_code = "\n".join(nested_lines)

            # Fragment 2: giant @DECLARE_PROCEDURE > 1500 lines (GUTHON016) + #function > 300 lines (GUTHON017)
            giant_lines = ["@DECLARE_PROCEDURE(big.proc)", "#function bigFn()"]
            giant_lines.extend(f"#set($v{i} = {i})" for i in range(320))
            giant_lines.append("#end")
            giant_lines.extend(f"## pad {i}" for i in range(1250))
            giant_code = "\n".join(giant_lines)

            conn.execute(
                "INSERT INTO gusen_source_record VALUES (1, 'demo', 'page', 'PG1', 'pg1', '', 'OrderPage', 'systems/s1/PG1.xml', 'systems/s1/PG1.xml', 'OK')"
            )
            conn.execute(
                "INSERT INTO gusen_source_record VALUES (2, 'demo', 'procedure', 'PR1', 'big.proc', 'bigFn', 'BigProc', 'datasources/d1/big.vm', 'datasources/d1/big.vm', 'SVN_DIRTY')"
            )
            conn.execute(
                "INSERT INTO gusen_source_record VALUES (3, 'demo', 'procedure', 'PR_STALE', 'stale.proc', 'staleFn', 'StaleProc', 'datasources/d1/stale.vm', 'datasources/d1/stale.vm', 'STALE')"
            )
            conn.execute(
                "INSERT INTO gusen_source_fragment VALUES (10, 1, 'service-event', '/buttons/0/serviceEvents/onSave', 'onSave', 'guthon-gss', ?)",
                (len(nested_lines),),
            )
            conn.execute(
                "INSERT INTO gusen_source_fragment VALUES (11, 2, 'procedure_script', '', 'bigFn', 'guthon-gss', ?)",
                (len(giant_lines),),
            )
            conn.execute(
                "INSERT INTO gusen_source_fragment VALUES (12, 3, 'procedure_script', '', 'staleFn', 'guthon-gss', 5)",
            )
            conn.execute(
                "INSERT INTO source_body_content VALUES (100, 1, '/buttons/0/serviceEvents/onSave', ?)",
                (nested_code,),
            )
            conn.execute(
                "INSERT INTO source_body_content VALUES (101, 2, '', ?)",
                (giant_code,),
            )
            conn.execute(
                "INSERT INTO source_body_content VALUES (102, 3, '', '#set($k = $map.keySet())')",
            )
        conn.close()

        # _collect_index_summary counts only STALE (not OK / SVN_DIRTY) as diagnostic
        with runtime_home_context(self.home):
            ws_demo = gusen_hub.resolve_workspace(gusen_hub.load_config(), "demo")
        idx_summary = team_governance._collect_index_summary(ws_demo)
        self.assertEqual(idx_summary["sourceCount"], 3)
        self.assertEqual(idx_summary["diagnosticCount"], 1)

        impact = lint_runner.assess_rule_impact(self.home, "demo", limit=50)
        self.assertTrue(impact["executed"])
        self.assertEqual(impact["status"], "error")
        self.assertEqual(impact["summary"]["totalFragments"], 2)
        self.assertEqual(impact["summary"]["blockedFragments"], 1)
        self.assertGreaterEqual(impact["summary"]["errorCount"], 1)
        self.assertGreaterEqual(impact["summary"]["warningCount"], 4)
        for code in ("GUTHON001", "GUTHON015", "GUTHON016", "GUTHON017", "GUTHON018"):
            self.assertIn(code, impact["byRule"], f"Expected {code} in {impact['byRule']}")
        self.assertEqual(len(impact["hotspots"]), 2)
        # Blocked hotspot with errors ranks first and exposes maxNesting
        self.assertEqual(impact["hotspots"][0]["sourceId"], "PG1")
        self.assertGreaterEqual(impact["hotspots"][0]["maxNesting"], 6)

        # Also verify ToolHost impact-assess command
        th_impact = _toolhost_call(
            self.home,
            {"id": "imp-1", "command": "impact-assess", "requestKind": "read", "workspaceKey": "demo", "args": ["--limit", "50"]},
        )
        self.assertTrue(th_impact["ok"], th_impact)
        self.assertEqual(th_impact["result"]["summary"]["totalFragments"], 2)
        self.assertIn("GUTHON015", th_impact["result"]["byRule"])

    def test_governance_summary_fields_pending_conflict_and_symlink_guard(self):
        gov = team_governance.inspect_team_governance(self.home, workspace_key="demo")
        self.assertEqual(gov["conflictCount"], len(gov["conflicts"]))
        self.assertIsInstance(gov["hookObserved"], bool)

        # Pending REMOTE_VERIFIED_LOCAL_CONFLICT must surface in project-health pendingOperations
        with runtime_home_context(self.home):
            ws = gusen_hub.resolve_workspace(gusen_hub.load_config(), "demo")
        op_dir = Path(ws["contextDir"]) / "api" / "operations" / "op-conflict-1"
        op_dir.mkdir(parents=True, exist_ok=True)
        (op_dir / "record.json").write_text(
            json.dumps({
                "operationId": "op-conflict-1",
                "kind": "upload",
                "stage": "PARTIAL",
                "results": [{"path": "demo.vm", "stage": "REMOTE_VERIFIED_LOCAL_CONFLICT"}],
            }),
            encoding="utf-8",
        )
        health = team_governance.workspace_project_health(self.home, "demo", include_lint=False)
        self.assertGreaterEqual(health["pendingOperations"]["count"], 1)
        self.assertTrue(any(item["operationId"] == "op-conflict-1" for item in health["pendingOperations"]["items"]))

        # Symlink api-versions.json must be rejected by set_workspace_dialect
        outside = self.root / "outside.json"
        outside.write_text('{"schemaVersion": 1, "workspaces": {}}', encoding="utf-8")
        versions_link = self.space / ".guthon" / "api-versions.json"
        versions_link.parent.mkdir(parents=True, exist_ok=True)
        versions_link.unlink(missing_ok=True)
        versions_link.symlink_to(outside)
        with self.assertRaises(ValueError):
            workspace_dialect.set_workspace_dialect(self.home, "demo", "2.0")


class M1CreateWorkcopyDurableReceiptTest(LegacyDatabaseWorkspaceCase):
    def test_create_page_workcopy_writes_durable_cross_chat_receipts(self):
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            row = {
                "source_table": "page",
                "source_id": "PG-RECEIPT",
                "source_alias_id": "PG-RECEIPT",
                "fun_id": "",
                "source_name": "PG-RECEIPT",
                "source_content": json.dumps({"pageId": "PG-RECEIPT", "compScript": "#return(1)"}),
                "system_id": "SYS-FIXTURE",
            }
            legacy_source.upsert_source(
                conn, row, "PRODUCT", workspace["scopeId"], workspace["projectId"], {}, {}, workspace=workspace
            )
        server = SourceHelperMcpServer(self.home, "fixture", enable_writes=True)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})

        catalog = server.handle({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": "database_list_sources", "arguments": {"workspaceKey": key, "sourceType": "page"}},
        })["result"]["structuredContent"]["data"]
        item = catalog["items"][0]
        identity = {"workspaceKey": key, "recordId": item["recordId"], "sourceId": item["sourceId"], "sourcePath": item["sourcePath"]}
        read_res = server.handle({
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": {"name": "database_read_workcopy", "arguments": identity},
        })["result"]["structuredContent"]["data"]
        created = server.handle({
            "jsonrpc": "2.0", "id": 4, "method": "tools/call",
            "params": {"name": "database_create_workcopy", "arguments": {**identity, "baselineSourceHash": read_res["sourceHash"]}},
        })["result"]["structuredContent"]["data"]

        self.assertEqual(created["action"], "CREATED")
        receipt_dir = workspace["workcopySaveReceiptDirs"][0]
        folder = Path(created["workcopyPath"]).parent
        for filename in ("raw.json", "meta.json", "source-meta.json"):
            target_file = folder / filename
            receipt_file = receipt_dir / (hashlib.sha256(target_file.as_posix().encode("utf-8")).hexdigest() + ".json")
            self.assertTrue(receipt_file.is_file(), f"Missing durable receipt for {filename}")
            receipt = json.loads(receipt_file.read_text(encoding="utf-8"))
            stamp = target_file.stat()
            self.assertEqual(receipt["workspaceKey"], key)
            self.assertEqual(receipt["sourceId"], "PG-RECEIPT")
            self.assertEqual(receipt["path"], str(target_file))
            self.assertEqual(receipt["sourceHash"], hashlib.sha256(target_file.read_bytes()).hexdigest())
            self.assertEqual(receipt["mtimeNs"], stamp.st_mtime_ns)
            self.assertEqual(receipt["inode"], stamp.st_ino)


if __name__ == "__main__":
    unittest.main()
