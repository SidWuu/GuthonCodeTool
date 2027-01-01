"""Three-way PAGE model merge using verified comparison projections."""

import heapq
import json

from common.inheritance import project as project_inheritance
from common.page_comparison import member_identity
from common.page_projection import comparable_script, is_script_key, json_pointer
from common.source_merge import merge_text

_MISSING = object()


def _keys(items, *, native_only):
    def identity(value):
        key = member_identity(value, native_only=native_only)
        if key is None and isinstance(value, dict) and value.get("fdId"):
            return "datasource:" + json.dumps([value.get("tbId"), value["fdId"]], ensure_ascii=False)
        return key

    keys = [identity(item) for item in items]
    return keys if all(keys) and len(set(keys)) == len(keys) else None


def _merge_order(base, local, remote, members):
    surviving_base = set(base) & members
    orders = [[key for key in order if key in surviving_base] for order in (base, local, remote)]
    if orders[1] == orders[0]:
        agreed = orders[2]
    elif orders[2] in (orders[0], orders[1]):
        agreed = orders[1]
    else:
        return None

    # Keep the accepted order of existing members. Additions retain their
    # neighbours in both snapshots, with native order as the tie breaker.
    priority = {key: i for i, key in enumerate(dict.fromkeys(remote + local + base))}
    links = {key: set() for key in members}
    incoming = dict.fromkeys(members, 0)
    for order in (agreed, remote, local):
        ordered = [key for key in order if key in members]
        for left, right in zip(ordered, ordered[1:]):
            if order is not agreed and left in surviving_base and right in surviving_base:
                continue
            if right not in links[left]:
                links[left].add(right)
                incoming[right] += 1
    heap = [(priority[key], key) for key in members if incoming[key] == 0]
    heapq.heapify(heap)
    result = []
    while heap:
        _, key = heapq.heappop(heap)
        result.append(key)
        for follower in links[key]:
            incoming[follower] -= 1
            if incoming[follower] == 0:
                heapq.heappush(heap, (priority[follower], follower))
    return result if len(result) == len(members) else None


def merge_script(base, local, remote, path, conflicts, *, procedure=False):
    if procedure:
        base, local, remote = (comparable_script(value) for value in (base, local, remote))
    else:
        base, local, remote = (value.replace("\r\n", "\n") for value in (base, local, remote))
    if local == base or local == remote:
        return remote
    if remote == base:
        return local
    if any(project_inheritance(value, None)["status"] != "INACTIVE" for value in (base, local, remote)):
        states = [project_inheritance(value, "") for value in (base, local, remote)]
        statuses = {state["status"] for state in states}
        markers = {state.get("marker") for state in states}
        if not (procedure and statuses == {"ACTIVE"} and len(markers) == 1 and next(iter(markers))):
            conflicts.append({"path": path, "kind": "inheritance"})
            return remote
        lines = []
        result = merge_text(base, local, remote, lines)
        if result is None:
            conflicts.append({"path": path, "kind": "script", "lines": lines})
            return remote
        merged_state = project_inheritance(result, "")
        if merged_state["status"] != "ACTIVE" or merged_state.get("marker") != next(iter(markers)):
            conflicts.append({"path": path, "kind": "inheritance"})
            return remote
        return result
    lines = []
    result = merge_text(base, local, remote, lines)
    if result is None:
        conflicts.append({"path": path, "kind": "script", "lines": lines})
        return remote
    return result


def merge_page_models(models, projected, *, equal, native_only=False):
    """Merge original values using comparison models with the same member positions."""
    conflicts = []

    def _equal(left, right):
        if left is _MISSING or right is _MISSING:
            return left is right
        return equal(left, right)

    def merge_node(base, local, remote, path=()):
        old, old_key = base
        draft, draft_key = local
        live, live_key = remote
        if _equal(draft_key, old_key) or _equal(draft_key, live_key):
            return live
        live_unchanged = _equal(live_key, old_key)
        same_container = type(old_key) is type(draft_key) is type(live_key) and isinstance(live_key, (dict, list))
        if live_unchanged and (not same_container or _equal(live, old)):
            return draft
        if all(isinstance(value, dict) for value in (old_key, draft_key, live_key)):
            merged = {}
            for key in dict.fromkeys([*live, *draft_key, *old_key]):
                result = merge_node(
                    (old.get(key, _MISSING), old_key.get(key, _MISSING)),
                    (draft.get(key, _MISSING), draft_key.get(key, _MISSING)),
                    (live.get(key, _MISSING), live_key.get(key, _MISSING)),
                    (*path, key),
                )
                if result is not _MISSING:
                    merged[key] = result
            return merged
        if all(isinstance(value, list) for value in (old_key, draft_key, live_key)):
            orders = [_keys(value, native_only=native_only) for value in (old_key, draft_key, live_key)]
            if all(order is not None for order in orders):
                maps = [dict(zip(order, zip(*items))) for order, items in zip(orders, (base, local, remote))]
                positions = {key: index for index, key in enumerate(orders[2])}
                members = {}
                for key in dict.fromkeys(orders[2] + orders[1] + orders[0]):
                    result = merge_node(*(values.get(key, (_MISSING, _MISSING)) for values in maps),
                                        path=(*path, positions.get(key, key)))
                    if result is not _MISSING:
                        members[key] = result
                order = _merge_order(*orders, set(members))
                if order is not None:
                    return [members[key] for key in order]
            if live_unchanged:
                return draft
            conflicts.append({"path": json_pointer(path), "kind": "collection"})
            return live
        if (path and all(isinstance(value, str) for value in (old, draft, live))
                and is_script_key(path[-1], path[-2] if len(path) > 1 else None)):
            return merge_script(old, draft, live, json_pointer(path), conflicts)
        conflicts.append({"path": json_pointer(path), "kind": "value"})
        return live

    merged = merge_node(*zip(models, projected))
    return (None if conflicts else merged), conflicts
