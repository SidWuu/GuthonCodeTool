"""Exercise the permission check at the time a provider dispatches a write."""
import unittest
from unittest.mock import patch

from common.command_errors import CommandError
from common import workspace_source_upload as access


class UploadAccessTest(unittest.TestCase):
    def test_unknown_permissions_do_not_enable_writes(self):
        for value in ({}, {"enabled": None}, {"enabled": 1}, {"enabled": "true"}):
            with self.subTest(value=value), self.assertRaises(CommandError):
                access.require_enabled({"sourceUpload": value})

    def test_revalidate_bound_target_and_permission_at_send(self):
        workspace = {"workspaceKey": "projects.fixture", "workspaceBinding": {"schemaVersion": 1},
                     "sourceUpload": {"enabled": True}}
        with patch("common.workspace_registry.require_workspace_binding") as resolve:
            resolve.return_value = {**workspace, "sourceUpload": {"enabled": False}}
            with self.assertRaises(CommandError) as exc:
                access.require_live_upload(workspace)
            self.assertEqual(exc.exception.error_code, "SOURCE_UPLOAD_DISABLED")
            resolve.assert_called_once_with(workspace, workspace["workspaceBinding"])
            resolve.side_effect = ValueError("changed")
            with self.assertRaises(CommandError) as exc:
                access.require_live_upload(workspace)
            self.assertEqual(exc.exception.error_code, "WORKSPACE_BINDING_STALE")
            resolve.side_effect = None
            resolve.return_value = workspace
            self.assertIs(workspace, access.require_live_upload(workspace))
