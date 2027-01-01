"""Public inventory for guthon-source-helper. Fixed providers own the argument contracts."""
from __future__ import annotations

from providers.api.mcp_server import W, PATH, _tool

DISCOVERY = _tool(
    "get_workspace_source_capabilities",
    "Discover this workspace once. Use argHints directly for common actions. Add tool and action only for a missing or detailed schema.",
    {**W, "tool": PATH, "action": PATH}, ["workspaceKey"],
)

# Guard matches the exact MCP name and top-level input for previews, writes and
# reconciliation. Never expose a second route to any of these operations.
GUARDED = {
    "api": """preview_document write_document find_document_operation verify_document_operation
              resume_document_operation apply_source_batch get_source_batch_operation
              verify_source_batch recover_source_batch close_unstarted_source_request""".split(),
    "svn": """preview_procedure update_procedure update_page_structure update_page_nodes
              insert_page_field update_page_field resume_procedure_operation resume_page_operation""".split(),
    "database": "create_workcopy preview_workcopy save_workcopy".split(),
}
# Keep the documented session, identity, inheritance and reviewed-upload contracts.
DIRECT = {
    "api": [*GUARDED["api"], "get_nexus_session", "open_document", "read_inheritance", "read_procedure",
            "upload_sources", "verify_source_upload"],
    "svn": GUARDED["svn"],
    "database": [*GUARDED["database"], "find_sources", "list_sources", "read_workcopy"],
}

# An action is a provider operation, never an arbitrary method or CLI command.
# Order is stable. New provider operations require an explicit routing decision.
GROUPS = {
    "source_search": ("List or search indexed objects, definitions and content. DATABASE uses database_find_sources.", {
        "api": "list_sources search_sources search_source_content get_definition get_workspace_source_map",
        "svn": """list_sources search_sources search_source_content get_definition get_workspace_source_map
                  list_changed_sources find_sources""",
    }),
    "source_read": ("Read files, context, batches or diffs. SVN: get_source_context is PAGE only; use get_indexed_context for procedures. SVN/DATABASE: read_procedure for exact functions. DATABASE: database_read_workcopy for indexed records.", {
        "api": "read_source get_source_context read_objects_batch get_source_diff read_platform_reference",
        "svn": """read_procedure read_source_document get_source_context get_indexed_context read_objects_batch
                  read_inherited_source svn_diff svn_blame""",
        "database": "read_source get_source_context read_procedure",
    }),
    "source_relations": ("Inspect callers, facts, tables and references.", {
        "api": "find_callers search_facts explain_table query_table_references",
        "svn": "list_callers list_procedure_callers query_facts explain_table query_table_references",
    }),
    "source_page": ("Inspect PAGE nodes, fields, relationships and design contracts.", {
        "api": """list_page_items search_page_fields check_page_field_references read_page_item
                  get_page_design_contract inspect_page_design validate_page_design""",
        "svn": """list_page_nodes read_page_nodes list_page_fields search_page_fields get_page_field
                  list_page_field_relations check_page_field_references get_page_design_contract
                  inspect_page_design validate_page_design""",
    }),
    "source_status": ("Read index health, history or original operation status. Never replay an unknown write.", {
        "api": "get_index_health get_api_status get_api_history get_api_operation get_document_operation",
        "svn": """get_index_health get_index_status svn_history inspect_operations get_page_operation
                  get_procedure_operation""",
        "database": "get_source_history",
    }),
    "source_prepare": ("Manage local edit leases or prepare a batch preview. Does not apply source changes.", {
        "api": "renew_document close_document preview_source_batch",
        "svn": """open_page_structure_edit open_page_node_edit open_page_field_insert open_page_field_update
                  open_procedure_edit renew_edit_token release_edit_lease""",
    }),
    "svn_page_preview": ("Preview local SVN PAGE edits before saving.", {
        "svn": "preview_page_structure preview_page_nodes preview_page_field_insert preview_page_field_update",
    }),
    "platform_query": ("Read platform metadata, module details or PAGE lifecycle previews and history.", {
        "api": """get_platform_system_menu load_module_parameter get_page_lifecycle_context preview_page_lifecycle
                  get_page_lifecycle_operation list_page_lifecycle_operations""",
        "svn": "get_page_lifecycle_context preview_page_lifecycle",
    }),
    "platform_prepare": ("Prepare platform operations or reconcile an existing request without resubmission.", {
        "api": """list_platform_systems list_platform_data_sources open_page_lifecycle_edit
                  resume_page_lifecycle_operation preview_module_parameter_upload verify_module_parameter_upload""",
        "svn": "open_page_lifecycle_edit",
    }),
    "platform_apply": ("Review and authorize each platform change separately. sync_database_structure runs DDL. Even GET platform_request can modify data. Verify the original request before any retry.", {
        "api": """apply_page_lifecycle create_procedure_function upload_module_parameters
                  sync_database_structure platform_request""",
        "svn": "apply_page_lifecycle",
    }),
}


def build_catalog(providers, *, platform):
    """Index public names by mode and action. A direct tool has the single action None."""
    tools = [DISCOVERY]
    routes = {}
    available = {mode: {t["name"]: t for t in server.tools} for mode, server in providers.items()}
    for mode, names in DIRECT.items():
        for native in names:
            tool = available[mode].get(native)
            if tool is None:
                continue
            name = f"{mode}_{native}"
            routes[name] = {mode: {None: tool}}
            tools.append({**tool, "name": name, "annotations": {**tool["annotations"], "title": name}})

    for name, (description, members) in GROUPS.items():
        remote = name.startswith("platform_")
        if remote and not platform:
            continue
        choices = {}
        for mode, names in members.items():
            actions = {key: available[mode][key] for key in names.split() if key in available[mode]}
            if actions:
                choices[mode] = actions
        if not choices:
            continue
        routes[name] = choices
        actions = sorted({key for items in choices.values() for key in items})
        hints = [tool["annotations"] for items in choices.values() for tool in items.values()]
        tools.append(_tool(
            name, description + (" Check the exact action schema first." if remote else ""),
            {**W, "action": {"type": "string", "enum": actions},
             "args": {"type": "object", "description": "Action arguments without workspaceKey."}},
            ["workspaceKey", "action"],
            write=any(not h["readOnlyHint"] for h in hints),
            destructive=any(h["destructiveHint"] for h in hints),
            open_world=remote or any(h["openWorldHint"] for h in hints),
            idempotent=all(h.get("idempotentHint", False) for h in hints),
        ))
    return tools, routes


# Keep the first response small. Batch inputs, PAGE design, platform operations
# and alternative identifiers need the full contract rather than a shorthand.
_COMMON_ACTIONS = {
    "source_search": {"search_sources", "find_sources", "get_definition", "list_changed_sources", "search_source_content"},
    "source_read": {"read_procedure", "read_source", "read_source_document", "get_source_context", "get_indexed_context",
                    "get_source_diff", "svn_diff"},
    "source_relations": {"find_callers", "list_callers", "list_procedure_callers", "search_facts", "query_facts"},
    "source_status": {"get_index_health", "get_index_status", "get_source_history", "get_document_operation"},
    "source_prepare": {"open_procedure_edit", "release_edit_lease", "close_document"},
}


def argument_hints(routes):
    """Describe simple local actions using only the current workspace's native schemas."""
    hints = {}
    for name, common in _COMMON_ACTIONS.items():
        signatures = {}
        for action, tool in routes.get(name, {}).items():
            if action not in common:
                continue
            schema = tool["inputSchema"]
            fields = []
            for key, prop in schema["properties"].items():
                if key == "workspaceKey":
                    continue
                kind = prop["type"]
                if kind not in {"string", "integer", "boolean"}:
                    break  # Nested inputs require the full schema.
                optional = "" if key in schema.get("required", ()) else "?"
                suffix = "" if kind == "string" else ":" + kind
                if "enum" in prop:
                    suffix = ":" + "|".join(map(str, prop["enum"]))
                fields.append(key + optional + suffix)
            else:
                signatures[action] = ",".join(fields)
        if signatures:
            hints[name] = signatures
    return hints


def action_contract(tool):
    schema = tool["inputSchema"]
    return {
        "description": tool["description"].split(" Example arguments: ")[0],
        "argsSchema": {**schema,
                       "properties": {k: v for k, v in schema["properties"].items() if k != "workspaceKey"},
                       "required": [k for k in schema.get("required", []) if k != "workspaceKey"]},
    }
