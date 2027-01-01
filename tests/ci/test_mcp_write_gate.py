"""Managed MCP writes require a fresh, matching, single-use Guard grant."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from common import mcp_write_gate as gate


class WriteGateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.root = self.home / "var"
        self.base = self.root / ".guthon"
        (self.root / "tools").mkdir(parents=True)
        (self.root / "tools/guthon-lint").touch()
        (self.base / "write-gates").mkdir(parents=True)
        self.files = ("config.json", "standards-lock.json", "bootstrap-lock.json", "api-index.json")
        for name in self.files:
            (self.base / name).write_bytes(b"{}")
        (self.base / "hook-runtime.json").write_text(json.dumps({
            "ready": True, "pluginVersion": "fixture", "event": "SessionStart", "schemaVersion": 1,
        }))
        self.args = {"workspaceKey": "projects.demo", "content": "候选"}
        self.meta = {"sessionId": "chat", "turnId": "turn", "callId": "call"}
        temp = patch.object(gate.tempfile, "gettempdir", return_value=str(self.home))
        temp.start()
        self.addCleanup(temp.stop)

    def issue(self, age=0, *, call="call"):
        key = bytes(range(32))
        ticket = hashlib.sha256(json.dumps(
            [str(self.root), "chat", "turn", call, "database", "save_workcopy", self.args],
            separators=(",", ":"), sort_keys=True).encode()).hexdigest()
        issued = int(time.time()) - age
        body = [ticket, issued, "fixture", [hashlib.sha256(b"{}").hexdigest()] * 4]
        mac = hmac.digest(key, json.dumps(body, separators=(",", ":")).encode(), "sha256").hex()
        private = self.home / f"guthon-pretool-{getattr(gate.os, 'getuid', lambda: 'user')()}"
        private.mkdir(mode=0o700, exist_ok=True)
        (private / ticket).write_bytes(key)
        grant = self.base / "write-gates" / ticket
        grant.write_text(json.dumps({"issued": issued, "mac": mac}))
        return grant

    def check(self, meta=None, args=None):
        gate.check_write(self.home, "database", "save_workcopy", args or self.args, meta or self.meta)

    def test_only_managed_mutations_require_grants(self):
        for mode, actions in gate.WRITES.items():
            for action in actions:
                with self.subTest(action=action), self.assertRaises(gate.GateDenied):
                    gate.check_write(self.home, mode, action, {"rollback": True}, None)
        for mode, action in (("api", "recover_source_batch"), ("svn", "svn_diff"), ("database", "read_workcopy")):
            gate.check_write(self.home, mode, action, {}, None)
        (self.root / "tools/guthon-lint").unlink()
        self.check()

    def test_identity_and_candidate_must_match(self):
        self.issue()
        for field in self.meta:
            with self.subTest(field=field), self.assertRaises(gate.GateDenied):
                self.check({**self.meta, field: "other"})
        for field in self.args:
            with self.subTest(field=field), self.assertRaises(gate.GateDenied):
                self.check(args={**self.args, field: "other"})
        self.check({"callId": "call", "threadId": "chat", "sessionId": "chat",
                    "x-codex-turn-metadata": {"session_id": "chat", "turn_id": "turn", "thread_id": "chat"}})
        with self.assertRaises(gate.GateDenied):
            self.check()

    def test_stale_tampered_and_changed_installation(self):
        for age in (121, -60):
            self.issue(age)
            with self.assertRaises(gate.GateDenied):
                self.check()
        self.issue().write_bytes(b'{"issued":1,"mac":"invalid"}')
        with self.assertRaises(gate.GateDenied):
            self.check()
        grant = self.issue()
        grant.write_text(json.dumps({**json.loads(grant.read_bytes()), "mac": "0" * 64}))
        with self.assertRaises(gate.GateDenied):
            self.check()
        self.issue()
        (self.base / "config.json").write_bytes(b'{"changed":true}')
        with self.assertRaises(gate.GateDenied):
            self.check()

    def test_concurrent_claim_only_once(self):
        self.issue()
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = [pool.submit(self.check) for _ in range(8)]
        self.assertEqual(sum(r.exception() is None for r in results), 1)
        self.assertTrue(all(isinstance(r.exception(), (type(None), gate.GateDenied)) for r in results))

    def test_codebuddy_reference_is_not_a_native_call_id_or_a_business_argument(self):
        reference = "a" * 64
        host = {"workbuddy.ai/conversationId": "chat", "workbuddy.ai/requestId": "turn",
                "workbuddy.ai/messageId": "other"}
        original = {**self.args, "_guthonGuardCall": reference}
        self.issue(call={"codebuddy": reference})
        for altered in ({}, self.meta, {**host, "callId": reference},
                        {**host, "workbuddy.ai/conversationId": "unknown"},
                        {**host, "workbuddy.ai/requestId": "other"},
                        {**host, "x-codex-turn-metadata": {}}):
            with self.subTest(meta=altered), self.assertRaises(gate.GateDenied):
                self.check(altered, original)
        with self.assertRaises(gate.GateDenied):
            self.check({**self.meta, "callId": reference})
        for changed in (self.args, {**original, "content": "变动"},
                        {**original, "workspaceKey": "projects.another"},
                        {**original, "_guthonGuardCall": "b" * 64}):
            with self.subTest(args=changed), self.assertRaises(gate.GateDenied):
                self.check(host, changed)
        args = gate.check_write(self.home, "database", "save_workcopy", original, host)
        self.assertEqual(self.args, args)
        self.assertIn("_guthonGuardCall", original)
        with self.assertRaises(gate.GateDenied):
            self.check(host, original)

    def test_codebuddy_strict_binding_for_concurrent_identical_requests(self):
        host = {"workbuddy.ai/conversationId": "chat", "workbuddy.ai/requestId": "turn",
                "workbuddy.ai/messageId": "message"}
        for ref in ["a" * 64, "b" * 64]:
            self.issue(call={"codebuddy": ref})
        for ref in ["a" * 64, "b" * 64]:
            args = {**self.args, "_guthonGuardCall": ref}
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = [pool.submit(self.check, host, args) for _ in range(8)]
            self.assertEqual(sum(r.exception() is None for r in results), 1)
            self.assertTrue(all(isinstance(r.exception(), (type(None), gate.GateDenied)) for r in results))

    def test_codebuddy_refuses_expired_references_and_unsupported_contexts(self):
        host = {"workbuddy.ai/conversationId": "chat", "workbuddy.ai/requestId": "turn",
                "workbuddy.ai/messageId": "message"}
        args = {**self.args, "_guthonGuardCall": "a" * 64}
        self.issue(121, call={"codebuddy": "a" * 64})
        with self.assertRaises(gate.GateDenied):
            self.check(host, args)
        for action in ("read_workcopy", "unknown"):
            with self.assertRaises(gate.GateDenied):
                gate.check_write(self.home, "database", action, args, host)
        (self.root / "tools/guthon-lint").unlink()
        with self.assertRaises(gate.GateDenied):
            self.check(host, args)

    def test_no_mixed_identity_or_transport_field_reaches_validation_or_dispatch(self):
        host = {"workbuddy.ai/conversationId": "chat", "workbuddy.ai/requestId": "turn",
                "workbuddy.ai/messageId": "message"}
        self.issue()
        for name, value in host.items():
            with self.subTest(identity=name), self.assertRaises(gate.GateDenied):
                self.check({**self.meta, name: value})
        self.check()
        self.issue(call={"codebuddy": "a" * 64})
        for value in (None, "", True, {}, "a" * 63, "A" * 64):
            with self.subTest(value=value), self.assertRaises(gate.GateDenied):
                self.check(host, {**self.args, "_guthonGuardCall": value})
        tagged = {**self.args, "_guthonGuardCall": "a" * 64}

        def invalid(values):
            self.assertEqual(values, self.args)
            raise ValueError("invalid candidate")

        with self.assertRaisesRegex(ValueError, "invalid candidate"):
            gate.check_write(self.home, "database", "save_workcopy", tagged, host, validate=invalid)
        self.check(host, tagged)
