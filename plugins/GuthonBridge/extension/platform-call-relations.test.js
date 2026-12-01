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

function platform({ bulk = true, failPage = false, failTree = false, loop = false, noLogin = false } = {}) {
    const calls = [];
    const operation = new AbortController();
    const auth = () => ({ user: { userId: noLogin ? "" : "u1" } });
    const systems = [
        { systemId: "SYS-1", systemAliasId: "home", dataSourceId: "D1" },
        { systemId: "SYS-SHARED", systemAliasId: "shared", dataSourceId: "D1" },
        { systemId: "SYS-2", systemAliasId: "shipping", dataSourceId: "D2" },
    ];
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
        "PG-SERVICE": { bean: { ...servicePage, compScript: '$vs.thread.runFutureTask("demo.worker", "dispatch", $args)' }, version: "s-1" },
    };
    const catalogs = { D1: [parent], D2: [duplicate, worker] };
    function getData(endpoint, params) {
        switch (endpoint) {
            case "isLogin.htm": return auth();
            case "developSystemList.htm": return systems;
            case "list.htm":
                if (!Object.hasOwn(params, "systemId")) return [{ dataSourceId: "D1" }, { dataSourceId: "D2" }];
                if (failTree && params.systemId === "SYS-2") throw new Error("tree unavailable");
                return { list: [{ mkId: "MK-1", children: Object.values(info).map(item => item.bean)
                    .filter(item => item.systemId === params.systemId).map(({ pageId, systemId, pageType, pageName }) =>
                        ({ pageId, systemId, pageType, pageName })) }] };
            case "getPageBaseInfo.htm": return { page: info[params.pageId]?.bean };
            case "getPageModuleXml.htm":
                if (failPage && params.pageId === "PG-UI") throw new Error("page unavailable");
                return info[params.pageId];
            case "getProcTree.htm": return { list: catalogs[params.dataSourceId] };
            case "getFunList.htm": return { list: [{ funId: scripts[params.procedureId].funId }] };
            case "getFunInfo.htm": return { bean: scripts[params.procedureId] };
            case "getProcedures.htm":
                if (!bulk) throw new Error("bulk unavailable");
                return { list: catalogs[params.dataSourceId].map(parent => ({ ...parent,
                    funs: [scripts[parent.procedureId]], dataSourceId: params.dataSourceId })),
                    ...(loop ? { guid: "repeat" } : {}) };
            case "getNextPage.htm": return { list: [], guid: "repeat" };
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

for (const bulk of [false, true]) {
    test(`platform-only traversal links procedures, services and PAGE events across systems (bulk=${bulk})`, async () => {
        const f = platform({ bulk });
        const run = await f.run(main, "down");
        assert.equal(run.complete, true);
        assert.deepEqual(run.hits.map(hit => [hit.to.pageId, hit.to.systemId, hit.location.layer]),
            [["PG-SERVICE", "SYS-SHARED", "product"]]);

        const callers = await f.run(service, "up");
        assert.equal(callers.complete, true);
        assert.equal(callers.stats.systems, 3);
        assert.equal(callers.stats.dataSources, 2);
        assert.deepEqual(callers.hits.map(hit => hit.from.pageId || hit.from.procedureId).sort(), ["PG-UI", "PR-MAIN"]);
        assert.equal(callers.hits.find(hit => hit.from.pageId === "PG-UI").location.path, "/fields/0/serviceEvents/beforeSave");
        assert.equal(f.calls.some(call => call.endpoint === "getFunList.htm"), !bulk);

        const upstream = await f.run(main, "up");
        assert.deepEqual(upstream.hits.map(hit => hit.from.procedureId), ["PR-WORKER"]);
        assert.equal(upstream.unresolved[0].problem, "存在多个平台对象");
        const downService = await f.run(service, "down");
        assert.equal(downService.hits[0].to.dataSourceId, "D2");
    });
}

test("local index evidence supplements both directions without certifying stale or unrelated results", async () => {
    const f = platform();
    const candidate = { node: { kind: "page", pageId: "PG-UI", systemId: "SYS-1", version: "cached" },
        fragments: [{ path: "/fields/0/serviceEvents/beforeSave", label: "", text: '$vs.thread.runServiceCompFutureTask("PG-SERVICE", $args)' }] };
    const localResult = { ok: true, documents: [candidate, { ...candidate, node: { ...candidate.node, systemId: "SYS-WRONG" } }],
        truncated: true };
    const up = await f.run(service, "up", { local: async () => localResult });
    assert.equal(up.hits.find(hit => hit.from.pageId === "PG-UI").evidence, "both");
    assert.equal(up.hits.length, 2);
    assert.equal(up.local.truncated, true);
    const partial = await platform({ failPage: true, failTree: true }).run(service, "up", { local: async () => localResult });
    assert.equal(partial.complete, false);
    assert.ok(partial.unresolved.some(hit => hit.evidence === "nexus"));
    const down = await f.run(service, "down", { local: async () => ({ ok: true, documents: [{
        node: { ...service, version: "s-local" }, fragments: [{ path: "/compScript", label: "", text: '$vs.proc.runServiceComp("PG-SERVICE", $args)' }],
    }] }) });
    assert.equal(down.hits.find(hit => hit.evidence === "nexus").platformChecked, true);
    assert.equal(down.hits.find(hit => hit.evidence === "nexus").from.version, "s-local");
    assert.equal((await f.run(main, "down", { local: () => { throw Error("offline"); } })).hits[0].evidence, "platform");
});

test("missing permissions, cancellation and repeated cursors never report a false complete scan", async () => {
    await assert.rejects(platform({ noLogin: true }).run(service, "up"), /请先登录/);
    const f = platform();
    f.operation.abort();
    await assert.rejects(f.run(service, "up"), { name: "AbortError" });
    assert.equal(f.calls.length, 0);
    assert.equal((await platform({ loop: true }).run(main, "up")).complete, false);
});

test("both injections load relation parser, reader and panel before content", () => {
    const scripts = require("./manifest.json").content_scripts[0].js;
    const worker = fs.readFileSync(require.resolve("./background.js"), "utf8");
    const files = ["call-relation-core.js", "platform-call-relations.js", "call-relation-panel.js", "content.js"];
    assert.deepEqual(scripts.filter(file => files.includes(file)), files);
    assert.ok(worker.includes(files.slice(0, -1).map(file => '"' + file + '"').join(", ")));
});
