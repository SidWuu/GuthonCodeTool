"""Check HTTP deadlines through the source pull commands."""

from http.client import BadStatusLine, HTTPResponse, IncompleteRead
from io import BytesIO
import json
from threading import Barrier
from unittest.mock import Mock, patch
from urllib.parse import parse_qsl, urlsplit

from providers.api import native_page
from providers.api.client import ApiClient, ApiError, source_pull_timeout
from providers.api.download import BASE, download
from test_api_pull import PullPlatform
from test_provider_regressions import WorkspaceCase


class ApiRequestTimeoutTest(WorkspaceCase):
    def test_save_transport_evidence_omits_response_and_does_not_retry(self):
        from urllib.error import HTTPError, URLError
        from providers.api.client import save_failure_details
        for error, key, expected in (
            (HTTPError("private", 504, "private", {}, None), "saveHttpStatus", 504),
            (URLError(TimeoutError("private")), "saveFailure", "等待平台超时"),
            (ConnectionResetError("private"), "saveFailure", "连接被重置"),
            (IncompleteRead(b"private"), "saveFailure", "HTTP 应答不完整"),
        ):
            opener = Mock()
            opener.open.side_effect = error
            client = ApiClient("https://fixture.invalid", opener=opener)
            with self.assertRaises(ApiError) as caught:
                client.request("/develop/procedure/admin/saveFunScript.htm", form={"funScript": "private"})
            details = save_failure_details(caught.exception)
            self.assertEqual(details[key], expected)
            self.assertNotIn("private", str(details))
            self.assertEqual(opener.open.call_count, 1)

    def test_unexpected_login_data_stops_before_the_next_step_without_a_session(self):
        for step, replies in (
            ("login", [["unexpected"]]),
            ("captcha", [["unexpected"]]),
            ("login", [{"cloudpath": "https://fixture.invalid"}, {}, {}, ["unexpected"]]),
        ):
            with self.subTest(step=step, length=len(replies)):
                client = ApiClient("https://fixture.invalid", opener=Mock())
                with patch.object(client, "request", side_effect=replies) as calls, self.assertRaises(ApiError) as caught:
                    if step == "captcha":
                        client.captcha()
                    else:
                        client.login("fixture", "placeholder")
                self.assertEqual(caught.exception.code, "API_RESPONSE_INVALID")
                self.assertEqual(calls.call_count, len(replies))
                self.assertIsNone(client.session)
                self.assertFalse(client.has_session_credentials)
                client.opener.open.assert_not_called()

    def test_broken_http_response_is_a_safe_api_error_and_never_replays_a_save(self):
        for failure in (IncompleteRead(b"private bytes", 16), BadStatusLine("private header")):
            with self.subTest(response=type(failure).__name__):
                opener = Mock()
                opener.open.side_effect = failure
                client = ApiClient("https://fixture.invalid", opener=opener)
                with self.assertRaises(ApiError) as caught:
                    client.request("/develop/vscode/source/upload/commitProcFun.htm", form={"base64": "private"})
                self.assertEqual(caught.exception.code, "API_RESPONSE_INVALID")
                self.assertNotIn("private", str(caught.exception))
                self.assertEqual(opener.open.call_count, 1)

    def test_captcha_rejects_partial_responses_and_keeps_the_bounded_read(self):
        for body, size in ((b"abc", 3), (b"abc", 9), (b"", 0), (b"x" * 524289, 524289)):
            with self.subTest(length=len(body), declared=size):
                sock = Mock()
                sock.makefile.return_value = BytesIO(
                    b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: "
                    + str(size).encode() + b"\r\n\r\n" + body)
                response = HTTPResponse(sock)
                response.begin()
                opener = Mock()
                opener.open.side_effect = [BytesIO(b'{"code":0,"data":{"cloudpath":"https://fixture.invalid"}}'), response]
                client = ApiClient("https://fixture.invalid", opener=opener)
                if size == len(body) == 3:
                    self.assertEqual(client.captcha()["image"], "data:image/png;base64,YWJj")
                else:
                    with self.assertRaises(ApiError) as caught:
                        client.captcha()
                    self.assertEqual(caught.exception.code, "API_CAPTCHA_INVALID")
                self.assertEqual(opener.open.call_count, 2)

    def test_download_overlaps_four_independent_continuations_and_preserves_scope_order(self):
        for identities in (("S1", "S2", "S3", "S4"), ("S1", "S2", "S3", "D1")):
            with self.subTest(identities=identities):
                systems = [identity for identity in identities if identity.startswith("S")]
                continuations = Barrier(len(identities), timeout=3)
                opener = Mock()
                client = ApiClient("https://fixture.invalid", opener=opener)
                client.session = {}

                def page(sid, number):
                    return {"systemId": sid, "pageId": f"P{number}", "pageSubId": "aa",
                            "pageType": 0, "fileName": "module.gss", "xml": f"source {sid} {number}"}

                def package(number):
                    return {"dataSourceId": "D1", "procedureId": "PK", "subPath": "fixture",
                            "funs": [{"funId": f"F{number}", "funScript": f"source {number}"}]}

                def open_source(request, *, timeout):
                    url = urlsplit(request.full_url)
                    endpoint = url.path.rsplit("/", 1)[-1]
                    params = dict(parse_qsl(url.query))
                    if endpoint == "developSystemList.htm":
                        data = [{"systemId": sid, "dataSourceId": "D1"} for sid in systems]
                    elif endpoint == "list.htm":
                        data = [{"dataSourceId": "D1"}]
                    elif endpoint == "getModulePages.htm":
                        sid = params["systemId"]
                        data = {"list": [page(sid, 1)], "guid": sid}
                    elif endpoint == "getProcedures.htm":
                        data = {"list": [package(1)], "guid": "D1"}
                    elif endpoint == "getNextPage.htm":
                        identity = params["guid"]
                        if identity in identities:
                            continuations.wait()
                        data = [package(2)] if identity == "D1" else [page(identity, 2)]
                    elif endpoint == "getPageModuleXml.htm":
                        form = dict(parse_qsl(request.data.decode(), keep_blank_values=True))
                        data = {"bean": {"pageId": form["pageId"], "pageType": 0,
                                         "compScript": f"source {form['pageId']}"}, "version": "v1"}
                    else:
                        self.assertIn(endpoint, {"getTables.htm", "getViews.htm", "getSystemScripts.htm", "getConfigs.htm"})
                        data = []
                    return BytesIO(json.dumps({"code": 0, "data": data}).encode())

                opener.open.side_effect = open_source
                files, scope = download(client, {"systemIds": systems, "dataSourceIds": [],
                                                  "allSystems": False, "includeProjectFiles": False})
                self.assertEqual(scope["dataSourceIds"], ["D1"])
                self.assertEqual([(file.metadata["systemId"], file.metadata["pageId"]) for file in files if file.kind == "page"],
                                 [(sid, page_id) for sid in systems for page_id in ("P1", "P2")])
                self.assertEqual([file.metadata["funId"] for file in files if file.kind == "procedure"], ["F1", "F2"])

    def test_expiry_restarts_download_from_first_pages_after_session_recovery(self):
        platform = PullPlatform()
        opener = Mock()
        client = ApiClient(platform.root_url, opener=opener)
        client.session = {"generation": 1}
        client._session_auth = ("fixture", "fixture")
        procedure_requests = []

        def open_source(request, *, timeout):
            url = urlsplit(request.full_url)
            endpoint = url.path.removeprefix(urlsplit(platform.root_url).path)
            params = dict(parse_qsl(url.query)) or None
            form = dict(parse_qsl(request.data.decode(), keep_blank_values=True)) if request.data else None
            if endpoint in {BASE + "getProcedures.htm", BASE + "getNextPage.htm"}:
                generation = client.session["generation"]
                procedure_requests.append((generation, endpoint))
                if generation == 1 and endpoint.endswith("getNextPage.htm"):
                    return BytesIO(b'{"code":2}')
            data = platform.request(endpoint, params, form=form)
            return BytesIO(json.dumps({"code": 0, "data": data}).encode())

        def renew(*_credentials):
            client.session = {"generation": 2}

        opener.open.side_effect = open_source
        with patch.object(client, "_authenticate", side_effect=renew) as authenticate:
            files, _ = download(client, {"systemIds": ["S1"], "dataSourceIds": [],
                                         "allSystems": False, "includeProjectFiles": False})
        authenticate.assert_called_once_with("fixture", "fixture")
        self.assertEqual(procedure_requests, [(generation, BASE + endpoint) for generation in (1, 2)
                                             for endpoint in ("getProcedures.htm", "getNextPage.htm")])
        self.assertEqual([file.metadata["funId"] for file in files if file.kind == "procedure"], ["first", "second"])

    def test_pull_and_refresh_allow_slow_platform_responses(self):
        workspace = self.register("api")
        key = workspace["workspaceKey"]
        platform = PullPlatform()
        scope = {"systemIds": ["S1"], "dataSourceIds": ["D1"], "allSystems": False, "includeProjectFiles": False}
        self.tool("api", key=key, args=["configure"], payload={"serverUrl": platform.root_url, **scope})
        platform.pages = [{
            "pageId": "P1", "pageSubId": "1F", "pageType": 1, "fileName": "P1.xml", "versionMac": "v1",
            "xml": native_page.encode({"pageId": "P1", "title": "Fixture"}),
        }]
        opener = Mock()

        def open_source(request, *, timeout):
            if timeout < 135:
                raise TimeoutError("simulated source request took 135 seconds")
            url = urlsplit(request.full_url)
            endpoint = url.path.removeprefix(urlsplit(platform.root_url).path)
            params = dict(parse_qsl(url.query)) or None
            form = dict(parse_qsl(request.data.decode(), keep_blank_values=True)) if request.data else None
            data = platform.request(endpoint, params, form=form)
            return BytesIO(json.dumps({"code": 0, "data": data}).encode())

        opener.open.side_effect = open_source
        client = ApiClient(platform.root_url, opener=opener)
        client.session = {}
        with (
            patch("providers.api.cli.client_for", return_value=client),
            patch("providers.api.sync.client_for", return_value=client),
        ):
            for action, payload in (
                ("pull", {}),
                ("scope-apply", {"settings": scope}),
                ("refresh", {"prefix": "systems/S1/pages"}),
            ):
                with self.subTest(action=action):
                    opener.reset_mock()
                    platform.requests.clear()
                    result = self.tool("api", key=key, args=[action], payload=payload)
                    self.assertTrue(result["downloadComplete"])
                    self.assertIn((BASE + "getModuleTree.htm", None), platform.requests)
                    if action != "refresh":
                        self.assertIn((BASE + "getNextPage.htm", {"guid": "fixture-next"}), platform.requests)
                    self.assertEqual({call.kwargs["timeout"] for call in opener.open.call_args_list}, {300})

        opener.open.side_effect = None
        opener.open.return_value = BytesIO(b'{"code":0,"data":{}}')
        client.request("/develop/login/isLogin.htm")
        self.assertEqual(opener.open.call_args.kwargs["timeout"], 120)

    def test_explicit_timeout_controls_page_export_without_retry(self):
        opener = Mock()
        opener.open.side_effect = TimeoutError("simulated timeout")
        client = ApiClient("https://fixture.invalid", opener=opener, timeout=10)

        with source_pull_timeout(), self.assertRaises(ApiError) as failure:
            client.request(BASE + "getModulePages.htm", {"systemId": "S1"})

        self.assertEqual(failure.exception.code, "API_CONNECTION_FAILED")
        self.assertEqual(opener.open.call_count, 1)
        self.assertEqual(opener.open.call_args.kwargs["timeout"], 10)
