(function (root) {
    const pageId = /^PG-[A-Za-z0-9-]{1,96}$/;
    const procedureId = /^PR-[A-Za-z0-9-]{1,96}$/;
    const scopeId = /^[A-Za-z0-9_-]{1,128}$/;
    const alias = /^[A-Za-z_$][A-Za-z0-9_.$]{0,255}$/;
    const funId = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;
    const procedures = new Map([
        ["proc", new Set(["invoke", "invokeWithGlobalTrans"])],
        ["thread", new Set(["run", "runFutureTask", "runFutureTaskWithGlobalTrans"])],
    ]);
    const services = new Set(["proc.runServiceComp", "thread.runServiceComp", "thread.runServiceCompFutureTask"]);
    const eventMaps = new Map([["pageEvents", "superPageEvents"], ["serviceEvents", "superServiceEvents"]]);
    const serviceEvents = new Set(["beforeSave", "afterSave", "beforeSqlSelect"]);
    const tokenPattern = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|##[^\r\n]*|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\$?[A-Za-z_][\w$]*|[^\s]/g;
    const isComment = value => value.startsWith("//") || value.startsWith("/*") || value.startsWith("##");
    const pointer = (base, key) => base + "/" + String(key).replaceAll("~", "~0").replaceAll("/", "~1");

    function identity(node) {
        return node.kind === "procedure"
            ? JSON.stringify(["procedure", node.dataSourceId, node.procedureId, node.funId])
            : JSON.stringify([node.kind, node.systemId, node.pageId ?? node.scriptType]);
    }

    function validateTarget(node) {
        const valid = (value, pattern) => typeof value === "string" && pattern.test(value);
        if (node?.kind === "procedure" && valid(node.procedureId, procedureId) &&
            valid(node.dataSourceId, scopeId) && valid(node.funId, funId)) {
            return {
                kind: "procedure", procedureId: node.procedureId, dataSourceId: node.dataSourceId,
                funId: node.funId, alias: valid(node.alias, alias) ? node.alias : "",
            };
        }
        if (node?.kind === "page" && valid(node.pageId, pageId) && (!node.systemId || valid(node.systemId, scopeId))) {
            return { kind: "page", pageId: node.pageId, systemId: node.systemId || "" };
        }
        throw new Error("请选择一个有完整身份的过程函数或服务组件");
    }

    function tokens(source) {
        const result = [];
        const breaks = source.matchAll(/\n/g);
        let nextBreak = breaks.next();
        let line = 1;
        for (const match of source.matchAll(tokenPattern)) {
            while (!nextBreak.done && nextBreak.value.index < match.index) {
                line++;
                nextBreak = breaks.next();
            }
            const value = match[0];
            if (!isComment(value)) result.push({ value, line, offset: match.index });
        }
        return result;
    }

    function argumentsAt(parts, open, count) {
        const args = [];
        const stack = [];
        let start = open + 1;
        for (let index = start; index < parts.length; index++) {
            const token = parts[index].value;
            if (token === "," && !stack.length) {
                args.push(parts.slice(start, index));
                if (args.length === count) return { args };
                start = index + 1;
            } else if (token === ")" && !stack.length) {
                args.push(parts.slice(start, index));
                return { args, end: index };
            } else if (token === "(" || token === "[" || token === "{") {
                stack.push({ "(": ")", "[": "]", "{": "}" }[token]);
            } else if ((token === ")" || token === "]" || token === "}") && stack.pop() !== token) {
                break;
            }
        }
        return { args };
    }

    function literal(argument, pattern) {
        const value = argument?.length === 1 ? argument[0].value : "";
        return /^(['"])[^'"\\$]+\1$/.test(value) && pattern.test(value.slice(1, -1)) ? value.slice(1, -1) : "";
    }

    function parseCalls(source) {
        const parts = tokens(source);
        const at = index => parts[index]?.value;
        const matches = [];
        let bindings = new Map();
        const branches = [];
        const find = open => {
            const { args, end } = argumentsAt(parts, open, 5);
            const directory = literal(args[0], alias);
            const system = literal(args[2], /^[A-Za-z0-9_.-]{1,128}$/);
            return {
                end,
                alias: directory,
                system,
                problem: !directory ? "过程包来自变量或表达式"
                    : args[3]?.length && !["null", "''", '""'].includes(args[3].map(item => item.value).join(""))
                        ? "调用使用分系统路由"
                        : args[2]?.length && !system && !["null", "''", '""'].includes(args[2].map(item => item.value).join(""))
                            ? "目标系统来自变量或表达式" : "",
            };
        };
        const methodAt = index => at(index) === "$vs" && at(index + 1) === "." && at(index + 3) === "." &&
            at(index + 5) === "(" ? [at(index + 2), at(index + 4)] : [];
        const add = (index, method, target, problem = "") => {
            matches.push({ method, target, problem, line: parts[index].line, offset: parts[index].offset });
        };
        for (let index = 0; index < parts.length; index++) {
            const value = at(index);
            if (value === "#") {
                const command = at(index + 1);
                if (["if", "foreach", "for", "function", "macro"].includes(command)) {
                    branches.push({ base: new Map(bindings), changed: new Set() });
                } else if (["else", "elseif"].includes(command) && branches.length) {
                    bindings = new Map(branches.at(-1).base);
                } else if (command === "end" && branches.length) {
                    const { base, changed } = branches.pop();
                    for (const key of changed) base.delete(key);
                    bindings = base;
                }
            }
            if (/^\$[A-Za-z_][\w$]*$/.test(value) && at(index + 1) === "=" &&
                !["=", ">"].includes(at(index + 2))) {
                const method = methodAt(index + 2).join(".");
                bindings.delete(value);
                if (method === "proc.find") {
                    const binding = find(index + 7);
                    const tail = parts[binding.end + 1];
                    if (binding.end !== undefined && (!tail || tail.line > parts[binding.end].line || [")", ";"].includes(tail.value))) {
                        bindings.set(value, binding);
                    }
                }
                for (const branch of branches) branch.changed.add(value);
            }
            const [group, name] = methodAt(index);
            const method = group ? group + "." + name : "";
            if (procedures.get(group)?.has(name)) {
                const { args } = argumentsAt(parts, index + 5, 2);
                const directory = literal(args[0], alias);
                const functionName = literal(args[1], funId);
                add(index, method, { kind: "procedure", alias: directory, funId: functionName },
                    directory && functionName ? "" : "过程包或函数名来自变量或表达式");
            } else if (services.has(method)) {
                const { args } = argumentsAt(parts, index + 5, 1);
                const id = literal(args[0], pageId);
                add(index, method, { kind: "page", pageId: id }, id ? "" : "服务组件 ID 来自变量或表达式");
            } else if (method === "proc.find") {
                const binding = find(index + 5);
                const next = binding.end + 1;
                if (at(next) === "." && funId.test(at(next + 1) || "") && at(next + 2) === "(") {
                    add(index, "proc.find", { kind: "procedure", alias: binding.alias, funId: at(next + 1), system: binding.system }, binding.problem);
                }
            } else if (bindings.has(value) && at(index + 1) === "." && funId.test(at(index + 2) || "") && at(index + 3) === "(") {
                const binding = bindings.get(value);
                add(index, "proc.find", { kind: "procedure", alias: binding.alias, funId: at(index + 2), system: binding.system }, binding.problem);
            }
        }
        return matches;
    }

    function fragmentCalls(fragment) {
        const { path, label, productPath, product } = fragment;
        const raw = fragment.text.replace(/\r\n?/g, "\n");
        if (!raw.includes("$vs") && !raw.includes("inherit")) return { calls: [], incomplete: false };
        const masked = raw.replace(tokenPattern, value => isComment(value) || /^['"`]/.test(value)
            ? value.replace(/[^\n]/g, " ") : value);
        const markers = [...masked.matchAll(/^[\t ]*(?:return[\t ]+)?@?inherit\(\);?[\t ]*$/gm)];
        const possible = [...masked.matchAll(/(?<![\w@])@?inherit\s*\(/g)].length;
        const inherited = markers.length === 1 && possible === 1 && typeof product === "string";
        const incomplete = possible > 0 && !inherited;
        const marker = markers[0];
        const matchLine = inherited ? raw.slice(0, marker.index).split("\n").length : 0;
        const parent = inherited ? product.replace(/\r\n?/g, "\n").replace(/\n+$/, "") : "";
        const count = inherited ? parent.split("\n").length : 0;
        const effective = inherited ? raw.slice(0, marker.index) + parent + raw.slice(marker.index + marker[0].length) : raw;
        const calls = parseCalls(effective).map(({ offset, line, ...call }) => {
            const fromProduct = inherited && line >= matchLine && line < matchLine + count;
            const sourceLine = fromProduct ? line - matchLine + 1 : inherited && line >= matchLine + count ? line - count + 1 : line;
            return { ...call, location: { path: fromProduct ? productPath || path : path, label,
                layer: fromProduct ? "product" : "", line: sourceLine, offset } };
        });
        return { calls, incomplete };
    }

    function pageFragments(bean) {
        const pending = [{ value: bean, path: "", label: "", eventMap: "", parentEvents: undefined }];
        const fragments = [];
        while (pending.length) {
            const { value, path, label, eventMap, parentEvents } = pending.pop();
            for (const [key, child] of Object.entries(value)) {
                if (["superPageEvents", "superServiceEvents", "superScript", "prodScript", "superCompScript"].includes(key)) continue;
                const childPath = pointer(path, key);
                if (child && typeof child === "object") {
                    const events = eventMaps.get(key);
                    const nextLabel = child.fieldId || child.aliasName || child.name || child.id || label;
                    pending.push({ value: child, path: childPath, label: nextLabel, eventMap: events,
                        parentEvents: events ? value[events] : undefined });
                } else if (typeof child === "string" && (key === "script" || key.endsWith("Script") || key === "sql" ||
                    (eventMap === "superServiceEvents" && serviceEvents.has(key)))) {
                    const parentKey = key === "compScript"
                        ? (typeof value.superCompScript === "string" ? "superCompScript" : typeof value.prodScript === "string" ? "prodScript" : "superScript")
                        : "superScript";
                    const product = eventMap && parentEvents && typeof parentEvents === "object"
                        ? Object.hasOwn(parentEvents, key) ? parentEvents[key] : ""
                        : (key === "script" || key === "compScript") ? value[parentKey] : undefined;
                    const productPath = eventMap ? pointer(path.slice(0, path.lastIndexOf("/")) + "/" + eventMap, key)
                        : pointer(path, parentKey);
                    fragments.push({ path: childPath, label: label ? label + " · " + key : key, text: child, product, productPath });
                }
            }
        }
        return fragments;
    }

    function matchesTarget(reference, target) {
        return reference.kind === target.kind && (target.kind === "procedure"
            ? reference.alias === target.alias && reference.funId === target.funId : reference.pageId === target.pageId);
    }

    function resolveCall(call, candidates, scope, source, incomplete = false) {
        if (call.problem) return { problem: call.problem };
        const reference = call.target;
        let matches = candidates.filter(candidate => matchesTarget(reference, candidate));
        if (reference.system) {
            const systems = scope.systems.filter(system => system.systemId === reference.system || system.alias === reference.system);
            if (systems.length !== 1 || !systems[0].dataSourceId) return { problem: "目标系统或数据源未确认" };
            matches = matches.filter(candidate => candidate.dataSourceId === systems[0].dataSourceId);
        }
        if (matches.length > 1) return { problem: "存在多个平台对象", candidates: matches };
        if (incomplete || !matches.length) return { problem: incomplete ? "平台目录读取不全" : "当前账号的目录中没有目标" };
        const [node] = matches;
        if (node.kind === "page" && source.dataSourceId !== node.dataSourceId &&
            source.dataSourceId && node.dataSourceId) {
            return { problem: "服务组件调用跨数据源", candidates: matches };
        }
        return { node };
    }

    const api = { pageId, procedureId, scopeId, alias, funId, identity, validateTarget, parseCalls,
        fragmentCalls, pageFragments, matchesTarget, resolveCall };
    root.GuthonBridgeCallRelationCore = api;
    if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
