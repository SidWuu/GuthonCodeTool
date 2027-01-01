// GENERATED FILE - do not edit. Regenerate with: npm run build:bridge
// Source: plugins/GuthonBridge/bridge/server.js
const http = require("http");
const TOOL_CLIENT_MODULE = "../src/tool-process-client";
const { ToolProcessClient, WorkspaceQueue, WorkspaceToolPool } = require(TOOL_CLIENT_MODULE);
const fs = require("fs");
const path = require("path");
const rootModule = path.join(path.dirname(require.resolve(TOOL_CLIENT_MODULE)), "workspace-root.js");
const {workspaceRoot} = require(rootModule);
const crypto = require("node:crypto");
const {createPageContexts, snapshot, isWorkspaceKey, databaseProcedureSystem} = require('./page-context');
const pageContexts = createPageContexts();
const {createMetadataJournal,metadataTarget} = require('./native-metadata');
const {createDatabasePublication, publicationStatus} = require('./database-publication');
const {MAX_PAGE_BYTES, pageDefaultsFile} = require('./database-source-publish');
const { createBrowserUpdates } = require('./browser-updates');

const MAX_BODY_BYTES = 1024 * 1024;
const BODY_TIMEOUT_MS = 10_000;
const EXTENSION_WHITELIST = new Set(["java", "js", "gss", "sql", "json", "xml", "txt"]);

const PORT = Number(process.env.GUTHON_BRIDGE_PORT || 17361);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error("Bridge 端口必须在 1 到 65535 之间");
const ROOT = path.resolve(__dirname, "..", "..", "..");
const HUB_TOOL_HOME = process.env.GUTHON_TOOL_HOME || "";
if (!HUB_TOOL_HOME || !path.isAbsolute(HUB_TOOL_HOME)) {
  throw new Error("GUTHON_TOOL_HOME 必须是显式本地数据目录绝对路径");
}
const spaceRoot = workspaceRoot(HUB_TOOL_HOME);
const BRIDGE_STATE_DIR = path.join(spaceRoot, "nexus", "bridge");
const metadataJournal = createMetadataJournal(path.join(BRIDGE_STATE_DIR,'native-metadata'));
const TOKEN_PATH = path.join(BRIDGE_STATE_DIR, "token");
if (process.env.GUTHON_BRIDGE_EXPORT_ROOT && !path.isAbsolute(process.env.GUTHON_BRIDGE_EXPORT_ROOT)) throw new Error("导出目录配置必须是绝对路径");
const configuredExportRoot = path.resolve(process.env.GUTHON_BRIDGE_EXPORT_ROOT || path.join(BRIDGE_STATE_DIR, "exports"));
fs.mkdirSync(configuredExportRoot, { recursive: true });
if (fs.lstatSync(configuredExportRoot).isSymbolicLink()) throw new Error("导出目录不能通过符号链接重定向");
const EXPORT_ROOT = fs.realpathSync(configuredExportRoot);
fs.mkdirSync(BRIDGE_STATE_DIR, { recursive: true, mode: 0o700 });
try {
  fs.writeFileSync(TOKEN_PATH, crypto.randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
if (fs.lstatSync(TOKEN_PATH).isSymbolicLink()) throw new Error("Bridge 令牌文件不能是符号链接");
const BRIDGE_TOKEN = fs.readFileSync(TOKEN_PATH, "utf8").trim();
if (!/^[a-f0-9]{64}$/.test(BRIDGE_TOKEN)) throw new Error("Bridge 配对令牌文件无效，请在停止服务后删除并重新生成");
fs.chmodSync(TOKEN_PATH, 0o600);
const INSTANCE_ID = crypto.randomUUID();
const INSTANCE_LOCK = path.join(BRIDGE_STATE_DIR, "instance.lock");
const bridgeCode = fs.readFileSync(__filename,"utf8")
  .replace(/^\/\/ GENERATED FILE[^\n]*\n\/\/ Source:[^\n]*\n/,"")
  .replace(/^const TOOL_CLIENT_MODULE = .*;$/m, 'const TOOL_CLIENT_MODULE = "tool-process-client";');
const toolClientFile = require.resolve(TOOL_CLIENT_MODULE);
const libraryHashes = [require.resolve('./page-context'), require.resolve('./browser-updates'), require.resolve('./native-metadata'), require.resolve('./native-step-registry'), require.resolve('./native-source-plan'),
  require.resolve('./database-publication'), require.resolve('./database-source-publish'), require.resolve('./database-page-comparison'),
  pageDefaultsFile, rootModule, toolClientFile, path.join(path.dirname(toolClientFile), 'workspace-scheduler.js'),
  path.join(path.dirname(toolClientFile), '../data/tool-command-metadata.json')]
  .map(file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
const runtimeFingerprint = crypto.createHash("sha256").update(JSON.stringify([
  process.env.GUTHON_TOOL_PATH || "", process.env.GUTHON_TOOL_ENTRY || "", process.env.GUTHON_TOOL_MODE || "packaged",
  crypto.createHash("sha256").update(bridgeCode).digest("hex"), libraryHashes
])).digest("hex");
const BRIDGE_PROTOCOL_VERSION = 2;
const BRIDGE_VERSION = (() => {
  if (typeof process.env.GUTHON_BRIDGE_VERSION === "string" && /^\d+\.\d+\.\d+/.test(process.env.GUTHON_BRIDGE_VERSION.trim())) {
    return process.env.GUTHON_BRIDGE_VERSION.trim();
  }
  // When bundled inside Nexus (extension/bridge/server.js), ../package.json is Nexus (3.x),
  // whereas ../tool-version.json carries the release tool/bridge version (0.5.x).
  try {
    const toolMeta = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "tool-version.json"), "utf8"));
    if (typeof toolMeta.version === "string" && /^\d+\.\d+\.\d+/.test(toolMeta.version)) return toolMeta.version;
  } catch { /* Standalone plugins/GuthonBridge checkout has no tool-version.json. */ }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
    if (pkg.name === "guthon-bridge" && typeof pkg.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version)) {
      return pkg.version;
    }
  } catch { /* ignore */ }
  return "0.0.0";
})();
const BRIDGE_BUILD_ID = process.env.GUTHON_BRIDGE_BUILD_ID || `sha256:${runtimeFingerprint}`;
const BRIDGE_CAPABILITIES = Object.freeze([
  "job-history-v1",
  "job-cleanup-v1",
  "capacity-metrics-v1",
  "database-publish-receipt-v2",
]);
function releaseInstanceLock() {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(INSTANCE_LOCK,"owner.json"),"utf8"));
    if(owner.instanceId !== INSTANCE_ID)return;
    fs.unlinkSync(path.join(INSTANCE_LOCK,"owner.json"));
    fs.rmdirSync(INSTANCE_LOCK);
  } catch { /* Preserve damaged/foreign lease evidence rather than deleting it. */ }
}
try {
  fs.mkdirSync(INSTANCE_LOCK,{mode:0o700});
} catch (error) {
  if(error.code !== "EEXIST")throw error;
  if(fs.lstatSync(INSTANCE_LOCK).isSymbolicLink())throw new Error("Bridge 实例锁不能是符号链接");
  const ownerPath=path.join(INSTANCE_LOCK,"owner.json");
  if(!fs.existsSync(ownerPath) || fs.statSync(ownerPath).size>4096)throw new Error("Bridge 实例锁损坏，请先核查后恢复");
  const owner=JSON.parse(fs.readFileSync(ownerPath,"utf8"));
  if(!Number.isInteger(owner.pid)||owner.pid<=0||typeof owner.instanceId!=="string")throw new Error("Bridge 实例锁身份无效");
  let alive=true;
  try { process.kill(owner.pid,0); } catch(e) { if(e.code==="ESRCH")alive=false;else if(e.code!=="EPERM")throw e; }
  if(alive) {
    if(owner.port!==PORT || owner.runtimeFingerprint!==runtimeFingerprint)throw new Error(`同一数据目录已有 Bridge 实例（端口 ${owner.port}），请核对原实例运行模式后再启动`);
    console.log("BRIDGE_REUSE " + JSON.stringify({port:owner.port,instanceId:owner.instanceId,pid:owner.pid}));
    process.exit(0);
  }
  if(fs.readdirSync(INSTANCE_LOCK).some(name=>name!=="owner.json"))throw new Error("Bridge 实例锁含未知文件，请人工核查");
  fs.unlinkSync(ownerPath);fs.rmdirSync(INSTANCE_LOCK);fs.mkdirSync(INSTANCE_LOCK,{mode:0o700});
}
fs.writeFileSync(path.join(INSTANCE_LOCK,"owner.json"),JSON.stringify({pid:process.pid,instanceId:INSTANCE_ID,port:PORT,runtimeFingerprint}),{flag:"wx",mode:0o600});
process.on("exit",releaseInstanceLock);
fs.writeFileSync(path.join(BRIDGE_STATE_DIR,"port.json"),JSON.stringify({port:PORT,instanceId:INSTANCE_ID}),{mode:0o600});
const MANIFEST_PATH = path.join(BRIDGE_STATE_DIR, "manifest.json");
const DEFAULT_HUB_PYTHON = path.join(ROOT, ".venv", "bin", "python");
const HUB_PYTHON = process.env.GUTHON_HUB_PYTHON || (fs.existsSync(DEFAULT_HUB_PYTHON) ? DEFAULT_HUB_PYTHON : "python3");
const HUB_TOOL = process.env.GUTHON_TOOL_PATH || "";
const HUB_TOOL_ENTRY = process.env.GUTHON_TOOL_ENTRY || "";
const HUB_TOOL_MODE = process.env.GUTHON_TOOL_MODE || "packaged";
const DEFAULT_TOOL_ENTRY = path.join(ROOT, "scripts", "guthon_tool.py");
const PULL_LOG_PATH = process.env.GUTHON_PULL_LOG_PATH || path.join(BRIDGE_STATE_DIR, "pull-log.ndjson");
const workspaceQueue = new WorkspaceQueue({limit:32,concurrency:4});
const workspaceCapacity = new Map();
let activeBusinessRequests = 0;
const browserUpdates = createBrowserUpdates(HUB_TOOL_HOME, {
  spaceRoot,
  busy: () => activeBusinessRequests > 0 || workspaceQueue.size > 0,
  serverVersion: BRIDGE_VERSION,
  serverBuildId: BRIDGE_BUILD_ID,
});
const toolProcessClient = new WorkspaceToolPool({limit:8,createClient:()=>new ToolProcessClient({
  env: { ...process.env, GUTHON_SUPPRESS_PULL_LOG: "1" },
})});

function readManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    return {};
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Bridge 文件映射无效，请先修复映射文件");
  return Object.assign(Object.create(null), manifest);
}

function writeManifest(manifest) {
  fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  const temporary = `${MANIFEST_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, MANIFEST_PATH);
}

function sanitizeSegment(input) {
  return String(input || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 120);
}

function buildFilePath(payload) {
  const requested = payload.outputDir ? path.resolve(String(payload.outputDir)) : EXPORT_ROOT;
  const outputDir = fs.existsSync(requested) ? fs.realpathSync(requested) : requested;
  if (outputDir !== EXPORT_ROOT) throw new Error("保存目录必须使用 Bridge 本地配置的导出目录");
  fs.mkdirSync(EXPORT_ROOT, { recursive: true });
  if (fs.realpathSync(EXPORT_ROOT) !== EXPORT_ROOT) throw new Error("导出目录不能通过符号链接重定向");

  const funId = payload.metadata?.funId || "unknownFun";
  const ext = String(payload.metadata?.extension || "java");
  if (!EXTENSION_WHITELIST.has(ext)) {
    throw new Error("扩展名不受支持");
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const filePath = path.join(outputDir, `${sanitizeSegment(funId)}.${ext}`);
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) throw new Error("不能写入符号链接");
  return filePath;
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(body));
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("请求体读取超时"));
      req.destroy();
    }, BODY_TIMEOUT_MS);
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error("请求体过大"));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(error);
      }
    });
  });
}

function pullLogRecord({ pullType, trigger = "manual", summary = {}, payload = {}, result = {}, ok = true, message = "" }, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    }).formatToParts(now).map(({ type, value }) => [type, value])
  );
  return {
    time: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`,
    trigger,
    pullType,
    ok: Boolean(ok),
    summary,
    payload,
    result,
    message
  };
}

function appendPullLog(options) {
  fs.mkdirSync(path.dirname(PULL_LOG_PATH), { recursive: true });
  const record = pullLogRecord(options);
  const redact = (value) => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/(?:password|secret|token|credential|content|sql|stack)/i.test(key))
      .map(([key, item]) => [key, redact(item)]));
    return typeof value === "string" ? value.slice(0, 2000) : value;
  };
  if (fs.existsSync(PULL_LOG_PATH) && fs.statSync(PULL_LOG_PATH).size >= 5 * 1024 * 1024) {
    const previous = `${PULL_LOG_PATH}.1`;
    fs.rmSync(previous, { force: true });
    fs.renameSync(PULL_LOG_PATH, previous);
  }
  fs.appendFileSync(PULL_LOG_PATH, `${JSON.stringify(redact(record))}\n`, { encoding: "utf8", mode: 0o600 });
}

function sourceSummary(payload, result = {}) {
  return { workspaceKey: payload.workspaceKey || result.workspaceKey || "", sourceType: payload.sourceType || "",
    sourceId: payload.sourceId || "", pageId: payload.pageId || "", procedureId: payload.procedureId || "",
    alias: payload.alias || "", funId: payload.funId || "", dataSourceId: payload.dataSourceId || "",
    systemId: payload.systemId || "", scriptType: payload.scriptType || "" };
}

function commandErrorMessage(errorLabel, output, code) {
  const message = String(output || "").trim();
  return message || `${errorLabel}失败，退出码：${code}`;
}

function runToolCommand(command, args, errorLabel, input, workspaceKey = "") {
  const executable = HUB_TOOL || HUB_PYTHON;
  const entry = HUB_TOOL ? HUB_TOOL_ENTRY : DEFAULT_TOOL_ENTRY;
  const home = HUB_TOOL_HOME;
  return toolProcessClient.request(
    { mode: HUB_TOOL_MODE, toolPath: executable, toolEntry: entry, toolHome: home },
    command, args, workspaceKey, input
  ).catch((error) => {
    throw new Error(commandErrorMessage(errorLabel, error.message));
  });
}

async function resolveRequestWorkspace(payload) {
  const route = await runToolCommand("route", [], "工作区路由", payload, payload.workspaceKey || "");
  if (route.ok && payload.workspaceKey && route.workspaceKey !== payload.workspaceKey) throw new Error("工作区路由不能改变已指定的工作区");
  return route;
}

function adjustWorkspaceCapacity(key, deltaQueued, deltaRunning) {
  if (!key || key === "__unresolved__") return;
  const current = workspaceCapacity.get(key) || { queued: 0, running: 0 };
  current.queued = Math.max(0, current.queued + deltaQueued);
  current.running = Math.max(0, current.running + deltaRunning);
  if (current.queued === 0 && current.running === 0) workspaceCapacity.delete(key);
  else workspaceCapacity.set(key, current);
}

function enqueue(action, workspaceKey='') {
  if (workspaceKey && !isWorkspaceKey(workspaceKey)) return Promise.reject(new Error('工作区键无效'));
  const key = workspaceKey || '__unresolved__';
  let accepted = false;
  let started = false;
  if (workspaceQueue.size < workspaceQueue.limit) {
    accepted = true;
    adjustWorkspaceCapacity(key, 1, 0);
  }
  return workspaceQueue.enqueue(key, async () => {
    started = true;
    adjustWorkspaceCapacity(key, accepted ? -1 : 0, 1);
    try {
      return await action();
    } finally {
      adjustWorkspaceCapacity(key, 0, -1);
    }
  }).catch((error) => {
    if (accepted && !started) adjustWorkspaceCapacity(key, -1, 0);
    throw error;
  });
}

async function runApiRefresh(payload) {
  const fields = ['sourceType', 'sourceId', 'pageId', 'procedureId', 'alias', 'funId', 'systemId', 'dataSourceId', 'scriptType'];
  const target = Object.fromEntries(fields.filter(key => payload[key] !== undefined && payload[key] !== '')
    .map(key => [key, payload[key]]));
  if (Object.values(target).some(value => typeof value !== 'string' || !value.trim())) throw new Error('源码对象身份无效');
  const type = target.sourceType;
  if (type === 'page' ? !(target.pageId || target.sourceId)
    : type === 'procedure' ? !((target.procedureId || target.sourceId || target.alias) && target.funId)
    : type === 'table' || type === 'view' ? !(target.dataSourceId && target.sourceId)
    : type === 'system-script' ? !(target.systemId && target.sourceId)
    : true) throw new Error('请明确选择一个受支持的源码对象，不能刷新全部');
  const route = await resolveRequestWorkspace(payload);
  if (!route.ok) return route;
  if (route.workspace?.sourceMode === 'svn') {
    throw new Error('SVN 项目通过 Nexus 更新 working copy，浏览器不拉取源码');
  }
  if (route.workspace?.sourceMode === 'database') {
    if (route.workspace.capabilities?.['database.sourceSync'] !== true || !['page', 'procedure'].includes(type)) {
      throw new Error('DATABASE 浏览器拉取仅支持已授权的页面或过程函数');
    }
    return runToolCommand('pull', [], '拉取 DATABASE 工作副本', {
      ...target, sourceId: target.sourceId || target.pageId || target.procedureId,
      pageOrigin: payload.pageOrigin, workspaceKey: route.workspaceKey, client: 'bridge-legacy-pull',
    }, route.workspaceKey);
  }
  if (route.workspace?.capabilities?.['api.pull'] !== true) throw new Error('工作区未授权 API 源码拉取');
  const result = await runToolCommand('api', ['refresh', '--stdin'], '源码刷新', target, route.workspaceKey);
  if (result.complete === false || (Array.isArray(result.conflicts) && result.conflicts.length)) {
    return { ...result, ok: false, message: result.message || '刷新存在冲突，本地修改已保留；请在 Nexus 检查结果' };
  }
  return result;
}

async function runProcedureCallers(payload) {
  const alias = String(payload.alias || "").trim();
  const funId = String(payload.funId || "").trim();
  if (!alias || !funId) {
    throw new Error("缺少过程别名或函数名");
  }
  const route = await resolveRequestWorkspace(payload);
  if (!route.ok) return route;
  if (route.workspace?.capabilities?.['source.read'] !== true) throw new Error('工作区未授权源码查询');
  const result = route.workspace?.sourceMode === 'svn' || route.workspace?.sourceMode === 'database'
    ? await runToolCommand('legacy-source', ['callers', '--alias', alias, '--fun-id', funId], '调用方查询', undefined, route.workspaceKey)
    : await runToolCommand('api', ['callers', '--stdin'], '调用方查询', { alias, funId, limit: 100 }, route.workspaceKey);
  if (!Array.isArray(result.callers)) throw new Error('API 调用方查询未返回可用结果');
  const callers = result.callers.map(caller => ({
    ...caller,
    source_table: caller.source_table || caller.sourceType,
    source_id: caller.source_id || caller.sourceId,
    source_alias_id: caller.source_alias_id || caller.alias,
    fun_id: caller.fun_id || caller.funId,
    source_name: caller.source_name || caller.name,
    line_no: caller.line_no || caller.line,
  }));
  if (callers.some(caller => caller.source_table === 'page' ? !caller.source_id
    : caller.source_table !== 'procedure' || !caller.source_alias_id || !caller.fun_id)) {
    throw new Error('API 调用方结果缺少精确对象身份，暂不能定位');
  }
  return { ...result, callers };
}

function publicWorkspace(workspace) {
  if (!workspace) return workspace;
  return Object.fromEntries([
    "workspaceKey", "id", "name", "displayName", "sourceMode", "capabilities", "status"
  ].filter((key) => workspace[key] !== undefined).map((key) => [key, workspace[key]]));
}

function publicRoute(route) {
  return {
    ...route,
    workspace: publicWorkspace(route.workspace),
    candidates: Array.isArray(route.candidates) ? route.candidates.map(publicWorkspace) : route.candidates,
  };
}

const JOB_OPERATIONS = {
  "refresh-api-source": { run: runApiRefresh, pullType: "source", summary: sourceSummary },
  "query-procedure-callers": { run: runProcedureCallers },
};
const JOB_DIR = path.join(BRIDGE_STATE_DIR, "jobs");
const activeJobs = new Map();
const historyIndex = new Map();
const jobLoadErrors = new Map();
const JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_JOB_HISTORY_RECORDS = (() => {
  const configured = Number(process.env.GUTHON_BRIDGE_MAX_JOB_HISTORY || 2048);
  return Number.isInteger(configured) && configured >= 1 ? configured : 2048;
})();
const MAX_JOB_LOAD_ERRORS = 256;
const ALL_JOB_STATES = new Set(["QUEUED", "RUNNING", "COMPLETED", "FAILED", "UNKNOWN", "INVALID"]);
const CLEANABLE_JOB_STATES = new Set(["COMPLETED", "FAILED", "UNKNOWN", "INVALID"]);
const TERMINAL_EVICTABLE_STATES = new Set(["COMPLETED", "FAILED"]);
fs.mkdirSync(JOB_DIR, { recursive: true, mode: 0o700 });
if(fs.lstatSync(JOB_DIR).isSymbolicLink())throw new Error("任务记录目录不能是符号链接");

function recordJobLoadError(id, code = "INVALID_JOB_RECORD") {
  if (jobLoadErrors.has(id)) {
    const existing = jobLoadErrors.get(id);
    jobLoadErrors.delete(id);
    jobLoadErrors.set(id, { ...existing, code });
    return;
  }
  while (jobLoadErrors.size >= MAX_JOB_LOAD_ERRORS) {
    const oldestKey = jobLoadErrors.keys().next().value;
    if (oldestKey === undefined) break;
    jobLoadErrors.delete(oldestKey);
  }
  jobLoadErrors.set(id, { jobId: id, code, detectedAt: Date.now() });
}

function sanitizeJobSummaryText(text) {
  const cleaned = String(text || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/(?:password|secret|token|authorization|bearer|credential)\s*[:=]\s*\S+/gi, "[redacted]")
    .trim();
  return cleaned.slice(0, 200);
}

function buildJobTargetLabel(operation, payload = {}) {
  const safePart = (value) => (typeof value === "string" ? sanitizeJobSummaryText(value).slice(0, 80) : "");
  const parts = [
    safePart(payload.sourceType),
    safePart(payload.sourceId || payload.pageId || payload.procedureId || payload.alias || payload.systemId || payload.dataSourceId),
    safePart(payload.funId),
    safePart(payload.scriptType),
  ].filter(Boolean);
  return parts.length ? parts.join(":") : operation;
}

function deriveJobErrorCode(state, message = "", result = undefined) {
  if (state === "COMPLETED" || state === "QUEUED" || state === "RUNNING") return null;
  if (result && typeof result.code === "string" && /^[A-Z0-9_:-]{2,64}$/.test(result.code)) return result.code;
  if (state === "UNKNOWN") {
    if (/重启/.test(message)) return "BRIDGE_RESTARTED";
    if (/超过保存上限/.test(message)) return "RESULT_TOO_LARGE";
    return "JOB_UNKNOWN";
  }
  if (/冲突/.test(message)) return "REFRESH_CONFLICT";
  if (/未授权/.test(message)) return "WORKSPACE_UNAUTHORIZED";
  if (/超时/.test(message)) return "JOB_TIMEOUT";
  return "JOB_FAILED";
}

function jobHistoryEntry(job) {
  const summary = typeof job.summary === "string" && job.summary
    ? sanitizeJobSummaryText(job.summary)
    : sanitizeJobSummaryText(job.message || job.operation);
  const errorCode = job.errorCode !== undefined
    ? (job.errorCode || null)
    : deriveJobErrorCode(job.state, job.message, job.result);
  return {
    jobId: job.id,
    requestId: job.requestId,
    operation: job.operation,
    workspaceKey: job.workspaceKey,
    state: job.state,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    summary,
    errorCode,
  };
}

// History is a bounded view. The single on-disk receipt must still answer a
// lost acknowledgement, including after restart or a rollback to an older Bridge.
let nextHiddenExpiry = Infinity;
function hideJob(job) {
  writeJob({ ...job, historyHidden: true, summary: undefined });
  nextHiddenExpiry = Math.min(nextHiddenExpiry, job.createdAt + JOB_RETENTION_MS);
  historyIndex.delete(job.id);
  jobLoadErrors.delete(job.id);
}

function expireHiddenReceipts(now) {
  if (now <= nextHiddenExpiry) return;
  let next = Infinity;
  for (const name of fs.readdirSync(JOB_DIR)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const id = name.slice(0, -5);
    if (activeJobs.has(id) || historyIndex.has(id)) continue;
    const job = lookupJob(id);
    if (!job?.historyHidden) continue;
    const expiry = job.createdAt + JOB_RETENTION_MS;
    if (now > expiry) fs.rmSync(path.join(JOB_DIR, name), { force: true });
    else next = Math.min(next, expiry);
  }
  // Sweep only on activity, at most hourly, without another index or timer.
  nextHiddenExpiry = Math.max(now + 60 * 60 * 1000, next);
}

function pruneJobHistory() {
  try {
    trimJobHistory(Date.now());
  } catch (error) {
    // A cleanup failure must not lose a completed result or abort dispatch.
    console.error("清理 Bridge 任务历史失败，保留原回执", error.code || error.message);
  }
}

function trimJobHistory(now) {
  expireHiddenReceipts(now);
  const expiresBefore = now - JOB_RETENTION_MS;
  const evictable = [];
  for (const [id, entry] of historyIndex) {
    if (activeJobs.has(id) || !TERMINAL_EVICTABLE_STATES.has(entry.state)) continue;
    if (entry.createdAt < expiresBefore) {
      fs.rmSync(path.join(JOB_DIR, `${id}.json`), { force: true });
      historyIndex.delete(id);
    } else {
      evictable.push(entry);
    }
  }
  if (evictable.length <= MAX_JOB_HISTORY_RECORDS) return;
  evictable.sort((a, b) => (a.updatedAt - b.updatedAt) || (a.createdAt - b.createdAt) || a.jobId.localeCompare(b.jobId));
  const excess = evictable.length - MAX_JOB_HISTORY_RECORDS;
  for (let index = 0; index < excess; index++) {
    const victim = evictable[index];
    if (activeJobs.has(victim.jobId) || !TERMINAL_EVICTABLE_STATES.has(victim.state)) continue;
    const job = lookupJob(victim.jobId);
    if (job && TERMINAL_EVICTABLE_STATES.has(job.state)) hideJob(job);
  }
}

function buildHistoryByState() {
  const counts = { COMPLETED: 0, FAILED: 0, UNKNOWN: 0, INVALID: jobLoadErrors.size };
  for (const entry of historyIndex.values()) {
    if (Object.hasOwn(counts, entry.state)) counts[entry.state] += 1;
  }
  return counts;
}

function buildCapacitySnapshot() {
  const perWorkspace = {};
  for (const [key, counts] of workspaceCapacity) {
    if (counts.queued > 0 || counts.running > 0) {
      perWorkspace[key] = { queued: counts.queued, running: counts.running };
    }
  }
  const activeWorkspaceList = [...new Set([
    ...[...workspaceQueue.activeKeys].filter(key => key !== "__unresolved__"),
    ...Object.keys(perWorkspace),
  ])];
  return {
    queueLimit: workspaceQueue.limit,
    concurrency: workspaceQueue.concurrency,
    activeJobs: activeJobs.size,
    activeWorkspaces: activeWorkspaceList,
    perWorkspace,
    historyByState: buildHistoryByState(),
  };
}

function collectJobHistoryEntries(workspaceKey = "") {
  const entries = [];
  for (const job of activeJobs.values()) {
    if (!workspaceKey || job.workspaceKey === workspaceKey) entries.push(jobHistoryEntry(job));
  }
  for (const [id, entry] of historyIndex) {
    if (activeJobs.has(id)) continue;
    if (!workspaceKey || entry.workspaceKey === workspaceKey) entries.push({ ...entry });
  }
  if (!workspaceKey) {
    for (const err of jobLoadErrors.values()) {
      entries.push({
        jobId: err.jobId,
        requestId: "",
        operation: "",
        workspaceKey: "",
        state: "INVALID",
        createdAt: err.detectedAt,
        updatedAt: err.detectedAt,
        summary: "任务记录文件损坏",
        errorCode: err.code || "INVALID_JOB_RECORD",
      });
    }
  }
  return entries;
}

function countEntriesByState(entries) {
  const counts = { QUEUED: 0, RUNNING: 0, COMPLETED: 0, FAILED: 0, UNKNOWN: 0, INVALID: 0 };
  for (const item of entries) {
    if (Object.hasOwn(counts, item.state)) counts[item.state] += 1;
  }
  return counts;
}

function listJobHistory(params = {}) {
  const workspaceKey = typeof params.workspaceKey === "string" ? params.workspaceKey.trim() : "";
  if (workspaceKey && !isWorkspaceKey(workspaceKey)) throw new Error("历史过滤工作区键无效");
  let states = null;
  if (params.state !== undefined && params.state !== "") {
    const rawStates = String(params.state).split(",").map(item => item.trim()).filter(Boolean);
    if (!rawStates.length || rawStates.some(item => !ALL_JOB_STATES.has(item))) {
      throw new Error("不支持的任务状态过滤条件");
    }
    states = new Set(rawStates);
  }
  const offset = params.offset === undefined || params.offset === "" ? 0 : Number(params.offset);
  const limit = params.limit === undefined || params.limit === "" ? 50 : Number(params.limit);
  if (!Number.isInteger(offset) || offset < 0) throw new Error("offset 必须为非负整数");
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("limit 必须为 1 到 200 的整数");

  const scoped = collectJobHistoryEntries(workspaceKey);
  const countsByState = countEntriesByState(scoped);
  const filtered = states ? scoped.filter(item => states.has(item.state)) : scoped;
  filtered.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt) || a.jobId.localeCompare(b.jobId));
  const items = filtered.slice(offset, offset + limit);
  return { ok: true, total: filtered.length, offset, limit, items, countsByState };
}

function cleanupJobHistory(body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("清理请求必须是 JSON 对象");
  const workspaceKey = typeof body.workspaceKey === "string" ? body.workspaceKey.trim() : "";
  if (workspaceKey && !isWorkspaceKey(workspaceKey)) throw new Error("清理目标工作区键无效");

  let targetStates;
  if (body.states === undefined) {
    targetStates = new Set(["COMPLETED", "FAILED", "UNKNOWN", "INVALID"]);
  } else {
    if (!Array.isArray(body.states) || body.states.length === 0) {
      throw new Error("清理状态列表必须是非空数组");
    }
    if (body.states.some(state => state === "QUEUED" || state === "RUNNING")) {
      const error = new Error("不能清理进行中（QUEUED/RUNNING）的任务记录");
      error.code = "ACTIVE_JOB_PROTECTED";
      throw error;
    }
    if (body.states.some(state => typeof state !== "string" || !CLEANABLE_JOB_STATES.has(state))) {
      throw new Error("清理状态仅支持 COMPLETED、FAILED、UNKNOWN、INVALID");
    }
    targetStates = new Set(body.states);
  }

  let removed = 0;
  for (const [id, entry] of [...historyIndex.entries()]) {
    if (activeJobs.has(id)) continue;
    if (!CLEANABLE_JOB_STATES.has(entry.state) || !targetStates.has(entry.state)) continue;
    if (workspaceKey && entry.workspaceKey !== workspaceKey) continue;
    const job = lookupJob(id);
    if (!job || job.state !== entry.state || job.workspaceKey !== entry.workspaceKey) continue;
    hideJob(job);
    removed += 1;
  }

  if (targetStates.has("INVALID") && !workspaceKey) {
    // Recheck disk: a transient read failure must never erase a valid result.
    // Retain only the request identity for a corrupt receipt, not its contents.
    for (const name of fs.readdirSync(JOB_DIR)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      if (activeJobs.has(id) || historyIndex.has(id)) continue;
      try {
        readJob(id);
      } catch (error) {
        if (!(error instanceof SyntaxError) && error.code !== "INVALID_JOB_RECORD") throw error;
        hideJob({ id, state: "INVALID", createdAt: Date.now() });
        removed += 1;
      }
    }
  }

  const allRemaining = collectJobHistoryEntries("");
  const countsByState = countEntriesByState(allRemaining);
  const remaining = historyIndex.size + jobLoadErrors.size;
  return { ok: true, removed, remaining, countsByState };
}

function writeJob(job) {
  const target = path.join(JOB_DIR, `${job.id}.json`);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(job), { mode: 0o600 });
  fs.renameSync(temporary, target);
}
function readJob(id) {
  const target = path.join(JOB_DIR, id + ".json");
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.size > 2 * MAX_BODY_BYTES) {
    throw Object.assign(new Error("invalid job file"), { code: "INVALID_JOB_RECORD" });
  }
  const job = JSON.parse(fs.readFileSync(target, "utf8"));
  if (job?.id === id && Number.isSafeInteger(job.createdAt)) {
    if (job.historyHidden === true && job.state === "INVALID") return job;
    if (Number.isSafeInteger(job.updatedAt) && /^[a-f0-9]{64}$/.test(job.fingerprint || "")
        && Object.hasOwn(JOB_OPERATIONS, job.operation)
        && ["QUEUED", "RUNNING", "COMPLETED", "FAILED", "UNKNOWN"].includes(job.state)) {
      try {
        if (requestJobIdentity(job) === id) return job;
      } catch { /* A malformed identity is handled like any other invalid receipt. */ }
    }
  }
  throw Object.assign(new Error("invalid job identity/state"), { code: "INVALID_JOB_RECORD" });
}

function lookupJob(id) {
  if (activeJobs.has(id)) return activeJobs.get(id);
  try {
    // Not being listed never means a request is safe to dispatch again.
    const job = readJob(id);
    if (jobLoadErrors.delete(id) && !job.historyHidden) historyIndex.set(id, jobHistoryEntry(job));
    return job;
  } catch (error) {
    if (error.code === "ENOENT" && !historyIndex.has(id) && !jobLoadErrors.has(id)) return;
    historyIndex.delete(id);
    recordJobLoadError(id);
    return { state: "INVALID" };
  }
}

// Old queued/running jobs are unknown; they are never enqueued on startup.
for (const name of fs.readdirSync(JOB_DIR)) {
  if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
  const target = path.join(JOB_DIR, name);
  const id = name.slice(0, -5);
  let job;
  try {
      job = readJob(id);
  } catch {
      recordJobLoadError(id, "INVALID_JOB_RECORD");
      continue;
  }
  if (["QUEUED", "RUNNING"].includes(job.state)) {
    job.state = "UNKNOWN";
    job.errorCode = "BRIDGE_RESTARTED";
    job.message = "Bridge 已重启，任务结果未知；请检查工作副本或导出结果，不会自动重新执行";
    job.updatedAt = Date.now();
    writeJob(job);
    historyIndex.set(job.id, jobHistoryEntry(job));
    continue;
  }
  if ((job.historyHidden || TERMINAL_EVICTABLE_STATES.has(job.state)) && Date.now() - job.createdAt > JOB_RETENTION_MS) {
    fs.unlinkSync(target);
    continue;
  }
  if (job.historyHidden) nextHiddenExpiry = Math.min(nextHiddenExpiry, job.createdAt + JOB_RETENTION_MS);
  else historyIndex.set(job.id, jobHistoryEntry(job));
}
pruneJobHistory();
function jobId(requestId, workspaceKey, pageOrigin) {
  return crypto.createHash("sha256").update(JSON.stringify([requestId, workspaceKey, pageOrigin])).digest("hex");
}
function requestJobIdentity(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("任务请求必须是 JSON 对象");
  const { requestId, workspaceKey, pageOrigin } = body;
  if (typeof requestId !== "string" || !/^\d{13}_[a-f0-9-]{36}$/.test(requestId)) throw new Error("任务请求标识无效");
  if (!isWorkspaceKey(workspaceKey)) throw new Error("任务需要固定的工作区键");
  const origin = new URL(pageOrigin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== pageOrigin) throw new Error("任务页面来源无效");
  return jobId(requestId, workspaceKey, pageOrigin);
}
function publicJob(job) {
  return { ok: true, jobId: job.id, requestId: job.requestId, workspaceKey: job.workspaceKey,
    state: job.state, createdAt: job.createdAt, updatedAt: job.updatedAt,
    ...(job.result !== undefined ? { result: job.result } : {}), ...(job.message ? { message: job.message } : {}) };
}
function submitJob(body) {
  const id = requestJobIdentity(body);
  const operation = Object.hasOwn(JOB_OPERATIONS,body.operation) ? JOB_OPERATIONS[body.operation] : undefined;
  if (!operation) throw new Error("不支持的任务操作");
  if (!body.payload || typeof body.payload !== "object" || Array.isArray(body.payload)) throw new Error("任务参数必须是 JSON 对象");
  const payload = { ...(body.payload || {}), workspaceKey: body.workspaceKey, pageOrigin: body.pageOrigin };
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify([body.operation, payload])).digest("hex");
  const existing = lookupJob(id);
  if (existing?.state === "INVALID") throw new Error("任务记录损坏，禁止重用请求标识或自动重放；请核查输出");
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw new Error("同一请求标识不能用于不同操作或参数");
    return publicJob(existing);
  }
  const submittedAt = Number(body.requestId.split("_")[0]);
  if (Date.now() - submittedAt > 24 * 60 * 60 * 1000 || submittedAt > Date.now() + 60_000) throw new Error("请求标识已过期，禁止自动重放任务");
  pruneJobHistory();
  if (workspaceQueue.size >= workspaceQueue.limit) throw new Error("Bridge 任务队列已满，请等待当前任务完成");
  const targetLabel = buildJobTargetLabel(body.operation, payload);
  const job = { id, requestId: body.requestId, workspaceKey: body.workspaceKey, pageOrigin: body.pageOrigin,
    fingerprint, operation: body.operation, state: "QUEUED", summary: targetLabel, errorCode: null,
    createdAt: Date.now(), updatedAt: Date.now() };
  writeJob(job);
  activeJobs.set(id, job);
  void enqueue(async () => {
    job.state = "RUNNING"; job.updatedAt = Date.now(); writeJob(job);
    try {
      // run implementations revalidate origin/identity against this fixed key
      // before any source command. A route result cannot retarget the job.
      const result = await operation.run(payload);
      if (result.workspaceKey && result.workspaceKey !== job.workspaceKey) throw new Error("任务工作区归属发生变化");
      if(Buffer.byteLength(JSON.stringify(result)) > MAX_BODY_BYTES) {
        job.state="UNKNOWN";
        job.message="任务已返回，但结果超过保存上限，请核对输出文件；禁止自动重放";
        job.errorCode="RESULT_TOO_LARGE";
      } else {
        job.result = result;
        job.state = result.ok === false ? "FAILED" : "COMPLETED";
        job.message = result.message || "";
        job.errorCode = deriveJobErrorCode(job.state, job.message, result);
      }
      job.summary = sanitizeJobSummaryText(job.message ? `${targetLabel} - ${job.message}` : targetLabel);
      if (operation.pullType) appendPullLog({ pullType: operation.pullType, summary: operation.summary(payload, result), payload, result, ok: result.ok !== false });
    } catch (error) {
      job.state = /超时|结果未知|ToolHost 已退出|ToolHost 已停止/.test(error.message) ? "UNKNOWN" : "FAILED";
      job.message = error.message;
      job.errorCode = deriveJobErrorCode(job.state, job.message);
      job.summary = sanitizeJobSummaryText(`${targetLabel} - ${job.message}`);
      if (operation.pullType) appendPullLog({ pullType: operation.pullType, summary: operation.summary(payload), payload, ok: false, message: error.message });
    }
    job.updatedAt = Date.now(); writeJob(job);
  }, job.workspaceKey).catch(error => {
      job.state = "UNKNOWN";
      job.message = error.message;
      job.errorCode = deriveJobErrorCode("UNKNOWN", error.message);
      job.summary = sanitizeJobSummaryText(`${targetLabel} - ${error.message}`);
      job.updatedAt = Date.now();
      writeJob(job);
  }).then(() => {
      historyIndex.set(id, jobHistoryEntry(job));
      activeJobs.delete(id);
      pruneJobHistory();
  }, error => {
      // Keep the unknown result available in memory if even its recovery record could not be written.
      console.error("无法保存 Bridge 任务回执", id, error.message);
  });
  return publicJob(job);
}

let databasePublication;
const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, {
      ok: true,
      instanceId: INSTANCE_ID,
      version: BRIDGE_VERSION,
      buildId: BRIDGE_BUILD_ID,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      capabilities: [...BRIDGE_CAPABILITIES],
    });
  }

  // Chrome background requests carry the extension Origin; ordinary web origins
  // are rejected even if a copied token is presented. Native clients may omit Origin.
  const origin = req.headers.origin;
  if (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
    return sendJson(res, 403, { ok: false, message: "不允许的请求来源" });
  }
  const supplied = Buffer.from(String(req.headers.authorization || ""));
  const expected = Buffer.from(`Bearer ${BRIDGE_TOKEN}`);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return sendJson(res, 401, { ok: false, message: "请在扩展弹窗中配置 Bridge 配对令牌" });
  }
  if (req.method === "GET" && req.url === "/status") {
    return sendJson(res, 200, {
      ok: true,
      port: PORT,
      instanceId: INSTANCE_ID,
      version: BRIDGE_VERSION,
      buildId: BRIDGE_BUILD_ID,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      capabilities: [...BRIDGE_CAPABILITIES],
      invalidJobRecords: [...jobLoadErrors.values()].slice(0, 20).map(({ jobId: id, code }) => ({ jobId: id, code })),
      exportRoot: EXPORT_ROOT,
      queueLength: workspaceQueue.size,
      activeWorkspaces: [...workspaceQueue.activeKeys].filter(key => key !== "__unresolved__"),
      workspaceKey: workspaceQueue.activeKeys.size === 1 ? ([...workspaceQueue.activeKeys][0] === "__unresolved__" ? "" : [...workspaceQueue.activeKeys][0]) : "",
      capacity: buildCapacitySnapshot(),
    });
  }
  if (req.method === 'GET' && req.url === '/components') return sendJson(res, 200, { ok: true, clients: browserUpdates.list(), protocolVersion: BRIDGE_PROTOCOL_VERSION, version: BRIDGE_VERSION, buildId: BRIDGE_BUILD_ID });
  if (req.method === "OPTIONS") return sendJson(res, 403, { ok: false, message: "不支持网页跨域调用" });

  const requestUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (req.method === "GET" && requestUrl.pathname === "/jobHistory") {
    try {
      const params = Object.fromEntries(requestUrl.searchParams);
      if ([...requestUrl.searchParams.keys()].some(key => requestUrl.searchParams.getAll(key).length !== 1)) {
        throw new Error("请求参数不能重复");
      }
      return sendJson(res, 200, listJobHistory(params));
    } catch (error) {
      return sendJson(res, 400, { ok: false, message: error.message });
    }
  }
  if (req.method === 'GET' && ['/events', '/pageContext', '/navigationResult', '/nativeMetadataResult'].includes(requestUrl.pathname)) {
    try {
      const params = Object.fromEntries(requestUrl.searchParams);
      if ([...requestUrl.searchParams.keys()].some(key => requestUrl.searchParams.getAll(key).length !== 1)) throw new Error('请求身份字段不能重复');
      if (requestUrl.pathname === '/events') return pageContexts.subscribe(res, params);
      if (requestUrl.pathname === '/pageContext') return sendJson(res, 200, {ok: true, contexts: pageContexts.list(params.workspaceKey)});
      if (requestUrl.pathname === '/nativeMetadataResult') return sendJson(res,200,{ok:true,...metadataJournal.result(params.workspaceKey,params.idempotencyKey,pageContexts.result)});
      return sendJson(res, 200, pageContexts.result(params));
    } catch (error) { return sendJson(res, 400, {ok: false, message: error.message}); }
  }

  if (req.method === "POST" && !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
    return sendJson(res, 415, { ok: false, message: "仅支持 JSON 请求" });
  }
  if (req.method === 'POST' && ['/componentHeartbeat', '/updateGuard'].includes(req.url)) {
    try {
      const payload = await readBody(req);
      if (req.url === '/componentHeartbeat') return sendJson(res, 200, browserUpdates.heartbeat(payload, origin));
      if (origin) throw new Error('更新维护锁只接受本机 Nexus 请求');
      if (payload.action === 'acquire') return sendJson(res, 200, browserUpdates.acquire());
      if (payload.action === 'release') return sendJson(res, 200, browserUpdates.release(payload.id));
      throw new Error('无效的更新维护锁操作');
    } catch (error) {
      if (error?.payload && typeof error.payload === 'object') {
        return sendJson(res, error.statusCode || 409, error.payload);
      }
      return sendJson(res, 409, { ok: false, message: error.message });
    }
  }
  if (req.method === 'POST' && !['/pageContext', '/removePageContext', '/navigationResult', '/databasePageResult'].includes(req.url)) {
    if (browserUpdates.maintenance()) return sendJson(res, 409, { ok: false, message: '组件更新维护中，请稍后重试' });
    activeBusinessRequests++;
    let finished = false;
    const complete = () => { if (!finished) { finished = true; activeBusinessRequests--; } };
    res.once('finish', complete); res.once('close', complete);
  }
  if (req.method === "POST" && req.url === "/jobHistoryCleanup") {
    try {
      const payload = await readBody(req);
      return sendJson(res, 200, cleanupJobHistory(payload));
    } catch (error) {
      return sendJson(res, 400, { ok: false, ...(error.code ? { code: error.code } : {}), message: error.message });
    }
  }

  if (req.method === 'GET' && requestUrl.pathname === '/databaseProcedureCapabilities' && !origin) {
    try {
      const workspaceKey = requestUrl.searchParams.get('workspaceKey');
      if (!isWorkspaceKey(workspaceKey) || requestUrl.searchParams.getAll('workspaceKey').length !== 1) {
        throw new Error('上传能力检查需要一个明确的 DATABASE 工作区');
      }
      const {workspace} = await assertDatabaseWorkspace(workspaceKey);
      return sendJson(res, 200, {ok:true, mode:workspace.sourceUpload?.enabled === true ? 'manual' : 'closed'});
    } catch (error) { return sendJson(res, 400, {ok:false, message:error.message}); }
  }

  if (req.method === 'POST' && req.url === '/databaseProcedurePayload') {
    try { return sendJson(res, 200, pageContexts.privatePayload(await readBody(req))); }
    catch (error) { return sendJson(res, 400, {ok:false, message:error.message}); }
  }

  if (req.method === 'POST' && req.url === '/databasePageResult') {
    try {
      const payload = await readBody(req, 2 * MAX_PAGE_BYTES + 4096);
      return sendJson(res, 200, pageContexts.complete(payload, true));
    } catch (error) { return sendJson(res, 400, {ok:false, message:error.message}); }
  }

  if (req.method === 'POST' && ['/databasePagePreflight', '/databaseSourcePreflight'].includes(req.url) && !origin) {
    try {
      const payload = await readBody(req);
      if (!isWorkspaceKey(payload.workspaceKey)) throw new Error('预检必须指定有效工作区');
      const native = await enqueue(() => databasePublication.inspectSource(payload), payload.workspaceKey);
      return sendJson(res, 200, {ok:true, native});
    } catch (error) { return sendJson(res, 400, {ok:false, message:error.message}); }
  }

  if (req.method === 'POST' && ['/databaseProcedurePublish', '/databaseProcedureVerify', '/databaseProcedureOperations', '/databaseProcedureDifferences'].includes(req.url)) {
    if (origin) return sendJson(res, 403, {ok:false, message:'DATABASE 上传操作仅接受本机 Nexus 请求'});
    try {
      const payload = await readBody(req);
      const {workspaceKey, contextId, operationId} = payload;
      if (!isWorkspaceKey(workspaceKey)) throw new Error('发布必须指定有效的工作区');
      const result = await enqueue(async () => {
        if (req.url === '/databaseProcedureOperations') {
          await assertDatabaseWorkspace(workspaceKey);
          return {operations:databasePublication.list(workspaceKey, payload.pendingOnly === true).map(publicationStatus)};
        }
        if (req.url === '/databaseProcedureDifferences') return databasePublication.differences(workspaceKey, operationId, payload.includeBefore === true);
        if (req.url === '/databaseProcedurePublish') assertDatabaseUploadEnabled((await assertDatabaseWorkspace(workspaceKey)).workspace);
        const record = req.url === '/databaseProcedurePublish'
          ? await databasePublication.submit(payload)
          : await databasePublication.verify(workspaceKey, contextId, operationId, payload.closeUnchanged === true, payload.archiveProof);
        return publicationStatus(record);
      }, workspaceKey);
      return sendJson(res, 200, {ok:true, ...result});
    } catch (error) { return sendJson(res, 400, {ok:false, message:error.message}); }
  }

  if (req.method === 'POST' && ['/pageContext', '/removePageContext', '/navigate', '/pageLifecycle', '/nativeMetadata', '/databaseProcedurePreflight', '/navigationResult'].includes(req.url)) {
    try {
      const payload = await readBody(req);
      if (req.url === '/pageContext') {
        const item = snapshot(payload);
        let route = await resolveRequestWorkspace(item);
        if (!route.ok) {
          const binding = await resolveRequestWorkspace({workspaceKey:item.workspaceKey, pageOrigin:item.pageOrigin});
          if (binding.ok && binding.workspace?.sourceMode === 'database'
              && binding.workspace.capabilities?.['database.sourceSync'] === true) route = binding;
        }
        if (!route.ok) return sendJson(res, 200, publicRoute(route));
        if (route.workspaceKey !== item.workspaceKey) throw new Error('页面快照工作区身份不匹配');
        return sendJson(res, 200, {ok: true, context: pageContexts.publish(payload, route.databaseProcedureSystemIds)});
      }
      if (req.url === '/removePageContext') {pageContexts.remove(payload.clientId, payload.tabId); return sendJson(res, 200, {ok: true});}
      if (req.url === '/navigationResult') return sendJson(res, 200, pageContexts.complete(payload));
      const context = pageContexts.get(payload.contextId, payload.workspaceKey);
      const route = await resolveRequestWorkspace(context);
      if (!route.ok || route.workspaceKey !== context.workspaceKey) throw new Error('页面身份已不属于目标工作区，请刷新平台上下文');
      if (req.url === '/databaseProcedurePreflight') {
        if (origin || route.workspace?.sourceMode !== 'database' || route.workspace.capabilities?.['database.sourceSync'] !== true
            || payload.target?.action !== 'inspect-database-procedure') throw new Error('仅限 Nexus 的 DATABASE 只读预检');
        const target = metadataTarget(payload.target);
        if (databaseProcedureSystem(context, route.databaseProcedureSystemIds ?? []) !== target.systemId
            || context.dataSourceId !== target.dataSourceId) {
          throw new Error('当前过程函数页签的数据源无法唯一对应目标子系统。请核对项目同步范围或重新选择谷神页签。');
        }
        return sendJson(res, 202, pageContexts.metadata({...payload, target}));
      }
      if (req.url === '/nativeMetadata') {
        if (payload.target?.action === 'inspect-database-procedure') throw new Error('请使用 DATABASE 专用预检接口');
        if (route.workspace?.capabilities?.['svn.edit'] !== true) throw new Error('工作区未授权原生元数据维护');
        const ids=[context.dataSourceId,...(context.dataSourceIds || [])];
        if (!ids.includes(payload.target?.dataSourceId)) throw new Error('元数据目标不属于已选数据源');
        if (['inspect-declared-step','run-declared-step'].includes(payload.target?.action)) {
          payload.target=metadataTarget(payload.target);
          if(payload.target.definition.workspaceKey!==context.workspaceKey || payload.target.definition.origin!==context.pageOrigin) throw new Error('Frozen native step belongs to another workspace or platform');
        }
        return sendJson(res,202,{ok:true,...metadataJournal.dispatch(payload,context,pageContexts.metadata)});
      }
      if (req.url === '/pageLifecycle' && route.workspace?.capabilities?.['source.read'] !== true) throw new Error('工作区未授权 PAGE 读取');
      if (req.url === '/pageLifecycle' && payload.target?.action !== 'inspect' && !['api.edit','svn.edit'].some(capability => route.workspace?.capabilities?.[capability] === true)) throw new Error('工作区未授权 PAGE 平台写入');
      return sendJson(res, 202, req.url === '/pageLifecycle' ? pageContexts.lifecycle(payload) : pageContexts.navigate(payload));
    } catch (error) { return sendJson(res, 400, {ok: false, message: error.message}); }
  }

  if (req.method === "POST" && ["/submitJob", "/jobStatus"].includes(req.url)) {
    try {
      const body = await readBody(req);
      const id = requestJobIdentity(body);
      if (req.url === "/submitJob") return sendJson(res, 202, submitJob(body));
      const job = lookupJob(id);
      if (job?.state === "INVALID") return sendJson(res,200,{ok:true,jobId:id,requestId:body.requestId,workspaceKey:body.workspaceKey,state:'UNKNOWN',message:'任务记录损坏，执行结果未知；请核查输出，禁止自动重放'});
      if (!job) return sendJson(res, 404, { ok: false, jobNotFound: true, message: "未找到任务记录，请保持请求标识并核查提交状态" });
      return sendJson(res, 200, publicJob(job));
    } catch (error) { return sendJson(res, 400, { ok: false, message: error.message }); }
  }

  if (req.method === "POST" && req.url === "/routeWorkspace") {
    try {
      const payload = await readBody(req);
      const route = await runToolCommand("route", [], "工作区路由", payload);
      return sendJson(res, 200, publicRoute(route));
    } catch (error) {
      return sendJson(res, 500, { ok: false, message: error.message });
    }
  }

  if (req.method === "POST" && req.url === "/saveRemoteFile") {
    try {
      const payload = await readBody(req);
      if (!payload.objectKey || typeof payload.content !== "string") {
        return sendJson(res, 400, { ok: false, message: "缺少对象标识或文件内容" });
      }
      const manifest = readManifest();
      const filePath = buildFilePath(payload);
      if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") !== payload.content) {
        return sendJson(res, 409, { ok: false, message: "导出文件已存在且内容不同，请先备份或移走本地文件" });
      }
      const temporary = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, payload.content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, filePath);

      manifest[payload.objectKey] = {
        objectKey: payload.objectKey,
        filePath,
        outputDir: payload.outputDir,
        metadata: payload.metadata || {},
        updatedAt: new Date().toISOString()
      };
      writeManifest(manifest);

      return sendJson(res, 200, {
        ok: true,
        filePath,
        objectKey: payload.objectKey
      });
    } catch (error) {
      return sendJson(res, 500, { ok: false, message: error.message });
    }
  }

  if (req.method === "POST" && req.url === "/readRemoteFile") {
    try {
      const payload = await readBody(req);
      if (!payload.objectKey) {
        return sendJson(res, 400, { ok: false, message: "缺少对象标识" });
      }

      const manifest = readManifest();
      const entry = manifest[payload.objectKey];
      if (!entry) {
        return sendJson(res, 404, { ok: false, message: `未找到本地文件映射：${payload.objectKey}` });
      }
      if (path.dirname(path.resolve(entry.filePath || "")) !== EXPORT_ROOT ||
          (fs.existsSync(entry.filePath) && fs.realpathSync(entry.filePath) !== path.resolve(entry.filePath))) {
        return sendJson(res, 403, { ok: false, message: "本地文件映射不在授权导出目录中" });
      }
      if (!fs.existsSync(entry.filePath)) {
        return sendJson(res, 404, { ok: false, message: `本地文件不存在：${entry.filePath}` });
      }

      return sendJson(res, 200, {
        ok: true,
        objectKey: payload.objectKey,
        filePath: entry.filePath,
        content: fs.readFileSync(entry.filePath, "utf8"),
        metadata: entry.metadata || {}
      });
    } catch (error) {
      return sendJson(res, 500, { ok: false, message: error.message });
    }
  }

  if (req.method === "POST" && req.url === "/logPullFailure") {
    try {
      const payload = await readBody(req);
      appendPullLog({
        pullType: payload.pullType || "page-source",
        trigger: payload.trigger || "manual",
        summary: payload.summary || {},
        payload: payload.payload || {},
        ok: false,
        message: payload.message || "页面源码拉取失败"
      });
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      return sendJson(res, 500, { ok: false, message: error.message });
    }
  }

  if (req.method === "POST" && req.url === "/queryProcedureCallers") {
    try {
      const payload = await readBody(req);
      return sendJson(res, 200, { ok: true, ...(await enqueue(() => runProcedureCallers(payload), payload.workspaceKey || "")) });
    } catch (error) {
      return sendJson(res, 500, { ok: false, message: error.message });
    }
  }

  if (req.method === "POST" && req.url === "/querySourceRelations") {
      try {
          const { target, direction, pageOrigin, workspaceKey } = await readBody(req);
          if (typeof pageOrigin !== "string" || !pageOrigin || !["procedure", "page"].includes(target?.kind)
                  || !["up", "down"].includes(direction)) throw new Error("缺少调用关系身份或查询方向");
          const identity = target.kind === "procedure"
              ? { dataSourceId: target.dataSourceId, mode: "procedure" }
              : { systemId: target.systemId, mode: "page-source" };
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(identity.dataSourceId || identity.systemId || "")) {
              throw new Error("调用关系缺少可路由的平台身份");
          }
          const route = await resolveRequestWorkspace({ ...identity, pageOrigin, workspaceKey });
          if (!route.ok) return sendJson(res, 200, { ok: false, code: route.code, message: "没有匹配唯一的本地源码工作区" });
          if (route.workspace?.capabilities?.["source.read"] !== true) throw new Error("工作区未授权源码查询");
          const result = await runToolCommand("source-relations", [], "查询本地调用关系", { target, direction }, route.workspaceKey);
          return sendJson(res, 200, result);
      } catch (error) {
          return sendJson(res, 400, { ok: false, message: error.message });
      }
  }

  return sendJson(res, 404, { ok: false, message: "接口不存在" });
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`谷神桥接服务启动失败：端口 ${PORT} 已被占用`);
  } else {
    console.error(`谷神桥接服务启动失败：${error.message}`);
  }
  process.exit(1);
});

async function assertDatabaseWorkspace(workspaceKey, context, expectedBinding, pendingOperation) {
    const route = await resolveRequestWorkspace(context || {workspaceKey});
    if (!route.ok && context?.dataSourceId) {
      throw new Error(`无法在当前项目的同步范围内核对数据源 ${context.dataSourceId}。请核对谷神地址和同步范围。`);
    }
    if (!route.ok && context?.pageOrigin) throw new Error('谷神地址或源码范围与项目登记不一致，请核对项目设置');
    if (!route.ok || route.workspace?.sourceMode !== 'database'
        || route.workspace.capabilities?.['database.sourceSync'] !== true) {
      throw new Error('目标项目已切换同步方式或失去 DATABASE 源码权限');
    }
    if (expectedBinding && route.workspace.workspaceBinding?.digest !== expectedBinding.digest) {
      if (pendingOperation) {
        const result = await runToolCommand('workspace-source-settings', [], '核对原上传记录',
          {action:'publication-recovery', operationId:pendingOperation, binding:expectedBinding}, workspaceKey);
        if (result.ok && result.workspaceKey === workspaceKey) return route;
      }
      throw new Error('项目来源或数据源配置已变化，请按原发布操作的绑定核对');
    }
    return route;
}

function assertDatabaseUploadEnabled(workspace) {
  if (workspace.sourceUpload?.enabled !== true) {
    throw new Error('当前项目已关闭源码上传，请在「当前项目 → 更多功能 → 源码上传」启用');
  }
}

function startBridge({refreshDatabaseMirror} = {}) {
  databasePublication = createDatabasePublication(path.join(BRIDGE_STATE_DIR, 'database-publication'), {
    assertDatabaseWorkspace,
    authorizeTarget: (workspaceKey, target, binding) => assertDatabaseWorkspace(workspaceKey, {
      workspaceKey, pageOrigin:target.origin, systemId:target.systemId, dataSourceId:target.dataSourceId,
    }, binding),
    async resolveContext(workspaceKey, contextId, expectedBinding, readOnly) {
      const context = pageContexts.get(contextId, workspaceKey);
      const {workspace} = await assertDatabaseWorkspace(workspaceKey, {workspaceKey, pageOrigin:context.pageOrigin}, expectedBinding);
      if (!readOnly) {
        assertDatabaseUploadEnabled(workspace);
        if (context.pageOrigin !== workspace.sourceUpload.origin) throw new Error('配对页签地址与当前项目的上传地址不一致');
      }
      return context;
    },
    confirmCandidate: (key, candidate) => runToolCommand('legacy-source', ['publish-confirm'], '确认 DATABASE 候选', candidate, key),
    browserRequest: pageContexts.databaseSource,
    onProgress: entry => console.log(`[谷神 DATABASE] ${JSON.stringify(entry)}`),
    refreshMirror: refreshDatabaseMirror || ((target, evidence) => runToolCommand('legacy-source', ['publish-refresh'],
      '核验并精确回拉 DATABASE 源码', evidence, evidence.workspaceKey)),
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`谷神桥接服务已启动：http://127.0.0.1:${PORT}`);
    console.log(`配对令牌文件：${TOKEN_PATH}`);
  });
}

if (require.main === module) startBridge();
module.exports = {startBridge};

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  pageContexts.dispose();
  console.log(`收到 ${signal}，正在停止谷神桥接服务`);
  const finish = () => {
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    // Fallback exit if in-flight ToolHost or keep-alive connections never settle.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  // Install the deadline before awaiting child shutdown, which itself can hang.
  setTimeout(() => process.exit(0), 5000).unref();
  void toolProcessClient.stop().catch(() => {}).finally(finish);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
