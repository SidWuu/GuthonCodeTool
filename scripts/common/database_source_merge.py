"""Merge DATABASE Workcopy changes against a synchronized or native source."""

import json

from common.database_source_publish import page_publication_model, without_verified_page_alias
from common.inheritance import project as project_inheritance
from common.page_comparison import same_database_page_value, same_json_value
from common.page_layout import component_id_conflicts
from common.page_merge import merge_page_models, merge_script
from common.page_projection import json_pointer, normalize_page_script_format

_MISSING = object()
PAGE_IDENTITY_FIELDS = ("pageId", "pageType", "pageAliasId", "systemId", "mkId", "superPageId", "isProduct")


def merge_database_source(base, local, remote, *, page_type=None, page_alias="", workcopy_alias=""):
    conflicts = []
    if page_type is None:
        states = [project_inheritance(value, "") for value in (base, local, remote)]
        statuses = {state["status"] for state in states}
        if statuses != {"INACTIVE"}:
            markers = {state.get("marker") for state in states}
            if statuses != {"ACTIVE"} or len(markers) != 1 or not next(iter(markers)):
                return None, [{"path": "", "kind": "inheritance"}]
            # All three versions share the identical active inheritance marker;
            # allow non-overlapping 3-way merge only if the marker itself survives intact.
            merged = merge_script(base, local, remote, "", conflicts, procedure=True)
            if conflicts or merged is None:
                return None, conflicts or [{"path": "", "kind": "inheritance"}]
            merged_state = project_inheritance(merged, "")
            if merged_state["status"] != "ACTIVE" or merged_state.get("marker") != next(iter(markers)):
                return None, [{"path": "", "kind": "inheritance"}]
            return merged, []
        merged = merge_script(base, local, remote, "", conflicts, procedure=True)
        return (None if conflicts else merged), conflicts

    same_value = same_database_page_value if page_alias is None else same_json_value

    def _equal(left, right):
        if left is _MISSING or right is _MISSING:
            return left is right
        return same_value(left, right)

    models = [json.loads(value) for value in (base, local, remote)]
    projected = [page_publication_model(without_verified_page_alias(value, workcopy_alias), page_alias=page_alias)
                 for value in models]
    if page_alias is None:
        projected = [normalize_page_script_format(value) for value in projected]
    if any(str(value.get("pageType")) != page_type for value in models):
        return None, [{"path": "/pageType", "kind": "identity"}]
    if page_type == "0":
        scripts = [value.get("compScript") for value in models]
        if any(not isinstance(value, str) or project_inheritance(value, None)["status"] != "INACTIVE" for value in scripts):
            return None, [{"path": "/compScript", "kind": "inheritance"}]
        if page_alias is None and not _equal({**projected[0], "compScript": projected[1]["compScript"]}, projected[1]):
            return None, [{"path": "", "kind": "value"}]
        merged = {**models[2], "compScript": merge_script(*scripts, "/compScript", conflicts)}
    else:
        merged, conflicts = merge_page_models(models, projected, equal=same_value)
        if not conflicts:
            conflicts = component_id_conflicts(merged)
    if not conflicts:
        checked = page_publication_model(without_verified_page_alias(merged, workcopy_alias), page_alias=page_alias)
        for key in PAGE_IDENTITY_FIELDS:
            if not _equal(checked.get(key, _MISSING), projected[2].get(key, _MISSING)):
                conflicts.append({"path": json_pointer((key,)), "kind": "identity"})
    return (None if conflicts else json.dumps(merged, ensure_ascii=False, separators=(",", ":"), allow_nan=False)), conflicts
