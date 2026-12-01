(function (root) {
    const core = root.GuthonBridgeCallRelationCore
        || (typeof module === "object" && require("./call-relation-core"));
    const admin = "/develop/procedure/admin/";
    const download = "/develop/vscode/source/download/";
    const maxConcurrentReads = 4;

    function records(data) {
        const list = Array.isArray(data) ? data : data?.list;
        if (!Array.isArray(list)) throw new Error("平台未返回对象目录");
        return list;
    }

    function text(value) {
        return typeof value === "string" || typeof value === "number" ? String(value) : "";
    }

    function nodeName(value) {
        return [value.funName, value.pageName, value.title, value.name].find(name => typeof name === "string") || "";
    }

    function procedureNode(value, dataSourceId, parent) {
        const node = {
            kind: "procedure", dataSourceId, procedureId: text(parent.procedureId || value.procedureId),
            alias: text(parent.procedureAliasId || parent.subPath?.replaceAll("/", ".")),
            funId: text(value.funId), name: nodeName(value), version: text(value.versionMac),
        };
        core.validateTarget(node);
        if (!core.alias.test(node.alias)) throw new Error("过程函数缺少包名");
        if (value.procedureId && value.procedureId !== node.procedureId) throw new Error("函数不属于目录中的过程包");
        if (value.dataSourceId && text(value.dataSourceId) !== dataSourceId) throw new Error("函数数据源与目录不一致");
        return node;
    }

    function pageNode(value, system) {
        const node = {
            kind: "page", systemId: system.systemId, dataSourceId: system.dataSourceId,
            pageId: text(value.pageId), alias: text(value.pageAliasId), pageType: text(value.pageType),
            name: nodeName(value), version: text(value.versionMac ?? value.version),
        };
        core.validateTarget(node);
        if (value.systemId && text(value.systemId) !== node.systemId) throw new Error("PAGE 与系统目录身份不一致");
        return node;
    }

    function createReader({ origin = location.origin, fetcher = fetch } = {}) {
        async function read(path, params, signal, method = "POST", headers) {
            signal.throwIfAborted();
            const url = new URL(path, origin);
            const form = new URLSearchParams(params);
            if (method === "GET") url.search = form.toString();
            const response = await fetcher(url.href, {
                method, credentials: "same-origin", mode: "same-origin", redirect: "error",
                headers: method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : headers,
                ...(method === "POST" ? { body: form } : {}),
                signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
            });
            if (!response.ok) throw new Error("平台返回 HTTP " + response.status);
            // Legacy PAGE versions can be JSON integers beyond Number's precision.
            const raw = await response.text();
            const data = JSON.parse(raw.replace(/("(?:\\.|[^"\\])*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
                (token, quoted, number) => quoted || (/^-?\d{16,}$/.test(number) ? JSON.stringify(number) : token)));
            if (data.code === 2) throw new Error("平台登录已失效或接口需要独立登录");
            if (data.code !== 0 || data.data == null) throw new Error("平台拒绝读取 " + url.pathname.split("/").at(-1));
            return data.data;
        }

        function bulk(endpoint, params, signal) {
            return read(download + endpoint + ".htm", params, signal, "GET", { "plugin-version": "1.0.10" });
        }

        async function session(signal) {
            const { user } = await read("/develop/login/isLogin.htm", {}, signal, "GET");
            if (!text(user?.userId)) throw new Error("请先登录谷神开发平台");
            return text(user.userId);
        }

        async function scope(signal) {
            const userId = await session(signal);
            const [systems, dataSources] = await Promise.all([
                read("/develop/systems/apps/developSystemList.htm", {}, signal, "GET"),
                read("/develop/systems/datasource/list.htm", {}, signal, "GET"),
            ]);
            const visibleSources = new Set(records(dataSources).map(value => text(value.dataSourceId)).filter(value => core.scopeId.test(value)));
            const systemDirectory = new Map();
            for (const item of records(systems)) {
                const systemId = text(item.systemId);
                if (!core.scopeId.test(systemId) || systemDirectory.has(systemId)) throw new Error("平台返回的应用系统身份无效或重复");
                const candidate = text(item.dataSourceId);
                systemDirectory.set(systemId, { systemId, name: text(item.systemName), alias: text(item.systemAliasId || item.systemAlias || item.systemCode),
                    dataSourceId: visibleSources.has(candidate) ? candidate : "" });
            }
            return { userId, systems: [...systemDirectory.values()], dataSources: [...visibleSources] };
        }

        async function parents(dataSourceId, signal) {
            return records(await read(admin + "getProcTree.htm", { dataSourceId }, signal));
        }

        async function functionSource(node, signal) {
            const { bean } = await read(admin + "getFunInfo.htm", { procedureId: node.procedureId, funId: node.funId }, signal);
            if (bean?.funId !== node.funId) throw new Error("平台函数正文与对象身份不一致");
            return procedureDocument(procedureNode(bean, node.dataSourceId, {
                procedureId: node.procedureId, procedureAliasId: node.alias,
            }), bean);
        }

        function procedureDocument(node, bean) {
            if (typeof bean.funScript !== "string" || !node.version) throw new Error("平台未返回过程函数正文版本");
            const fragments = [{ path: "", label: node.funId, text: bean.funScript, product: bean.prodScript }];
            return { node, fragments };
        }

        async function* iterateProcedures(dataSourceId, signal, onError) {
            let batch;
            try {
                const first = await bulk("getProcedures", { dataSourceId }, signal);
                records(first);
                batch = first;
            } catch {
                signal.throwIfAborted();
            }
            if (batch) {
                const seen = new Set();
                while (true) {
                    for (const parent of records(batch)) {
                        if (parent.dataSourceId && text(parent.dataSourceId) !== dataSourceId) {
                            onError();
                            continue;
                        }
                        let functions;
                        try {
                            functions = records(parent.funs);
                        } catch {
                            onError();
                            continue;
                        }
                        for (const bean of functions) {
                            let node;
                            try {
                                node = procedureNode(bean, dataSourceId, parent);
                            } catch {
                                onError();
                                continue;
                            }
                            yield { node, document: typeof bean.funScript === "string" && node.version ? procedureDocument(node, bean) : undefined };
                        }
                    }
                    if (!batch.guid) return;
                    if (typeof batch.guid !== "string" || seen.has(batch.guid)) throw new Error("平台过程目录游标重复或无效");
                    seen.add(batch.guid);
                    batch = await bulk("getNextPage", { guid: batch.guid }, signal);
                }
            }
            for (const parent of await parents(dataSourceId, signal)) {
                try {
                    if (!core.procedureId.test(text(parent.procedureId)) ||
                        (parent.dataSourceId && text(parent.dataSourceId) !== dataSourceId)) throw new Error("无效过程包");
                    const data = await read(admin + "getFunList.htm", { procedureId: parent.procedureId }, signal);
                    for (const bean of records(data)) {
                        let node;
                        try {
                            node = procedureNode(bean, dataSourceId, parent);
                        } catch {
                            onError();
                            continue;
                        }
                        yield { node };
                    }
                } catch {
                    signal.throwIfAborted();
                    onError();
                }
            }
        }

        async function proceduresNamed(reference, currentScope, signal) {
            const result = await read(admin + "search.htm", { keyword: reference.funId }, signal);
            const candidates = new Map();
            for (const value of records(result)) {
                if (value.funId !== reference.funId) continue;
                const dataSourceId = text(value.dataSourceId || value.datasourceId);
                const names = [value.procedureAliasId, value.procedureName, value.className, value.procName, value.fullName, value.id];
                if (!currentScope.dataSources.includes(dataSourceId)
                    || !names.some(name => name === reference.alias || name === reference.alias + "." + value.funId)) continue;
                const node = procedureNode(value, dataSourceId, { procedureId: value.procedureId || value.procId,
                    procedureAliasId: reference.alias });
                candidates.set(core.identity(node), node);
            }
            return [...candidates.values()];
        }

        async function pages(system, signal) {
            const root = records(await read("/develop/dev/models/list.htm", { systemId: system.systemId }, signal));
            const pending = [...root];
            const found = new Map();
            while (pending.length) {
                const item = pending.pop();
                if (!item || typeof item !== "object") continue;
                if (core.pageId.test(text(item.pageId))) {
                    const node = pageNode(item, system);
                    const previous = found.get(node.pageId);
                    if (previous && previous.pageType && node.pageType && previous.pageType !== node.pageType) {
                        throw new Error("模块目录中的 PAGE 身份冲突");
                    }
                    if (!previous || !previous.pageType) found.set(node.pageId, node);
                    continue;
                }
                for (const child of Object.values(item)) {
                    if (child && typeof child === "object") pending.push(child);
                }
            }
            return [...found.values()];
        }

        async function pageSource(node, signal) {
            const { bean, version } = await read("/develop/dev/pages/getPageModuleXml.htm", { pageId: node.pageId }, signal);
            if (bean?.pageId !== node.pageId || version == null || version === "" ||
                (node.pageType && bean.pageType != null && text(bean.pageType) !== node.pageType)) {
                throw new Error("平台 PAGE 正文与对象或版本不一致");
            }
            const system = { systemId: node.systemId, dataSourceId: node.dataSourceId };
            const updated = pageNode({ ...bean, pageType: bean.pageType ?? node.pageType,
                pageName: bean.pageName || node.name, versionMac: version }, system);
            if (!updated.pageType || (updated.pageType === "0" && typeof bean.compScript !== "string")) {
                throw new Error("平台未返回可识别的 PAGE 脚本");
            }
            return { node: updated, fragments: core.pageFragments(bean) };
        }

        async function pageIdentity(id, currentScope, signal, preferredSystem = "") {
            let info;
            try {
                info = (await read("/develop/dev/pages/getPageBaseInfo.htm", { pageId: id }, signal)).page;
            } catch {
                signal.throwIfAborted();
            }
            if (info?.pageId === id && info.systemId && info.pageType != null) {
                const system = currentScope.systems.find(item => item.systemId === info.systemId);
                if (!system || (preferredSystem && system.systemId !== preferredSystem)) throw new Error("PAGE 不属于当前平台的所选系统");
                return [pageNode(info, system)];
            }
            const systems = currentScope.systems.filter(system => !preferredSystem || system.systemId === preferredSystem);
            const found = [];
            await forEachLimited(systems, async system => {
                found.push(...(await pages(system, signal)).filter(item => item.pageId === id));
            }, signal);
            return found;
        }

        async function source(node, signal) {
            return node.kind === "procedure" ? functionSource(node, signal) : pageSource(node, signal);
        }

        async function describe(target, currentScope, signal) {
            if (target.kind === "page") {
                const nodes = await pageIdentity(target.pageId, currentScope, signal, target.systemId);
                if (nodes.length !== 1) throw new Error("平台未返回唯一的 PAGE 身份");
                return nodes[0];
            }
            if (!currentScope.dataSources.includes(target.dataSourceId)) throw new Error("过程函数不在当前账号的数据源范围");
            const matches = (await parents(target.dataSourceId, signal)).filter(item => item.procedureId === target.procedureId);
            if (matches.length !== 1) throw new Error("平台未返回唯一的过程包身份");
            return procedureNode({ funId: target.funId }, target.dataSourceId, matches[0]);
        }

        return { session, scope, describe, source, iterateProcedures, pages, proceduresNamed, pageIdentity };
    }

    async function forEachLimited(items, visit, signal) {
        let position = 0;
        const errors = new Array(maxConcurrentReads);
        await Promise.all(Array.from({ length: Math.min(items.length, maxConcurrentReads) }, async (_, worker) => {
            try {
                while (position < items.length) {
                    signal.throwIfAborted();
                    await visit(items[position++]);
                }
            } catch (error) {
                errors[worker] = error;
            }
        }));
        signal.throwIfAborted();
        const error = errors.find(Boolean);
        if (error) throw error;
    }

    function callsIn(document) {
        const calls = [];
        let incomplete = false;
        for (const fragment of document.fragments) {
            const parsed = core.fragmentCalls(fragment);
            calls.push(...parsed.calls);
            incomplete ||= parsed.incomplete;
        }
        return { calls, incomplete };
    }

    async function findRelations(reader, request, { signal, local, progress = () => {} }) {
        const seed = core.validateTarget(request.target);
        if (!["up", "down"].includes(request.direction)) throw new Error("无效调用查询方向");
        const scope = await reader.scope(signal);
        const exact = await reader.describe(seed, scope, signal);
        const initial = await reader.source(exact, signal);
        const target = initial.node;
        if (target.kind === "page" && target.pageType !== "0") throw new Error("当前 PAGE 不是服务组件，请选择服务组件或过程函数");
        const stats = { systems: scope.systems.length, dataSources: scope.dataSources.length, catalogDone: 0, read: 0, total: 0, failed: 0, dynamic: 0 };
        const issues = [];
        const recordFailure = (node, problem) => {
            stats.failed++;
            const label = node.pageId ? [node.systemId, node.pageId].join(" / ")
                : [node.systemId || node.dataSourceId, node.alias, node.funId].filter(Boolean).join(" / ");
            if (issues.length < 30) issues.push({ label, problem });
        };
        const hits = [];
        const unresolved = [];
        const catalog = new Map([[core.identity(target), target]]);
        const inspected = new Set();
        const broken = new Set();
        let indexResult;
        const indexTask = Promise.resolve().then(() => local?.(target, request.direction)).catch(() => null).then(result => {
            if (signal.aborted || !result?.ok || !Array.isArray(result.documents)) return;
            indexResult = result;
            progress({ ...stats, local: result.documents.length });
        });
        if (request.direction === "down") {
            const lookups = new Map();
            const search = async reference => {
                const key = JSON.stringify(reference);
                if (!lookups.has(key)) lookups.set(key, reference.kind === "page"
                    ? reader.pageIdentity(reference.pageId, scope, signal)
                    : reader.proceduresNamed(reference, scope, signal));
                return lookups.get(key);
            };
            const collect = async (from, parsed, evidence) => {
                const rows = [];
                await forEachLimited(parsed.calls, async call => {
                    let resolved;
                    try {
                        const candidates = call.problem ? [] : (await search(call.target))
                            .filter(node => node.kind !== "page" || node.pageType === "0");
                        resolved = core.resolveCall(call, candidates, scope, from);
                    } catch {
                        signal.throwIfAborted();
                        resolved = { problem: "平台目标目录读取失败" };
                    }
                    rows.push({ from, to: resolved.node, reference: call.target, location: call.location,
                        method: call.method, evidence, problem: resolved.problem, candidates: resolved.candidates });
                }, signal);
                return rows;
            };
            const parsed = callsIn(initial);
            inspected.add(core.identity(target));
            stats.read = stats.total = 1;
            if (parsed.incomplete) recordFailure(target, "产品继承脚本未完整解析");
            stats.catalogDone = stats.systems + stats.dataSources;
            progress(stats);
            const online = await collect(target, parsed, "platform");
            for (const row of online.filter(row => row.problem === "平台目标目录读取失败")) recordFailure(row.from, row.problem);
            hits.push(...online.filter(row => row.to));
            unresolved.push(...online.filter(row => !row.to));
            await indexTask;
            const indexed = [];
            for (const document of indexResult?.documents || []) {
                if (core.identity(document.node) !== core.identity(target)) continue;
                indexed.push(...await collect({ ...target, version: document.node.version }, callsIn(document), "nexus"));
            }
            mergeIndex(hits, unresolved, indexed, inspected);
            await checkSession();
            return { target, hits, unresolved, stats, issues, local: indexResult && { truncated: indexResult.truncated }, complete: !stats.failed };
        }

        const possible = [];
        const pending = new Map();
        const groups = [...scope.dataSources.map(id => ({ key: "procedure:" + id, dataSourceId: id })),
            ...scope.systems.map(system => ({ key: "page:" + system.systemId, system }))];
        const progressNow = () => progress({ ...stats, candidates: possible.length });
        function accept(document) {
            const key = core.identity(document.node);
            if (inspected.has(key)) return;
            catalog.set(key, document.node);
            inspected.add(key);
            stats.read++;
            const parsed = callsIn(document);
            if (parsed.incomplete) recordFailure(document.node, "产品继承脚本未完整解析");
            for (const call of parsed.calls) {
                if (call.problem) stats.dynamic++;
                if (core.matchesTarget(call.target, target)) possible.push({ from: document.node, call });
            }
        }
        accept(initial);
        await forEachLimited(groups, async group => {
            const failed = () => {
                if (!broken.has(group.key)) recordFailure(group.system || group, "平台目录读取不完整");
                broken.add(group.key);
            };
            try {
                if (group.system) {
                    for (const node of await reader.pages(group.system, signal)) {
                        const key = core.identity(node);
                        if (inspected.has(key)) continue;
                        catalog.set(key, node);
                        pending.set(key, node);
                    }
                } else {
                    for await (const { node, document } of reader.iterateProcedures(group.dataSourceId, signal, failed)) {
                        const key = core.identity(node);
                        if (inspected.has(key)) continue;
                        catalog.set(key, node);
                        if (document) accept(document);
                        else pending.set(key, node);
                    }
                }
            } catch {
                signal.throwIfAborted();
                failed();
            }
            stats.catalogDone++;
            stats.total = catalog.size;
            progressNow();
        }, signal);

        const preferred = new Set((indexResult?.documents || []).map(document => core.identity(document.node)));
        const remaining = [...pending.values()].filter(node => !inspected.has(core.identity(node)));
        remaining.sort((left, right) => Number(preferred.has(core.identity(right))) - Number(preferred.has(core.identity(left))));
        await forEachLimited(remaining, async node => {
            try {
                accept(await reader.source(node, signal));
            } catch {
                signal.throwIfAborted();
                recordFailure(node, "平台正文未完整读取");
            }
            progressNow();
        }, signal);

        const upperCandidates = [...catalog.values()].filter(node => core.matchesTarget(target, node));
        const targetCatalogIncomplete = call => {
            if (target.kind === "page") {
                return [...broken].some(group => group.startsWith("page:"));
            }
            const system = call.target.system && scope.systems.find(item => item.systemId === call.target.system || item.alias === call.target.system);
            return system?.dataSourceId ? broken.has("procedure:" + system.dataSourceId)
                : [...broken].some(group => group.startsWith("procedure:"));
        };
        const upperRows = (candidates, evidence) => candidates.flatMap(({ from, call }) => {
            const resolved = core.resolveCall(call, upperCandidates, scope, from, targetCatalogIncomplete(call));
            if (resolved.node && core.identity(resolved.node) !== core.identity(target)) return [];
            return [{ from, to: resolved.node, reference: call.target, location: call.location, method: call.method,
                evidence, problem: resolved.problem, candidates: resolved.candidates }];
        });
        const online = upperRows(possible, "platform");
        hits.push(...online.filter(row => row.to));
        unresolved.push(...online.filter(row => !row.to));
        await indexTask;
        const indexed = [];
        for (const document of indexResult?.documents || []) {
            const node = catalog.get(core.identity(document.node));
            if (!node) continue;
            const parsed = callsIn(document);
            for (const call of parsed.calls.filter(call => core.matchesTarget(call.target, target))) {
                indexed.push({ from: { ...node, version: document.node.version }, call });
            }
        }
        mergeIndex(hits, unresolved, upperRows(indexed, "nexus"), inspected);
        await checkSession();
        return { target, hits, unresolved, stats, issues, local: indexResult && { truncated: indexResult.truncated }, complete: !stats.failed };

        async function checkSession() {
            signal.throwIfAborted();
            if (await reader.session(signal) !== scope.userId) throw new Error("平台登录身份已变化，请重新查询");
        }
    }

    function mergeIndex(hits, unresolved, indexed, inspected) {
        const key = row => JSON.stringify([core.identity(row.from), row.to ? core.identity(row.to) : row.reference,
            row.location.path, row.location.line, row.method]);
        const known = new Map([...hits, ...unresolved].map(row => [key(row), row]));
        for (const row of indexed) {
            const match = known.get(key(row));
            if (match) {
                if (!match.indexVersion && row.from.version) match.indexVersion = row.from.version;
                match.evidence = "both";
                continue;
            }
            row.platformChecked = inspected.has(core.identity(row.from));
            known.set(key(row), row);
            (row.to ? hits : unresolved).push(row);
        }
    }

    const api = { createReader, findRelations, forEachLimited };
    root.GuthonBridgePlatformCallRelations = api;
    if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
