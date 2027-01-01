const statusEl = document.getElementById("status");
const procedureEl = document.getElementById("procedureKeyword");
const funIdEl = document.getElementById("funId");
const procedureLabelEl = document.getElementById("procedureLabel");
const funIdLabelEl = document.getElementById("funIdLabel");
const outputDirEl = document.getElementById("outputDir");
const pullPageBtn = document.getElementById("pullPageBtn");
const pullHubBtn = document.getElementById("pullHubBtn");
const fieldActions = document.getElementById("fieldActions");
const ideActions = document.getElementById("ideActions");
const copyFieldsBtn = document.getElementById("copyFieldsBtn");
const pasteFieldsBtn = document.getElementById("pasteFieldsBtn");
const localFieldsBtn = document.getElementById("localFieldsBtn");
const locateNexusBtn = document.getElementById("locateNexusBtn");
const closeBtn = document.getElementById("closeBtn");
const componentBannerEl = document.getElementById("componentBanner");
const capacitySummaryEl = document.getElementById("capacitySummary");
const capacityWorkspacesEl = document.getElementById("capacityWorkspaces");
const historyCountsEl = document.getElementById("historyCounts");
const historyWorkspaceFilterEl = document.getElementById("historyWorkspaceFilter");
const historyStateFilterEl = document.getElementById("historyStateFilter");
const bridgeHistoryListEl = document.getElementById("bridgeHistoryList");
const historyPrevBtn = document.getElementById("historyPrevBtn");
const historyNextBtn = document.getElementById("historyNextBtn");
const historyPageInfoEl = document.getElementById("historyPageInfo");
const recentWorkspaceFilterEl = document.getElementById("recentWorkspaceFilter");
let popupWorkspaceKey = "";
let inspection = 0;
let bridgeConnected = false;
let bridgeHistoryOffset = 0;
let bridgeHistoryTotal = 0;
const BRIDGE_HISTORY_PAGE_SIZE = 10;

function setStatus(message) {
  statusEl.textContent = message;
}

function setResolvedTarget(target) {
  if (target?.mode === "table-schema") {
    procedureEl.value = [target.dataSourceId, target.dataSourceName].filter(Boolean).join(" ");
    funIdEl.value = Array.isArray(target.tableIds) && target.tableIds.length > 0 ? target.tableIds.join(", ") : "未选中表";
    return;
  }
  if (target?.mode === "billtype") {
    procedureEl.value = [target.dataSourceId, target.dataSourceName].filter(Boolean).join(" ");
    funIdEl.value = Array.isArray(target.billTypeCodes) && target.billTypeCodes.length > 0 ? target.billTypeCodes.join(", ") : "未选中单据类型";
    return;
  }
  if (target?.mode === "views") {
    procedureEl.value = [target.dataSourceId, target.dataSourceName].filter(Boolean).join(" ");
    funIdEl.value = Array.isArray(target.viewIds) && target.viewIds.length > 0 ? target.viewIds.join(", ") : "未选中视图";
    return;
  }
  if (target?.mode === "system-scripts") {
    procedureEl.value = [target.systemName, target.systemId].filter(Boolean).join(" ");
    funIdEl.value = Array.isArray(target.scriptTypes) && target.scriptTypes.length > 0 ? target.scriptTypes.join(", ") : "未选中脚本";
    return;
  }
  procedureEl.value = target?.procedureKeyword || "";
  funIdEl.value = target?.funId || "";
}

function buildObjectKey(target) {
  if (target?.mode === "page-source") {
    return `page:${target.pageId}#${target.funId}`;
  }
  return `${target?.procedureKeyword || ""}#${target?.funId || ""}`;
}

function isSupportedGuthonUrl(url) {
  return Boolean(globalThis.GuthonBridgeHost?.isAllowed(url));
}

function isProcedureUrl(url) {
  return String(url || "").includes("/gdpaas/dev/procedure_develop");
}

function setPopupMode(mode, target, workspace) {
  const isModule = mode === "module";
  const isOther = ["table-schema", "billtype", "views", "system-scripts"].includes(mode);
  const hasIdentity = isOther || mode === "procedure";
  document.querySelector(".title").textContent = "Guthon Bridge";
  document.querySelector(".source-identity").hidden = !hasIdentity;
  outputDirEl.closest("label").hidden = mode !== "procedure";
  procedureLabelEl.textContent = mode === "system-scripts" ? "应用系统" : isOther ? "数据源" : "包名";
  funIdLabelEl.textContent = mode === "system-scripts" ? "脚本类型" : mode === "table-schema" ? "数据表" : mode === "billtype" ? "单据类型" : mode === "views" ? "视图" : "函数名";
  pullPageBtn.textContent = isModule ? "打开复制模式" : "导出当前过程函数";
  pullPageBtn.hidden = (!isModule && mode !== "procedure") || !target;
  pullHubBtn.hidden = mode === "platform" || mode === "billtype";
  pullHubBtn.textContent = "刷新当前对象";
  fieldActions.hidden = !isModule;
  localFieldsBtn.hidden = !isModule || (!!workspace && (workspace.sourceMode !== "database"
      || workspace.capabilities?.["workcopy.open"] !== true));
  localFieldsBtn.disabled = !target;
  locateNexusBtn.hidden = !GuthonBridgeNexusLocator.isSupported(target);
  ideActions.hidden = localFieldsBtn.hidden && locateNexusBtn.hidden;
}

function isAbsolutePath(value) {
  return /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(value);
}

async function getOutputDir() {
  const status = await chrome.runtime.sendMessage({ type: "bridge-health" });
  if (!status?.ok) throw new Error(status?.message || "Bridge 尚未配对");
  outputDirEl.value = status.exportRoot;
  const outputDir = outputDirEl.value.trim();
  if (!outputDir) {
    throw new Error("请先填写保存目录");
  }
  if (!isAbsolutePath(outputDir)) {
    throw new Error("保存目录必须是本机绝对路径");
  }
  return outputDir;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });
  if (!tab || !tab.id) {
    throw new Error("没有找到当前标签页");
  }
  return tab;
}

async function sendWorkspaceRequest(type, payload, { allowWorkspaceSelection = true } = {}) {
  const dispatch = (message) => GuthonBridgeTasks.run(message.type,message.payload);
  const tab = await getActiveTab();
  const pageOrigin = tab.url ? new URL(tab.url).origin : "";
  const request = { pageOrigin, ...payload };
  const cachedWorkspaceKey = await GuthonBridgeWorkspace.storedWorkspaceKey(tab.url || pageOrigin);
  if (cachedWorkspaceKey) {
    const cachedResult = await dispatch({
      type,
      payload: { ...request, workspaceKey: cachedWorkspaceKey }
    });
    if (!GuthonBridgeWorkspace.isWorkspaceCacheError(cachedResult)
        && !(type === "route-workspace" && cachedResult?.ok === false)) {
      return cachedResult;
    }
  }
  const result = await dispatch({ type, payload: request });
  if (!allowWorkspaceSelection || !result?.workspaceSelectionRequired) {
    return result;
  }
  if (!result.candidates?.length) {
    throw new Error(result.message || "页面身份未匹配到工作区");
  }
  const workspaceKey = await GuthonBridgeWorkspace.select(result.candidates, tab.url || pageOrigin);
  return dispatch({
    type,
    payload: { ...request, workspaceKey }
  });
}

async function runInMainWorld(tabId, command, payload) {
  try {
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "run-page-command",
      command,
      payload
    });
    return result || { ok: false, message: "页面桥接未返回结果" };
  } catch (error) {
    return {
      ok: false,
      message: error?.message || String(error),
      stack: error?.stack || ""
    };
  }
}
async function resolveCurrentTarget() {
  const tab = await getActiveTab();
  if (!tab.url || !isSupportedGuthonUrl(tab.url)) {
    throw new Error("请先打开谷神开发平台页面");
  }
  const result = await runInMainWorld(tab.id, "inspect-current", {});
  if (!result?.ok) {
    throw new Error(result?.message || "未识别到当前过程函数");
  }
  const target = {
    mode: result.data.mode || "procedure",
    pageId: result.data.pageId || "",
    pageVersion: result.data.pageVersion || "",
    procedureKeyword: result.data.procedureKeyword || result.data.procedureName || "",
    funId: result.data.funId || ""
  };
  if (!target.procedureKeyword || !target.funId) {
    throw new Error("当前过程函数信息不完整");
  }
  setResolvedTarget(target);
  return target;
}

async function resolveHubSourceTarget(tab) {
  tab ||= await getActiveTab();
  if (!tab.url || !isSupportedGuthonUrl(tab.url)) {
    throw new Error("请先打开谷神开发平台页面");
  }
  const result = await runInMainWorld(tab.id, "inspect-hub-source", {});
  if (!result?.ok) {
    throw new Error(result?.message || "未识别到当前对象");
  }
  const target = {
    mode: result.data.mode || "procedure",
    pageId: result.data.pageId || "",
    procedureId: result.data.procedureId || "",
    procedureKeyword: result.data.procedureKeyword || result.data.procedureName || "",
    funId: result.data.funId || "",
    dataSourceId: result.data.dataSourceId || "",
    dataSourceName: result.data.dataSourceName || "",
    tableIds: Array.isArray(result.data.tableIds) ? result.data.tableIds : [],
    billTypeCodes: Array.isArray(result.data.billTypeCodes) ? result.data.billTypeCodes : [],
    viewIds: Array.isArray(result.data.viewIds) ? result.data.viewIds : [],
    systemId: result.data.systemId || "",
    systemName: result.data.systemName || "",
    scriptTypes: Array.isArray(result.data.scriptTypes) ? result.data.scriptTypes : []
  };
  if (target.mode === "system-scripts") {
    if (!target.systemId) {
      throw new Error("当前系统脚本页面没有识别到应用系统");
    }
  } else if (target.mode === "views") {
    if (!target.dataSourceId) {
      throw new Error("当前视图管理页面没有识别到数据源");
    }
  } else if (target.mode === "billtype") {
    if (!target.dataSourceId) {
      throw new Error("当前单据类型页签没有识别到数据源");
    }
  } else if (target.mode === "table-schema") {
    if (!target.dataSourceId) {
      throw new Error("当前数据表管理页面没有识别到数据源");
    }
  } else if (target.mode === "page-source") {
    if (!target.pageId && !target.procedureKeyword) {
      throw new Error("当前模块开发页面没有识别到页面编码");
    }
  } else if ((!target.procedureId && !target.procedureKeyword) || !target.funId) {
    throw new Error("当前过程函数信息不完整");
  }
  setResolvedTarget(target);
  return target;
}

async function runCommand(command) {
  if (command !== "pull") {
    throw new Error("本插件已屏蔽本地文件回推到谷神代码平台的功能");
  }

  const bridgeHealth = await chrome.runtime.sendMessage({ type: "bridge-health" });
  if (!bridgeHealth.ok) {
    throw new Error(`本地桥接服务不可用：${bridgeHealth.message || "未知错误"}`);
  }

  const tab = await getActiveTab();
  if (!tab.url || !isSupportedGuthonUrl(tab.url)) {
    throw new Error("请先打开谷神开发平台页面");
  }
  const target = await resolveCurrentTarget();
  const outputDir = await getOutputDir();

  const remoteCommand = target.mode === "page-source" ? "pull-page-source" : command;
  const result = await runInMainWorld(tab.id, remoteCommand, {
    procedureKeyword: procedureEl.value.trim(),
    funId: funIdEl.value.trim()
  });

  if (!result?.ok) {
    throw new Error(result?.message || result?.stack || "执行失败");
  }

  if (command === "pull") {
    const savedTarget = { ...target, ...result.data,
      procedureKeyword: result.data.procedureName || target.procedureKeyword,
      funId: result.data.funId || target.funId };
    const objectKey = buildObjectKey(savedTarget);
    const saveResult = await chrome.runtime.sendMessage({
      type: "save-pull-result",
      payload: {
        objectKey,
        outputDir,
        content: result.data.script,
        metadata: {
          extension: target.mode === "page-source" ? "xml" : "java",
          mode: target.mode,
          procedureId: result.data.procedureId,
          pageId: result.data.pageId || "",
          pageVersion: result.data.pageVersion || "",
          procedureName: result.data.procedureName || procedureEl.value.trim(),
          funId: savedTarget.funId,
          versionMac: result.data.versionMac || "",
          flag: result.data.flag ?? 0
        }
      }
    });
    if (!saveResult?.ok) throw new Error(saveResult?.message || "保存页面源码失败");
    return { ok: true, remote: result.data, local: saveResult };
  }

  return result;
}

async function openCopyMode() {
  const tab = await getActiveTab();
  if (!tab.url || !isSupportedGuthonUrl(tab.url)) {
    throw new Error("当前标签页不是模块开发页面");
  }
  const response = await chrome.tabs.sendMessage(tab.id, { type: "show-copy-overlay" });
  if (!response?.ok) {
    throw new Error(response?.message || "打开复制模式失败，请刷新谷神页面后重试");
  }
  return tab;
}

async function runFieldsMover(type) {
  const tab = await getActiveTab();
  if (!tab.url || !isSupportedGuthonUrl(tab.url) || (await resolveHubSourceTarget()).mode !== "page-source") {
    throw new Error("当前标签页不是模块开发页面");
  }
  const response = await chrome.tabs.sendMessage(tab.id, { type });
  if (!response?.ok) {
    throw new Error(response?.message || "字段平移失败，请刷新谷神页面后重试");
  }
  return response.data;
}

async function runHubPull() {
  const target = await resolveHubSourceTarget();
  return sendWorkspaceRequest("refresh-api-source", GuthonBridgeRefreshTarget.build(target));
}

pullPageBtn.addEventListener("click", async () => {
  let pageUrl = "";
  try {
    const tab = await getActiveTab();
    pageUrl = tab.url || "";
    const { mode } = await resolveHubSourceTarget(tab);
    if (mode === "page-source") {
      setStatus(`正在打开复制模式...\n${tab.url}`);
      await openCopyMode();
      setStatus("复制模式已打开");
      return;
    }
    if (mode !== "procedure") throw new Error("请打开要导出的过程函数");
    setStatus(`正在拉取远端脚本并写入本地...\n${tab.url}`);
    const result = await runCommand("pull");
    setStatus(
      [
        "拉取成功",
        result.remote?.pageId
          ? `页面编码：${result.remote.pageId}`
          : `过程函数编码：${result.remote.procedureId}`,
        `本地文件：${result.local.filePath}`
      ].join("\n")
    );
  } catch (error) {
    try {
      await chrome.runtime.sendMessage({
        type: "log-pull-failure",
        payload: {
          pullType: "page-source",
          summary: { url: pageUrl },
          message: error?.message || String(error)
        }
      });
    } catch {
      // Bridge 不可用时无法写入本地日志，保留原错误提示。
    }
    setStatus(`拉取失败\n${error.message}`);
  }
});

pullHubBtn.addEventListener("click", async () => {
  try {
    setStatus("正在刷新选中的源码对象...");
    const result = await runHubPull();
    if (!result?.ok) throw new Error(result?.message || "刷新失败");
    setStatus(result.message || "刷新请求已完成，请在 Nexus 查看结果和本地修改状态。");
  } catch (error) {
    setStatus(`刷新失败\n${error.message}`);
  }
});

copyFieldsBtn.addEventListener("click", async () => {
  try {
    await runFieldsMover("show-fields-mover");
    setStatus("请选择需要复制的字段");
  } catch (error) {
    setStatus(`复制字段失败\n${error.message}`);
  }
});

pasteFieldsBtn.addEventListener("click", async () => {
  try {
    const result = await runFieldsMover("paste-fields-mover");
    setStatus(`已粘贴 ${result.pasted} 个，跳过重复 ${result.duplicate} 个，无效 ${result.invalid} 个`);
  } catch (error) {
    setStatus(`粘贴字段失败\n${error.message}`);
  }
});

localFieldsBtn.addEventListener("click", async () => {
  try {
    await runFieldsMover("show-local-field-batch");
    window.close();
  } catch (error) {
    setStatus(error.message);
  }
});

locateNexusBtn.addEventListener("click", async () => {
  try {
    const target = await resolveHubSourceTarget();
    const locator = GuthonBridgeNexusLocator.build(target, popupWorkspaceKey);
    await chrome.tabs.create({ url: locator.uri });
    setStatus(popupWorkspaceKey ? `已发送到 Nexus：${locator.description}`
      : `已向 Nexus 发送 ${locator.description}\n请在 Nexus 中选择项目`);
  } catch (error) {
    setStatus(`定位失败\n${error.message}\n可在 Nexus 命令面板手动定位 PAGE 或过程函数`);
  }
});

document.getElementById("resumeBridgeJobsBtn").addEventListener("click", async () => {
  setStatus("正在查询原任务；不会重新执行写入...");
  const results = await GuthonBridgeTasks.resume(undefined,(job)=>setStatus(`任务 ${job.workspaceKey}：${job.state}`));
  setStatus(results.length ? results.map((result)=>result?.ok===false ? result.message : "原任务已完成").join("\n") : "当前页面没有待恢复任务");
});

function formatTimestamp(ms) {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function renderComponentBanner(componentState, bridgeStatus) {
  if (!componentBannerEl) return;
  componentBannerEl.replaceChildren();
  componentBannerEl.className = "component-banner";
  const state = componentState?.state || (bridgeStatus?.ok ? "active-running" : "offline");
  if (state === "version-mismatch") {
    componentBannerEl.hidden = false;
    componentBannerEl.classList.add("is-mismatch");
    const title = document.createElement("div");
    title.className = "component-banner-title";
    title.textContent = `扩展与 Bridge 协议/版本不匹配 (${componentState.code || "BRIDGE_PROTOCOL_MISMATCH"})`;
    const meta = document.createElement("div");
    meta.className = "component-banner-meta";
    meta.textContent = `扩展 v${componentState.extensionVersion || "未知"} · Bridge v${componentState.serverVersion || bridgeStatus?.version || "未知"}`;
    const tip = document.createElement("div");
    tip.className = "component-banner-tip";
    tip.textContent = componentState.remediation || componentState.error || "请在 Nexus 更新中心重新同步并加载 Chrome 扩展。";
    componentBannerEl.append(title, meta, tip);
    return;
  }
  if (state === "pending-reload") {
    componentBannerEl.hidden = false;
    componentBannerEl.classList.add("is-pending");
    const title = document.createElement("div");
    title.className = "component-banner-title";
    title.textContent = componentState.reloadDeferred ? "扩展更新已就绪（等待待恢复任务完成）" : "扩展更新待重新加载";
    const meta = document.createElement("div");
    meta.className = "component-banner-meta";
    meta.textContent = `当前 v${componentState.extensionVersion || "未知"} → 目标 v${componentState.targetVersion || "最新"}`;
    const tip = document.createElement("div");
    tip.className = "component-banner-tip";
    tip.textContent = componentState.remediation || "请在 chrome://extensions 中重新加载扩展。";
    componentBannerEl.append(title, meta, tip);
    return;
  }
  if (state === "offline" && !bridgeStatus?.ok) {
    componentBannerEl.hidden = false;
    componentBannerEl.classList.add("is-offline");
    const title = document.createElement("div");
    title.className = "component-banner-title";
    title.textContent = "Bridge 未连接（offline）";
    const tip = document.createElement("div");
    tip.className = "component-banner-tip";
    tip.textContent = componentState?.remediation || bridgeStatus?.message || "请先在 Nexus 启动 Bridge 并配置配对令牌。";
    componentBannerEl.append(title, tip);
    return;
  }
  componentBannerEl.hidden = false;
  componentBannerEl.classList.add("is-active");
  const summary = document.createElement("div");
  summary.className = "component-banner-meta";
  const serverVersion = bridgeStatus?.version || componentState?.serverVersion || "";
  const protocolVersion = bridgeStatus?.protocolVersion || componentState?.protocolVersion || 2;
  summary.textContent = `Bridge 运行中${serverVersion ? ` v${serverVersion}` : ""} · 协议 v${protocolVersion}`;
  componentBannerEl.append(summary);
}

function updateSelectOptions(selectEl, values, placeholder) {
  if (!selectEl) return;
  const previous = selectEl.value;
  selectEl.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "";
  allOption.textContent = placeholder;
  selectEl.appendChild(allOption);
  for (const value of values) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    selectEl.appendChild(option);
  }
  if (values.includes(previous)) selectEl.value = previous;
}

function renderCapacityMetrics(bridgeStatus) {
  if (!capacitySummaryEl || !capacityWorkspacesEl || !historyCountsEl) return;
  capacityWorkspacesEl.replaceChildren();
  historyCountsEl.replaceChildren();
  if (!bridgeStatus?.ok) {
    capacitySummaryEl.textContent = "未连接 Bridge";
    return;
  }
  const capacity = bridgeStatus.capacity || {};
  const queueLength = bridgeStatus.queueLength ?? 0;
  const queueLimit = capacity.queueLimit ?? 32;
  const concurrency = capacity.concurrency ?? 4;
  const activeJobsCount = capacity.activeJobs ?? 0;
  capacitySummaryEl.textContent = `队列 ${queueLength}/${queueLimit} · 并发上限 ${concurrency} · 活跃任务 ${activeJobsCount}`;

  const perWorkspace = capacity.perWorkspace || {};
  const workspaceEntries = Object.entries(perWorkspace);
  if (workspaceEntries.length) {
    for (const [key, counts] of workspaceEntries) {
      const row = document.createElement("div");
      row.className = "capacity-workspace-row";
      row.textContent = `${key}: 运行 ${counts.running || 0} / 排队 ${counts.queued || 0}`;
      capacityWorkspacesEl.appendChild(row);
    }
  } else {
    const idle = document.createElement("div");
    idle.className = "capacity-workspace-idle";
    idle.textContent = "各项目当前无排队或运行中的任务";
    capacityWorkspacesEl.appendChild(idle);
  }

  const historyByState = capacity.historyByState || { COMPLETED: 0, FAILED: 0, UNKNOWN: 0, INVALID: 0 };
  historyCountsEl.textContent = `历史统计：完成 ${historyByState.COMPLETED || 0} · 失败 ${historyByState.FAILED || 0} · 未知 ${historyByState.UNKNOWN || 0} · 损坏 ${historyByState.INVALID || 0}`;
}

async function refreshBridgeHistory(offset = bridgeHistoryOffset) {
  if (!bridgeHistoryListEl) return;
  if (!bridgeConnected) {
    bridgeHistoryListEl.textContent = "连接 Bridge 后可查看任务历史";
    if (historyPageInfoEl) historyPageInfoEl.textContent = "0 / 0";
    if (historyPrevBtn) historyPrevBtn.disabled = true;
    if (historyNextBtn) historyNextBtn.disabled = true;
    return;
  }
  const workspaceKey = historyWorkspaceFilterEl?.value || "";
  const state = historyStateFilterEl?.value || "";
  const response = await chrome.runtime.sendMessage({
    type: "bridge-job-history",
    payload: { workspaceKey, state, offset, limit: BRIDGE_HISTORY_PAGE_SIZE },
  });
  if (!response?.ok) throw new Error(response?.message || "读取 Bridge 任务历史失败");

  bridgeHistoryOffset = response.offset || 0;
  bridgeHistoryTotal = response.total || 0;
  const items = Array.isArray(response.items) ? response.items : [];
  const knownWorkspaces = new Set(
    [...items.map((item) => item.workspaceKey), popupWorkspaceKey].filter(Boolean)
  );
  if (historyWorkspaceFilterEl) {
    for (const option of historyWorkspaceFilterEl.options) {
      if (option.value) knownWorkspaces.add(option.value);
    }
    updateSelectOptions(historyWorkspaceFilterEl, [...knownWorkspaces].sort(), "全部工作区");
  }

  bridgeHistoryListEl.replaceChildren();
  if (!items.length) {
    bridgeHistoryListEl.textContent = "当前筛选条件下无 Bridge 任务记录";
  } else {
    for (const item of items) {
      const row = document.createElement("div");
      row.className = "bridge-history-item";
      const header = document.createElement("div");
      header.className = "bridge-history-head";
      const badge = document.createElement("span");
      badge.className = `state-badge state-${String(item.state || "UNKNOWN").toLowerCase()}`;
      badge.textContent = item.state || "UNKNOWN";
      const ws = document.createElement("span");
      ws.className = "bridge-history-ws";
      ws.textContent = item.workspaceKey || "(未归属)";
      const time = document.createElement("span");
      time.className = "bridge-history-time";
      time.textContent = formatTimestamp(item.updatedAt || item.createdAt);
      header.append(badge, ws, time);

      const detail = document.createElement("div");
      detail.className = "bridge-history-summary";
      detail.textContent = [item.operation, item.summary, item.errorCode ? `[${item.errorCode}]` : ""].filter(Boolean).join(" · ");
      row.append(header, detail);
      bridgeHistoryListEl.appendChild(row);
    }
  }

  if (historyPageInfoEl) {
    const start = bridgeHistoryTotal ? bridgeHistoryOffset + 1 : 0;
    const end = Math.min(bridgeHistoryTotal, bridgeHistoryOffset + items.length);
    historyPageInfoEl.textContent = `${start}-${end} / ${bridgeHistoryTotal}`;
  }
  if (historyPrevBtn) historyPrevBtn.disabled = bridgeHistoryOffset <= 0;
  if (historyNextBtn) historyNextBtn.disabled = bridgeHistoryOffset + BRIDGE_HISTORY_PAGE_SIZE >= bridgeHistoryTotal;
}

async function cleanupBridgeHistory(states, confirmMessage) {
  if (!bridgeConnected) throw new Error("请先连接 Bridge");
  if (confirmMessage && !window.confirm(confirmMessage)) return;
  const workspaceKey = historyWorkspaceFilterEl?.value || "";
  const effectiveStates = workspaceKey ? states.filter((item) => item !== "INVALID") : states;
  if (!effectiveStates.length) throw new Error("损坏记录无工作区归属，请切换到“全部工作区”后清理");
  const result = await chrome.runtime.sendMessage({
    type: "bridge-job-history-cleanup",
    payload: { states: effectiveStates, ...(workspaceKey ? { workspaceKey } : {}) },
  });
  if (!result?.ok) throw new Error(result?.message || "清理 Bridge 任务历史失败");
  const status = await chrome.runtime.sendMessage({ type: "bridge-health" }).catch(() => null);
  if (status?.ok) {
    renderComponentBanner(status.componentState, status);
    renderCapacityMetrics(status);
  }
  await refreshBridgeHistory(0);
  setStatus(`已清理 ${result.removed || 0} 条历史记录，剩余 ${result.remaining || 0} 条`);
}

async function refreshRecentPulls() {
  const workspaceKey = recentWorkspaceFilterEl?.value || "";
  const response = await chrome.runtime.sendMessage({
    type: 'bridge-history-list',
    payload: workspaceKey ? { workspaceKey } : {},
  });
  if (!response?.ok) throw new Error(response?.message || '历史读取失败');
  if (Array.isArray(response.workspaces)) {
    updateSelectOptions(recentWorkspaceFilterEl, response.workspaces, '全部工作区');
  }
  const list = document.getElementById('recentPulls');
  list.replaceChildren();
  for (const entry of response.records || []) {
    const state = entry.state || 'COMPLETED';
    const item = document.createElement('div');
    item.className = 'recent-pull-item';
    const identity = entry.payload?.sourceId || entry.payload?.alias || entry.payload?.systemId || entry.payload?.dataSourceId
      || entry.payload?.dataSourceIds?.join(', ') || '导出对象';
    const description = `${entry.workspaceKey} · ${identity}${entry.payload?.funId ? '.'+entry.payload.funId : ''}`;
    const info = document.createElement('div');
    info.className = 'recent-pull-info';
    const name = document.createElement('div');
    name.className = 'recent-pull-name';
    name.textContent = `[${state}] ${entry.payload?.funId || identity}`;
    name.title = description;
    const workspace = document.createElement('div');
    workspace.className = 'recent-pull-workspace';
    workspace.textContent = entry.message ? `${entry.workspaceKey} · ${entry.message}` : entry.workspaceKey;
    info.append(name, workspace);
    item.appendChild(info);
    const button = document.createElement('button');
    button.className = 'recent-pull-action';
    button.type = 'button';
    button.textContent = state === 'UNKNOWN' ? '先核对' : '再次拉取';
    button.disabled = state === 'UNKNOWN';
    button.title = state === 'UNKNOWN' ? '结果未知的历史任务禁止直接重拉' : description;
    button.addEventListener('click', async () => {
      try {
        const tab = await getActiveTab();
        const request = GuthonBridgeTaskHistory.replay(entry,new URL(tab.url).origin);
        if (!window.confirm(`再次拉取 ${description}？\n按工作区规则保护本地修改。`)) return;
        button.disabled = true;
        setStatus('正在再次拉取历史对象...');
        const result = await GuthonBridgeTasks.run(request.type,request.payload);
        setStatus(result?.ok ? '历史对象再次拉取完成' : result?.message || '再次拉取失败，请先核验状态');
      } catch (error) {setStatus(error.message);}
      finally {button.disabled = state === 'UNKNOWN';}
    });
    item.appendChild(button);
    if (entry.outputDir) {
      const folder=document.createElement('p');folder.textContent=`上次导出目录：${entry.outputDir}`;item.appendChild(folder);
    }
    list.appendChild(item);
  }
  if (!(response.records || []).length) list.textContent='此平台暂无最近拉取记录';
}
document.getElementById('refreshRecentPullsBtn').addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
  refreshRecentPulls().catch(error=>setStatus(error.message));
});
recentWorkspaceFilterEl?.addEventListener('change', () => {
  refreshRecentPulls().catch(error => setStatus(error.message));
});
document.getElementById('clearLocalHistoryBtn')?.addEventListener('click', async () => {
  try {
    const workspaceKey = recentWorkspaceFilterEl?.value || '';
    const res = await chrome.runtime.sendMessage({
      type: 'bridge-history-clear',
      payload: workspaceKey ? { workspaceKey } : {},
    });
    if (!res?.ok) throw new Error(res?.message || '清理本地历史失败');
    await refreshRecentPulls();
    setStatus(`已清理 ${res.removed || 0} 条本地拉取历史`);
  } catch (error) { setStatus(error.message); }
});
document.getElementById('refreshBridgeHistoryBtn')?.addEventListener('click', () => {
  refreshBridgeHistory(0).catch(error => setStatus(error.message));
});
historyWorkspaceFilterEl?.addEventListener('change', () => {
  refreshBridgeHistory(0).catch(error => setStatus(error.message));
});
historyStateFilterEl?.addEventListener('change', () => {
  refreshBridgeHistory(0).catch(error => setStatus(error.message));
});
historyPrevBtn?.addEventListener('click', () => {
  refreshBridgeHistory(Math.max(0, bridgeHistoryOffset - BRIDGE_HISTORY_PAGE_SIZE)).catch(error => setStatus(error.message));
});
historyNextBtn?.addEventListener('click', () => {
  refreshBridgeHistory(bridgeHistoryOffset + BRIDGE_HISTORY_PAGE_SIZE).catch(error => setStatus(error.message));
});
document.getElementById('cleanupCompletedBtn')?.addEventListener('click', () => {
  cleanupBridgeHistory(['COMPLETED']).catch(error => setStatus(error.message));
});
document.getElementById('cleanupFailedBtn')?.addEventListener('click', () => {
  cleanupBridgeHistory(['FAILED', 'INVALID']).catch(error => setStatus(error.message));
});
document.getElementById('cleanupUnknownBtn')?.addEventListener('click', () => {
  cleanupBridgeHistory(['UNKNOWN'], '确认清理状态为 UNKNOWN 的历史任务记录？请先确认相关工作区结果。').catch(error => setStatus(error.message));
});

document.getElementById("pairBridgeBtn").addEventListener("click", async () => {
  try {
    const token = document.getElementById("bridgeToken").value.trim();
    const port = Number(document.getElementById("bridgePort").value);
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("请粘贴 Nexus 复制的完整配对令牌");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口必须在 1 到 65535 之间");
    await chrome.storage.local.set({ guthonBridgeToken: token, guthonBridgePort: port });
    bridgeConnected = false;
    popupWorkspaceKey = "";
    outputDirEl.value = "";
    ++inspection;
    const result = await chrome.runtime.sendMessage({ type: "bridge-health" });
    renderComponentBanner(result?.componentState, result);
    renderCapacityMetrics(result);
    if (!result?.ok) throw new Error(result?.message || "连接失败");
    bridgeConnected = true;
    outputDirEl.value = result.exportRoot;
    await refreshBridgeHistory(0).catch(() => {});
    await refreshPopupTarget();
    setStatus("Bridge 配对成功");
  } catch (error) { setStatus(error.message); }
});
closeBtn.addEventListener("click", () => window.close());

async function refreshPopupTarget() {
    const current = ++inspection;
    popupWorkspaceKey = "";
    setPopupMode("platform");
    setResolvedTarget(null);
    pullPageBtn.disabled = pullHubBtn.disabled = copyFieldsBtn.disabled = pasteFieldsBtn.disabled = true;
    setStatus("正在识别当前谷神对象…");
    const tab = await getActiveTab();
    if (current !== inspection) return;
    if (!isSupportedGuthonUrl(tab.url)) {
        setStatus("请先打开谷神开发平台页面");
        return;
    }

    const context = await runInMainWorld(tab.id, "inspect-page-context", {});
    if (current !== inspection) return;
    const pageMode = context.data?.mode;
    const fallbackMode = tab.url.includes("/gdpaas/dev/modules") ? "module"
        : isProcedureUrl(tab.url) ? "procedure" : "platform";
    const mode = pageMode === "page-source" ? "module"
        : !pageMode || pageMode === "platform" ? fallbackMode : pageMode;
    setPopupMode(mode);
    if (mode === "platform") {
        setStatus("请切换到要操作的谷神开发页签");
        return;
    }

    let target;
    try {
        target = await resolveHubSourceTarget(tab);
    } catch (error) {
        if (current === inspection) {
            setStatus(mode === "module" ? "已进入模块开发。请先打开要操作的页面。" : error.message);
        }
        return;
    }
    if (current !== inspection) return;
    const targetMode = target.mode === "page-source" ? "module" : target.mode;
    if (mode !== targetMode) {
        setStatus("谷神页签正在切换，请在目标页签打开要操作的对象");
        return;
    }
    setPopupMode(mode, target);
    const targetLabel = {
      "table-schema": "数据表管理页面",
      billtype: "单据类型页签",
      views: "视图管理页面",
      "system-scripts": "系统脚本页面",
      "page-source": "模块源码片段",
    }[target.mode] || "过程函数";
    setStatus(`${bridgeConnected ? "Bridge 已连接，" : ""}已识别当前${targetLabel}`);
    pullPageBtn.disabled = pullPageBtn.hidden;
    pullHubBtn.disabled = false;
    copyFieldsBtn.disabled = pasteFieldsBtn.disabled = mode !== "module";
    if (bridgeConnected) {
        const route = await sendWorkspaceRequest("route-workspace", context.data || target,
            { allowWorkspaceSelection: false }).catch(() => null);
        if (current !== inspection || !route?.ok || !route.workspaceKey) return;
        popupWorkspaceKey = route.workspaceKey;
        setPopupMode(mode, target, route.workspace);
    }
}

async function initializePopup() {
    setPopupMode("platform");
    const settings = await chrome.storage.local.get(["guthonBridgeToken", "guthonBridgePort"]);
    document.getElementById("bridgeToken").value = settings.guthonBridgeToken || "";
    document.getElementById("bridgePort").value = settings.guthonBridgePort || 17361;
    const bridgeStatus = await chrome.runtime.sendMessage({ type: "bridge-health" }).catch(() => null);
    bridgeConnected = bridgeStatus?.ok === true;
    renderComponentBanner(bridgeStatus?.componentState, bridgeStatus);
    renderCapacityMetrics(bridgeStatus);
    if (bridgeConnected) {
        outputDirEl.value = bridgeStatus.exportRoot;
        await refreshBridgeHistory(0).catch(() => {});
    }
    await refreshPopupTarget();
    chrome.tabs.onUpdated?.addListener((_id, change, tab) => {
        if (change.url && tab.active) refreshPopupTarget().catch(error => setStatus(error.message));
    });
    chrome.tabs.onActivated?.addListener(() => refreshPopupTarget().catch(error => setStatus(error.message)));
}

initializePopup().catch(error => setStatus(error.message));
