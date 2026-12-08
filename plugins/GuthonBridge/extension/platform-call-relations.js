(function (root) {
    const core = root.GuthonBridgeCallRelationCore
        || (typeof module === "object" && require("./call-relation-core"));
    const admin = "/develop/procedure/admin/";
    const maxConcurrentReads = 4;
    const maxCallerChecks = 8;
    const maxCalleeLookups = 16;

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
        async function read(path, params, signal, method = "POST") {
            signal.throwIfAborted();
            const url = new URL(path, origin);
            const form = new URLSearchParams(params);
            if (method === "GET") url.search = form.toString();
            const response = await fetcher(url.href, {
                method, credentials: "same-origin", mode: "same-origin", redirect: "error",
                ...(method === "POST" ? { body: form, headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } } : {}),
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
            return { userId, systems: [...systemDirectory.values()], dataSources: [...visibleSources], directoryReads: new Map() };
        }

        function readDirectory(scope, path, parameters, signal) {
            const key = JSON.stringify([path, parameters]);
            if (!scope.directoryReads.has(key)) scope.directoryReads.set(key, read(path, parameters, signal));
            return scope.directoryReads.get(key);
        }

        async function functionSource(node, signal) {
            const { bean } = await read(admin + "getFunInfo.htm", { procedureId: node.procedureId, funId: node.funId }, signal);
            if (bean?.funId !== node.funId) throw new Error("平台函数正文与对象身份不一致");
            const current = procedureNode(bean, node.dataSourceId, {
                procedureId: node.procedureId, procedureAliasId: node.alias,
            });
            if (typeof bean.funScript !== "string" || !current.version) throw new Error("平台未返回过程函数正文版本");
            return { node: current, fragments: [{ path: "", label: current.funId, text: bean.funScript, product: bean.prodScript }] };
        }

        async function proceduresNamed(reference, currentScope, signal) {
            const result = await readDirectory(currentScope, admin + "search.htm", { keyword: reference.funId }, signal);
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

        async function pages(system, currentScope, signal) {
            const root = records(await readDirectory(currentScope, "/develop/dev/models/list.htm", { systemId: system.systemId }, signal));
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
                (bean.systemId && text(bean.systemId) !== node.systemId) ||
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
                info = (await readDirectory(currentScope, "/develop/dev/pages/getPageBaseInfo.htm", { pageId: id }, signal)).page;
            } catch (error) {
                signal.throwIfAborted();
                if (!preferredSystem) throw error;
            }
            if (info?.pageId === id && info.systemId && info.pageType != null) {
                const system = currentScope.systems.find(item => item.systemId === text(info.systemId));
                if (!system || (preferredSystem && system.systemId !== preferredSystem)) throw new Error("PAGE 不属于当前平台的所选系统");
                return [pageNode(info, system)];
            }
            const system = currentScope.systems.find(item => item.systemId === preferredSystem);
            return system ? (await pages(system, currentScope, signal)).filter(item => item.pageId === id) : [];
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
            const parents = records(await readDirectory(currentScope, admin + "getProcTree.htm", { dataSourceId: target.dataSourceId }, signal));
            const matches = parents.filter(item => item.procedureId === target.procedureId);
            if (matches.length !== 1) throw new Error("平台未返回唯一的过程包身份");
            return procedureNode({ funId: target.funId }, target.dataSourceId, matches[0]);
        }

        return { session, scope, describe, source, proceduresNamed, pageIdentity };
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
        const { direction } = request;
        if (!["up", "down"].includes(direction)) throw new Error("无效调用查询方向");
        const scope = await reader.scope(signal);
        const exact = await reader.describe(seed, scope, signal);
        if (exact.kind === "page" && exact.pageType && exact.pageType !== "0") {
            throw new Error("当前 PAGE 不是服务组件，请选择服务组件或过程函数");
        }
        const initial = await reader.source(exact, signal);
        const target = initial.node;
        if (target.kind === "page" && target.pageType !== "0") throw new Error("当前 PAGE 不是服务组件，请选择服务组件或过程函数");
        const targetKey = core.identity(target);
        const stats = { failed: 0, skipped: 0, candidates: 0 };
        const issues = [];
        const hits = [];
        const unresolved = [];
        const recordFailure = (node, problem) => {
            stats.failed++;
            const label = (node.kind === "page" ? [node.systemId, node.pageId]
                : [node.dataSourceId, node.alias, node.funId]).filter(Boolean).join(" / ");
            if (issues.length < 30) issues.push({ label, problem });
        };
        const parse = document => {
            const parsed = callsIn(document);
            if (parsed.incomplete) recordFailure(document.node, "产品继承脚本未完整解析");
            return parsed.calls;
        };
        const row = (from, call, resolved, evidence) => ({
            from, to: resolved.node, reference: call.target, location: call.location,
            method: call.method, evidence, problem: resolved.problem, candidates: resolved.candidates,
        });
        let indexResult;
        const initialCalls = parse(initial);
        if (direction === "down") {
            const keyFor = reference => reference.kind === "page" ? reference.pageId : `${reference.alias}:${reference.funId}`;
            const references = new Map();
            for (const call of initialCalls) {
                if (!call.problem) references.set(keyFor(call.target), call.target);
            }
            const lookups = [...references.entries()].slice(0, maxCalleeLookups);
            const resolvedLookups = new Map();
            stats.skipped = references.size - lookups.length;
            progress({ stage: "lookups", total: lookups.length, checked: 0 });
            await forEachLimited(lookups, async ([key, reference]) => {
                try {
                    const candidates = reference.kind === "page"
                        ? (await reader.pageIdentity(reference.pageId, scope, signal)).filter(node => node.pageType === "0")
                        : await reader.proceduresNamed(reference, scope, signal);
                    resolvedLookups.set(key, { candidates });
                } catch {
                    signal.throwIfAborted();
                    const problem = "平台目标目录读取失败";
                    recordFailure(reference, problem);
                    resolvedLookups.set(key, { problem });
                }
                progress({ stage: "lookups", total: lookups.length, checked: resolvedLookups.size });
            }, signal);
            for (const call of initialCalls) {
                const lookup = resolvedLookups.get(keyFor(call.target));
                const resolved = call.problem ? { problem: call.problem }
                    : !lookup ? { problem: "达到本次目标核对上限" }
                        : lookup.problem ? lookup : core.resolveCall(call, lookup.candidates, scope, target);
                (resolved.node ? hits : unresolved).push(row(target, call, resolved, "platform"));
            }
        } else {
            progress({ stage: "index" });
            // A missing index must never trigger a platform-wide source scan.
            const result = await Promise.resolve().then(() => local?.(target, direction, signal)).catch(() => null);
            signal.throwIfAborted();
            if (result?.ok && Array.isArray(result.documents)) indexResult = result;
            const systems = new Set(scope.systems.map(system => system.systemId));
            const dataSources = new Set(scope.dataSources);
            const indexed = new Map();
            const matches = calls => calls.filter(call => core.matchesTarget(call.target, target));
            for (const document of indexResult?.documents || []) {
                const node = document.node;
                if (node.kind === "page" ? !systems.has(node.systemId) : !dataSources.has(node.dataSourceId)) continue;
                const calls = matches(callsIn(document).calls);
                if (!calls.length) continue;
                const key = node.kind === "procedure" && !core.procedureId.test(node.procedureId)
                    ? JSON.stringify([node.dataSourceId, node.alias, node.funId]) : core.identity(node);
                if (!indexed.has(key)) indexed.set(key, []);
                indexed.get(key).push({ node, calls });
            }
            const candidates = [...indexed.entries()].filter(([key]) => key !== targetKey);
            const selected = candidates.slice(0, maxCallerChecks);
            stats.candidates = candidates.length;
            stats.skipped = candidates.length - selected.length;
            const confirmed = new Map([[targetKey, target]]);
            const online = new Map([[targetKey, { from: target, calls: matches(initialCalls) }]]);
            let checked = 0;
            progress({ stage: "callers", total: selected.length, checked });
            await forEachLimited(selected, async ([key, snapshots]) => {
                const { node } = snapshots[0];
                try {
                    let identity;
                    if (node.kind === "procedure" && !core.procedureId.test(node.procedureId)) {
                        // SVN indexes identify procedures by package and function instead of a platform PR ID.
                        if (!core.alias.test(node.alias) || !core.funId.test(node.funId)) throw new Error("缺少有效的过程函数名");
                        const found = (await reader.proceduresNamed(node, scope, signal))
                            .filter(item => item.dataSourceId === node.dataSourceId);
                        if (found.length !== 1) throw new Error("无法确认唯一的索引过程函数");
                        identity = found[0];
                    } else {
                        identity = await reader.describe(core.validateTarget(node), scope, signal);
                        if (core.identity(identity) !== key) throw new Error("索引候选的平台身份不一致");
                    }
                    const platformKey = core.identity(identity);
                    const existing = online.get(platformKey);
                    if (existing) {
                        confirmed.set(key, existing.from);
                    } else {
                        const document = await reader.source(identity, signal);
                        confirmed.set(key, document.node);
                        online.set(platformKey, { from: document.node, calls: matches(parse(document)) });
                    }
                } catch {
                    signal.throwIfAborted();
                    recordFailure(node, "索引候选的平台身份或正文未能核对");
                }
                progress({ stage: "callers", total: selected.length, checked: ++checked });
            }, signal);
            const snapshots = [...confirmed].flatMap(([key, node]) => (indexed.get(key) || []).map(snapshot => ({
                from: { ...node, version: snapshot.node.version }, calls: snapshot.calls,
            })));
            let targets = [target];
            let targetIncomplete = false;
            if (target.kind === "procedure" && [...online.values(), ...snapshots].some(group => group.calls.some(call => !call.problem))) {
                try {
                    targets = await reader.proceduresNamed(target, scope, signal);
                    if (!targets.some(node => core.identity(node) === targetKey)) throw new Error("平台搜索未返回当前过程函数");
                } catch {
                    signal.throwIfAborted();
                    targetIncomplete = true;
                    recordFailure(target, "平台目标目录读取失败");
                }
            }
            const upperRows = (groups, evidence) => groups.flatMap(({ from, calls }) => calls.flatMap(call => {
                const resolved = core.resolveCall(call, targets, scope, from, targetIncomplete);
                if (resolved.node && core.identity(resolved.node) !== targetKey) return [];
                return [row(from, call, resolved, evidence)];
            }));
            for (const item of upperRows([...online.values()], "platform")) (item.to ? hits : unresolved).push(item);
            mergeIndex(hits, unresolved, upperRows(snapshots, "nexus"), online);
        }

        signal.throwIfAborted();
        if (await reader.session(signal) !== scope.userId) throw new Error("平台登录身份已变化，请重新查询");
        return { target, hits, unresolved, stats, issues, local: indexResult && { truncated: indexResult.truncated },
            complete: direction === "down" && !stats.failed && !stats.skipped };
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
