#!/usr/bin/env python3
from __future__ import annotations
import argparse, json, re, sys
from dataclasses import asdict, dataclass
from pathlib import Path

SUPPORTED_SUFFIXES = {".gss", ".java", ".js", ".sql", ".vm"}
GUTHON_DIALECT_BY_VERSION = {"1.5": "1.5", "2.0": "2.0", "3.0.0": "2.0"}
API_CALL_RE = re.compile(r"(?:\$vs\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+|SQLTools\.[A-Za-z_][A-Za-z0-9_]*)\s*(?=\()")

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
    lines = text.replace("\r\n", "\n").split("\n")
    apis, _dialect = api_index.select(source_path or path) if isinstance(api_index, ApiCatalog) else (set(api_index or ()), None)
    findings = []
    depth = max_depth = 0
    max_depth_line = 1
    func_start = None
    is_proc = any(re.match(r"^\s*@DECLARE_PROCEDURE\b", l) for l in lines)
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
        out.extend(lint_text("\n".join(lines), rel, api_index=api_index, structural=False, incremental=True))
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
        print(f"guthon-lint: PASS checked={len(files)} mode=worktree api={args.guthon_version or 'per-source/common'}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
