"""Check workflow routing, attachment verification and quota recovery."""

from contextlib import nullcontext, redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import shlex
import tempfile
import unittest
from unittest.mock import Mock, patch

import yaml

import sync_release_to_gitee as sync


class GiteeMirrorWorkflowTest(unittest.TestCase):
    source_sha = "1" * 40

    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.release_dir = root / "release"
        self.release_dir.mkdir()
        for name in sync.EXPECTED_ASSETS:
            (self.release_dir / name).write_bytes(b"fixture")
        self.notes = root / "notes.md"
        self.client = self.enterContext(patch.object(sync, "GiteeClient"))
        self.mirror = self.enterContext(patch.object(sync, "mirror"))
        self.verify_mirror = self.enterContext(patch.object(sync, "verify_mirror"))
        self.enterContext(patch.object(sync, "verify_assets", return_value={"fixture": "hash"}))
        self.enterContext(patch.object(sync, "load_token", return_value="fixture"))
        self.enterContext(patch.object(sync, "mirror_lock", return_value=nullcontext()))
        self.enterContext(patch.object(sync.shutil, "which", return_value="/fixture/tool"))
        self.enterContext(redirect_stdout(StringIO()))
        self.errors = StringIO()
        self.enterContext(redirect_stderr(self.errors))
        workflow = sync.ROOT / ".github" / "workflows" / "sync-gitee-release.yml"
        self.workflow = yaml.safe_load(workflow.read_text(encoding="utf-8"))

    def run_sync(self, published_sha, *arguments):
        self.notes.write_text(f"Fixture notes\n\n<!-- guthon-release-source: {published_sha} -->\n", encoding="utf-8")
        return sync.main(["--release-dir", str(self.release_dir), "--notes-file", str(self.notes), *arguments])

    def run_workflow_step(self, step_name, published_sha, *options):
        steps = self.workflow["jobs"]["sync"]["steps"]
        run = next(step["run"] for step in steps if step.get("name") == step_name)
        command = next(line for line in run.replace("\\\n", " ").splitlines()
                       if line.startswith("python scripts/sync_release_to_gitee.py "))
        arguments = shlex.split(command)[2:]
        variables = {
            "$RELEASE_TAG": "v1.2.3", "$EXPECTED_SOURCE_SHA": self.source_sha,
            "$GITHUB_REPOSITORY": sync.GITHUB_MIRROR_SOURCE,
            "$GITEE_OWNER/$GITEE_REPO": sync.GITEE_MIRROR_TARGET,
        }
        return self.run_sync(published_sha, *(variables.get(arg, arg) for arg in arguments), *options)

    def test_automated_sync_passes_the_existing_retention_rule(self):
        self.assertEqual(self.run_workflow_step("Sync signed release to Gitee", self.source_sha), 0)
        self.mirror.assert_called_once()
        self.verify_mirror.assert_not_called()
        with patch.object(sync, "prune_attachments") as prune:
            self.mirror.call_args.kwargs["quota_cleanup"](1234)
        prune.assert_called_once_with(self.client.return_value, sync.GITHUB_MIRROR_SOURCE, "v1.2.3", bytes_needed=1234)

    def test_explicit_opt_out_keeps_existing_attachments_on_quota_error(self):
        self.assertEqual(self.run_workflow_step("Sync signed release to Gitee", self.source_sha, "--no-quota-cleanup"), 0)
        self.mirror.assert_called_once()
        self.assertIsNone(self.mirror.call_args.kwargs["quota_cleanup"])

    def test_superseded_release_stops_before_contacting_gitee(self):
        self.assertEqual(self.run_workflow_step("Sync signed release to Gitee", "2" * 40), 1)
        self.assertIn("GitHub 发行来源与触发镜像的提交不一致", self.errors.getvalue())
        self.client.assert_not_called()
        self.mirror.assert_not_called()
        self.verify_mirror.assert_not_called()

    def test_readback_uses_the_same_source_without_a_write_token(self):
        self.assertEqual(self.run_workflow_step("Read back and verify all Gitee assets", self.source_sha), 0)
        self.client.assert_called_once()
        self.assertEqual(self.client.call_args.args[2], "")
        self.verify_mirror.assert_called_once()
        self.mirror.assert_not_called()

    def test_installer_assets_are_valid_only_for_historical_releases(self):
        (self.release_dir / sync.WINDOWS_ZIP).unlink()
        for name in sync.LEGACY_INSTALLER_ASSETS - sync.EXPECTED_ASSETS:
            (self.release_dir / name).write_bytes(b"fixture")
        self.assertEqual(self.run_sync(self.source_sha, "--tag", "v0.4.19"), 1)
        self.assertIn("正式签名附件清单不匹配", self.errors.getvalue())
        self.client.assert_not_called()
        self.assertEqual(self.run_sync(self.source_sha, "--tag", "v0.4.17"), 0)
        self.mirror.assert_called_once()

    def test_windows_zip_uses_the_new_asset_set_and_preserves_historical_exe_releases(self):
        self.assertEqual(self.run_sync(self.source_sha, "--tag", "v0.4.21"), 0)
        self.assertEqual(self.run_sync(self.source_sha, "--tag", "v0.4.20"), 1)
        (self.release_dir / sync.WINDOWS_ZIP).rename(self.release_dir / sync.WINDOWS_EXE)
        self.assertEqual(self.run_sync(self.source_sha, "--tag", "v0.4.20"), 0)
        self.assertEqual(self.run_sync(self.source_sha, "--tag", "v0.4.21"), 1)
        self.assertEqual(self.mirror.call_count, 2)

    def test_verify_only_dispatch_skips_the_write_step(self):
        inputs = self.workflow["on"]["workflow_dispatch"]["inputs"]
        self.assertEqual(inputs["verify_only"]["type"], "boolean")
        self.assertIs(inputs["verify_only"]["default"], False)
        steps = self.workflow["jobs"]["sync"]["steps"]
        writer = next(step for step in steps if step.get("name") == "Sync signed release to Gitee")
        reader = next(step for step in steps if step.get("name") == "Read back and verify all Gitee assets")
        self.assertEqual(writer["if"], "${{ !inputs.verify_only }}")
        self.assertEqual(reader["if"], "${{ inputs.verify_only }}")
        self.assertNotIn("env", reader)


class GiteeQuotaRetryTest(unittest.TestCase):
    def test_unknown_upload_rechecks_remote_before_retry_and_never_cleans_up(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        file = root / "GuthonCodeSetup.exe"
        file.write_bytes(b"fixture")
        digest = sync.file_hash(file)
        self.enterContext(patch.object(sync.time, "sleep"))
        self.enterContext(redirect_stdout(StringIO()))

        for saved in (True, False):
            with self.subTest(saved_after_timeout=saved):
                client = Mock()
                cleanup = Mock()
                empty = {"id": 123, "body": "Fixture notes", "assets": []}
                complete = {**empty, "assets": [{"name": file.name}]}
                present = {file.name: {"id": 10, "size": file.stat().st_size}}
                client.release.side_effect = [empty, complete] if saved else [empty]
                client.attachments.side_effect = [{}, present, present] if saved else [{}, {}, {}]
                client.json_request.side_effect = sync.TransferError("curl 28, HTTP 100")

                expected = nullcontext() if saved else self.assertRaisesRegex(sync.MirrorError, "重新运行可补齐")
                with expected:
                    sync.mirror(client, "v1.2.3", root, {file.name: digest}, "Fixture notes", quota_cleanup=cleanup)

                calls = [call[0] for call in client.method_calls]
                after_recheck = ["release", "attachments"] if saved else ["json_request", "attachments"]
                self.assertEqual(calls, ["release", "attachments", "json_request", "attachments", *after_recheck])
                client.download_hash.assert_not_called()
                cleanup.assert_not_called()

    def test_quota_after_timeout_recovers_only_if_the_attachment_is_still_missing(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        file = root / "guthon-database-query-verify.zip"
        file.write_bytes(b"fixture")
        digest = sync.file_hash(file)
        self.enterContext(patch.object(sync.time, "sleep"))
        self.enterContext(redirect_stdout(StringIO()))

        for arrived_after_timeout in (False, True):
            with self.subTest(arrived_after_timeout=arrived_after_timeout):
                client = Mock()
                cleanup = Mock()
                empty = {"id": 123, "body": "Fixture notes", "assets": []}
                complete = {**empty, "assets": [{"name": file.name}]}
                present = {file.name: {"id": 10, "size": file.stat().st_size}}
                results = iter([sync.TransferError("timeout"), sync.AttachmentQuotaError("quota"), None])
                client.release.return_value = empty
                client.attachments.return_value = {}

                def upload(*args, **kwargs):
                    result = next(results)
                    if result is None or isinstance(result, sync.AttachmentQuotaError) and arrived_after_timeout:
                        client.release.return_value = complete
                        client.attachments.return_value = present
                    if result is not None:
                        raise result

                client.json_request.side_effect = upload
                sync.mirror(client, "v1.2.3", root, {file.name: digest}, "Fixture notes", quota_cleanup=cleanup)

                call_names = [call[0] for call in client.method_calls]
                self.assertEqual(call_names[:5], ["release", "attachments", "json_request", "attachments", "json_request"])
                client.download_hash.assert_not_called()
                if arrived_after_timeout:
                    self.assertEqual(client.json_request.call_count, 2)
                    cleanup.assert_not_called()
                else:
                    self.assertEqual(client.json_request.call_count, 3)
                    cleanup.assert_called_once_with(file.stat().st_size)


class GiteeReadbackTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.file = self.root / "guthon-database-query-verify.zip"
        self.file.write_bytes(b"fixture")
        self.digest = sync.file_hash(self.file)
        self.asset = {"name": self.file.name}
        self.release = {"id": 123, "body": "Fixture notes", "assets": [self.asset]}
        self.client = Mock()
        self.client.release.return_value = self.release
        self.enterContext(redirect_stdout(StringIO()))

    def test_regular_sync_checks_sizes_and_rejects_conflicts_without_downloading(self):
        size = self.file.stat().st_size
        for initial_size, final_size in ((size, size), (size + 1, size), (size, size + 1)):
            with self.subTest(initial_size=initial_size, final_size=final_size):
                self.client.attachments.side_effect = [{self.file.name: {"size": item}} for item in (initial_size, final_size)]
                expectation = (nullcontext() if initial_size == final_size else
                               self.assertRaisesRegex(sync.MirrorError, "大小"))
                with expectation:
                    sync.mirror(self.client, "v1.2.3", self.root, {self.file.name: self.digest}, "Fixture notes")
        self.client.download_hash.assert_not_called()
        self.client.json_request.assert_not_called()
        self.client.delete_attachment.assert_not_called()

    def test_verify_only_downloads_and_checks_sha256_without_writing(self):
        self.client.download_hash.return_value = self.digest
        sync.verify_mirror(self.client, "v1.2.3", self.root, {self.file.name: self.digest}, "Fixture notes")
        self.client.download_hash.assert_called_once_with(self.asset, self.file)

        self.client.download_hash.return_value = "0" * 64
        with self.assertRaisesRegex(sync.MirrorError, "SHA-256"):
            sync.verify_mirror(self.client, "v1.2.3", self.root, {self.file.name: self.digest}, "Fixture notes")
        self.client.attachments.assert_not_called()
        self.client.json_request.assert_not_called()
        self.client.delete_attachment.assert_not_called()

    def test_same_version_source_change_checks_only_the_signed_checksum_list_before_updating_notes(self):
        checksum = self.root / "GuthonCodeTool-checksums.txt"
        checksum.write_bytes(b"fixture signed checksums")
        checksum_asset = {"name": checksum.name}
        hashes = {self.file.name: self.digest, checksum.name: sync.file_hash(checksum)}
        old_notes = "Old build\n\n<!-- guthon-release-source: " + "1" * 40 + " -->"
        new_notes = "New build\n\n<!-- guthon-release-source: " + "2" * 40 + " -->"
        previous = {**self.release, "body": old_notes, "assets": [self.asset, checksum_asset]}
        updated = {**previous, "body": new_notes}
        sizes = {name: {"size": (self.root / name).stat().st_size} for name in hashes}
        for matches in (False, True):
            with self.subTest(matches=matches):
                client = Mock()
                client.release.side_effect = [previous, updated, updated]
                client.attachments.return_value = sizes
                client.download_hash.return_value = hashes[checksum.name] if matches else "0" * 64
                expectation = nullcontext() if matches else self.assertRaisesRegex(sync.MirrorError, "校验清单")
                with expectation:
                    sync.mirror(client, "v1.2.3", self.root, hashes, new_notes)
                client.download_hash.assert_called_once_with(checksum_asset, checksum)
                if matches:
                    self.assertEqual(client.json_request.call_args.kwargs["method"], "PATCH")
                    self.assertEqual(client.json_request.call_count, 1)
                else:
                    client.json_request.assert_not_called()


class GiteeQuotaCleanupTest(unittest.TestCase):
    def test_quota_cleanup_keeps_recent_releases_and_requires_github_backup_metadata(self):
        self.enterContext(redirect_stdout(StringIO()))
        name = "guthon-database-query-verify.zip"
        oldest_tag, target_tag = "v0.4.15", "v0.4.20"
        base_url = f"https://gitee.com/{sync.GITEE_MIRROR_TARGET}/releases/download"
        releases = [
            {"tag_name": tag, "id": index + 10, "body": "Fixture notes", "prerelease": False,
             "assets": [{"name": asset_name, "browser_download_url": f"{base_url}/{tag}/{asset_name}"}
                        for asset_name in names]}
            for index, (tag, names) in enumerate(((oldest_tag, [name]), ("v0.4.16", [name]),
                                                  ("v0.4.17", sync.LEGACY_INSTALLER_ASSETS),
                                                  ("v0.4.19", sync.WINDOWS_EXE_ASSETS), (target_tag, [name])))
        ]
        oldest = releases[0]
        attachment = {name: {"name": name, "id": 101, "size": 200}}
        tags = {release["tag_name"]: str(release["id"]) for release in releases}
        for backup_size in (200, 199):
            with self.subTest(backup_size=backup_size):
                client = Mock(spec=sync.GiteeClient, repository=sync.GITEE_MIRROR_TARGET)
                client.list_releases.return_value = reversed(releases)
                client.release.side_effect = [oldest, {**oldest, "assets": []}]
                client.attachments.side_effect = [attachment, attachment, {}]
                github_release = {"tag_name": oldest_tag, "draft": False, "prerelease": False,
                                  "assets": [{"name": name, "size": backup_size, "digest": "sha256:" + "1" * 64}]}
                with (patch.object(sync, "run_command", return_value=json.dumps(github_release)) as command,
                      patch.object(sync, "gitee_tags", return_value=tags) as read_tags):
                    expectation = (nullcontext() if backup_size == 200 else
                                   self.assertRaisesRegex(sync.MirrorError, "缺少可核验的附件备份"))
                    with expectation:
                        sync.prune_attachments(client, sync.GITHUB_MIRROR_SOURCE, target_tag, bytes_needed=200)
                command.assert_called_once_with(["gh", "api", f"repos/{sync.GITHUB_MIRROR_SOURCE}/releases/tags/{oldest_tag}"])
                client.transfer.assert_not_called()
                client.download_hash.assert_not_called()
                if backup_size == 200:
                    client.delete_attachment.assert_called_once_with(oldest["id"], 101)
                    self.assertEqual(read_tags.call_count, 2)
                else:
                    client.delete_attachment.assert_not_called()


class GiteeTransferTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.client = sync.GiteeClient(sync.GITEE_MIRROR_TARGET, self.root, "fixture-token")
        self.upload = self.root / "GuthonCodeSetup.exe"
        self.upload.touch()
        self.enterContext(redirect_stdout(StringIO()))

    def test_upload_budget_covers_slow_installer_and_reads_keep_low_speed_limit(self):
        installer_size = 42_744_395
        cases = (
            ({"method": "POST", "upload": self.upload}, installer_size, 2729, False),
            ({"method": "POST", "upload": self.upload}, 128 * 1024 * 1024, 3600, False),
            ({"download": True, "limit": installer_size}, 0, 300, True),
            ({}, 0, 30, True),
        )
        process = Mock(returncode=0)
        process.communicate.return_value = (b'{"http_code": 200}', b"")
        process.poll.return_value = 0
        with patch.object(sync.subprocess, "Popen", return_value=process) as popen:
            for kwargs, size, timeout, uses_low_speed in cases:
                with self.subTest(kwargs=kwargs, size=size):
                    with self.upload.open("wb") as file:
                        file.truncate(size)
                    self.client.transfer(self.client.api + "/fixture", self.root / "reply", **kwargs)
                    args = popen.call_args.args[0]
                    self.assertEqual(int(args[args.index("--max-time") + 1]), timeout)
                    self.assertEqual("--speed-limit" in args, uses_low_speed)
                    self.assertEqual("--speed-time" in args, uses_low_speed)

    def test_only_completed_explicit_quota_response_is_classified_as_quota(self):
        suffix = "/releases/123/attach_files"
        cases = (
            (28, 100, "文件大小已超出仓库附件配额", sync.TransferError),
            (0, 400, "附件格式不正确", sync.TransferError),
            (0, 400, "文件大小已超出仓库附件配额", sync.AttachmentQuotaError),
        )
        for returncode, status, message, expected in cases:
            with self.subTest(returncode=returncode, status=status, expected=expected):
                process = Mock(returncode=returncode)
                process.poll.return_value = returncode
                process.communicate.return_value = (json.dumps({"http_code": status}).encode(), b"")
                (self.root / "api-response.json").write_text(json.dumps({"message": message}), encoding="utf-8")
                with patch.object(sync.subprocess, "Popen", return_value=process), self.assertRaises(expected) as caught:
                    self.client.json_request(suffix, method="POST", upload=self.upload)
                self.assertIs(type(caught.exception), expected)
