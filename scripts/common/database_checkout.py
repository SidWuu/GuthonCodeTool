"""Per-object DATABASE baselines and three-way updates of the single checkout."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import re
import zlib

from common.database_source_merge import merge_database_source
from common.database_source_publish import same_workcopy_source
from common.persistence import atomic_bytes
from common.source_format import decode_source, encode_source_exact


@dataclass(frozen=True)
class Baseline:
    version: str
    content: bytes
    ancestor: bytes | None = None
    publication_id: str = ""
    procedure_product: bytes | None = None
    materialized_from: tuple[str, str] | None = None
    history: bytes = b""  # Compressed separately; ordinary reads need only the current revision.

    def snapshots(self):
        if not self.history:
            return []
        try:
            items = json.loads(zlib.decompress(self.history))
            if not isinstance(items, list) or not all(
                isinstance(item, dict) and isinstance(item.get("content"), str)
                and isinstance(item.get("version"), str) for item in items
            ):
                raise ValueError()
            return items
        except (zlib.error, ValueError) as error:
            raise ValueError("DATABASE 基线历史损坏，请保留本地修改并核对备份") from error

    def advance_history(self, incoming, local):
        if self.content == incoming:
            return self.history
        # Keep the draft's original upstream even across several intervening syncs.
        history = self.snapshots()
        original = next((item for item in history if item.get("editing")), None)
        current = {"version": self.version, "content": decode_source(self.content)[0]}
        for item in history:
            item.pop("editing", None)
        if local is not None and local != self.content and local != incoming:
            (original or current)["editing"] = True
        history.insert(0, current)
        kept = history[:3]
        if original and original.get("editing") and original not in kept:
            kept.append(original)
        return zlib.compress(json.dumps(kept, ensure_ascii=False).encode())


def procedure_product_hash(product: bytes) -> str:
    """Keep the product hash stable across native and source database line endings."""
    return hashlib.sha256(product.replace(b"\r\n", b"\n").replace(b"\r", b"\n")).hexdigest()


def baseline_root(workspace):
    return workspace["contextDir"] / "database-checkout" / "baselines"


def _path(workspace, row):
    identity = [workspace["workspaceKey"], row["source_table"], row["source_id"], row["fun_id"] or ""]
    key = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
    path = baseline_root(workspace) / (key + ".zlib")
    if path.resolve() != path:
        raise ValueError("DATABASE 基线路径包含链接")
    return path


def read(workspace, row):
    path = _path(workspace, row)
    try:
        # Older clients read the first zlib member and ignore the optional history.
        stream = zlib.decompressobj()
        payload = stream.decompress(path.read_bytes())
        if not stream.eof:
            raise ValueError("DATABASE 基线不完整，请核对同步记录")
    except FileNotFoundError:
        return None
    header, _, content = payload.partition(b"\n")
    version, size, has_ancestor, publication_id, *procedure = json.loads(header)
    product_size, materialized = procedure or (None, None)
    source_size = len(content) if product_size is None else len(content) - product_size
    if not 0 <= size <= source_size <= len(content):
        raise ValueError("DATABASE 基线正文无效")
    return Baseline(version, content[:size], content[size:source_size] if has_ancestor else None, publication_id,
                    content[source_size:] if product_size is not None else None,
                    tuple(materialized) if materialized else None, stream.unused_data)


def write(workspace, row, baseline):
    from common.source_store import prepare_path, record_checkout_versions

    path = _path(workspace, row)
    content = baseline.content
    header = [baseline.version, len(content), baseline.ancestor is not None, baseline.publication_id]
    product = baseline.procedure_product
    if product is not None or baseline.materialized_from is not None:
        header.extend((len(product) if product is not None else None, baseline.materialized_from))
    payload = json.dumps(header).encode() + b"\n" + content + (baseline.ancestor or b"") + (product or b"")
    prepare_path(path, regular_file=True)
    atomic_bytes(path, zlib.compress(payload) + baseline.history)
    record_checkout_versions([path])


def require(workspace, row):
    baseline = read(workspace, row)
    if baseline is None or baseline.version != (row["version_mac"] or ""):
        raise ValueError("缺少与索引版本一致的 DATABASE 基线，请先更新源码")
    return baseline


def procedure_is_writable(workspace, row, path, baseline, *, allow_inherited=False):
    """Verify the registered project source, including product provenance for controlled edits."""
    from common.legacy_source_read import _source_metadata

    metadata = _source_metadata(path)
    return (
        metadata.get("workspaceKey") == workspace["workspaceKey"]
        and all(metadata.get(field) == row[field] for field in ("source_table", "source_id", "fun_id", "change_key"))
        and metadata.get("source_content_hash") == hashlib.sha256(baseline).hexdigest()
        and (metadata.get("source_inheritance") == "INACTIVE"
             or allow_inherited and metadata.get("source_inheritance") == "ACTIVE"
             and require(workspace, row).procedure_product is not None)
    )


def merge(row, base, local, incoming):
    """Return the merged working bytes, or None when edits overlap."""
    if same_workcopy_source(row, local, base):
        return incoming
    if same_workcopy_source(row, incoming, base) or same_workcopy_source(row, local, incoming):
        return local

    from common.database_workcopy_edit import _page

    before, current, after = (decode_source(item)[0] for item in (base, local, incoming))
    _, file_format = decode_source(local)
    page_type = None
    wrapped = False
    if row["source_table"] == "page":
        try:
            before, _, _ = _page(before, row["source_id"])
            current, model, wrapped = _page(current, row["source_id"])
            after, _, _ = _page(after, row["source_id"])
        except ValueError:
            return None
        page_type = str(model.get("pageType", ""))
        if not page_type:
            return None
    merged, conflicts = merge_database_source(
        before, current, after, page_type=page_type, page_alias=row["source_alias_id"],
    )
    if conflicts:
        return None
    if wrapped:
        merged = json.dumps(merged, ensure_ascii=False)
    elif page_type is None:
        merged = merged.replace("\n", file_format["newline"])
        if file_format["trailingNewline"]:
            merged += file_format["newline"]
    return encode_source_exact(merged, file_format)


def reconcile(workspace, row, previous, local, incoming, publication_id="", reviewed=None, submitted=None,
              *, procedure_product=None, migrating_expanded_source=False):
    """Record actual upstream bytes and preserve only outstanding local changes."""
    baseline = read(workspace, row)
    version = row.get("version_mac") or ""
    ancestor = None
    materialized_from = baseline.materialized_from if baseline is not None else None
    if local is None:
        if baseline is not None and baseline.content and previous is not None:
            raise ValueError("已登记的 DATABASE 源码文件缺失，请先恢复该文件")
        working = incoming
    elif baseline is None or previous is not None and baseline.version != previous["version_mac"]:
        if local != incoming:
            raise ValueError("目标文件已存在且缺少可信基线，请先检查 checkout")
        working = incoming
    elif publication_id and baseline.publication_id != publication_id:
        # A preflight merge can make the sent text differ from the reviewed local file.
        # Apply edits since review to the sent text, then reconcile the actual save.
        after_review = merge(row, reviewed, local, submitted)
        working = None if after_review is None else merge(row, submitted, after_review, incoming)
        ancestor = reviewed if after_review is None else submitted
        if working is None and after_review is not None:
            local = after_review
        materialized_from = None
    elif migrating_expanded_source and not same_workcopy_source(row, baseline.content, local):
        # Edits against the old expanded view need to be applied to project source explicitly.
        ancestor = baseline.ancestor if baseline.ancestor is not None else baseline.content
        working = None
    elif (procedure_product is not None and baseline.ancestor is not None and baseline.content == incoming
          and not same_workcopy_source(row, local, incoming)):
        ancestor = baseline.ancestor
        working = None
    else:
        ancestor = baseline.ancestor if baseline.ancestor is not None else baseline.content
        working = merge(row, ancestor, local, incoming)
        if baseline.content == incoming and baseline.version == version:
            publication_id = baseline.publication_id
    history = baseline.advance_history(incoming, working if working is not None else local) if baseline and previous is not None else b""
    write(workspace, row, Baseline(version, incoming, ancestor if working is None else None, publication_id,
                                  procedure_product, materialized_from, history))
    return local if working is None else working


def reapply(workspace, row, local, operation_id, paths):
    """Build a candidate from selected, previously verified PAGE readback differences."""
    from common.database_source_merge import PAGE_IDENTITY_FIELDS
    from common.database_source_publish import source_identity
    from common.database_workcopy_edit import _page
    from common.page_comparison import baseline_pointer, same_database_page_value
    from common.page_projection import json_pointer, pointer_parts, pointer_value
    from common.page_structure import delete_value, set_value

    if (row["source_table"] != "page" or row["status"] == "OUT_OF_SCOPE"
            or not isinstance(operation_id, str) or not re.fullmatch(r"[a-f0-9]{64}", operation_id)
            or not isinstance(paths, list) or not 0 < len(paths) <= 24
            or any(not isinstance(path, str) or not path.startswith("/") or len(path) > 384 for path in paths)):
        raise ValueError("请选择一个已核验的 PAGE 上传记录和所需差异")
    key = hashlib.sha256(f'{workspace["workspaceKey"]}\n{operation_id}'.encode()).hexdigest()
    root = workspace["spaceRoot"] / "nexus" / "bridge" / "database-publication"
    files = [root / f"{key}.json.{suffix}" for suffix in ("verified", "evidence", "accepted")]
    if any(path.resolve() != path for path in files):
        raise ValueError("上传回执路径包含链接")
    record, proof, accepted = (json.loads(path.read_text(encoding="utf-8")) for path in files)
    identity = {**source_identity(workspace, row), "workspaceBinding": workspace["workspaceBinding"]}
    if (record["operationId"] != operation_id or record["state"] != "SAVED_WITH_DIFFERENCES"
            or record["databaseIdentity"] != identity or record["workspaceKey"] != workspace["workspaceKey"]
            or not proof.get("contentHash") or proof["version"] != record["platformVersion"]
            or accepted.get("version") != proof["version"]):
        raise ValueError("原上传回执的对象、来源或保存版本与当前项目不符")
    if len(set(paths)) != len(paths):
        raise ValueError("所选上传差异路径重复")
    source_id = row["source_id"]
    _, candidate, _ = _page(record["submittedContent"], source_id)
    _, actual, _ = _page(proof["content"], source_id)
    text, file_format = decode_source(local)
    output, current, wrapped = _page(text, source_id)
    missing = object()
    for path in paths:
        parts = pointer_parts(path)
        name = parts[-1]
        if parts[0] in PAGE_IDENTITY_FIELDS or name in {"id", "guid", "fieldId", "fdId", "tbId"}:
            raise ValueError("平台身份差异请从 PAGE 编辑器核对")
        parent_path = json_pointer(parts[:-1])
        actual_parent = pointer_value(actual, parent_path)
        if not isinstance(actual_parent, dict):
            raise ValueError("集合成员差异请从 PAGE 编辑器核对")
        submitted_path = baseline_pointer(candidate, actual, parent_path, native_only=True)
        current_path = baseline_pointer(current, actual, parent_path, native_only=True)
        if submitted_path is None or current_path is None:
            return None
        submitted_parent = pointer_value(candidate, submitted_path)
        current_parent = pointer_value(current, current_path)
        if not isinstance(submitted_parent, dict) or not isinstance(current_parent, dict):
            return None
        desired = submitted_parent.get(name, missing)
        previous = actual_parent.get(name, missing)
        saved = current_parent.get(name, missing)
        # Historical receipts list only a bounded summary. Check the recorded
        # bodies directly so a later important difference can still be selected.
        if same_database_page_value(desired, previous):
            raise ValueError("所选路径不属于该次已核验的上传差异")
        if any(isinstance(value, (dict, list)) for value in (previous, desired, saved)):
            raise ValueError("PAGE 结构差异请从 PAGE 编辑器核对")
        if same_database_page_value(saved, desired):
            continue
        if not same_database_page_value(saved, previous):
            return None
        target = json_pointer([*pointer_parts(current_path), name])
        output = delete_value(output, target) if desired is missing else set_value(output, target, desired)
    if wrapped:
        output = json.dumps(output, ensure_ascii=False)
    return encode_source_exact(output, file_format)
