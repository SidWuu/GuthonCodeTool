"""Shared CI regression tests for formal database test plans (P1-08 & P2-04).

Covers Schema v1 compatibility, API/SVN/DATABASE formal plan support,
unsupported sourceMode rejection, target identity verification, SQL safety,
assertions, and read-only plan runner artifact integrity using public fixtures.
"""
from __future__ import annotations

import copy
import os
import stat
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from common import database_plan_runner as runner
from common import database_readonly as readonly
from common import database_test_artifacts as artifacts


def sample_config():
    return {
        "schemaVersion": 1,
        "expectedIdentities": {
            "dev": {
                "engine": "mysql",
                "endpoint": "10.0.0.8:3306",
                "database": "trade",
                "evidenceRef": "ci-env-inventory",
            }
        },
        "connections": {
            "builtin": {
                "engine": "mysql",
                "host": "10.0.0.8",
                "port": 3306,
                "database": "trade",
                "username": "reader",
                "passwordEnv": "CI_UNUSED_PASSWORD",
            }
        },
        "databaseTests": {
            "projects.demo": {
                "defaults": {
                    "diagnosisTargetId": "trade-dev",
                    "byEnvironment": {"dev": "trade-dev"},
                },
                "targets": [
                    {
                        "id": "trade-dev",
                        "systemId": "SYS-1",
                        "dataSourceId": "DS-1",
                        "connectionRef": "builtin",
                        "database": "trade",
                        "environment": "dev",
                        "access": "read-only",
                        "expectedIdentityRef": "dev",
                        "allowedTables": ["DEMO_ORDER", "DEMO_ORDER_DETAIL"],
                        "tenantScope": {"field": "TENANT_ID", "evidenceRef": "tenant-contract"},
                    },
                    {
                        "id": "trade-diag",
                        "systemId": "SYS-1",
                        "dataSourceId": "DS-1",
                        "connectionRef": "builtin",
                        "database": "trade",
                        "environment": "dev",
                        "access": "read-only",
                        "validationScope": "diagnosis-only",
                        "expectedIdentityRef": "dev",
                        "allowedTables": ["DEMO_ORDER"],
                    },
                ],
            }
        },
    }


def sample_plan(source_mode="api"):
    return {
        "schemaVersion": 1,
        "taskId": "TASK-CI-1",
        "workspaceKey": "projects.demo",
        "sourceMode": source_mode,
        "sourceDigest": f"{source_mode}-digest-v1",
        "cases": [
            {
                "caseId": "DB-1",
                "requirementIds": ["AC-1"],
                "targetId": "trade-dev",
                "level": "query",
                "sourceEvidence": ["ci-source-ref"],
                "preconditions": [
                    {
                        "id": "exists",
                        "sql": "SELECT COUNT(*) AS total FROM DEMO_ORDER WHERE TENANT_ID = 7",
                        "assert": {"type": "scalar_equals", "column": "total", "expected": 1, "valueType": "integer"},
                    }
                ],
                "checks": [
                    {
                        "id": "amount",
                        "sql": "SELECT SUM(AMOUNT) AS amount FROM DEMO_ORDER_DETAIL WHERE TENANT_ID = 7",
                        "assert": {"type": "decimal_equals", "column": "amount", "expected": "0.30", "precision": 2},
                    }
                ],
                "expectedBasis": "ci independent acceptance basis",
                "cleanup": {"required": False, "reason": "read-only"},
            }
        ],
    }


@contextmanager
def _fake_session(_connection):
    yield object()


class DatabaseTestingCiTest(unittest.TestCase):
    def test_formal_plan_accepts_api_svn_and_database_and_rejects_unsupported_mode(self):
        cfg = sample_config()
        for mode in ("api", "svn", "database"):
            with self.subTest(mode=mode):
                p = sample_plan(mode)
                validated = artifacts.validate_plan(p, cfg)
                self.assertEqual(validated["sourceMode"], mode)
                template = artifacts.build_plan_template(
                    cfg, "projects.demo", system_id="SYS-1", data_source_id="DS-1", source_mode=mode
                )
                self.assertEqual(template["sourceMode"], mode)
                self.assertEqual(template["schemaVersion"], 1)

        bad_plan = sample_plan("unsupported-mode")
        with self.assertRaises(artifacts.ArtifactError) as caught:
            artifacts.validate_plan(bad_plan, cfg)
        self.assertEqual(caught.exception.code, "ARTIFACT_INVALID")

    def test_formal_plan_rejects_diagnosis_only_target_cross_db_comma_join_and_bad_assertion(self):
        cfg = sample_config()
        diag_plan = sample_plan("svn")
        diag_plan["cases"][0]["targetId"] = "trade-diag"
        with self.assertRaises(artifacts.ArtifactError) as caught:
            artifacts.validate_plan(diag_plan, cfg)
        self.assertEqual(caught.exception.code, "BINDING_UNSUPPORTED")

        cross_plan = sample_plan("database")
        cross_plan["cases"][0]["checks"][0]["sql"] = "SELECT COUNT(*) AS amount FROM other_db.DEMO_ORDER WHERE TENANT_ID = 7"
        with self.assertRaises(artifacts.ArtifactError) as caught:
            artifacts.validate_plan(cross_plan, cfg)
        self.assertEqual(caught.exception.code, "CROSS_DATABASE_DENIED")

        comma_plan = sample_plan("api")
        comma_plan["cases"][0]["checks"][0]["sql"] = "SELECT COUNT(*) AS amount FROM DEMO_ORDER, SECRET_TABLE WHERE TENANT_ID = 7"
        with self.assertRaises(artifacts.ArtifactError) as caught:
            artifacts.validate_plan(comma_plan, cfg)
        self.assertEqual(caught.exception.code, "QUERY_UNSUPPORTED")

        bad_assert = sample_plan("api")
        bad_assert["cases"][0]["checks"][0]["assert"] = {"type": "unsupported_op", "column": "amount", "expected": 1}
        with self.assertRaises(artifacts.ArtifactError) as caught:
            artifacts.validate_plan(bad_assert, cfg)
        self.assertEqual(caught.exception.code, "ASSERTION_UNSUPPORTED")

    def test_readonly_plan_runner_executes_across_modes_and_enforces_gates(self):
        cfg = sample_config()
        for mode in ("api", "svn", "database"):
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp) / f"run-{mode}"
                p = sample_plan(mode)
                with (
                    patch.object(readonly, "connection_for_target", return_value={}),
                    patch.object(readonly, "_probe_cursor", return_value={"ok": True, "database": "trade"}),
                    patch.object(readonly, "readonly_session", side_effect=_fake_session),
                    patch.object(
                        readonly,
                        "_query_cursor",
                        side_effect=[
                            {"columns": ["total"], "rows": [{"total": 1}], "truncation": "none"},
                            {"columns": ["amount"], "rows": [{"amount": "0.300"}], "truncation": "none"},
                        ],
                    ),
                ):
                    result = runner.run_plan(p, cfg, out_dir)
                self.assertEqual(result["evaluation"]["status"], "PASS")
                results_path = Path(result["resultsPath"])
                if os.name != "nt":
                    self.assertEqual(stat.S_IMODE(results_path.stat().st_mode), 0o600)
                saved = artifacts.load_json(results_path)
                artifacts.validate_results(saved, p)

        # Precondition failure stops before running checks; platform gate blocks without evidence.
        with tempfile.TemporaryDirectory() as tmp:
            p = sample_plan("database")
            p["cases"][0].update(level="platform-result", platform={})
            with (
                patch.object(readonly, "connection_for_target", return_value={}),
                patch.object(readonly, "_probe_cursor", return_value={"ok": True, "database": "trade"}),
                patch.object(readonly, "readonly_session", side_effect=_fake_session),
                patch.object(readonly, "_query_cursor", side_effect=[]) as qmock,
            ):
                res = runner.run_plan(p, cfg, Path(tmp) / "run-gate")
            self.assertEqual(qmock.call_count, 0)
            self.assertEqual(res["evaluation"]["cases"][0]["errorCode"], "VERSION_UNVERIFIED")


if __name__ == "__main__":
    unittest.main()
