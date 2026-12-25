"""Offline transport and workspace isolation regressions."""
import json
import socket
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from common import database_proxy as proxy, database_readonly, gusen_hub
from test_provider_regressions import WorkspaceCase


class ProxySettingsTest(WorkspaceCase):
    def test_shared_profile_routes_are_project_local_and_credentials_are_private(self):
        first = self.register("database")
        key = first["workspaceKey"]
        other = self.register("api")["workspaceKey"]

        def call(action, workspace=None, **fields):
            return self.tool("workspace-source-settings", key=workspace, payload={"action": action, **fields})

        listing = call("proxy-list")
        with patch.object(database_readonly, "set_password") as save:
            saved = call("proxy-save", name="office", host="localhost", port=1080,
                         username="user", password="private-test-value", revision=listing["revision"])
            save.assert_called_once()
        pid = saved["profiles"][0]["id"]
        self.assertNotIn("private-test-value", (self.home / "config/guthon.json").read_text())
        self.assertNotIn("credentialRef", json.dumps(saved))
        bound = call("proxy-select", key, id=pid, revision=saved["revision"])
        self.assertEqual(call("proxy-list", other)["selected"], "")
        with self.assertRaisesRegex(ValueError, "仍有项目"):
            call("proxy-delete", id=pid, revision=bound["revision"])
        with self.assertRaisesRegex(ValueError, "已变化"):
            call("proxy-select", other, id=pid, revision=saved["revision"])
        config = gusen_hub.load_config()
        config["datasource"]["datasource"]["shared"] = {"host":"db"}
        for wk in (key, other):
            ws = gusen_hub.resolve_workspace(config, wk)
            ds = gusen_hub.resolve_datasource(config, "shared", workspace=ws)[1]
            self.assertEqual("_socks5" in ds, wk == key)
            diagnosis = database_readonly.connection_for_target(
                {"connections":{"r":{"password":"test"}}}, {"connectionRef":"r"}, workspace_key=wk)
            self.assertEqual("_socks5" in diagnosis, wk == key)
        direct = call("proxy-select", key, id="", revision=bound["revision"])
        with patch.object(database_readonly, "delete_password") as delete:
            self.assertFalse(call("proxy-delete", id=pid, revision=direct["revision"])["profiles"])
            delete.assert_called_once()


class SocksTransportTest(unittest.TestCase):
    def test_remote_dns_with_auth_and_driver_relay(self):
        with socket.socket() as server, ThreadPoolExecutor(1) as pool:
            server.bind(("127.0.0.1", 0))
            server.settimeout(3)
            server.listen()
            profile = dict(host="127.0.0.1", port=server.getsockname()[1], username="u", credentialRef="ref")

            def serve():
                with server.accept()[0] as client:
                    client.settimeout(3)
                    self.assertEqual(proxy._receive(client, 3), b"\x05\x01\x02")
                    client.sendall(b"\x05\x02")
                    self.assertEqual(proxy._receive(client, 5), b"\x01\x01u\x01p")
                    client.sendall(b"\x01\x00")
                    self.assertEqual(proxy._receive(client, 9), b"\x05\x01\x00\x03\x02db\x15\x38")
                    client.sendall(b"\x05\x00\x00\x01" + bytes(6))
                    self.assertEqual(proxy._receive(client, 4), b"ping")
                    client.sendall(b"pong")
            task = pool.submit(serve)
            with patch.object(database_readonly, "get_password", return_value="p"):
                with proxy.driver_endpoint(profile, dict(host="db", port=5432), 3, postgres=True) as endpoint:
                    self.assertEqual(endpoint["host"], "db")
                    sock = socket.create_connection((endpoint["hostaddr"], endpoint["port"]), 3)
                with sock:
                    sock.sendall(b"ping")
                    self.assertEqual(proxy._receive(sock, 4), b"pong")
            task.result()

    def test_no_direct_fallback(self):
        with patch.object(socket, "create_connection", side_effect=ConnectionRefusedError()) as connect:
            with self.assertRaisesRegex(proxy.ProxyError, "SOCKS5"):
                proxy.open_socket({"host":"localhost", "port":1080}, "db", 3306)
            connect.assert_called_once_with(("localhost", 1080), 10)
