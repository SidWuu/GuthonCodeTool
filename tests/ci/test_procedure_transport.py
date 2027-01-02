"""Real HTTP/1.1 on loopback. No platform account or source files."""
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from urllib.request import Request

from providers.api.client import ApiClient, ApiError, _batch_handler, procedure_batch

READ = "/develop/vscode/source/download/getProcFun.htm"
SAVE = "/develop/vscode/source/upload/commitProcFun.htm"


class ProcedureTransportTest(unittest.TestCase):
    def setUp(self):
        events = self.events = []

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                events.append((self.command, self.client_address, self.headers.get("Cookie"), body))
                if b"drop" in body:
                    self.close_connection = True
                    return
                data = json.dumps({"code": 0, "data": len(events)}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Set-Cookie", f"step={len(events)}; Path=/")
                if "close" in self.path:
                    self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(data)
                if "stale" in self.path:
                    self.close_connection = True

            do_POST = do_GET

        self.enterContext(patch.dict("os.environ", {"no_proxy": "127.0.0.1"}))
        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        self.client = ApiClient(f"http://127.0.0.1:{server.server_port}", timeout=2)

    def test_serial_readback_reuses_socket_not_write_and_preserves_cookies(self):
        with procedure_batch(self.client, 2):
            for index in range(2):
                self.client.request(READ)
                self.client.request(SAVE, form={"id": index})
                self.client.request(READ)
        self.client.request(READ)
        ports = [e[1] for e in self.events]
        self.assertEqual(ports[1:4], [ports[1]] * 3)
        self.assertEqual(ports[4], ports[5])
        self.assertEqual(len(set(ports)), 4)
        self.assertEqual([e[2] for e in self.events], [None] + [f"step={n}" for n in range(1, 7)])
        self.assertEqual([e[3] for e in self.events if e[0] == "POST"], [b"id=0", b"id=1"])

    def test_server_closes_connection_or_idle_socket(self):
        with procedure_batch(self.client, 2):
            for mode in ("close", "stale"):
                self.client.request(READ, {"mode": mode})
                self.client.request(READ)
                self.assertNotEqual(self.events[-1][1], self.events[-2][1])
        self.assertEqual(len(self.events), 4)

    def test_lost_save_reply_never_replays_and_readback_uses_new_socket(self):
        with procedure_batch(self.client, 2):
            self.client.request(READ)
            with self.assertRaises(ApiError) as error:
                self.client.request(SAVE, form={"command": "drop"})
            self.assertEqual(error.exception.code, "API_CONNECTION_FAILED")
            self.client.request(READ)
        self.assertEqual([e[0] for e in self.events], ["GET", "POST", "GET"])
        self.assertEqual(len(set(e[1] for e in self.events)), 3)

    def test_single_file_and_proxy_keep_original_transport(self):
        with procedure_batch(self.client, 1):
            self.client.request(READ)
            self.client.request(READ)
        self.assertNotEqual(self.events[0][1], self.events[1][1])
        from unittest.mock import Mock
        for scheme in ("http", "https"):
            request = Request(f"{scheme}://fixture.invalid" + READ)
            request.set_proxy("proxy.invalid", "http")
            request._procedure_slot = Mock()
            self.assertIsNone(_batch_handler(None).http_open(request))
            request._procedure_slot.open.assert_not_called()
