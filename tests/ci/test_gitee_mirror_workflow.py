"""Checks for the release-dispatched Gitee mirror's write boundary."""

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
        for name in sync.INSTALLER_ASSETS:
            (self.release_dir / name).write_bytes(b"fixture")
        self.notes = root / "notes.md"
        self.client = self.enterContext(patch.object(sync, "GiteeClient"))
        self.mirror = self.enterContext(patch.object(sync, "mirror"))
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

    def test_readback_uses_the_same_source_without_a_write_token(self):
        self.assertEqual(self.run_workflow_step("Read back and verify all Gitee assets", self.source_sha), 0)
        self.client.assert_called_once()
        self.assertEqual(self.client.call_args.args[2], "")
        self.assertTrue(self.mirror.call_args.kwargs["verify_only"])
        self.assertIsNone(self.mirror.call_args.kwargs["quota_cleanup"])

    def test_verify_only_dispatch_skips_the_write_step(self):
        inputs = self.workflow["on"]["workflow_dispatch"]["inputs"]
        self.assertEqual(inputs["verify_only"]["type"], "boolean")
        self.assertIs(inputs["verify_only"]["default"], False)
        steps = self.workflow["jobs"]["sync"]["steps"]
        writer = next(step for step in steps if step.get("name") == "Sync signed release to Gitee")
        reader = next(step for step in steps if step.get("name") == "Read back and verify all Gitee assets")
        self.assertEqual(writer["if"], "${{ !inputs.verify_only }}")
        self.assertNotIn("if", reader)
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
                client.release.side_effect = [empty, empty] + ([complete, complete] if saved else [empty, empty])
                client.json_request.side_effect = sync.TransferError("curl 28, HTTP 100")
                client.download_hash.return_value = digest

                expected = nullcontext() if saved else self.assertRaisesRegex(sync.MirrorError, "重新运行可补齐")
                with expected:
                    sync.mirror(client, "v1.2.3", root, {file.name: digest}, "Fixture notes", quota_cleanup=cleanup)

                calls = [call[0] for call in client.method_calls]
                after_recheck = ["download_hash", "release"] if saved else ["json_request", "release"]
                self.assertEqual(calls, ["release", "release", "json_request", "release", *after_recheck])
                cleanup.assert_not_called()

    def test_quota_after_timeout_recovers_only_if_the_attachment_is_still_missing(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        file = root / "guthon-testing.zip"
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
                results = iter([sync.TransferError("timeout"), sync.AttachmentQuotaError("quota"), None])
                client.release.return_value = empty
                client.download_hash.return_value = digest

                def upload(*args, **kwargs):
                    result = next(results)
                    if result is None or isinstance(result, sync.AttachmentQuotaError) and arrived_after_timeout:
                        client.release.return_value = complete
                    if result is not None:
                        raise result

                client.json_request.side_effect = upload
                sync.mirror(client, "v1.2.3", root, {file.name: digest}, "Fixture notes", quota_cleanup=cleanup)

                call_names = [call[0] for call in client.method_calls]
                self.assertEqual(call_names[:5], ["release", "release", "json_request", "release", "json_request"])
                client.download_hash.assert_called_once_with(complete["assets"][0], file)
                if arrived_after_timeout:
                    self.assertEqual(client.json_request.call_count, 2)
                    cleanup.assert_not_called()
                else:
                    self.assertEqual(client.json_request.call_count, 3)
                    cleanup.assert_called_once_with(file.stat().st_size)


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
