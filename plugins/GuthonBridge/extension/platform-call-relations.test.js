const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const core = require("./call-relation-core");
const { createReader, findRelations } = require("./platform-call-relations");

const main = { kind: "procedure", procedureId: "PR-MAIN", dataSourceId: "D1", alias: "demo.main", funId: "start" };
const service = { kind: "page", systemId: "SYS-SHARED", pageId: "PG-SERVICE" };
const parent = { procedureId: "PR-MAIN", procedureAliasId: "demo.main", subPath: "demo/main" };
const duplicate = { procedureId: "PR-DUP", procedureAliasId: "demo.main", subPath: "demo/main" };
const worker = { procedureId: "PR-WORKER", procedureAliasId: "demo.worker", subPath: "demo/worker" };
const page = { pageId: "PG-UI", systemId: "SYS-1", pageType: 2 };
const servicePage = { ...service, pageType: 0, pageName: "Synthetic service" };

function platform({ failPage = false, missingInfo = [], extraPages = 0, systemsCount = 3, noLogin = false, serviceScript } = {}) {
    const calls = [];
    const operation = new AbortController();
    const auth = () => ({ user: { userId: noLogin ? "" : "u1" } });
    const systems = [
        { systemId: "SYS-1", systemAliasId: "home", dataSourceId: "D1" },
        { systemId: "SYS-SHARED", systemAliasId: "shared", dataSourceId: "D1" },
        { systemId: "SYS-2", systemAliasId: "shipping", dataSourceId: "D2" },
    ];
    for (let i = 3; i < systemsCount; i++) systems.push({ systemId: `SYS-${i}`, dataSourceId: "D1" });
    const scripts = {
        "PR-MAIN": { funId: "start", versionMac: "p1", funScript: "@inherit();", prodScript: '$vs.proc.runServiceComp("PG-SERVICE", $args)' },
        "PR-DUP": { funId: "start", versionMac: "p2", funScript: "# No calls" },
        "PR-WORKER": { funId: "dispatch", versionMac: "p3",
            funScript: '#set($p=$vs.proc.find("demo.main",1800,"home"))\n$p.start()' },
    };
    const info = {
        "PG-UI": { bean: { ...page, fields: [{ fieldId: "SYNTHETIC", serviceEvents: {
            beforeSave: '$vs.thread.runServiceCompFutureTask("PG-SERVICE", $args)\n$vs.proc.invoke("demo.main", "start")',
        } }] }, version: "page-1" },
        "PG-SERVICE": { bean: { ...servicePage, compScript: serviceScript ?? '$vs.thread.runFutureTask("demo.worker", "dispatch", $args)' }, version: "s-1" },
    };
    for (let i = 0; i < extraPages; i++) info[`PG-EXTRA-${i}`] = { bean: { pageId: `PG-EXTRA-${i}`, systemId: "SYS-1", pageType: 0,
        compScript: '$vs.proc.runServiceComp("PG-SERVICE", $args)' }, version: "p-1" };
    const catalogs = { D1: [parent], D2: [duplicate, worker] };
    function getData(endpoint, params) {
        switch (endpoint) {
            case "isLogin.htm": return auth();
            case "developSystemList.htm": return systems;
            case "list.htm":
                if (!Object.hasOwn(params, "systemId")) return [{ dataSourceId: "D1" }, { dataSourceId: "D2" }];
                return { list: [{ mkId: "MK-1", children: Object.values(info).map(item => item.bean)
                    .filter(item => item.systemId === params.systemId).map(({ pageId, systemId, pageType, pageName }) =>
                        ({ pageId, systemId, pageType, pageName })) }] };
            case "getPageBaseInfo.htm": return { page: missingInfo.includes(params.pageId) ? null : info[params.pageId]?.bean };
            case "getPageModuleXml.htm":
                if (failPage && params.pageId === "PG-UI") throw new Error("page unavailable");
                return info[params.pageId];
            case "getProcTree.htm": return { list: catalogs[params.dataSourceId] };
            case "getFunInfo.htm": return { bean: scripts[params.procedureId] };
            case "search.htm": return { list: Object.entries(catalogs).flatMap(([id, entries]) => entries
                .filter(({ procedureId }) => scripts[procedureId].funId === params.keyword)
                .map(parent => ({ ...parent, funId: params.keyword, dataSourceId: id }))) };
            default: assert.fail("Unexpected endpoint " + endpoint);
        }
    }
    const reader = createReader({ origin: "https://fixture.test", fetcher: async (address, request) => {
        const url = new URL(address);
        const endpoint = url.pathname.split("/").at(-1);
        const params = Object.fromEntries(request.body || url.searchParams);
        calls.push({ endpoint, params });
        assert.equal(url.origin, "https://fixture.test");
        assert.equal(request.credentials, "same-origin");
        assert.equal(request.redirect, "error");
        const data = getData(endpoint, params);
        return { ok: true, text: async () => JSON.stringify({ code: 0, data }) };
    } });
    const run = (target, direction, options) => findRelations(reader, { target, direction },
        { signal: operation.signal, ...options });
    return { run, calls, operation };
}

function snapshot(node, text, path = "") {
    return { node: { version: "cached", ...node }, fragments: [{ path, label: "", text }] };
}

function indexResult(...documents) {
    return { local: async () => ({ ok: true, documents }) };
}

test("scanner handles multiline calls, service futures, masking and explicit routing", () => {
    const script = [
        '## $vs.proc.invoke("wrong.pkg","ignore")',
        '/* $vs.thread.run("wrong.pkg","ignore") */',
        '#set($text = \'$vs.proc.invoke("wrong.pkg","ignore")\')',
        '#set($p = $vs.proc.find("demo.main", 10,',
        '    "SYS-1"))',
        '$p.start(); $vs.proc.runServiceComp("PG-SERVICE", $args)',
        '$vs.proc.find("demo.worker").dispatch()',
        '$vs.thread.runFutureTask("demo.worker", "dispatch" + $suffix)',
        '#if($condition)',
        '#set($p = $vs.proc.find("other.package"))',
        '#end',
        '$p.start()',
        '$vs.proc.find("demo.main", 0, "SYS-1", $route).start()',
    ].join("\n");
    const hits = core.parseCalls(script);
    assert.deepEqual(hits.map(call => [call.method, call.target.funId || call.target.pageId, call.line, call.problem]),
        [["proc.find", "start", 6, ""], ["proc.runServiceComp", "PG-SERVICE", 6, ""],
            ["proc.find", "dispatch", 7, ""], ["thread.runFutureTask", undefined, 8, "过程包或函数名来自变量或表达式"],
            ["proc.find", "start", 13, "调用使用分系统路由"]]);
    assert.equal(hits[0].target.system, "SYS-1");
    assert.throws(() => core.validateTarget({ kind: "procedure", procedureId: "PR-A", funId: "f" }), /完整身份/);
    const parsed = core.fragmentCalls({
        path: "/script", productPath: "/superScript", text: '// @inherit();\r\n@inherit();\r\n$vs.thread.run("demo.main","start")',
        product: '// header\n$vs.proc.runServiceComp("PG-SERVICE", $args)',
    });
    assert.deepEqual(parsed.calls.map(call => [call.location.path, call.location.line]), [["/superScript", 2], ["/script", 3]]);
    assert.equal(core.fragmentCalls({ path: "", text: "@inherit();" }).incomplete, true);
});

test("downstream resolves cross-system targets and reads only the selected source", async () => {
    const f = platform();
    const run = await f.run(main, "down", { local: () => assert.fail("downstream must not query the index") });
    assert.equal(run.complete, true);
    assert.deepEqual(run.hits.map(hit => [hit.to.pageId, hit.to.systemId, hit.location.layer]),
        [["PG-SERVICE", "SYS-SHARED", "product"]]);
    assert.deepEqual(f.calls.filter(call => call.endpoint === "getFunInfo.htm" || call.endpoint === "getPageModuleXml.htm"),
        [{ endpoint: "getFunInfo.htm", params: { procedureId: "PR-MAIN", funId: "start" } }]);
    const downService = await f.run(service, "down");
    assert.equal(downService.hits[0].to.dataSourceId, "D2");
});

test("upstream checks only real index candidates and preserves cross-system ambiguity", async () => {
    const f = platform();
    const callers = await f.run(service, "up", indexResult(
        snapshot({ kind: "page", ...page }, '$vs.thread.runServiceCompFutureTask("PG-SERVICE", $args)', "/fields/0/serviceEvents/beforeSave"),
        { node: { ...main, version: "cached" }, fragments: [{ path: "", label: "start", text: "@inherit();",
            product: '$vs.proc.runServiceComp("PG-SERVICE", $args)' }] },
        snapshot({ kind: "page", ...page, systemId: "SYS-OUTSIDE" }, '$vs.proc.runServiceComp("PG-SERVICE", $args)'),
        snapshot({ kind: "page", ...page, pageId: "PG-COMMENT" }, '## $vs.proc.runServiceComp("PG-SERVICE", $args)'),
    ));
    assert.equal(callers.complete, false);
    assert.deepEqual(callers.hits.map(hit => hit.from.pageId || hit.from.procedureId).sort(), ["PG-UI", "PR-MAIN"]);
    assert.equal(callers.hits.find(hit => hit.from.pageId === "PG-UI").evidence, "both");
    assert.equal(callers.hits.find(hit => hit.from.procedureId === "PR-MAIN").location.layer, "product");
    assert.deepEqual(f.calls.filter(call => call.endpoint === "getPageModuleXml.htm").map(call => call.params.pageId),
        ["PG-SERVICE", "PG-UI"]);
    assert.equal(f.calls.some(call => call.params.pageId === "PG-COMMENT" || call.params.systemId), false);

    const upstream = await f.run(main, "up", indexResult(
        snapshot({ kind: "procedure", dataSourceId: "D2", procedureId: "PR-WORKER", funId: "dispatch" },
            '#set($p=$vs.proc.find("demo.main",1800,"home"))\n$p.start()'),
        snapshot({ kind: "page", ...page }, '$vs.proc.invoke("demo.main", "start")'),
    ));
    assert.deepEqual(upstream.hits.map(hit => hit.from.procedureId), ["PR-WORKER"]);
    assert.ok(upstream.unresolved.every(hit => hit.problem === "存在多个平台对象"));
    assert.equal(f.calls.filter(call => call.endpoint === "search.htm" && call.params.keyword === "start").length, 1);
});

test("SVN index caller identities resolve to exact platform objects within their data source", async () => {
    const f = platform();
    const run = await f.run(service, "up", indexResult({
        ...snapshot({ ...main, procedureId: "demo.main#start" }, "@inherit();"),
        fragments: [{ path: "", label: "start", text: "@inherit();", product: '$vs.proc.runServiceComp("PG-SERVICE", $args)' }],
    }));
    assert.equal(run.hits.length, 1);
    assert.equal(run.hits[0].from.procedureId, "PR-MAIN");
    assert.equal(run.hits[0].from.dataSourceId, "D1");
    assert.deepEqual(f.calls.filter(call => call.endpoint === "getFunInfo.htm").map(call => call.params.procedureId), ["PR-MAIN"]);
});

test("upstream platform reads stay bounded with thousands of visible pages or index candidates", async () => {
    const f = platform({ extraPages: 12000, systemsCount: 21 });
    const docs = Array.from({ length: 192 }, (_, i) => snapshot({ kind: "page", pageId: `PG-EXTRA-${i}`, systemId: "SYS-1" },
        '$vs.proc.runServiceComp("PG-SERVICE", $args)', "/compScript"));
    const run = await f.run(service, "up", indexResult(...docs));
    assert.equal(run.hits.length, 8);
    assert.equal(run.stats.skipped, 184);
    assert.equal(f.calls.filter(call => call.endpoint === "getPageModuleXml.htm").length, 9);
    assert.equal(f.calls.length, 22);
    assert.ok(f.calls.every(call => !call.params.systemId));
});

test("unavailable, empty and failed index lookups never fall back to a platform scan", async () => {
    for (const options of [{}, indexResult(), { local: () => { throw Error("offline"); } }]) {
        const f = platform({ extraPages: 12000, systemsCount: 21 });
        const run = await f.run(service, "up", options);
        assert.equal(run.complete, false);
        assert.equal(run.hits.length, 0);
        assert.equal(f.calls.length, 6);
        assert.equal(f.calls.filter(call => call.endpoint === "getPageModuleXml.htm").length, 1);
        assert.ok(f.calls.every(call => !call.params.systemId));
    }
});

test("a missing lower target never starts a directory crawl and repeated references share one lookup", async () => {
    const source = [
        '$vs.proc.runServiceComp("PG-NOT-FOUND", $args)',
        '$vs.thread.runServiceCompFutureTask("PG-NOT-FOUND", $args)',
        '$vs.proc.find("demo.main", 10, "home").start()',
        '$vs.proc.find("demo.main", 10, "shipping").start()',
        '$vs.proc.invoke("demo.other", "start")',
        ...Array.from({ length: 25 }, (_, i) => `$vs.proc.runServiceComp("PG-MISSING-${i}", $args)`),
    ].join("\n");
    const f = platform({ serviceScript: source, systemsCount: 21 });
    const run = await f.run(service, "down");
    assert.equal(run.complete, false);
    assert.equal(run.stats.skipped, 12);
    assert.deepEqual(run.hits.map(hit => hit.to.dataSourceId), ["D1", "D2"]);
    assert.ok(f.calls.every(call => !call.params.systemId));
    assert.equal(f.calls.filter(call => call.params.pageId === "PG-NOT-FOUND").length, 1);
    assert.equal(f.calls.filter(call => call.endpoint === "search.htm").length, 1);
    assert.equal(f.calls.length, 21);
});

test("PAGE identity fallback reads only the explicitly known system", async () => {
    const f = platform({ missingInfo: ["PG-SERVICE"], systemsCount: 21 });
    await f.run(service, "down");
    assert.deepEqual(f.calls.filter(call => call.params.systemId).map(call => call.params.systemId), ["SYS-SHARED"]);
    const unspecified = { ...service, systemId: "" };
    f.calls.length = 0;
    await assert.rejects(f.run(unspecified, "up"), /唯一的 PAGE 身份/);
    assert.ok(f.calls.every(call => !call.params.systemId));
});

test("a stale index hit stays a snapshot and a failed source read cannot certify it", async () => {
    const docs = [snapshot({ kind: "page", ...page }, '$vs.proc.runServiceComp("PG-SERVICE", $args)', "/oldScript")];
    const options = { local: async () => ({ ok: true, documents: docs, truncated: true }) };
    const run = await platform().run(service, "up", options);
    assert.equal(run.local.truncated, true);
    assert.equal(run.hits.find(hit => hit.evidence === "nexus").platformChecked, true);
    const failed = await platform({ failPage: true }).run(service, "up", options);
    assert.equal(failed.stats.failed, 1);
    assert.equal(failed.hits.length, 0);
});

test("missing permissions and cancellation stop platform reads", async () => {
    await assert.rejects(platform({ noLogin: true }).run(service, "up"), /请先登录/);
    const f = platform();
    f.operation.abort();
    await assert.rejects(f.run(service, "up"), { name: "AbortError" });
    assert.equal(f.calls.length, 0);
    const pending = platform();
    await assert.rejects(pending.run(service, "up", { local: () => {
        pending.operation.abort();
        return { ok: true, documents: [snapshot({ kind: "page", ...page }, '$vs.proc.runServiceComp("PG-SERVICE", $args)')] };
    } }), { name: "AbortError" });
    assert.equal(pending.calls.filter(call => call.endpoint === "getPageModuleXml.htm").length, 1);
});

test("both injections load relation parser, reader and panel before content", () => {
    const scripts = require("./manifest.json").content_scripts[0].js;
    const worker = fs.readFileSync(require.resolve("./background.js"), "utf8");
    const files = ["call-relation-core.js", "platform-call-relations.js", "call-relation-panel.js", "content.js"];
    assert.deepEqual(scripts.filter(file => files.includes(file)), files);
    assert.ok(worker.includes(files.slice(0, -1).map(file => '"' + file + '"').join(", ")));
});
