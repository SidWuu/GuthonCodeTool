"""Detect changes which would restore older DATABASE source during upload review."""

from difflib import SequenceMatcher

from common.database_source_merge import merge_database_source
from common.database_source_publish import page_publication_model
from common.page_comparison import compare_pages, same_database_page_value
from common.page_projection import comparable_script, is_script_key, pointer_parts, pointer_value


def signed_versions(workspace, config, identity):
    """Read only the exact registered object. Custom source schemas have no assumed history."""
    from common import legacy_source as hub

    if not workspace.get("datasourceName"):
        return [], ""
    page = identity["source_table"] == "page"
    section = config.get("source_tables")
    tables = section.get("source_tables") if isinstance(section, dict) else None
    table = tables.get(identity["source_table"]) if isinstance(tables, dict) else None
    standard = "gd_module_page" if page else "gd_procedure_script"
    if (not isinstance(table, dict) or str(table.get("source_table_name")).lower() != standard
            or not page and str(table.get("procedure_table_name", "gd_procedure")).lower() != "gd_procedure"):
        return [], "仅核对本地历史（源码表配置不完整或使用自定义表）"

    # Use the same identity/scope as the approved checkout. No table or column
    # names come from the browser. Limit both number and size of historical texts.
    if page:
        sql = """SELECT v.PKID AS revision, v.USER_ID AS author, v.UPDATE_DATE AS stamp, v.XML AS body
                 FROM gdp_module_page_versions v JOIN gd_module_page p ON p.PAGE_ID=v.PAGE_ID
                 WHERE v.PAGE_ID=%s AND p.SYSTEM_ID=%s AND COALESCE(NULLIF(p.PAGE_ALIAS_ID,''),p.PAGE_ID)=%s
                   AND OCTET_LENGTH(v.XML)<=4194304 ORDER BY v.PKID DESC LIMIT 4"""
        params = (identity["source_id"], identity["system_id"], identity["source_alias_id"])
    else:
        sql = """SELECT v.PKID AS revision, v.USER_ID AS author, v.UPDATE_DATE AS stamp, v.FUN_SCRIPT AS body
                 FROM gdp_procedure_versions v JOIN gd_procedure p ON p.PROCEDURE_ID=v.PROCEDURE_ID
                 WHERE v.PROCEDURE_ID=%s AND v.FUN_ID=%s AND p.DATA_SOURCE_ID=%s
                   AND COALESCE(NULLIF(p.PROCEDURE_ALIAS_ID,''),p.PROCEDURE_ID)=%s
                   AND OCTET_LENGTH(v.FUN_SCRIPT)<=196608 ORDER BY v.PKID DESC LIMIT 4"""
        params = (identity["source_id"], identity["fun_id"], identity["data_source_id"], identity["source_alias_id"])
    try:
        _, datasource = hub.resolve_datasource(config, workspace=workspace)
        with hub.db_connect(datasource) as remote, remote.cursor() as cursor:
            cursor.execute(sql, params)
            rows = cursor.fetchall()
    except (Exception, SystemExit):
        # Never disclose driver errors. Require individual review when history cannot be checked.
        return [], "无法读取签入历史，请核对源码连接及版本表读取权限"
    versions = []
    for row in rows:
        item = {key.lower(): value for key, value in row.items()}
        if not isinstance(item.get("body"), str):
            return [], "无法读取签入正文，请核对平台版本记录"
        versions.append({"version": str(item["revision"]), "author": str(item["author"] or "")[:64],
                         "time": str(item["stamp"] or "")[:32], "content": item["body"]})
    return versions, ""


def _line_changes(before, after, path):
    lines = before.split("\n")
    target = after.split("\n")
    # Bound the cost of ambiguous, highly repetitive generated source.
    matcher = SequenceMatcher(None, lines, target, autojunk=max(len(lines), len(target)) > 2000)
    for kind, start, end, first, last in matcher.get_opcodes():
        if kind == "equal":
            continue
        if kind == "delete" or end - start == last - first:
            for i in range(start, end):
                yield (path, i + 1, i + 1, () if kind == "delete" else (target[first + i - start],))
        else:
            # An insertion occupies the gap before a line, not the line itself.
            yield (path, start + 1, end, tuple(target[first:last]))


def _changes(live, proposed, page):
    if not page:
        yield from _line_changes(live, proposed, "")
        return
    diff = compare_pages(live, proposed, equal=same_database_page_value, limit=10000)
    if diff["truncated"]:
        raise ValueError("页面差异超过 10000 项，请拆分改动后重新审阅")
    for row in diff["rows"]:
        path = row["beforePointer"]
        parts = pointer_parts(path)
        if row["kind"] == "modified" and parts and is_script_key(parts[-1], parts[-2] if len(parts) > 1 else None):
            left = pointer_value(live, path)
            right = pointer_value(proposed, row["pointer"])
            if isinstance(left, str) and isinstance(right, str):
                yield from _line_changes(left, right, path)
                continue
        yield (path, 0, 0, (row["kind"], row["afterText"]))


def _reversals(edits, previous):
    """Both diffs start at live. Do not pair by draft line numbers or array positions."""
    risks = edits.intersection(previous)
    touched = set()
    old_lines = {}
    old_insertions = {}
    for path, start, end, values in previous:
        parent = path
        while parent and parent not in touched:
            touched.add(parent)
            parent = parent.rpartition("/")[0]
        if start:
            # One large replacement can combine a restored line with other local edits.
            lines = frozenset(line for line in values if line.strip())
            if start > end:
                old_insertions[path, start] = lines
            for i in range(start, end + 1):
                old_lines[path, i] = lines
    for edit in edits - risks:
        path, start, end, values = edit
        if not start:
            if values[0] == "removed" and path in touched:
                risks.add(edit)
            continue
        lines = frozenset(values)
        # A replacement can absorb a restored insertion at either edge or inside the block.
        # A pure insertion has start == end + 1 and occupies just that one gap.
        if old_insertions and lines and any((prior := old_insertions.get((path, gap))) and not prior.isdisjoint(lines)
                                            for gap in range(start, end + 2)):
            risks.add(edit)
            continue
        last = None
        for i in range(start, end + 1):
            prior = old_lines.get((path, i))
            if prior is None or prior is last:
                continue
            last = prior
            if not values or not prior or not prior.isdisjoint(lines):
                risks.add(edit)
                break
    return risks


def review(workspace, config, candidate, remote, history, manual):
    """Compare reverse edits in live coordinates, including after an ordinary three-way merge."""
    from common.database_workcopy_edit import _page
    from common.page_editor import MAX_PAGE_BYTES

    identity = candidate["databaseIdentity"]
    page_type = candidate.get("pageType")
    page = page_type is not None
    alias = identity["source_alias_id"]
    merge = candidate["merge"]
    proposed = merge["content"]

    def model(source):
        if not page:
            return comparable_script(source)
        return page_publication_model(_page(source, identity["source_id"])[1], page_alias=alias)

    live = model(remote)
    draft = model(proposed)
    if same_database_page_value(live, draft):
        return
    signed, warning = signed_versions(workspace, config, identity)
    edits = set(_changes(live, draft, page)) if history or signed else set()
    risks = set()
    matched = None
    proposals = []
    prior = []
    seen = set()
    for item in [*history, *signed]:
        text = item["content"]
        if not isinstance(text, str):
            continue
        try:
            previous = model(text)
        except (ValueError, RecursionError):
            warning = "历史正文无法解析，请核对平台版本记录"
            continue
        if same_database_page_value(live, previous):
            if "author" in item and not matched:
                matched = {k: item[k] for k in ("version", "author", "time")}
            continue
        if text in seen:
            continue
        seen.add(text)
        reversed_edits = _reversals(edits, set(_changes(live, previous, page)))
        if not reversed_edits:
            continue
        risks.update(reversed_edits)
        prior.append(item["version"])
        if not manual and not candidate.get("procedureInheritance"):
            base = _page(text, identity["source_id"])[0] if page else text
            upstream = _page(remote, identity["source_id"])[0] if page else remote
            restored, conflicts = merge_database_source(base, proposed, upstream, page_type=page_type, page_alias=alias)
            if not conflicts and len(restored.encode()) <= (MAX_PAGE_BYTES if page else 196608):
                proposals.append((reversed_edits, restored))

    if not risks and not manual and not warning:
        return
    locations = sorted({(path, start, max(start, end)) for path, start, end, _ in risks})
    result = {"locations": [{"path": path, "start": start, "end": end} for path, start, end in locations[:20]],
              "count": len(locations), "versions": prior, "manual": manual}
    if warning:
        result["warning"] = warning
    if matched:
        result["liveRevision"] = matched
    for covered, restored in proposals:
        if covered != risks:
            continue
        protected = model(restored)
        if same_database_page_value(protected, live):
            continue
        proposed_edits = set(_changes(live, protected, page))
        # Each edit is checked in live coordinates independently. Reuse the review above
        # for unchanged edits and recheck only changes introduced by the merge itself.
        if not proposed_edits.isdisjoint(risks):
            continue
        introduced = proposed_edits - edits
        if not introduced or not any(_reversals(introduced, set(_changes(live, model(text), page))) for text in seen):
            result["protectedContent"] = restored
            break
    merge["overwrite"] = result
