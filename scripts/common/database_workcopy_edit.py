"""Local DATABASE source editor. The synchronized files are immutable baselines."""
from __future__ import annotations

import base64
from contextlib import nullcontext
from dataclasses import replace
from difflib import SequenceMatcher
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from common import legacy_source as hub
from common import page_editor
from common.database_source_publish import (
    page_publication_model, same_page_workcopy, same_workcopy_source, source_identity, without_verified_page_alias,
    workcopy_baseline,
)
from common.inheritance import project as project_inheritance
from common.page_comparison import baseline_pointer, compare_pages, same_database_page_value, same_json_value
from common.page_layout import component_id_conflicts
from common.page_projection import (
    comparable_script, extract_page_fields, extract_page_scripts, inherited_page_script, normalize_page_script_format, pointer_value,
    replace_json_value, resolve_inherited_script,
)
from common.persistence import atomic_bytes, atomic_text
from common.source_facts import checkout_rule_files, exact_procedure
from common.source_format import decode_source, encode_source_exact


def _bytes(path):
    with path.open("rb") as source:
        content = source.read(page_editor.MAX_PAGE_BYTES + 1)
    if len(content) > page_editor.MAX_PAGE_BYTES:
        raise ValueError("本地源码超过编辑器的 4 MB 上限")
    return content


def _digest(content):
    return hashlib.sha256(content).hexdigest()


def _upstream(workspace, row, source):
    if workspace.get("databaseCheckout"):
        from common.database_checkout import require

        return require(workspace, row).content
    return _bytes(source)


def _page(text, source_id, **parse_options):
    value = json.loads(text, **parse_options)
    double_encoded = isinstance(value, str)
    projected = value if double_encoded else text
    data = json.loads(projected, **parse_options) if double_encoded else value
    if not isinstance(data, dict) or data.get("pageId") != source_id:
        raise ValueError("PAGE 内容与索引中的页面身份不一致")
    return projected, data, double_encoded


def readable_page_diff(payload):
    """Project two supplied review snapshots without reading or saving a Workcopy."""
    from common.page_comparison import render_page_diff

    if not isinstance(payload, dict):
        raise ValueError("需要明确的 PAGE 比较版本")
    source_id, before, after = (payload.get(key) for key in ("sourceId", "before", "after"))
    if not isinstance(source_id, str) or not source_id or not all(isinstance(text, str) for text in (before, after)):
        raise ValueError("需要明确的 PAGE 比较版本")

    def unique_properties(pairs):
        data = dict(pairs)
        if len(data) != len(pairs):
            raise ValueError("PAGE JSON 存在重复属性")
        return data

    def reject_constant(value):
        raise ValueError(f"PAGE JSON 数值无效：{value}")

    try:
        if sum(len(text.encode("utf-8")) for text in (before, after)) > page_editor.MAX_PAGE_BYTES:
            raise ValueError("PAGE 比较内容过大")
        alias = payload.get("pageAlias")
        options = {"object_pairs_hook": unique_properties, "parse_constant": reject_constant}
        models = (_page(text, source_id, **options)[1] for text in (before, after))
        original, current = (normalize_page_script_format(without_verified_page_alias(model, alias)) for model in models)
        left, right, _ = render_page_diff(original, current, equal=same_database_page_value, include_product=True,
                                         note="页面可读内容一致，可选择查看原始源码对比。")
        result = {"view": "readable", "before": left, "after": right}
        if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > page_editor.MAX_PAGE_BYTES:
            raise ValueError("PAGE 可读差异内容过大")
    except (ValueError, RecursionError) as error:
        return {"view": "raw", "message": f"PAGE 可读差异不可用，显示原始源码：{error}"}
    return result


def _changed_lines(before, after):
    before, after = comparable_script(before), comparable_script(after)
    if before == after:
        return []
    comparison = SequenceMatcher(None, before.split("\n") if before else [], after.split("\n") if after else [])
    return [{"kind": kind, "start": start, "end": end}
            for kind, _, _, start, end in comparison.get_opcodes() if kind != "equal"]


def _create_page_workcopy(conn, workspace, config, row, source, target, expected_hash):
    source_id = row["source_id"]
    change_key = row["change_key"]
    folder = target.parent
    mirror = source.parent
    identity = {"workspaceKey": workspace["workspaceKey"], "recordId": row["record_id"],
                "sourceId": source_id, "sourcePath": source.relative_to(workspace["readonlyDir"]).as_posix(),
                "workcopyPath": str(target), "baselineSourceHash": expected_hash, "baselineChangeKey": change_key}
    with hub.file_lock(workspace["contextDir"] / ".workcopy.lock"):
        if folder.resolve() != folder or (folder.exists() and not folder.is_dir()):
            raise ValueError("Workcopy 目标不是登记目录下的普通目录")
        raw = _bytes(source)
        _page(decode_source(raw)[0], source_id)
        if _digest(raw) != expected_hash:
            raise ValueError("Readonly PAGE 已变化，请重新读取后创建")
        if folder.exists():
            return {**identity, "action": "EXISTS", "writeArtifacts": []}
        metadata = mirror / "meta.json"
        if metadata.resolve() != metadata:
            raise ValueError("Readonly PAGE 元数据路径包含符号链接")
        meta_bytes = metadata.read_bytes()
        meta = json.loads(meta_bytes)
        if (not isinstance(meta, dict) or meta.get("source_id") != source_id
                or meta.get("source_table") != "page" or meta.get("change_key") != change_key):
            raise ValueError("Readonly PAGE 元数据与当前索引的对象或版本不一致")
        expected = {"raw.json": raw, "meta.json": meta_bytes}

        def verify(staged):
            if any(path.is_symlink() for path in staged.rglob("*")):
                raise ValueError("Readonly PAGE 镜像包含符号链接")
            indexed = conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (row["record_id"],)).fetchone()
            if indexed != row or any((mirror / name).resolve() != mirror / name
                                     or (mirror / name).read_bytes() != content
                                     or (staged / name).read_bytes() != content for name, content in expected.items()):
                raise ValueError("Readonly PAGE 镜像或索引在创建期间发生变化，请重新核对")
            expected[hub.WORK_COPY_META_FILE] = (staged / hub.WORK_COPY_META_FILE).read_bytes()

        work_row = {**dict(row), "workspaceKey": workspace["workspaceKey"]}
        result = hub._initialize_work_copy(mirror, folder, work_row, change_key, "mirror", verify=verify)
        artifacts = []
        expected_versions = {}
        for name, content in expected.items():
            path = folder / name
            if path.resolve() != path or path.read_bytes() != content:
                raise ValueError("Workcopy 创建后的文件回读不匹配，请核对磁盘")
            file_hash = _digest(content)
            artifacts.append({"path": str(path), "sourceHash": file_hash})
            expected_versions[path] = file_hash
        warning = record_workcopy_file_versions(workspace, source_id, target, expected_versions)
        outputs = {path for path in folder.rglob("*") if path.is_file()}
        hub.record_generated_files(outputs)
        result.update(hub._auto_add_work_copy(config, folder, outputs))
        return {
            **result,
            **identity,
            "matchesAfter": True,
            "writeArtifacts": artifacts,
            **({"receiptWarning": warning} if warning else {}),
        }


def record_workcopy_file_versions(workspace, source_id, target, expected):
    """Attest only bytes produced by this save, while its Workcopy lock is held."""
    records = {}
    for path, digest in expected.items():
        if path.name not in {"raw.json", "meta.json", hub.WORK_COPY_META_FILE} or path.parent != target.parent:
            continue
        key = _digest(path.as_posix().encode("utf-8"))
        if path.resolve() != path:
            raise ValueError("Workcopy 已写入，但回读路径包含符号链接")
        with path.open("rb") as saved:
            stamp = os.fstat(saved.fileno())
            if _digest(saved.read()) != digest:
                raise ValueError("Workcopy 已写入，但文件回读与保存结果不一致，请核对差异")
        record = {"workspaceKey": workspace["workspaceKey"], "sourceId": source_id,
                  "sourcePath": target.relative_to(workspace["workcopyDir"]).as_posix(),
                  "path": str(path), "sourceHash": digest, "mtimeNs": stamp.st_mtime_ns, "inode": stamp.st_ino}
        records[f"{key}.json"] = json.dumps(record, ensure_ascii=False)
    if not records:
        return None
    errors = []
    for directory in workspace["workcopySaveReceiptDirs"]:
        try:
            if directory.resolve() != directory or workspace["root"] in directory.parents:
                raise OSError("保存回执须位于工作区外的本地普通目录")
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            stamp = directory.stat()
            if hasattr(os, "getuid") and (stamp.st_uid != os.getuid() or stamp.st_mode & 0o077):
                raise PermissionError("保存回执目录须由当前用户独占")
            for name, record in records.items():
                atomic_text(directory / name, record)
            return None
        except OSError as error:
            errors.append(str(error))
    return "Workcopy 已写入，保存回执未完成，请回读原文件并核对回执目录权限：" + " / ".join(errors)


def _workcopy_operations_dir(workspace) -> Path:
    base = workspace.get("checkoutStateDir") or (workspace["contextDir"] / "database-workcopy")
    return Path(base) / "operations"


def _record_workcopy_operation(
    workspace,
    *,
    action,
    source_id,
    source_path,
    target,
    before_bytes,
    after_bytes,
    receipt_warning="",
    operation_id="",
    materialized_from=None,
    materialized_to=None,
    undone_operation_id=None,
):
    """Persist a durable operation journal and single-step undo snapshot."""
    import time
    import uuid
    from common.write_receipts import build_write_receipt, recovery_action

    op_id = operation_id or uuid.uuid4().hex
    before_hash = _digest(before_bytes) if before_bytes is not None else None
    after_hash = _digest(after_bytes) if after_bytes is not None else None
    can_undo = before_bytes is not None and len(before_bytes) <= page_editor.MAX_PAGE_BYTES
    actions = [
        recovery_action(
            "inspect-workcopy-operation", "核对 DATABASE 本地操作回执与磁盘内容",
            "legacy-source workcopy-operation",
            {"workspaceKey": workspace["workspaceKey"], "operationId": op_id}, safe_to_retry=True,
        ),
    ]
    if can_undo and workspace.get("databaseCheckout"):
        actions.append(recovery_action(
            "undo-last-workcopy-edit", "读取撤销候选，审阅后通过原受控入口预览、保存",
            "legacy-source workcopy-undo-preview",
            {"workspaceKey": workspace["workspaceKey"], "operationId": op_id, "sourcePath": source_path},
        ))
    receipt = build_write_receipt(
        operation_id=op_id,
        workspace_key=workspace["workspaceKey"],
        source_mode="database",
        object_identity={"sourceId": source_id, "sourcePath": source_path, "path": str(target)},
        before_hash=before_hash,
        after_hash=after_hash,
        local_write="VERIFIED",
        receipt_status="PARTIAL" if receipt_warning else "VERIFIED",
        dispatch_status="NOT_APPLICABLE",
        platform_result="NOT_PERFORMED",
        readback_status="VERIFIED",
        recovery_actions=actions,
        mutation="WRITE_STARTED",
        extra={
            "action": action,
            "createdAt": time.time(),
            **({"materializedFrom": list(materialized_from)} if materialized_from is not None else {}),
            **({"materializedTo": list(materialized_to)} if materialized_to is not None else {}),
            **({"undoneOperationId": undone_operation_id} if undone_operation_id else {}),
            **({"receiptWarning": receipt_warning} if receipt_warning else {}),
        },
    )
    ops_dir = _workcopy_operations_dir(workspace)

    def incomplete(part, error):
        message = f"DATABASE 本地源码已保存，{part}写入失败（{type(error).__name__}）。请核对磁盘与目录权限，勿重放保存。"
        receipt["receiptStatus"] = "PARTIAL"
        receipt["receiptWarning"] = "\n".join(filter(None, (receipt.get("receiptWarning"), message)))

    try:
        if ops_dir.resolve() != ops_dir:
            raise OSError("操作目录包含符号链接")
        ops_dir.mkdir(parents=True, exist_ok=True)
        if can_undo:
            # A later save can return to the same content while its own receipt fails.
            # Bind both records to the actual file generation, including same-byte replacements.
            receipt["afterFileStamp"] = hub.checkout_stamp(target)
            undo_record = {
                "afterFileStamp": receipt["afterFileStamp"],
                "operationId": op_id,
                "workspaceKey": workspace["workspaceKey"],
                "action": action,
                "sourceId": source_id,
                "sourcePath": source_path,
                "path": str(target),
                "beforeHash": before_hash,
                "afterHash": after_hash,
                "beforeBase64": base64.b64encode(before_bytes).decode("ascii"),
            }
            try:
                atomic_text(_undo_path(workspace, source_path), json.dumps(undo_record, ensure_ascii=False))
            except OSError as error:
                incomplete("撤销快照", error)
                receipt["recoveryActions"] = receipt["recoveryActions"][:1]
        atomic_text(ops_dir / f"{op_id}.json", json.dumps(receipt, ensure_ascii=False, indent=2))
    except OSError as error:
        incomplete("操作回执", error)
        receipt["recoveryActions"] = []
    return receipt


def _receipt_fields(receipt):
    return {key: receipt[key] for key in (
        "operationId", "sourceMode", "beforeHash", "afterHash", "localWrite", "receiptStatus",
        "dispatchStatus", "platformResult", "readbackStatus", "recoveryActions", "receiptWarning", "undoneOperationId",
    ) if key in receipt}


def _undo_path(workspace, source_path):
    return _workcopy_operations_dir(workspace) / f"undo-{_digest(source_path.encode('utf-8'))}.json"


def get_workcopy_operation(workspace, operation_id: str) -> dict:
    """Inspect an original operation without exposing the adjacent undo snapshot."""
    if not isinstance(operation_id, str) or not re.fullmatch(r"[a-f0-9]{32}", operation_id):
        raise ValueError("无效的 DATABASE 操作标识")
    path = _workcopy_operations_dir(workspace) / f"{operation_id}.json"
    if path.resolve() != path or not path.is_file():
        raise FileNotFoundError(f"找不到 DATABASE 操作记录：{operation_id}")
    receipt = json.loads(path.read_bytes())
    if (not isinstance(receipt, dict) or receipt.get("workspaceKey") != workspace["workspaceKey"]
            or receipt.get("operationId") != operation_id or receipt.get("sourceMode") != "database"
            or not isinstance(receipt.get("objectIdentity"), dict)):
        raise ValueError("DATABASE 操作记录与工作区或原操作不一致")
    identity = receipt["objectIdentity"]
    relative = identity.get("sourcePath")
    if not isinstance(relative, str) or not relative:
        raise ValueError("操作记录缺少源码路径")
    root = workspace["workcopyDir"]
    target = root / relative
    if (target.resolve() != target or not target.is_relative_to(root)
            or target.relative_to(root).as_posix() != relative or str(target) != identity.get("path")
            or target.name not in {"source.vm", "raw.json"}):
        raise ValueError("目标源码文件与操作记录或工作区路径不一致")
    return {**receipt, "matchesAfter": target.is_file() and _digest(_bytes(target)) == receipt["afterHash"]}


def _checked_undo(workspace, source_path, operation_id):
    """Caller owns the source and workcopy locks for the whole check and any subsequent write."""
    undo_path = _undo_path(workspace, source_path)
    if undo_path.resolve() != undo_path or not undo_path.is_file():
        raise FileNotFoundError(f"没有可撤销的最近一次本地修改记录：{source_path}")
    snapshot = json.loads(undo_path.read_bytes())
    if not isinstance(snapshot, dict) or (operation_id is not None and snapshot.get("operationId") != operation_id):
        raise ValueError("撤销快照与最近一次操作不一致，请重新核对")
    receipt = get_workcopy_operation(workspace, snapshot.get("operationId"))
    identity = receipt["objectIdentity"]
    if (identity["sourcePath"] != source_path
            or any(snapshot.get(k) != identity.get(k) for k in ("sourceId", "sourcePath", "path"))
            or any(snapshot.get(k) != receipt.get(k) for k in ("workspaceKey", "action", "beforeHash", "afterHash"))
            or not isinstance(snapshot.get("beforeBase64"), str)):
        raise ValueError("撤销快照与原操作、工作区或源码身份不一致")
    target = Path(identity["path"])
    current = _bytes(target)
    if not receipt["matchesAfter"] or _digest(current) != receipt["afterHash"]:
        raise ValueError("源码在上次操作后已被再次修改，拒绝自动撤销以避免覆盖新改动")
    stamp = receipt.get("afterFileStamp")
    if not stamp or snapshot.get("afterFileStamp") != stamp or hub.checkout_stamp(target) != stamp:
        raise ValueError("撤销记录缺少匹配的文件版本，源码可能已被再次修改，请核对原操作与当前文件")
    restored = base64.b64decode(snapshot["beforeBase64"], validate=True)
    if len(restored) > page_editor.MAX_PAGE_BYTES or _digest(restored) != receipt["beforeHash"]:
        raise ValueError("撤销快照哈希校验失败")
    return receipt, target, current, restored


def _undo_row(workspace, identity, target):
    from common.source_store import require_recovered_checkout

    with hub.index_connection(workspace, action="workcopy-undo") as conn:
        require_recovered_checkout(conn, workspace)
        rows = conn.execute("""SELECT * FROM gusen_source_record
            WHERE scope_id=? AND provider='database' AND source_id=? AND source_table=? AND local_path=?
            LIMIT 2""", (workspace["scopeId"], identity["sourceId"], "page" if target.name == "raw.json" else "procedure",
                        hub._indexed_path(target.parent))).fetchall()
    if len(rows) != 1 or rows[0]["status"] == "OUT_OF_SCOPE":
        raise ValueError("撤销目标未在当前工作区唯一登记，请核对索引")
    return rows[0]


def _restore_materialization(workspace, row, receipt):
    """Reverse an expansion or its removal only against the recorded project and product."""
    restore_marker = "materializedTo" in receipt
    basis = receipt.get("materializedTo" if restore_marker else "materializedFrom")
    if basis is None:
        return None
    from common.database_checkout import procedure_product_hash, require

    actions = {"edit-save", "undo"} if restore_marker else {"revert-confirm", "merge-confirm", "undo"}
    if (receipt["action"] not in actions or row is None or row["source_table"] != "procedure"
            or restore_marker and "materializedFrom" in receipt):
        raise ValueError("撤销操作缺少已登记的继承依据")
    baseline = require(workspace, row)
    if (not baseline.procedure_product or baseline.ancestor is not None
            or basis != [_digest(baseline.content), procedure_product_hash(baseline.procedure_product)]
            or baseline.materialized_from != (tuple(basis) if restore_marker else None)
            or receipt["action"] in {"revert-confirm", "merge-confirm"} and basis[0] != receipt["afterHash"]):
        raise ValueError("项目或产品的继承依据已变化，请重新展开并审阅")
    return replace(baseline, materialized_from=None if restore_marker else tuple(basis))


def preview_workcopy_undo(workspace, config, source_path, operation_id, *, control_flow_confirmed=False):
    """Only prepare a draft. Saving still requires the provider's normal preview and write checks."""
    if (not workspace.get("databaseCheckout") or not isinstance(operation_id, str)
            or not isinstance(source_path, str) or not source_path):
        raise ValueError("需要明确的 DATABASE checkout 源码路径和原操作编号")
    with hub.file_lock(workspace["contextDir"] / ".source-write.lock"), hub.file_lock(workspace["contextDir"] / ".workcopy.lock"):
        receipt, target, _, restored = _checked_undo(workspace, source_path, operation_id)
        row = _undo_row(workspace, receipt["objectIdentity"], target)
        content = decode_source(restored)[0]
        if row["source_table"] == "page":
            content = _page(content, row["source_id"])[0]
        candidate = {"workspaceKey": workspace["workspaceKey"], "recordId": row["record_id"],
                     "sourceId": row["source_id"], "sourcePath": source_path,
                     "sourceHash": receipt["afterHash"], "content": content, "undoOperationId": operation_id}
        restored_baseline = _restore_materialization(workspace, row, receipt)
        if restored_baseline is not None:
            basis = restored_baseline.materialized_from
            candidate.update(materializeInheritedProcedure=basis is not None,
                             expectedProductHash=(basis or receipt["materializedTo"])[1],
                             controlFlowConfirmed=control_flow_confirmed is True)
        preview = run(workspace, config, "edit-preview", candidate)
        if preview["candidateSourceHash"] != receipt["beforeHash"]:
            raise ValueError("恢复候选与上次保存前的原文不一致，请手动核对差异")
        return {"operationId": operation_id, "candidate": candidate, "candidateSourceHash": receipt["beforeHash"]}


def undo_last_workcopy_edit(workspace, source_path: str) -> dict:
    """Restore the last local snapshot without racing a concurrent save or sync."""
    with hub.file_lock(workspace["contextDir"] / ".source-write.lock"), hub.file_lock(workspace["contextDir"] / ".workcopy.lock"):
        original, target, current, restored = _checked_undo(workspace, source_path, None)
        identity = original["objectIdentity"]
        row = None
        if workspace.get("databaseCheckout") and workspace["indexPath"].is_file():
            row = _undo_row(workspace, identity, target)
        restored_baseline = _restore_materialization(workspace, row, original)
        if target.resolve() != target or _bytes(target) != current:
            raise ValueError("撤销前源码已变化，请重新核对")
        if row is not None:
            from common.database_checkout import require

            hub.save_database_checkout_object(workspace, row, target, current, restored,
                                              baseline=require(workspace, row), updated=restored_baseline)
        else:
            atomic_bytes(target, restored)
        if _bytes(target) != restored:
            raise ValueError("撤销后的文件回读不一致")
        warning = record_workcopy_file_versions(workspace, identity["sourceId"], target, {target: original["beforeHash"]})
        receipt = _record_workcopy_operation(
            workspace, action="undo", source_id=identity["sourceId"], source_path=source_path, target=target,
            before_bytes=current, after_bytes=restored, receipt_warning=warning or "",
            materialized_from=original.get("materializedTo"), materialized_to=original.get("materializedFrom"),
            undone_operation_id=original["operationId"],
        )
    return {"ok": True, "undoneOperationId": original["operationId"], "sourcePath": source_path,
            "sourceHash": original["beforeHash"], **_receipt_fields(receipt)}


def _revert_workcopy(workspace, row, source_path, source, target, action, review_id):
    with hub.index_connection(workspace, action="workcopy-revert-target") as conn:
        indexed = conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (row["record_id"],)).fetchone()
    if indexed != row or source.resolve() != source or not source.is_file():
        raise ValueError("同步镜像已变化或不可用，请重新核对")
    if not target.is_file():
        raise ValueError("工作副本已不存在，请刷新源代码管理")
    mirror, current = _upstream(workspace, row, source), _bytes(target)
    if row["source_table"] == "page":
        _page(decode_source(mirror)[0], row["source_id"])
    if same_workcopy_source(row, mirror, current):
        raise ValueError("工作副本已与同步镜像一致，请刷新源代码管理")
    mirror_hash, current_hash = _digest(mirror), _digest(current)
    reviewed = _digest(json.dumps([str(workspace["root"]), source_identity(workspace, row), source_path, row["version_mac"],
                                   row["change_key"], mirror_hash, current_hash], sort_keys=True).encode())
    result = {"workspaceKey": workspace["workspaceKey"], "sourceId": row["source_id"],
              "sourcePath": source_path, "reviewId": reviewed}
    if action == "revert-preview":
        return result
    if review_id != reviewed or _upstream(workspace, row, source) != mirror or _bytes(target) != current:
        raise ValueError("同步镜像或工作副本已变化，请重新审阅后退回")
    materialized_from = None
    if workspace.get("databaseCheckout"):
        from common.database_checkout import require

        snapshot = require(workspace, row)
        materialized_from = snapshot.materialized_from
        hub.save_database_checkout_object(workspace, row, target, current, mirror, baseline=snapshot,
                                          updated=replace(snapshot, ancestor=None, materialized_from=None))
    else:
        atomic_bytes(target, mirror)
        if _bytes(target) != mirror:
            raise ValueError("退回后的工作副本回读不一致，请核对磁盘与当前差异")
        try:
            workcopy_baseline(workspace, row, source_path, mirror_hash, capture=mirror, candidate_hash=mirror_hash)
        except (OSError, ValueError) as error:
            result["receiptWarning"] = f"Workcopy 已恢复，编辑基线记录更新失败：{error}"
    warning = record_workcopy_file_versions(workspace, row["source_id"], target, {target: mirror_hash})
    if warning:
        result["receiptWarning"] = "\n".join(filter(None, (result.get("receiptWarning"), warning)))
    op_receipt = _record_workcopy_operation(
        workspace, action="revert-confirm", source_id=row["source_id"], source_path=source_path,
        target=target, before_bytes=current, after_bytes=mirror,
        receipt_warning=result.get("receiptWarning", ""), materialized_from=materialized_from,
    )
    return {**result, "restored": True, "sourceHash": mirror_hash,
            **_receipt_fields(op_receipt)}


def _merge_workcopy(workspace, row, source_path, source, target, action, payload):
    from common.database_source_merge import PAGE_IDENTITY_FIELDS, merge_database_source

    with hub.index_connection(workspace, action="workcopy-merge-target") as conn:
        indexed = conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (row["record_id"],)).fetchone()
    if indexed != row or not row["version_mac"] or not source.is_file() or not target.is_file():
        raise ValueError("同步镜像或工作副本已变化，请重新打开比较")
    mirror, current = _upstream(workspace, row, source), _bytes(target)
    mirror_hash, current_hash = _digest(mirror), _digest(current)
    resolution = payload.get("resolution")
    if resolution not in ("auto", "manual", "mirror"):
        raise ValueError("请选择自动合并、保留本地内容或采用同步镜像内容")
    is_page = row["source_table"] == "page"
    if workspace.get("databaseCheckout") and not is_page and resolution != "mirror":
        from common.database_checkout import procedure_is_writable

        if not procedure_is_writable(workspace, row, source, mirror, allow_inherited=True):
            raise ValueError("继承过程函数或来源不明的过程函数只读，请采用同步基线")
    if (payload.get("expectedMirrorHash", mirror_hash) != mirror_hash
            or payload.get("expectedSourceHash", current_hash) != current_hash):
        raise ValueError("同步镜像或工作副本已变化，请重新比较后合并")
    ancestor, base = workcopy_baseline(workspace, row, source_path, current_hash, match_candidate=False)
    source_id = row["source_id"]
    local, file_format = decode_source(current)
    remote = decode_source(mirror)[0]
    page_type = None
    if is_page:
        local, draft, wrapped = _page(local, source_id)
        remote, live, _ = _page(remote, source_id)
        page_type = str(live.get("pageType", ""))
        before, after = (page_publication_model(model, page_alias=row["source_alias_id"])
                         for model in (live, draft))
        if not page_type or any(not same_database_page_value(before.get(key), after.get(key))
                                for key in PAGE_IDENTITY_FIELDS):
            raise ValueError("PAGE 工作副本与同步镜像的平台身份不一致")
    if same_workcopy_source(row, mirror, current):
        return {"state": "CLEAN"}
    if ancestor and same_workcopy_source(row, mirror, base):
        return {"state": "LOCAL_ONLY"}

    candidate = mirror if resolution == "mirror" else current
    if resolution == "auto":
        if ancestor is None or ancestor["candidateHash"] != current_hash:
            return {"state": "NO_BASELINE"}
        original = decode_source(base)[0]
        if is_page:
            original = _page(original, source_id)[0]
        merged, conflicts = merge_database_source(original, local, remote, page_type=page_type, page_alias=None,
                                                   workcopy_alias=row["source_alias_id"] if is_page else "")
        if conflicts:
            return {"state": "CONFLICT", "conflicts": conflicts[:100], "conflictCount": len(conflicts)}
        if is_page:
            candidate = encode_source_exact(json.dumps(merged, ensure_ascii=False) if wrapped else merged, file_format)
        else:
            newline = file_format["newline"]
            candidate = encode_source_exact(merged.replace("\n", newline) + (
                newline if file_format["trailingNewline"] else ""), file_format)
        if len(candidate) > page_editor.MAX_PAGE_BYTES:
            raise ValueError("合并结果超过源码编辑器的 4 MB 上限")

    candidate_hash = _digest(candidate)
    review_id = _digest(json.dumps([str(workspace["root"]), source_identity(workspace, row), source_path,
                                   row["version_mac"], row["change_key"], mirror_hash, current_hash,
                                   ancestor and ancestor["sourceHash"], workspace["workspaceBinding"],
                                   resolution, candidate_hash], sort_keys=True).encode())
    if action == "merge-preview":
        result = {"state": "READY", "reviewId": review_id}
        if resolution == "auto":
            result.update(baseContent=local, content=merged)
        return result
    if payload.get("reviewId") != review_id or _upstream(workspace, row, source) != mirror or _bytes(target) != current:
        raise ValueError("同步镜像或工作副本已变化，请重新审阅后合并")
    result = {"state": "MERGED"}
    materialized_from = None
    if workspace.get("databaseCheckout"):
        from common.database_checkout import require

        snapshot = require(workspace, row)
        updated = replace(snapshot, ancestor=None)
        if candidate == mirror:
            materialized_from = snapshot.materialized_from
            updated = replace(updated, materialized_from=None)
        hub.save_database_checkout_object(workspace, row, target, current, candidate, baseline=snapshot, updated=updated)
    else:
        if candidate != current:
            atomic_bytes(target, candidate)
            if _bytes(target) != candidate:
                raise ValueError("合并后的工作副本回读不一致，请核对磁盘与当前差异")
        try:
            workcopy_baseline(workspace, row, source_path, candidate_hash, capture=mirror, candidate_hash=candidate_hash)
        except (OSError, ValueError) as error:
            result["receiptWarning"] = f"Workcopy 合并后未能更新编辑基线：{error}"
            result["state"] = "BASELINE_PENDING"
    if candidate != current:
        warning = record_workcopy_file_versions(workspace, source_id, target, {target: candidate_hash})
        if warning:
            result["receiptWarning"] = "\n".join(filter(None, (result.get("receiptWarning"), warning)))
        op_receipt = _record_workcopy_operation(
            workspace, action="merge-confirm", source_id=source_id, source_path=source_path,
            target=target, before_bytes=current, after_bytes=candidate,
            receipt_warning=result.get("receiptWarning", ""), materialized_from=materialized_from,
        )
        result.update(_receipt_fields(op_receipt))
    return result


def _excluded_source(workspace, row, target, action, payload):
    from common import database_checkout

    discard = action == "excluded-discard"
    with hub.index_connection(workspace, action=action, readonly=not discard) as conn:
        transaction = (hub.source_transaction(conn, workspace) if discard
                       else hub.file_lock(workspace["contextDir"] / ".source-write.lock"))
        with transaction, hub.file_lock(workspace["contextDir"] / ".workcopy.lock"):
            latest = conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (row["record_id"],)).fetchone()
            if latest != row or target.resolve() != target or not target.is_file():
                raise ValueError("同步范围或源码已变化，请刷新后重试")
            stamp = hub.checkout_stamp(target) if discard else None
            current = hub.read_checkout_file(target)
            if payload.get("sourceHash") != _digest(current):
                raise ValueError("本地源码已变化，请重新核对")
            if not discard:
                if payload.get("export") is True:
                    return {"bytes": base64.b64encode(current).decode("ascii")}
                baseline = database_checkout.read(workspace, row)
                return {"content": decode_source(current)[0],
                        "baseContent": decode_source(baseline.content)[0] if baseline and baseline.version == (row["version_mac"] or "") else None}
            folder = target.parent
            allowed = {target.name, "meta.json"}
            scripts = folder / "scripts"
            if row["source_table"] == "page" and scripts.is_dir() and scripts.resolve() == scripts:
                if any(not file.is_file() or file.is_symlink() or file.suffix not in {".vm", ".js", ".sql"}
                       for file in scripts.iterdir()):
                    raise ValueError("页面脚本目录含有其他文件，请先移出后再清理")
                allowed.add("scripts")
            if any(child.name not in allowed or child.is_symlink() or child != scripts and not child.is_file()
                   for child in folder.iterdir()):
                raise ValueError("源码目录含有其他文件或链接，请先移出后再清理")
            identity = tuple(row[key] for key in ("source_layer", "scope_id", "project_id",
                                                   "source_table", "source_id", "fun_id"))
            hub.prepare_path(database_checkout._path(workspace, row), regular_file=True)
            hub.remove_source_path(folder, workspace, source_table=row["source_table"], expected_stamp=stamp)
            hub._remove_indexed_database_source(conn, identity, None, workspace)
            return {"state": "DISCARDED"}


def run(workspace, config, action, payload, *, include_write_artifacts=False, rebind_index_record=False,
        include_procedure_review=False, procedure_identity=None):
    result = _run(workspace, config, action, payload, include_write_artifacts=include_write_artifacts,
                  rebind_index_record=rebind_index_record, include_procedure_review=include_procedure_review,
                  procedure_identity=procedure_identity)
    # Look up signed versions outside both local source locks. Never expose historical
    # bodies to the caller, and revalidate the same candidate before dispatch.
    if "_snapshots" in result:
        from common.database_overwrite import review

        history = result.pop("_snapshots")
        if result["merge"]["state"] == "READY":
            review(workspace, config, result, payload["mergeSource"], history, payload.get("manualReview") is True)
        result["overwriteChecked"] = True
    return result


def _run(workspace, config, action, payload, *, include_write_artifacts, rebind_index_record,
         include_procedure_review, procedure_identity):
    if not isinstance(payload, dict):
        raise ValueError("需要明确的 DATABASE 源码身份")
    if "workspaceKey" in payload and payload["workspaceKey"] != workspace["workspaceKey"]:
        raise ValueError("DATABASE 源码工作区不一致，请在原工作区重新打开")
    undo_id = payload.get("undoOperationId")
    if "undoOperationId" in payload and (
            not isinstance(undo_id, str) or not re.fullmatch(r"[a-f0-9]{32}", undo_id)
            or payload.get("workspaceKey") != workspace["workspaceKey"] or not workspace.get("databaseCheckout")
            or action not in {"edit-preview", "edit-save"} or payload.get("pointer") or payload.get("design")
            or action == "edit-save" and not payload.get("candidateSourceHash")):
        raise ValueError("撤销需要原工作区、原操作编号和完整的已预览候选")
    record_id, source_id, source_path = (payload.get(key) for key in ("recordId", "sourceId", "sourcePath"))
    resolve_source_path = action == "edit-read" and "sourcePath" not in payload
    if procedure_identity is not None:
        if not resolve_source_path or not workspace.get("databaseCheckout") or "recordId" in payload or "sourceId" in payload:
            raise ValueError("仅支持按唯一身份首次读取 DATABASE checkout 过程函数")
    elif (type(record_id) is not int or record_id <= 0 or not isinstance(source_id, str) or not source_id
          or (not resolve_source_path and (not isinstance(source_path, str) or not source_path))):
        raise ValueError("需要明确的 DATABASE 源码身份")
    checkout = workspace.get("databaseCheckout")
    readonly_root = workspace["readonlyDir"].resolve()
    with hub.index_connection(workspace, action="workcopy-editor-target") as conn:
        if procedure_identity is not None:
            row = exact_procedure(conn, workspace["scopeId"], "database", *procedure_identity)
            record_id, source_id = row["record_id"], row["source_id"]
        else:
            row = conn.execute("""SELECT * FROM gusen_source_record WHERE scope_id=? AND provider='database'
                AND record_id=? AND source_id=? AND source_table IN ('page','procedure')""",
                               (workspace["scopeId"], record_id, source_id)).fetchone()
        indexed = None
        if row is not None and row["local_path"]:
            filename = "raw.json" if row["source_table"] == "page" else "source.vm"
            indexed = hub.ROOT / row["local_path"] / filename
        source = indexed.resolve() if indexed is not None else None
        if rebind_index_record and not resolve_source_path and source != readonly_root / source_path:
            # Synchronization may replace the row or reuse its number for another path.
            expected = (readonly_root / source_path).resolve()
            source_type = {"raw.json": "page", "source.vm": "procedure"}.get(expected.name)
            if (source_type and expected.is_relative_to(readonly_root)
                    and expected.relative_to(readonly_root).as_posix() == source_path):
                matches = conn.execute("""SELECT * FROM gusen_source_record
                    WHERE scope_id=? AND provider='database' AND source_id=? AND source_table=? AND local_path=?
                    LIMIT 2""", (workspace["scopeId"], source_id, source_type, hub._indexed_path(expected.parent))).fetchall()
                if len(matches) == 1:
                    row = matches[0]
                    indexed = hub.ROOT / row["local_path"] / expected.name
                    source = expected
        if source is None:
            raise ValueError("源码已移出当前工作区索引")
        if not source.is_relative_to(readonly_root):
            raise ValueError("源码路径与当前工作区索引不一致")
        indexed_path = source.relative_to(readonly_root)
        if not resolve_source_path and source_path != indexed_path.as_posix():
            raise ValueError("源码路径与当前工作区索引不一致，请从当前索引重新定位并读取源码")
        source_path = indexed_path.as_posix()
        is_page = row["source_table"] == "page"
        filename = indexed.name
        workcopy_root = workspace["workcopyDir"].resolve()
        target = workcopy_root / indexed_path
        if action == "create":
            if checkout:
                if not is_page or not target.is_file() or payload.get("baselineSourceHash") != _digest(_bytes(target)):
                    raise ValueError("请重新读取 checkout 中的 PAGE")
                return {"action": "EXISTS", "workspaceKey": workspace["workspaceKey"], "sourceId": source_id,
                        "sourcePath": source_path, "workcopyPath": str(target), "writeArtifacts": []}
            if (not is_page or source != indexed or readonly_root != workspace["readonlyDir"]
                    or workcopy_root != workspace["workcopyDir"]):
                raise ValueError("仅支持从登记目录下的普通 Readonly PAGE 创建 Workcopy")
            return _create_page_workcopy(conn, workspace, config, row, source, target, payload["baselineSourceHash"])
    if action in {"excluded-read", "excluded-discard"}:
        if (not checkout or indexed != source or target != source or row["record_id"] != record_id
                or row["status"] != "OUT_OF_SCOPE" or readonly_root != workspace["checkoutPath"]):
            raise ValueError("该源码已不属于移出范围的本地记录，请刷新后重试")
        return _excluded_source(workspace, row, target, action, payload)
    if row["status"] == "OUT_OF_SCOPE" and action in {
            "merge-preview", "merge-confirm", "revert-preview", "revert-confirm", "publish-preview", "publish-confirm"}:
        raise ValueError("该源码已移出谷神同步范围，请选择“处理已移出同步范围的源码”")
    pointer = payload.get("pointer", "")
    if not isinstance(pointer, str) or pointer and (not is_page or not pointer.startswith("/") or len(pointer) > 4096):
        raise ValueError("无效的源码分块路径")
    design = is_page and payload.get("design") is True
    editing = action in {"edit-preview", "edit-save"}
    saving = action == "edit-save"
    materialize = payload.get("materializeInheritedEvent") is True
    materialize_procedure = payload.get("materializeInheritedProcedure") is True
    procedure_view = payload.get("procedureSourceView")
    if (materialize_procedure or procedure_view is not None) and (
            not checkout or is_page or pointer or action not in {"edit-read", "edit-preview", "edit-save"}
            or procedure_view is not None and (action != "edit-read" or procedure_view not in {"product", "effective"})):
        raise ValueError("请选择一个 DATABASE checkout 过程函数")
    if materialize and (not is_page or design or not pointer or action not in {"edit-read", "edit-preview", "edit-save"}):
        raise ValueError("请选择一个 DATABASE PAGE 项目层继承事件")
    reviewing_publish = action in {"publish-preview", "publish-confirm"}
    reverting = action in {"revert-preview", "revert-confirm"}
    merging = action in {"merge-preview", "merge-confirm"}
    reapplying = action in {"reapply-preview", "reapply-confirm"}
    lock_version = saving or reviewing_publish or reverting or action == "merge-confirm" or checkout
    source_lock = hub.file_lock(workspace["contextDir"] / ".source-write.lock") if lock_version else nullcontext()
    copy_lock = hub.file_lock(workspace["contextDir"] / ".workcopy.lock") if lock_version else nullcontext()
    with source_lock, copy_lock:
        review_procedure = (include_procedure_review and checkout and not is_page and action == "edit-read"
                            and not materialize_procedure and procedure_view is None and not payload.get("offset"))
        if checkout:
            from common.source_store import require_recovered_checkout

            with hub.index_connection(workspace, action="database-checkout-target") as conn:
                require_recovered_checkout(conn, workspace)
                if procedure_identity is not None:
                    latest = exact_procedure(conn, workspace["scopeId"], "database", *procedure_identity)
                else:
                    latest = conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (row["record_id"],)).fetchone()
                if latest != row:
                    raise ValueError("DATABASE 源码已更新，请重新打开")
                if review_procedure:
                    calls = hub.procedure_call_flags(conn, row)
            if not target.is_file():
                raise ValueError("checkout 文件缺失，请检查工作区")
        if target.resolve() != target:
            raise ValueError("工作副本路径包含符号链接")
        if reverting:
            if indexed != source:
                raise ValueError("同步镜像路径包含符号链接")
            return _revert_workcopy(workspace, row, source_path, source, target, action, payload.get("reviewId"))
        if merging:
            if indexed != source:
                raise ValueError("同步镜像路径包含符号链接")
            return _merge_workcopy(workspace, row, source_path, source, target, action, payload)
        if reapplying:
            if not checkout:
                raise ValueError("重新应用上传差异仅适用于 DATABASE checkout")
            from common.database_checkout import reapply, require

            current = _bytes(target)
            baseline = require(workspace, row)
            if baseline.ancestor is not None:
                raise ValueError("请先处理该源码的同步冲突")
            candidate = reapply(workspace, row, current, payload.get("operationId"), payload.get("paths"))
            if candidate is None:
                return {"state": "CONFLICT"}
            if same_workcopy_source(row, current, candidate):
                return {"state": "CLEAN", "sourceHash": _digest(current)}
            if len(candidate) > page_editor.MAX_PAGE_BYTES:
                raise ValueError("重新应用的 PAGE 超过 4 MB 上限")
            review_id = _digest(json.dumps(
                [workspace["workspaceBinding"], source_path, row["version_mac"], payload["operationId"],
                 payload["paths"], _digest(current), _digest(candidate)], sort_keys=True,
            ).encode())
            if action == "reapply-preview":
                return {"state": "READY", "reviewId": review_id, "sourceHash": _digest(current),
                        "baseContent": decode_source(current)[0], "content": decode_source(candidate)[0]}
            if review_id != payload.get("reviewId") or current != _bytes(target):
                raise ValueError("源码或重新应用候选已变化，请重新审阅")
            hub.save_database_checkout_object(workspace, row, target, current, candidate, baseline=baseline)
            warning = record_workcopy_file_versions(workspace, source_id, target, {target: _digest(candidate)})
            op_receipt = _record_workcopy_operation(
                workspace, action="reapply-confirm", source_id=source_id, source_path=source_path,
                target=target, before_bytes=current, after_bytes=candidate,
                receipt_warning=warning or "",
            )
            return {"state": "APPLIED", "sourceHash": _digest(candidate), "path": str(target),
                    **_receipt_fields(op_receipt)}
        existing = target.is_file()
        if target.exists() and not existing:
            raise ValueError("工作副本目标不是文件")
        disk_content = _bytes(target if existing else source)
        current = disk_content
        if existing and source.is_file() and not checkout:
            _revision, original = workcopy_baseline(workspace, row, source_path, _digest(current), match_candidate=False)
            if original is not None and same_workcopy_source(row, current, original):
                mirror = _bytes(source)
                # Keep the saved PAGE hash when the underlying mirror has not changed.
                if not is_page or mirror != original:
                    current = mirror
        source_hash = _digest(current)
        text, file_format = decode_source(current)
        editable = True
        procedure_baseline = None
        original_inheritance = None
        current_inheritance = None
        product_hash = None
        if checkout and not is_page:
            from common.database_checkout import procedure_is_writable, procedure_product_hash, require

            procedure_baseline = require(workspace, row)
            editable = procedure_is_writable(workspace, row, source, procedure_baseline.content, allow_inherited=True)
            product = procedure_baseline.procedure_product
            product_text = product.decode("utf-8") if product is not None else None
            original_inheritance = project_inheritance(decode_source(procedure_baseline.content)[0], product_text)
            current_inheritance = project_inheritance(text, product_text)
            product_hash = procedure_product_hash(product) if product is not None else None
        result = {"workspaceKey": workspace["workspaceKey"], "recordId": row["record_id"], "sourcePath": source_path,
                  "sourceId": source_id, "sourceHash": source_hash, "editable": editable,
                  "workcopy": existing, "workcopyPath": str(target), "language": "json" if is_page else "guthon-gss"}
        if review_procedure:
            # Missing or stale local evidence is not proof that the function has no callers.
            flags = None
            if calls is not None and calls["source_hash"] == source_hash:
                flags = {key: bool(calls[key]) for key in ("incoming", "outgoing", "dynamic")}
            result["checkoutRuleFiles"] = checkout_rule_files(workspace, target)
            result["procedureReview"] = {
                "dataSourceId": row["data_source_id"], "funId": row["fun_id"],
                "matchesBaseline": current == procedure_baseline.content,
                "conflict": procedure_baseline.ancestor is not None,
                "inheritance": current_inheritance["status"], "indexedCalls": flags,
            }
        if (editing or action == "publish-confirm") and payload.get("sourceHash") != source_hash:
            raise ValueError("源码已发生变化，请保留修改并重新打开后比较")
        restore_marker = False
        if undo_id:
            # A later edit can produce the very same bytes. The operation, not just the hash,
            # must still own this file's single undo slot under both locks.
            original, undo_target, undo_current, undo_content = _checked_undo(workspace, source_path, undo_id)
            if (target != undo_target or current != undo_current
                    or _undo_row(workspace, original["objectIdentity"], target) != row):
                raise ValueError("撤销目标或索引已变化，请重新核对原操作")
            restored_baseline = _restore_materialization(workspace, row, original)
            if materialize_procedure != bool(restored_baseline and restored_baseline.materialized_from):
                raise ValueError("撤销候选的继承展开方式与原操作不一致")
            restore_marker = restored_baseline is not None and not materialize_procedure
        if procedure_view is not None:
            if original_inheritance["status"] != "ACTIVE" or not editable:
                raise ValueError("没有已核验的过程函数继承来源，请同步该过程包后重新查看")
            value = product_text if procedure_view == "product" else current_inheritance["effective"]
            if value is None:
                raise ValueError("当前项目源码的继承标记无效，请先核对源码差异")
            return {**result, "editable": False, "content": value,
                    "activeInheritance": current_inheritance["status"] == "ACTIVE"}
        if materialize_procedure:
            if (not editable or procedure_baseline.ancestor is not None or not product_text
                    or original_inheritance["status"] != "ACTIVE" or current_inheritance["status"] != "ACTIVE"
                    or current_inheritance["marker"] != original_inheritance["marker"]
                    or project_inheritance(product_text, None)["status"] != "INACTIVE"):
                raise ValueError("缺少可展开的产品源码或项目源码存在冲突，请先核对继承来源")
            if action == "edit-read":
                return {**result, "content": current_inheritance["effective"], "productHash": product_hash,
                        "controlFlowReviewRequired": not current_inheritance["materializable"]}
            if payload.get("expectedProductHash") != product_hash:
                raise ValueError("产品源码已变化，请重新展开并审阅")
            if not current_inheritance["materializable"] and payload.get("controlFlowConfirmed") is not True:
                raise ValueError("展开 return inherit() 前请核对项目控制流和返回值")
        if reviewing_publish:
            if (not existing or not row["source_alias_id"]
                    or (is_page and not row["system_id"])
                    or (not is_page and (not row["data_source_id"] or not row["fun_id"]))):
                raise ValueError("上传需要有精确身份的既有源码工作副本")
            compare_mirror = payload.get("compareMirror") is True
            if compare_mirror:
                if not source.is_file():
                    raise ValueError("当前同步镜像缺少源码，请先同步该节点")
                if not row["version_mac"] and not (checkout and is_page):
                    raise ValueError("当前同步镜像缺少版本，请先同步该节点")
                with hub.index_connection(workspace, action="workcopy-publish-target") as conn:
                    latest = conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (row["record_id"],)).fetchone()
                if latest is None or dict(latest) != dict(row):
                    raise ValueError("同步镜像已发生变化，请重新审阅")
                original = _upstream(workspace, row, source)
                baseline = {
                    "identity": source_identity(workspace, row),
                    "sourceVersion": row["version_mac"], "sourceHash": _digest(original),
                }
            else:
                baseline, original = workcopy_baseline(workspace, row, source_path, source_hash)
            if baseline is None:
                raise ValueError("工作副本没有可信基线；请导出旧改动并按当前同步镜像重新应用")
            baseline_text = decode_source(original)[0]
            identity = dict(baseline["identity"])
            page_type = None
            procedure_inheritance = None
            if is_page:
                models = [_page(value, source_id)[1] for value in (baseline_text, text)]
                before, after = (page_publication_model(without_verified_page_alias(model, identity["source_alias_id"]))
                                 for model in models)
                identity_fields = ("pageId", "pageType", "pageAliasId", "systemId", "mkId", "superPageId", "isProduct")
                if any(before.get(key) != after.get(key) for key in identity_fields):
                    raise ValueError("PAGE 工作副本修改了平台身份")
                page_type = str(before.get("pageType", ""))
                if not page_type:
                    raise ValueError("PAGE 工作副本缺少页面类型")
                if page_type == "0":
                    scripts = [model.get("compScript") for model in (before, after)]
                    if (any(not isinstance(script, str) or project_inheritance(script, None)["status"] != "INACTIVE"
                            for script in scripts)
                            or not same_json_value({**before, "compScript": scripts[1]}, after)):
                        raise ValueError("服务组件上传只支持非继承 compScript 正文")
                if same_page_workcopy(*models, identity["source_alias_id"]):
                    raise ValueError("没有 PAGE 内容变更可供上传审阅")
                baseline_text, text = (json.dumps(page_publication_model(model, comparable=False), ensure_ascii=False,
                                                  allow_nan=False, separators=(",", ":")) for model in models)
                if max(len(value.encode("utf-8")) for value in (baseline_text, text)) > page_editor.MAX_PAGE_BYTES:
                    raise ValueError("PAGE 超出上传大小限制")
                if page_type != "0":
                    conflicts = component_id_conflicts(models[1])
                    if conflicts:
                        details = [
                            f'{json.dumps(item["componentId"], ensure_ascii=False)}（{item["path"]}、{item["otherPath"]}）'
                            for item in conflicts[:5]
                        ]
                        if len(conflicts) > len(details):
                            details.append(f"另有 {len(conflicts) - len(details)} 处")
                        raise ValueError("PAGE 控件 ID 重复，处理后重新审阅：" + "；".join(details))
            else:
                if not editable:
                    raise ValueError("继承过程函数或来源不明的过程函数不能上传")
                if comparable_script(baseline_text) == comparable_script(text):
                    raise ValueError("没有正文变更可供上传审阅")
                if procedure_baseline is not None and original_inheritance["status"] == "ACTIVE":
                    if procedure_baseline.ancestor is not None:
                        raise ValueError("请先解决继承过程函数的本地源码冲突")
                    if current_inheritance.get("marker") == original_inheritance["marker"]:
                        mode = "preserve"
                    elif (current_inheritance["status"] == "INACTIVE"
                          and procedure_baseline.materialized_from == (_digest(procedure_baseline.content), product_hash)):
                        mode = "materialize"
                    else:
                        raise ValueError("继承标记或基线已变化，请先核对差异，再通过「查看继承源码」展开到项目源码")
                    procedure_inheritance = {"mode": mode, "productHash": product_hash}
                elif (project_inheritance(baseline_text, None)["status"] != "INACTIVE"
                      or project_inheritance(text, None)["status"] != "INACTIVE"):
                    raise ValueError("继承过程不在本期发布范围")
                if max(len(baseline_text.encode("utf-8")), len(text.encode("utf-8"))) > 196608:
                    raise ValueError("过程函数正文超过平台发布上限")
            binding = workspace["workspaceBinding"]
            origins = workspace["pageOrigins"]
            review = [identity, source_path, baseline["sourceVersion"], baseline["sourceHash"], source_hash,
                      binding, origins, compare_mirror]
            if procedure_inheritance:
                review.append(procedure_inheritance)
            if checkout:
                from common.database_checkout import require

                snapshot = require(workspace, row)
                review.extend((_digest(snapshot.history), _digest(snapshot.ancestor) if snapshot.ancestor is not None else None))
            review_id = _digest(json.dumps(review, sort_keys=True).encode())
            if action == "publish-confirm" and payload.get("reviewId") != review_id:
                raise ValueError("编辑基线或候选已变化，请重新审阅")
            merge = {}
            extra = {}
            if "mergeSource" in payload:
                from common.database_source_merge import merge_database_source

                remote = payload["mergeSource"]
                limit = page_editor.MAX_PAGE_BYTES if is_page else 196608
                if action != "publish-confirm" or not compare_mirror or not isinstance(remote, str) or len(remote.encode("utf-8")) > limit:
                    raise ValueError("三方合并需要经审阅的 Workcopy 和有效的谷神回读")
                if procedure_inheritance and comparable_script(remote) != comparable_script(baseline_text):
                    raise ValueError("继承过程的谷神项目正文已变化，请先同步该过程包后重新审阅")
                if not is_page and not procedure_inheritance and project_inheritance(remote, None)["status"] != "INACTIVE":
                    raise ValueError("谷神过程函数的继承关系已变化，请同步后重新审阅")
                ancestor, base = workcopy_baseline(workspace, row, source_path, source_hash)
                if checkout:
                    extra["_snapshots"] = snapshot.snapshots()
                    if snapshot.ancestor is not None:
                        extra["_snapshots"].insert(0, {"version": "共同基线", "content": decode_source(snapshot.ancestor)[0]})
                if ancestor is None:
                    merge = {"state": "NO_BASELINE"}
                elif procedure_inheritance or checkout and payload.get("manualReview") is True:
                    merge = {"state": "READY", "content": text, "baseHash": ancestor["sourceHash"],
                             "baseVersion": ancestor["sourceVersion"]}
                else:
                    base_text = decode_source(base)[0]
                    if is_page:
                        base_text, _, _ = _page(base_text, source_id)
                        remote, _, _ = _page(remote, source_id)
                    merged, conflicts = merge_database_source(base_text, text, remote, page_type=page_type,
                                                               page_alias=identity["source_alias_id"])
                    merge = {"baseHash": ancestor["sourceHash"], "baseVersion": ancestor["sourceVersion"]}
                    if conflicts:
                        merge.update(state="CONFLICT", conflicts=conflicts[:100], conflictCount=len(conflicts))
                    elif len(merged.encode("utf-8")) > limit:
                        raise ValueError("合并候选超过源码上传大小限制")
                    else:
                        merge.update(state="READY", content=merged)
            empty_base = (checkout and not is_page and row["status"] == "EMPTY_CONTENT" and original == b""
                          and row["version_mac"] and row["version_mac"] == baseline["sourceVersion"])
            return {**result, "reviewId": review_id, "databaseIdentity": identity,
                    "workspaceBinding": binding, "pageOrigins": origins,
                    "uploadOrigin": workspace["sourceUpload"]["origin"], "databaseBaseVersion": baseline["sourceVersion"],
                    "baseContent": baseline_text, "content": text, "compareMirror": compare_mirror,
                    **({"emptyBaseVersion": row["version_mac"]} if empty_base else {}),
                    **({"procedureInheritance": procedure_inheritance} if procedure_inheritance else {}),
                    **({"requiresOverwriteCheck": True} if checkout else {}), **extra,
                    **({"merge": merge} if merge else {}),
                    **({"pageType": page_type} if is_page else {})}
        if is_page:
            projected, data, wrapped = _page(text, source_id)
            if action == "edit-read" and payload.get("resolveDefaultFragment") is True:
                default_fragment = (
                    {"pointer": "/compScript", "language": "guthon-gss"}
                    if str(data.get("pageType")) == "0" else None
                )
                return {**result, "defaultFragment": default_fragment}
        if action == "edit-comparison":
            if not is_page or payload.get("publicationDiff") is True:
                use_edit_baseline = existing and payload.get("compareMirror") is not True
                baseline, original = workcopy_baseline(workspace, row, source_path, source_hash) if use_edit_baseline else (None, None)
                before = original if baseline else (_upstream(workspace, row, source) if source.is_file() else None)
                original = decode_source(before)[0] if before is not None else None
                changed = before is not None and before != current
                format_page = is_page and payload.get("pageSnapshots") is not True
                if is_page:
                    if original is not None:
                        original, previous, _ = _page(original, source_id)
                        changed = not same_page_workcopy(previous, data, row["source_alias_id"])
                        if format_page:
                            original = json.dumps(previous, ensure_ascii=False, sort_keys=True, indent=4) + "\n"
                    text = json.dumps(data, ensure_ascii=False, sort_keys=True, indent=4) + "\n" if format_page else projected
                return {**result, "available": before is not None, "trustedBaseline": baseline is not None,
                        "changed": changed,
                        **({"baseHash": _digest(before)} if before is not None else {}),
                        "baseContent": original, "content": text, "formattedPage": format_page}
            if not design or payload.get("sourceHash") != source_hash:
                raise ValueError("PAGE 已变化，请重新打开后比较")
            from common.database_page_fields import field_batches

            base = _upstream(workspace, row, source)
            _base_text, base_data, _wrapped = _page(decode_source(base)[0], source_id)
            base_hash = _digest(base)
            if "fieldBatchPointer" in payload:
                if payload.get("baseRevision") != base_hash:
                    raise ValueError("DATABASE 只读基线已变化，请重新比较")
                for item, batch in field_batches(base_data, data):
                    if item["pointer"] == payload["fieldBatchPointer"]:
                        clipboard = json.dumps(batch, ensure_ascii=False, allow_nan=False)
                        if len(clipboard.encode("utf-8")) > page_editor.MAX_PAGE_BYTES:
                            raise ValueError("字段改动超过剪贴板导入上限")
                        return {**result, "clipboard": clipboard}
                raise ValueError("没有可复制的字段改动，请重新比较")
            before, after = (normalize_page_script_format(without_verified_page_alias(model, row["source_alias_id"]))
                             for model in (base_data, data))
            changes = compare_pages(before, after, equal=same_database_page_value)
            return {**result, "available": True, "baseRevision": base_hash[:12], "fieldBaseHash": base_hash,
                    "fieldBatches": [item for item, _batch in field_batches(base_data, data)],
                    "changes": changes, "formatOnly": base != current and not changes["total"]}
        if design and not editing:
            return {**result, "sourceText": projected, "model": page_editor.describe(projected),
                    "editToken": source_hash}
        fragment = None
        display_content = None
        if pointer:
            for field in extract_page_scripts(data, include_empty_inherited=materialize):
                if field.json_pointer == pointer:
                    fragment = field.original_value
                    display_content = field.effective_value
                    result.update(language={"js":"javascript","sql":"sql"}.get(field.script_type,"guthon-gss"),
                                  editable=project_inheritance(fragment, None)["status"] == "INACTIVE")
                    break
            else:
                collections = extract_page_fields(data, include_buttons=True, include_content=False)
                if not any(field["json_pointer"] == pointer for field in collections):
                    raise ValueError("当前 PAGE 中无法定位该分块")
                fragment = pointer_value(data, pointer)
        if materialize:
            # An explicit override creates project source. The ordinary inherited fragment stays read-only.
            if not existing or not isinstance(fragment, str) or pointer.rsplit("/", 2)[-2] not in {"pageEvents", "serviceEvents"}:
                raise ValueError("展开继承仅适用于已有 Workcopy 的项目事件")
            product_pointer, product = inherited_page_script(data, pointer)
            projection = project_inheritance(fragment, product)
            if not projection["materializable"] or project_inheritance(product, None)["status"] != "INACTIVE":
                raise ValueError("产品来源或继承控制流不能安全展开")
            _, mirror, _ = _page(decode_source(_upstream(workspace, row, source))[0], source_id)
            original_pointer = baseline_pointer(mirror, data, pointer)
            if original_pointer is None or inherited_page_script(mirror, original_pointer)[1] != product:
                raise ValueError("同步基线的产品层与 Workcopy 不一致，请先比较来源")
            product_hash = _digest(product.encode("utf-8"))
            result.update(editable=True, projectContent=fragment, productPointer=product_pointer,
                          productContent=product, productHash=product_hash)
            if editing:
                if payload.get("expectedProductHash") != product_hash:
                    raise ValueError("继承事件产品来源校验失败，请重新读取")
                candidate_event = payload.get("content")
                if not isinstance(candidate_event, str) or project_inheritance(candidate_event, None)["status"] != "INACTIVE":
                    raise ValueError("项目覆盖需要明确的事件源码")
                if saving and not payload.get("candidateSourceHash"):
                    raise ValueError("请先预览继承事件再保存")
        if not editing:
            content = projected if is_page else text
            if is_page and not pointer and payload.get("formatPage") is True:
                content = json.dumps(data, ensure_ascii=False, sort_keys=True, indent=4) + "\n"
            if pointer:
                content = display_content if isinstance(fragment, str) else json.dumps(fragment, ensure_ascii=False, indent=2)
            if payload.get("includeLineChanges") is True:
                result["lineChanges"] = []
                if existing:
                    try:
                        original = _upstream(workspace, row, source)
                        if original != current:
                            baseline = decode_source(original)[0]
                            if is_page:
                                baseline, base_data, _ = _page(baseline, source_id)
                                if pointer:
                                    old_pointer = baseline_pointer(base_data, data, pointer)
                                    value = pointer_value(base_data, old_pointer) if old_pointer is not None else None
                                    if isinstance(fragment, str):
                                        baseline = (resolve_inherited_script(value, inherited_page_script(base_data, old_pointer)[1])
                                                    if isinstance(value, str) else "")
                                    elif same_database_page_value(normalize_page_script_format(value),
                                                                  normalize_page_script_format(fragment)):
                                        baseline = content
                                    else:
                                        baseline = json.dumps(value, ensure_ascii=False, indent=2) if value is not None else ""
                            result["lineChanges"] = _changed_lines(baseline, content)
                    except (OSError, ValueError) as error:
                        result["lineChangesDiagnostic"] = f"无法读取 DATABASE 只读基线：{error}"
            return {**result, "content": content}

        if not result["editable"]:
            raise ValueError("继承脚本只读" if is_page else "继承过程函数或来源不明的过程函数只读")
        if design:
            candidate = page_editor.apply_operations(projected, payload.get("operations"))
        else:
            candidate = payload.get("content")
            if not isinstance(candidate, str) or len(candidate.encode("utf-8")) > page_editor.MAX_PAGE_BYTES:
                raise ValueError("需要有效的源码文本")
            if pointer:
                replacement = candidate if isinstance(fragment, str) else json.loads(candidate)
                if isinstance(fragment, list) and not isinstance(replacement, list):
                    raise ValueError("按钮和字段集合必须是 JSON 数组")
                candidate = replace_json_value(projected, pointer, replacement, expected=fragment)
        if is_page:
            _page(candidate, source_id)
            candidate = json.dumps(candidate, ensure_ascii=False) if wrapped else candidate
        elif checkout:
            candidate_inheritance = project_inheritance(candidate, product_text)
            if materialize_procedure:
                if candidate_inheritance["status"] != "INACTIVE" or not candidate.strip():
                    raise ValueError("展开后的项目实现必须包含正文并移除活动继承标记")
            elif restore_marker:
                if (current_inheritance["status"] != "INACTIVE" or candidate_inheritance["status"] != "ACTIVE"
                        or candidate_inheritance["marker"] != original_inheritance.get("marker")
                        or payload.get("expectedProductHash") != product_hash):
                    raise ValueError("撤销候选与原项目继承标记或产品源码不一致")
                if not candidate_inheritance["materializable"] and payload.get("controlFlowConfirmed") is not True:
                    raise ValueError("恢复 return inherit() 前请核对项目控制流和返回值")
            elif (candidate_inheritance["status"] != current_inheritance["status"]
                  or candidate_inheritance.get("marker") != current_inheritance.get("marker")
                  or candidate_inheritance["status"] not in {"ACTIVE", "INACTIVE"}):
                raise ValueError("请保留继承标记，或从「查看继承源码」显式展开到项目源码")
        encoded = encode_source_exact(candidate, file_format)
        if undo_id and encoded != undo_content:
            raise ValueError("撤销候选与原操作保存前的完整正文不一致")
        if len(encoded) > page_editor.MAX_PAGE_BYTES:
            raise ValueError("保存结果超过源码编辑器的 4 MB 上限")
        candidate_hash = _digest(encoded)
        if action == "edit-preview":
            return {**result, "candidateSourceHash": candidate_hash}
        if "candidateSourceHash" in payload and payload["candidateSourceHash"] != candidate_hash:
            raise ValueError("保存内容与 Workcopy 预览哈希不一致")
        if candidate_hash == source_hash:
            return result
        if checkout:
            basis = (_digest(procedure_baseline.content), product_hash) if materialize_procedure else None
            updated = replace(procedure_baseline, materialized_from=basis) if materialize_procedure or restore_marker else None
            hub.save_database_checkout_object(workspace, row, target, disk_content, encoded,
                                              baseline=procedure_baseline, updated=updated)
            warning = record_workcopy_file_versions(workspace, source_id, target, {target: candidate_hash})
            op_receipt = _record_workcopy_operation(
                workspace, action="undo" if undo_id else "edit-save", source_id=source_id, source_path=source_path,
                target=target, before_bytes=disk_content, after_bytes=encoded,
                materialized_from=procedure_baseline.materialized_from if restore_marker else None,
                materialized_to=basis, undone_operation_id=undo_id,
                receipt_warning=warning or "",
            )
            return {**result, "sourceHash": candidate_hash, "path": str(target),
                    **_receipt_fields(op_receipt),
                    **({"writeArtifacts": []} if include_write_artifacts else {})}
        metadata = {**dict(row), "workspaceKey": workspace["workspaceKey"]}
        folder = target.parent
        archive = folder / hub.WORK_COPY_META_FILE
        if archive.exists():
            if archive.is_symlink():
                raise ValueError("工作副本元数据路径包含符号链接")
            previous = hub._work_copy_metadata(folder)
            if previous.get("workspaceKey") != workspace["workspaceKey"] or previous.get("source_id") != source_id:
                raise ValueError("工作副本元数据与打开的对象不一致")
        capture = None
        if row["version_mac"] and source.is_file() and current == _bytes(source):
            with hub.index_connection(workspace, action="workcopy-editor-baseline") as conn:
                latest = conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (row["record_id"],)).fetchone()
            if latest is None or dict(latest) != dict(row):
                raise ValueError("同步镜像已发生变化，请重新打开后保存")
            capture = current
        workcopy_baseline(workspace, row, source_path, source_hash, capture=capture, candidate_hash=candidate_hash)
        artifact_hashes = {}
        if folder.exists():
            if _bytes(target if existing else source) != disk_content:
                raise ValueError("保存前源码发生变化，请重新核对")
            if not archive.exists():
                hub._write_work_copy_metadata(folder, metadata, source.parent, "mirror")
                artifact_hashes[archive] = _digest(archive.read_bytes())
            atomic_bytes(target, encoded)
            new_paths = {target} if not existing else set()
        else:
            folder.parent.mkdir(parents=True, exist_ok=True)
            with TemporaryDirectory(dir=folder.parent, prefix=".workcopy-save-") as temporary:
                staged = Path(temporary) / "source"
                shutil.copytree(source.parent, staged, ignore=shutil.ignore_patterns(".svn"))
                hub._write_work_copy_metadata(staged, metadata, source.parent, "mirror")
                atomic_bytes(staged / filename, encoded)
                for file in staged.rglob("*"):
                    if (file != staged / filename and file.name in {hub.WORK_COPY_META_FILE, "meta.json", "raw.json"}
                            and file.is_file()):
                        artifact_hashes[folder / file.relative_to(staged)] = _digest(file.read_bytes())
                if folder.exists() or _digest(_bytes(source)) != source_hash:
                    raise ValueError("保存前源码或工作副本发生变化，请重新核对")
                os.rename(staged, folder)
            new_paths = {file for file in folder.rglob("*") if file.is_file()}
        if include_write_artifacts:
            result["writeArtifacts"] = [
                {"path": str(file), "sourceHash": _digest(file.read_bytes())} for file in sorted(artifact_hashes)
            ]
        warning = record_workcopy_file_versions(workspace, source_id, target, {**artifact_hashes, target: candidate_hash})
        if warning:
            result["receiptWarning"] = warning
    hub._auto_add_work_copy(config, folder, new_paths)
    return {**result, "sourceHash": candidate_hash, "workcopy": True, "path": str(target)}
