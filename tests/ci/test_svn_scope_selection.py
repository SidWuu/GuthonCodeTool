from types import SimpleNamespace
from unittest.mock import patch

from common import config_store, gusen_hub, workspace_source_scope, workspace_source_settings
from common.command_errors import CommandError
from providers.svn.nexus import bootstrap, manifest
from test_provider_regressions import WorkspaceCase


class SvnScopeSelectionTest(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.key = self.register("svn")["workspaceKey"]
        document = config_store.read(self.home)
        document["workspaces"][self.key]["svn"] = {
            "url": "https://svn.invalid/fixture", "username": "fixture", "scope": ["systems/S1"],
        }
        config_store.write(self.home, document)
        self.group = ["datasources/D1", "systems/S1", "systems/S2"]
        self.paths = [".", "public", "systems", "datasources", *self.group]
        self.names = {key: "采购系统" for key in self.group}
        self.list_directories = workspace_source_scope._svn_directories
        self.directories = self.enterContext(patch.object(workspace_source_scope, "_svn_directories",
            side_effect=lambda workspace, include_names=False, retained=():
                (self.paths, self.names) if include_names else self.paths))
        self.preview = self.enterContext(patch.object(bootstrap, "preview", wraps=bootstrap.preview))

    def run_scope(self, action="scope-list", **payload):
        return workspace_source_settings.run(self.home, self.key, {"action": action, **payload}, gusen_hub)

    def configure_scope(self, entries, *, mappings=None, field="scope"):
        document = config_store.read(self.home)
        item = document["workspaces"][self.key]
        item["svn"].pop("scope", None)
        item["svn"][field] = entries
        if mappings:
            item["systems"] = {"include": {"mappings": mappings}}
        config_store.write(self.home, document)

    def save_selection(self, form, selected):
        return self.run_scope("scope-save", sourceMode="svn", revision=form["revision"],
                              optionsRevision=form["optionsRevision"], selected=selected)

    def installed_entries(self):
        workspace = gusen_hub.resolve_workspace(gusen_hub.load_config(), self.key)
        bootstrap.import_scope(workspace, accept_scope_change=True)
        return {entry.local_subdir: entry for entry in manifest.load_authorized_scope(workspace).entries}

    def test_adding_public_keeps_an_existing_readonly_entry_and_its_source_permission(self):
        self.configure_scope([{"url": "https://svn.invalid/fixture/systems/S1",
                               "localSubdir": "systems/S1", "category": "systems", "writable": False}])
        original = self.installed_entries()["systems/S1"]
        form = self.run_scope()
        self.save_selection(form, [*form["scopePaths"], "public"])
        entries = self.installed_entries()
        self.assertEqual(set(entries), {"systems/S1", "public"})
        self.assertEqual(entries["systems/S1"], original)
        self.assertFalse(manifest.source_path_writable(entries["systems/S1"], "pages/Example.gss"))

    def test_retained_entry_keeps_custom_id_remote_directory_category_and_readonly_flag(self):
        self.configure_scope([{"id": "old-pages", "url": "https://svn.invalid/fixture/systems/S2",
                               "localSubdir": "systems/S1", "category": "pages", "writable": False}],
                             field="entries")
        previous = self.installed_entries()
        form = self.run_scope()
        self.save_selection(form, ["public", *form["scopePaths"]])
        current = self.installed_entries()
        self.assertEqual(previous["systems/S1"], current["systems/S1"])
        self.assertEqual(set(current), {"systems/S1", "public"})
        self.assertFalse(manifest.source_path_writable(current["systems/S1"], "Example.gss"))

    def test_compact_mapped_parent_does_not_become_an_entire_category(self):
        self.configure_scope(["systems"], mappings={"first": {"system_id": "S1", "data_source_id": "D1"}})
        previous = self.installed_entries()
        form = self.run_scope()
        self.save_selection(form, [*form["scopePaths"], "public"])
        current = self.installed_entries()
        self.assertEqual(set(current), {"systems/S1", "public"})
        self.assertEqual(current["systems/S1"], previous["systems/S1"])
        self.assertEqual(config_store.read(self.home)["workspaces"][self.key]["svn"]["scope"],
                         ["systems", "public"])

    def test_preexisting_manifest_is_preserved_and_conflicting_inline_scope_is_rejected(self):
        self.configure_scope([{"id": "original", "url": "https://svn.invalid/fixture/systems/S1",
                               "localSubdir": "systems/S1", "category": "systems", "writable": False}])
        original = self.installed_entries()
        self.configure_scope(["systems/S1"])
        config = config_store.path(self.home)
        before = config.read_bytes()
        with self.assertRaisesRegex(CommandError, "授权"):
            self.save_selection(self.run_scope(), ["systems/S1", "public"])
        self.assertEqual(config.read_bytes(), before)
        document = config_store.read(self.home)
        document["workspaces"][self.key]["svn"].pop("scope")
        config_store.write(self.home, document)
        form = self.run_scope()
        self.assertEqual(form["scopePaths"], ["systems/S1"])
        self.save_selection(form, [*form["scopePaths"], "public"])
        self.assertEqual(self.installed_entries()["systems/S1"], original["systems/S1"])

    def test_alias_cannot_bypass_revocation_or_readonly_by_changing_local_directory(self):
        self.configure_scope([{"url": "https://svn.invalid/fixture/systems/S2", "localSubdir": "systems/S1",
                               "category": "systems", "writable": False}])
        config = config_store.path(self.home)
        before = config.read_bytes()
        with self.assertRaisesRegex(CommandError, "只读授权"):
            self.save_selection(self.run_scope(), ["systems/S2"])
        self.paths.remove("systems/S2")
        with self.assertRaisesRegex(CommandError, "可读范围"):
            self.save_selection(self.run_scope(), ["systems/S1", "public"])
        self.assertEqual(config.read_bytes(), before)

    def test_conflicting_scope_sources_and_disappearing_manifest_do_not_write(self):
        self.installed_entries()
        document = config_store.read(self.home)
        svn = document["workspaces"][self.key]["svn"]
        svn["entries"] = ["systems/S2"]
        config_store.write(self.home, document)
        config = config_store.path(self.home)
        before = config.read_bytes()
        with self.assertRaisesRegex(CommandError, "svn.entries"):
            self.save_selection(self.run_scope(), ["systems/S1", "public"])
        self.assertEqual(config.read_bytes(), before)
        del svn["entries"]
        config_store.write(self.home, document)
        form = self.run_scope()
        before = config.read_bytes()

        def remove_manifest(workspace, **kwargs):
            workspace["svn"]["scopeManifestPath"].unlink()
            return self.paths, self.names

        self.directories.side_effect = remove_manifest
        with self.assertRaisesRegex(CommandError, "清单已移除"):
            self.save_selection(form, ["systems/S1", "public"])
        self.assertEqual(config.read_bytes(), before)

    def test_deep_directory_is_verified_without_adding_it_or_siblings_to_groups(self):
        self.configure_scope(["systems/S1/pages"])
        self.directories.side_effect = self.list_directories
        root = "https://svn.invalid/fixture"
        listing = {root: ["systems", "datasources", "public"], root + "/systems": ["S1"],
                   root + "/datasources": ["D1"], root + "/systems/S1": ["$.采购", "pages", "system-script"],
                   root + "/datasources/D1": ["$.采购"]}

        def list_xml(args, svn):
            self.assertEqual(args[:2], ["list", "--xml"])
            rows = []
            for url in args[2:]:
                children = "".join(f'<entry kind="dir"><name>{name}</name></entry>' for name in listing[url])
                rows.append(f'<list path="{url}">{children}</list>')
            return SimpleNamespace(stdout="<lists>" + "".join(rows) + "</lists>")

        with patch("providers.svn.checkout.run_remote_svn", side_effect=list_xml):
            form = self.run_scope()
            self.assertEqual(form["options"][0]["paths"], ["datasources/D1", "systems/S1"])
            selected = ["systems/S1/pages", "public"]
            listing[root + "/systems/S1"].remove("pages")
            with self.assertRaisesRegex(CommandError, "已变化"):
                self.save_selection(form, selected)
            listing[root + "/systems/S1"].append("pages")
            self.save_selection(form, selected)
            self.assertEqual(set(self.installed_entries()), set(selected))

    def test_deep_retained_paths_and_checkout_paths_preserve_exact_working_copies(self):
        paths = ["systems/S1/pages", "systems/S2/pages"]
        self.paths.extend(paths)
        self.configure_scope([{"id": "old", "url": "https://svn.invalid/fixture",
                               "checkoutPaths": paths, "category": "pages", "writable": False}])
        before = self.installed_entries()
        form = self.run_scope()
        self.assertEqual(form["scopePaths"], paths)
        self.save_selection(form, [*form["scopePaths"], "public"])
        current = self.installed_entries()
        self.assertEqual(set(current), {*paths, "public"})
        for path in paths:
            self.assertEqual(current[path], before[path])

    def test_ambiguous_authorization_and_parent_replacement_never_write(self):
        entry = {"url": "https://svn.invalid/fixture/systems/S1", "localSubdir": "systems/S1",
                 "category": "systems", "writable": False}
        config = config_store.path(self.home)
        for scope, selected in (([entry, {**entry, "writable": True}], ["systems/S1", "public"]),
                                ([entry], ["."]), ([entry], ["systems"]), ([entry], ["systems", "systems/S1"])):
            with self.subTest(scope=scope, selected=selected):
                self.configure_scope(scope)
                original = config.read_bytes(), config.stat().st_mtime_ns
                with self.assertRaisesRegex(CommandError, "授权|重叠|原配置"):
                    self.save_selection(self.run_scope(), selected)
                self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), original)

    def test_partial_group_only_expands_with_explicit_paths_and_same_directory_version(self):
        form = self.run_scope()
        self.assertEqual(form["scopePaths"], ["systems/S1"])
        self.assertEqual(form["options"][0]["paths"], self.group)
        options = {"sourceMode": "svn", "revision": form["revision"], "optionsRevision": form["optionsRevision"]}
        config = config_store.path(self.home)
        original = config.read_bytes(), config.stat().st_mtime_ns
        self.assertFalse(self.run_scope("scope-save", selected=["systems/S1"], **options)["changed"])
        with self.assertRaisesRegex(CommandError, "部分目录"):
            self.run_scope("scope-save", selected=["datasources/D1"], grouped=True, **options)
        self.names["systems/S2"] = "不同名称"
        with self.assertRaisesRegex(CommandError, "分组已变化"):
            self.run_scope("scope-save", selected=self.group, **options)
        self.names["systems/S2"] = "采购系统"
        self.assertEqual((config.read_bytes(), config.stat().st_mtime_ns), original)
        self.preview.assert_not_called()
        saved = self.run_scope("scope-save", selected=self.group, **options)
        self.assertEqual(set(saved["scopePaths"]), set(self.group))
        self.preview.assert_called_once()
        with self.assertRaisesRegex(CommandError, "设置已变化"):
            self.run_scope("scope-save", selected=["systems/S1"], **options)

    def test_dedicated_manifest_and_revoked_paths_never_change_configuration(self):
        form = self.run_scope()
        options = {"sourceMode": "svn", "revision": form["revision"], "optionsRevision": form["optionsRevision"]}
        self.paths.remove("systems/S2")
        with self.assertRaisesRegex(CommandError, "已变化"):
            self.run_scope("scope-save", selected=self.group, **options)
        workspace = gusen_hub.resolve_workspace(gusen_hub.load_config(), self.key)
        workspace["svn"]["scopeConfigExplicit"] = True
        item = {}
        with self.assertRaisesRegex(CommandError, "专用"):
            workspace_source_scope.save(workspace, item, self.group)
        self.assertEqual(item, {})
        self.assertEqual(self.run_scope()["scopePaths"], ["systems/S1"])

    def test_combined_scope_update_binds_exactly_the_saved_revision(self):
        form = self.run_scope()
        saved = self.run_scope("scope-save", sourceMode="svn", revision=form["revision"],
                               optionsRevision=form["optionsRevision"], selected=self.group)
        args = ["sync-from-config", "--expected-source-revision="]
        with patch("common.legacy_source_cli.run", return_value=0) as run:
            with self.assertRaisesRegex(CommandError, "范围已变化"):
                self.tool("svn", key=self.key, args=[args[0], args[1]+form["revision"]], json_output=False)
            run.assert_not_called()
            self.tool("svn", key=self.key, args=[args[0], args[1]+saved["revision"]], json_output=False)
            self.assertEqual(run.call_args.args[:2], ("svn", ["sync-from-config"]))

    def test_database_full_sync_only_consumes_current_binding(self):
        key = self.register("database")["workspaceKey"]
        initial = self.tool("workspace-source-settings", key=key, payload={"action":"show"})
        document = config_store.read(self.home)
        document["workspaces"][key]["systems"] = {"include":{"mappings":{"demo":{"system_id":"S","data_source_id":"D"}}}}
        config_store.write(self.home, document)
        saved = self.tool("workspace-source-settings", key=key, payload={"action":"show"})
        with patch("common.legacy_source_cli.run", return_value=0) as run:
            with self.assertRaisesRegex(CommandError, "范围已变化"):
                self.tool("sync-all", key=key, args=["--expected-source-revision="+initial["revision"]], json_output=False)
            run.assert_not_called()
            self.tool("sync-all", key=key, args=["--expected-source-revision="+saved["revision"]], json_output=False)
            self.assertEqual(run.call_args.args[:2], ("sync-all", []))
