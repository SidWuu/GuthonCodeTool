(function (root) {
    const id = "guthon-bridge-relations-overlay";

    function caption(node) {
        if (node.kind === "procedure") return [node.alias, node.funId].filter(Boolean).join(".");
        return [node.name, node.pageId].filter(Boolean).join(" · ");
    }

    function show({ initial, lookup, open, dispose = () => {} }) {
        const overlay = document.createElement("div");
        overlay.id = id;
        overlay.innerHTML = `
            <section class="guthon-relation-panel" role="dialog" aria-modal="true" aria-label="调用关系">
                <header class="guthon-relation-heading">
                    <div><strong>调用关系</strong><span data-part="object"></span></div>
                    <button type="button" data-action="close">关闭</button>
                </header>
                <div class="guthon-relation-controls">
                    <button type="button" data-action="back" hidden>返回</button>
                    <button type="button" data-action="up" aria-pressed="false">查上级</button>
                    <button type="button" data-action="down" aria-pressed="false">查下级</button>
                    <button type="button" data-action="cancel" hidden>取消查询</button>
                </div>
                <p class="guthon-relation-status" role="status"></p>
                <div class="guthon-relation-results"></div>
            </section>`;
        const status = overlay.querySelector(".guthon-relation-status");
        const list = overlay.querySelector(".guthon-relation-results");
        const title = overlay.querySelector('[data-part="object"]');
        const button = action => overlay.querySelector('[data-action="' + action + '"]');
        const history = [];
        let current = { target: initial };
        let controller;
        let lastProgress;
        let frame;
        const originalFocus = document.activeElement;
        document.body.append(overlay);

        function cancel() {
            controller?.abort();
            controller = undefined;
            if (frame !== undefined) cancelAnimationFrame(frame);
            frame = undefined;
            button("cancel").hidden = true;
        }

        function close() {
            cancel();
            overlay.remove();
            originalFocus?.focus?.();
            dispose();
        }

        function setCurrent(next) {
            cancel();
            current = next;
            button("back").hidden = !history.length;
            title.textContent = caption(current.target);
            for (const direction of ["up", "down"]) button(direction).setAttribute("aria-pressed", String(direction === current.direction));
            list.replaceChildren();
            status.textContent = current.result
                ? resultStatus(current)
                : "上级扫描当前账号可见的系统与数据源。下级读取所选对象的脚本。";
            if (current.result) renderRows(current);
        }

        async function search(direction) {
            cancel();
            const abort = new AbortController();
            controller = abort;
            setDirection();
            button("cancel").hidden = false;
            list.replaceChildren();
            status.textContent = "正在核对平台对象和授权范围…";
            try {
                const result = await lookup({ target: current.target, direction }, {
                    signal: abort.signal, progress(update) {
                        lastProgress = { ...lastProgress, ...update };
                        if (abort.signal.aborted || frame !== undefined) return;
                        frame = requestAnimationFrame(() => {
                            frame = undefined;
                            if (abort.signal.aborted) return;
                            const { systems, dataSources, catalogDone, read, total, failed, local, candidates } = lastProgress;
                            status.textContent = `平台 ${systems} 个系统 · ${dataSources} 个数据源 · 已读 ${read}/${total} · ${failed} 项待核对`
                                + (catalogDone < systems + dataSources ? ` · 正在读取目录 ${catalogDone}/${systems + dataSources}` : "")
                                + (candidates ? ` · 已发现 ${candidates} 处待核对调用` : "")
                                + (local ? ` · Nexus 候选 ${local} 个对象` : "");
                        });
                    },
                });
                if (abort.signal.aborted || !overlay.isConnected) return;
                const target = result.target;
                setCurrent({ target, direction, result });
            } catch (error) {
                if (!abort.signal.aborted) {
                    cancel();
                    status.textContent = error.message || "调用关系查询失败";
                }
            }
            function setDirection() {
                lastProgress = undefined;
                current = { target: current.target, direction };
                for (const side of ["up", "down"]) button(side).setAttribute("aria-pressed", String(side === direction));
            }
        }

        function resultStatus({ direction, result }) {
            const { stats, complete, local, hits, unresolved } = result;
            const platformHits = hits.filter(row => row.evidence !== "nexus").length;
            const nexusHits = hits.filter(row => row.evidence === "nexus").length;
            return [
                direction === "up" ? `已查 ${stats.systems} 个可见系统 · ${stats.dataSources} 个数据源 · ${stats.read}/${stats.total} 个源码对象`
                    : "已读取当前平台源码",
                platformHits ? `${platformHits} 处平台静态调用` : complete ? "范围内未发现可确认的平台静态调用" : "平台覆盖不完整",
                stats.failed ? `${stats.failed} 项未完整读取或解析` : "",
                unresolved.length ? `${unresolved.length} 处待解析` : "",
                direction === "up" && stats.dynamic ? `范围内 ${stats.dynamic} 处调用含动态目标或路由` : "",
                nexusHits ? `Nexus 另有 ${nexusHits} 处` : "",
                local?.truncated ? "Nexus 快照结果已截断" : "",
            ].filter(Boolean).join(" · ");
        }

        function renderRows({ direction, result }) {
            if (result.issues.length) {
                const details = document.createElement("details");
                const label = document.createElement("summary");
                label.textContent = "查看未完整读取或解析的项目";
                const issues = document.createElement("ul");
                for (const issue of result.issues) {
                    const item = document.createElement("li");
                    item.textContent = [issue.label, issue.problem].filter(Boolean).join(" · ");
                    issues.append(item);
                }
                details.className = "guthon-relation-details";
                details.append(label, issues);
                list.append(details);
            }
            const rows = [...result.hits, ...result.unresolved].sort((left, right) =>
                Number(left.evidence === "nexus") - Number(right.evidence === "nexus")
                || Number(!left.to) - Number(!right.to)
                || caption(direction === "up" ? left.from : left.to || left.reference)
                    .localeCompare(caption(direction === "up" ? right.from : right.to || right.reference))
                || left.location.line - right.location.line);
            function appendRows() {
                const start = list.querySelectorAll("article").length;
                const fragment = document.createDocumentFragment();
                for (const row of rows.slice(start, start + 50)) {
                    const node = direction === "up" ? row.from : row.to;
                    const evidence = row.evidence === "both" ? "谷神平台 · Nexus"
                        : row.evidence === "nexus" ? "Nexus 索引快照" + (row.platformChecked ? " · 平台未复现" : "")
                            : "谷神平台";
                    const article = document.createElement("article");
                    const name = document.createElement("strong");
                    name.textContent = node ? caption(node) : caption(row.reference) || "动态调用";
                    const details = document.createElement("div");
                    details.className = "guthon-relation-details";
                    const location = row.location;
                    details.title = location.path || "";
                    details.textContent = [evidence, node?.systemId || node?.dataSourceId,
                        node?.kind === "procedure" ? node.procedureId : "", row.from.version ? "版本 " + row.from.version : "",
                        location.label || location.path, location.layer === "product" ? "产品层" : "",
                        `第 ${location.line} 行`, row.method, row.problem].filter(Boolean).join(" · ");
                    article.append(name, details);
                    if (row.candidates?.length) {
                        const candidates = document.createElement("div");
                        candidates.className = "guthon-relation-details";
                        candidates.textContent = "候选 " + row.candidates.map(item =>
                            [caption(item), item.systemId || item.dataSourceId, item.procedureId].filter(Boolean).join(" / ")).join("、");
                        article.append(candidates);
                    }
                    if (node) {
                        const actions = document.createElement("div");
                        actions.className = "guthon-relation-controls";
                        const openButton = document.createElement("button");
                        openButton.type = "button";
                        openButton.textContent = "在平台打开";
                        openButton.onclick = async () => {
                            openButton.disabled = true;
                            try {
                                await open(node, direction === "up" && row.evidence !== "nexus" ? location : undefined);
                                close();
                            } catch (error) {
                                status.textContent = error.message;
                                openButton.disabled = false;
                            }
                        };
                        actions.append(openButton);
                        if (node.kind === "procedure" || node.pageType === "0") {
                            const next = document.createElement("button");
                            next.type = "button";
                            next.textContent = "查看调用关系";
                            next.onclick = () => {
                                history.push(current);
                                setCurrent({ target: node });
                            };
                            actions.append(next);
                        }
                        article.append(actions);
                    }
                    fragment.append(article);
                }
                list.append(fragment);
                if (start + 50 < rows.length) {
                    const more = document.createElement("button");
                    more.type = "button";
                    more.textContent = "显示更多";
                    more.onclick = () => { more.remove(); appendRows(); };
                    list.append(more);
                }
            }
            appendRows();
        }

        button("up").onclick = () => search("up");
        button("down").onclick = () => search("down");
        button("close").onclick = close;
        button("back").onclick = () => setCurrent(history.pop());
        button("cancel").onclick = () => {
            cancel();
            status.textContent = "已取消查询";
        };
        overlay.addEventListener("keydown", event => {
            if (event.key === "Escape") close();
        });
        setCurrent(current);
        button("up").focus();
        return { close };
    }

    root.GuthonBridgeCallRelationPanel = { show };
})(globalThis);
