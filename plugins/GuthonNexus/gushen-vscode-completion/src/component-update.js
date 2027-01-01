const fs = require('node:fs');
const path = require('node:path');
const { workspaceRoot } = require('./workspace-root');
const { parentToolHome } = require('./tool-workspace');
const crypto = require('node:crypto');
const { ASSETS, NEXUS_ID } = require('./release-catalog');
const { readArchive, archiveJson, extractArchive } = require('./update-archive');
const { compareVersions, assetNameFor, downloadAsset, sha256Stream, request,
  runProcess, installRelease, withUpdateLock } = require('./tool-updater');
const { prepareScriptRuntime } = require('./script-runtime');

function updateRoot(home) {
  if (!home || !path.isAbsolute(home)) throw new Error('请先设置明确的本地数据目录');
  const parent = parentToolHome(home);
  if (parent) throw new Error(`当前设置指向开发目录，请重新连接本地数据目录：${parent}`);
  let directory = workspaceRoot(fs.existsSync(home) ? fs.realpathSync(home) : path.resolve(home));
  for (const part of ['nexus', 'updates']) {
    directory = path.join(directory, part);
    if (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink()) throw new Error('更新运行目录不能通过符号链接重定向');
  }
  return directory;
}

function readJson(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('更新记录不安全或过大');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function saveJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.lstatSync(path.dirname(file)).isSymbolicLink()) throw new Error('更新目录不能是符号链接');
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(temporary, file); } finally { fs.rmSync(temporary, { force: true }); }
}

function ownedDirectory(root, ...parts) {
  let directory = root;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const part of ['', ...parts]) {
    directory = part ? path.join(directory, part) : directory;
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('更新托管目录不能是链接或文件');
  }
  return directory;
}

function managedChrome(root) {
  const directory = path.join(root, 'chrome', 'extension');
  for (const candidate of [path.dirname(directory), directory]) {
    if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) throw new Error('Chrome 托管目录不能是链接');
  }
  const marker = readJson(path.join(directory, 'managed-install.json'));
  if (!marker) return { directory, status: '未托管' };
  if (marker.schemaVersion !== 1 || !/^[a-f0-9-]{36}$/.test(marker.installId || '')) throw new Error('Chrome 托管标识无效');
  const manifest = readJson(path.join(directory, 'manifest.json'));
  if (!manifest?.version || marker.version !== manifest.version) throw new Error('Chrome 托管文件版本不一致');
  compareVersions(manifest.version, manifest.version);
  return { directory, version: manifest.version, installId: marker.installId, sourceBuildId: marker.sourceBuildId, status: '已托管' };
}

const LIFECYCLE_STATES = Object.freeze(['downloaded', 'installed', 'pending-reload', 'active-running', 'mismatch']);
const EXPECTED_BRIDGE_PROTOCOL_VERSION = 2;

function safeCompareVersions(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return undefined;
  try {
    return compareVersions(left, right);
  } catch {
    return undefined;
  }
}

function updatePlan(catalog, current) {
  const tool = { id: 'tool', label: 'GuthonCodeTool' + (current.mode === 'script' ? '（调试 pyz）' : ''),
    current: current.toolVersion, target: catalog.components.tool.version, unknown: !current.toolVersion,
    update: current.mode !== 'source-development' && (!current.toolVersion || compareVersions(catalog.components.tool.version, current.toolVersion) > 0) };
  const nexus = { id: 'nexus', label: 'Guthon Nexus', current: current.nexusVersion, target: catalog.components.nexus.version,
    update: compareVersions(catalog.components.nexus.version, current.nexusVersion) > 0 };
  const chrome = { id: 'bridge', label: 'Chrome Guthon Bridge', current: current.chromeVersion,
    target: catalog.components.bridge.version, unknown: !current.chromeVersion,
    update: Boolean(current.chromeVersion && compareVersions(catalog.components.bridge.version, current.chromeVersion) > 0),
    bootstrap: !current.chromeVersion };
  const buildChecks = [[nexus, current.nexusBuildId], [chrome, current.chromeBuildId]];
  if (current.mode !== 'source-development') buildChecks.unshift([tool, current.toolBuildId]);
  for (const [item, buildId] of buildChecks) {
    const targetBuild = catalog.components[item.id]?.buildId;
    if (item.target === item.current && targetBuild && targetBuild !== buildId && (buildId || catalog.local)) {
      item.codeChanged = true;
      item.update = true;
      item.status = catalog.local ? '本地源码有改动' : '同版本有新构建';
    }
  }
  if (tool.current && compareVersions(tool.target, tool.current) < 0) tool.status = '当前版本较新';
  if (current.mode === 'source-development') tool.status = '工具源码由开发者管理';
  return [tool, nexus, chrome];
}

function evaluateComponentCompatibility({
  nexusVersion,
  nexusBuildId,
  backendVersion,
  backendBuildId,
  runningBackendVersion,
  runningBackendBuildId,
  backendCapabilities,
  bridgeProtocolVersion,
  bridgeVersion,
  chromeProtocolVersion,
  chromeVersion,
  expectedBridgeProtocolVersion = EXPECTED_BRIDGE_PROTOCOL_VERSION,
} = {}) {
  const warnings = [];
  const errors = [];
  const push = (list, entry) => list.push(entry);

  if (backendCapabilities !== undefined && backendCapabilities !== null) {
    const capSet = backendCapabilities instanceof Set
      ? new Set([...backendCapabilities].filter(item => typeof item === 'string'))
      : new Set(Array.isArray(backendCapabilities) ? backendCapabilities.filter(item => typeof item === 'string') : []);
    if (!capSet.has('cancel-index-v1')) {
      push(warnings, {
        code: 'BACKEND_CAPABILITY_MISSING_CANCEL_INDEX',
        severity: 'warning',
        component: 'tool',
        message: '当前后端不支持索引协作式取消（缺少 cancel-index-v1）',
        affectedCapabilities: ['cancel-index-v1'],
        remediation: '请升级 GuthonCodeTool 后端至支持协作式取消的版本',
      });
    }
    if (!capSet.has('lint-structured-v1')) {
      push(warnings, {
        code: 'BACKEND_CAPABILITY_MISSING_LINT_STRUCTURED',
        severity: 'warning',
        component: 'tool',
        message: '当前后端不支持结构化规则诊断（缺少 lint-structured-v1）',
        affectedCapabilities: ['lint-structured-v1'],
        remediation: '请升级 GuthonCodeTool 后端至支持结构化规则检查的版本',
      });
    }
  }

  if (runningBackendVersion && backendVersion) {
    const versionDiff = safeCompareVersions(runningBackendVersion, backendVersion);
    if (versionDiff !== undefined && versionDiff < 0) {
      push(errors, {
        code: 'TOOLHOST_VERSION_STALE',
        severity: 'error',
        component: 'tool',
        message: `运行中的 ToolHost 版本（${runningBackendVersion}）落后于磁盘后端版本（${backendVersion}）`,
        affectedCapabilities: ['toolhost-runtime', 'backend-cli'],
        remediation: '请重启 ToolHost 或重新加载编辑器窗口以切换到最新后端',
      });
    } else if (versionDiff !== undefined && versionDiff > 0) {
      push(warnings, {
        code: 'TOOLHOST_VERSION_AHEAD',
        severity: 'warning',
        component: 'tool',
        message: `运行中的 ToolHost 版本（${runningBackendVersion}）与磁盘后端版本（${backendVersion}）不一致`,
        affectedCapabilities: ['toolhost-runtime'],
        remediation: '请核对工具路径并重启 ToolHost',
      });
    }
  }

  if (runningBackendBuildId && backendBuildId && runningBackendBuildId !== backendBuildId) {
    push(warnings, {
      code: 'TOOLHOST_BUILD_DRIFT',
      severity: 'warning',
      component: 'tool',
      message: '运行中的 ToolHost 构建标识与磁盘后端不一致',
      affectedCapabilities: ['toolhost-runtime'],
      remediation: '请重启 ToolHost 或重新加载窗口以启用最新后端构建',
    });
  }

  if (bridgeProtocolVersion !== undefined && bridgeProtocolVersion !== null
      && bridgeProtocolVersion !== expectedBridgeProtocolVersion) {
    push(errors, {
      code: 'BRIDGE_PROTOCOL_MISMATCH',
      severity: 'error',
      component: 'bridge',
      message: `Guthon Bridge 服务协议版本不匹配（当前 ${bridgeProtocolVersion}，期望 ${expectedBridgeProtocolVersion}）`,
      affectedCapabilities: ['browser-navigation', 'page-context', 'database-publish', 'component-updates'],
      remediation: '请重启 Guthon Bridge 服务或同步更新三组件',
    });
  }

  if (chromeProtocolVersion !== undefined && chromeProtocolVersion !== null) {
    if (bridgeProtocolVersion !== undefined && bridgeProtocolVersion !== null
        && chromeProtocolVersion !== bridgeProtocolVersion) {
      push(errors, {
        code: 'CHROME_BRIDGE_PROTOCOL_MISMATCH',
        severity: 'error',
        component: 'chrome',
        message: `Chrome 扩展协议版本（${chromeProtocolVersion}）与 Bridge 服务（${bridgeProtocolVersion}）不一致`,
        affectedCapabilities: ['browser-navigation', 'page-context', 'database-publish'],
        remediation: '请在 chrome://extensions 更新并重新加载 Guthon Bridge 扩展',
      });
    } else if (chromeProtocolVersion !== expectedBridgeProtocolVersion) {
      push(errors, {
        code: 'CHROME_PROTOCOL_MISMATCH',
        severity: 'error',
        component: 'chrome',
        message: `Chrome 扩展协议版本不兼容（当前 ${chromeProtocolVersion}，期望 ${expectedBridgeProtocolVersion}）`,
        affectedCapabilities: ['browser-navigation', 'page-context', 'database-publish'],
        remediation: '请在 chrome://extensions 更新并重新加载 Guthon Bridge 扩展',
      });
    }
  }

  if (bridgeVersion && chromeVersion && bridgeVersion !== chromeVersion) {
    const cmp = safeCompareVersions(bridgeVersion, chromeVersion);
    const bridgeMajor = String(bridgeVersion).split('.')[0];
    const chromeMajor = String(chromeVersion).split('.')[0];
    if (cmp !== undefined && bridgeMajor !== chromeMajor) {
      push(errors, {
        code: 'CHROME_BRIDGE_VERSION_MISMATCH',
        severity: 'error',
        component: 'chrome',
        message: `Chrome 扩展版本（${chromeVersion}）与 Bridge 版本（${bridgeVersion}）主版本不一致`,
        affectedCapabilities: ['browser-navigation', 'page-context', 'database-publish'],
        remediation: '请同步更新并重载 Chrome 扩展与 Bridge 服务',
      });
    } else if (cmp !== undefined) {
      push(warnings, {
        code: 'CHROME_BRIDGE_VERSION_DRIFT',
        severity: 'warning',
        component: 'chrome',
        message: `Chrome 扩展版本（${chromeVersion}）与 Bridge 版本（${bridgeVersion}）存在版本差异`,
        affectedCapabilities: ['browser-navigation', 'page-context'],
        remediation: '建议在 chrome://extensions 重新加载扩展以保持版本一致',
      });
    }
  }

  const allIssues = [...errors, ...warnings];
  const affectedCapabilities = [...new Set(allIssues.flatMap(item => item.affectedCapabilities || []))];
  const remediation = [...new Set(allIssues.map(item => item.remediation).filter(Boolean))];
  return {
    compatible: errors.length === 0,
    status: errors.length ? 'incompatible' : warnings.length ? 'degraded' : 'compatible',
    versions: {
      nexusVersion,
      nexusBuildId,
      backendVersion,
      backendBuildId,
      runningBackendVersion,
      runningBackendBuildId,
      bridgeProtocolVersion,
      bridgeVersion,
      chromeProtocolVersion,
      chromeVersion,
    },
    warnings,
    errors,
    affectedCapabilities,
    remediation,
  };
}

function componentLifecycleStates({ rows = [], actual = {}, operation, nexusState, reloadRequest, compatibility } = {}) {
  const rowFor = id => rows.find(item => item.id === id);
  const issuesFor = components => [
    ...(compatibility?.errors || []),
    ...(compatibility?.warnings || []),
  ].filter(item => components.includes(item.component));
  const errorsFor = components => (compatibility?.errors || []).filter(item => components.includes(item.component));

  // Backend (tool)
  const toolRow = rowFor('tool');
  const toolIssues = issuesFor(['tool']);
  const toolErrors = errorsFor(['tool']);
  const runningToolVersion = actual.runningToolVersion;
  const runningToolBuildId = actual.runningToolBuildId;
  const toolDrift = Boolean(
    (runningToolVersion && actual.toolVersion && runningToolVersion !== actual.toolVersion)
    || (runningToolBuildId && actual.toolBuildId && runningToolBuildId !== actual.toolBuildId)
  );
  const toolDownloaded = Boolean(actual.toolDownloaded || operation?.downloaded?.includes('tool') || operation?.phase === 'PREPARED');
  let toolState = 'installed';
  let toolAffected = [...new Set(toolIssues.flatMap(item => item.affectedCapabilities || []))];
  let toolRemediation = toolIssues[0]?.remediation || '';
  if (operation?.completed?.includes('tool') && toolDrift) {
    toolState = 'pending-reload';
    toolAffected = [...new Set([...toolAffected, 'toolhost-runtime'])];
    toolRemediation ||= '后端更新已安装，请重启 ToolHost 或重新加载窗口使新版本生效';
  } else if (toolErrors.length || toolDrift) {
    toolState = 'mismatch';
    toolAffected = [...new Set([...toolAffected, 'toolhost-runtime'])];
    toolRemediation ||= '运行中的后端与磁盘版本不一致，请重启 ToolHost 或核对工具路径';
  } else if (toolDownloaded && !operation?.completed?.includes('tool')) {
    toolState = 'downloaded';
    toolRemediation ||= '后端更新包已下载校验，等待执行安装';
  } else if (runningToolVersion && (!actual.toolVersion || runningToolVersion === actual.toolVersion)) {
    toolState = 'active-running';
  } else if (actual.toolVersion) {
    toolState = 'installed';
  } else {
    toolState = 'mismatch';
    toolAffected = [...new Set([...toolAffected, 'backend-cli'])];
    toolRemediation ||= '未能确认 GuthonCodeTool 后端版本，请检查运行模式和工具路径';
  }

  // Nexus
  const nexusRow = rowFor('nexus');
  const nexusErrors = errorsFor(['nexus']);
  const nexusPendingReload = Boolean(
    (nexusState?.phase === 'INSTALLED'
      && (actual.nexusVersion !== nexusState.version || (nexusState.buildId && actual.nexusBuildId !== nexusState.buildId)))
    || operation?.pendingReload
  );
  const nexusDownloaded = Boolean(
    actual.nexusDownloaded || operation?.phase === 'READY_NEXUS' || nexusState?.phase === 'DOWNLOADED'
  );
  let nexusLifecycle = 'active-running';
  let nexusAffected = [...new Set(issuesFor(['nexus']).flatMap(item => item.affectedCapabilities || []))];
  let nexusRemediation = issuesFor(['nexus'])[0]?.remediation || '';
  if (nexusErrors.length) {
    nexusLifecycle = 'mismatch';
    nexusAffected = [...new Set([...nexusAffected, 'nexus-ui'])];
    nexusRemediation ||= 'Nexus 版本与当前运行组件存在不兼容，请更新并重新加载窗口';
  } else if (nexusPendingReload) {
    nexusLifecycle = 'pending-reload';
    nexusAffected = [...new Set([...nexusAffected, 'nexus-ui', 'mcp-session', 'component-updates'])];
    nexusRemediation ||= 'Nexus 更新已安装，请重新加载编辑器窗口以启用新版本';
  } else if (nexusDownloaded) {
    nexusLifecycle = 'downloaded';
    nexusAffected = [...new Set([...nexusAffected, 'nexus-ui'])];
    nexusRemediation ||= 'Nexus VSIX 已下载并校验，等待安装并重载窗口';
  } else if (actual.nexusVersion) {
    nexusLifecycle = 'active-running';
  } else {
    nexusLifecycle = 'installed';
  }

  // Chrome extension (bridge)
  const bridgeRow = rowFor('bridge');
  const bridgeIssues = issuesFor(['bridge', 'chrome']);
  const bridgeErrors = errorsFor(['bridge', 'chrome']);
  const relevantClients = (actual.clients || []).filter(item =>
    !actual.chrome?.installId || !item.installId || item.installId === actual.chrome.installId
  );
  const clientMismatch = relevantClients.length > 0 && relevantClients.some(item =>
    (actual.chromeVersion && item.version && item.version !== actual.chromeVersion)
    || (actual.chrome?.sourceBuildId && item.sourceBuildId && item.sourceBuildId !== actual.chrome.sourceBuildId)
  );
  const chromeReloadPending = Boolean(
    reloadRequest
    && (!actual.chrome?.installId || !reloadRequest.installId || reloadRequest.installId === actual.chrome.installId)
    && (!actual.chromeVersion || !reloadRequest.version || reloadRequest.version === actual.chromeVersion)
  );
  const chromeDownloaded = Boolean(actual.chromeDownloaded || operation?.downloaded?.includes('bridge'));
  let bridgeLifecycle = 'installed';
  let bridgeAffected = [...new Set(bridgeIssues.flatMap(item => item.affectedCapabilities || []))];
  let bridgeRemediation = bridgeIssues[0]?.remediation || '';
  if (bridgeErrors.length) {
    bridgeLifecycle = 'mismatch';
    bridgeAffected = [...new Set([...bridgeAffected, 'browser-navigation', 'page-context', 'database-publish'])];
    bridgeRemediation ||= 'Bridge 或 Chrome 扩展协议版本不兼容，请同步更新并重载';
  } else if (clientMismatch) {
    bridgeLifecycle = chromeReloadPending ? 'pending-reload' : 'mismatch';
    bridgeAffected = [...new Set([...bridgeAffected, 'browser-navigation', 'page-context', 'database-publish'])];
    bridgeRemediation ||= chromeReloadPending
      ? 'Chrome 扩展新版本已托管，请在 chrome://extensions 重新加载扩展并刷新平台页面'
      : 'Chrome 扩展运行版本与托管文件不一致，请在 chrome://extensions 重新加载扩展';
  } else if (relevantClients.length > 0 && actual.chromeVersion) {
    bridgeLifecycle = 'active-running';
  } else if (chromeReloadPending && actual.chromeVersion) {
    bridgeLifecycle = 'pending-reload';
    bridgeAffected = [...new Set([...bridgeAffected, 'browser-navigation', 'page-context'])];
    bridgeRemediation ||= 'Chrome 扩展新版本已托管，等待重新加载并连接 Bridge';
  } else if (chromeDownloaded && !actual.chromeVersion) {
    bridgeLifecycle = 'downloaded';
    bridgeRemediation ||= 'Chrome 扩展更新包已下载，等待提取至托管目录';
  } else if (actual.chromeVersion) {
    bridgeLifecycle = 'installed';
    bridgeRemediation ||= 'Chrome 扩展已托管，当前未检测到浏览器连接';
  } else {
    bridgeLifecycle = 'mismatch';
    bridgeAffected = [...new Set([...bridgeAffected, 'browser-navigation', 'page-context'])];
    bridgeRemediation ||= 'Chrome 扩展尚未托管，请在 chrome://extensions 加载托管目录';
  }

  return {
    tool: {
      id: 'tool',
      state: toolState,
      currentVersion: actual.toolVersion,
      targetVersion: toolRow?.target,
      runningVersion: runningToolVersion,
      currentBuildId: actual.toolBuildId,
      runningBuildId: runningToolBuildId,
      affectedCapabilities: toolAffected,
      remediation: toolRemediation,
    },
    nexus: {
      id: 'nexus',
      state: nexusLifecycle,
      currentVersion: actual.nexusVersion,
      targetVersion: nexusRow?.target,
      currentBuildId: actual.nexusBuildId,
      affectedCapabilities: nexusAffected,
      remediation: nexusRemediation,
    },
    bridge: {
      id: 'bridge',
      state: bridgeLifecycle,
      currentVersion: actual.chromeVersion,
      targetVersion: bridgeRow?.target,
      currentBuildId: actual.chromeBuildId,
      affectedCapabilities: bridgeAffected,
      remediation: bridgeRemediation,
    },
  };
}

function hostSettings(source) {
  let value;
  if (/^\s*globalThis\.GuthonBridgeHostSettings\s*=/.test(source)) {
    value = JSON.parse(source.replace(/^\s*globalThis\.GuthonBridgeHostSettings\s*=\s*/, '').replace(/;\s*$/, ''));
  } else {
    const body = /\bconst\s+config\s*=\s*\{([\s\S]*?)\}\s*;/.exec(source)?.[1];
    if (!body) throw new Error('无法读取原主机规则；请保留原文件并使用独立 host-settings.js 配置');
    value = {}; let remaining = body;
    remaining = remaining.replace(/(protocols|ipRanges|domainSuffixes|pathPrefixes)\s*:\s*(\[[\s\S]*?\])\s*,?/g, (_, key, array) => {
      if (Object.hasOwn(value, key)) throw new Error('主机配置字段重复');
      value[key] = JSON.parse(array); return '';
    });
    if (remaining.trim()) throw new Error('主机配置含无法安全导入的代码；仅支持字符串数组');
  }
  const keys = ['protocols', 'ipRanges', 'domainSuffixes', 'pathPrefixes'];
  if (!value || Object.keys(value).some(key => !keys.includes(key)) || keys.some(key =>
    !Array.isArray(value[key]) || value[key].length > 64 || value[key].some(item => typeof item !== 'string' || !item || item.length > 256 || /[\x00-\x1f]/.test(item)))
    || value.protocols.some(item => !['http:', 'https:'].includes(item))
    || value.pathPrefixes.some(item => !item.startsWith('/'))) throw new Error('主机规则配置无效');
  return value;
}

async function prepareUpdate(verified, plan, root, { downloader = downloadAsset, onProgress = () => {},
  mode = 'packaged', pythonPath, importedHosts, platform = process.platform, arch = process.arch,
  processRunner = runProcess, scriptStorageRoot = root, scriptPrepare = prepareScriptRuntime } = {}) {
  const selected = plan.filter(item => item.update || item.bootstrap);
  const names = new Set();
  for (const item of selected) {
    if (item.id === 'tool') {
      names.add(mode === 'script' ? ASSETS.script : assetNameFor(platform, arch, verified.release));
      if (mode === 'script') names.add(ASSETS.requirements);
    } else names.add(ASSETS[item.id === 'bridge' ? 'bridge' : 'nexus']);
  }
  const directory = ownedDirectory(root, 'downloads', verified.release.version);
  const files = {};
  for (const name of names) {
    const expected = verified.catalog.assets[name];
    const target = path.join(directory, expected.sha256 + '-' + name);
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('更新缓存不能是链接');
    if (!fs.existsSync(target) || await sha256Stream(target) !== expected.sha256) {
      const temporary = target + '.' + crypto.randomUUID() + '.part';
      onProgress((verified.origin === 'local' ? '复制并校验本地构建 ' : '下载并校验 ') + name);
      try {
        await downloader(verified.release.assets.find(asset => asset.name === name).url, temporary, { maxBytes: expected.size });
        if (fs.statSync(temporary).size !== expected.size || await sha256Stream(temporary) !== expected.sha256) throw new Error('发行附件校验失败：' + name);
        fs.renameSync(temporary, target);
      } finally { fs.rmSync(temporary, { force: true }); }
    }
    files[name] = target;
  }
  let chromeStage, scriptDirectory, scriptRuntime;
  try {
    if (files[ASSETS.nexus]) {
      const entries = readArchive(files[ASSETS.nexus]);
      const manifest = archiveJson(entries, 'extension/package.json');
      if (manifest.publisher + '.' + manifest.name !== NEXUS_ID || manifest.version !== verified.catalog.components.nexus.version) throw new Error('Nexus VSIX 身份或版本不一致');
    }
    if (files[ASSETS.bridge]) {
      const entries = readArchive(files[ASSETS.bridge]);
      const manifest = archiveJson(entries, 'extension/manifest.json');
      if (manifest.manifest_version !== 3 || manifest.name !== 'Guthon Bridge' || manifest.version !== verified.catalog.components.bridge.version) throw new Error('Chrome 扩展身份或版本不一致');
      const parent = ownedDirectory(root, 'chrome');
      chromeStage = path.join(parent, '.staging-' + crypto.randomUUID());
      extractArchive(entries, chromeStage, 'extension/');
      const previous = managedChrome(root);
      const originalSettings = path.join(previous.directory, 'host-settings.js');
      const rules = importedHosts || (previous.version ? hostSettings(fs.readFileSync(originalSettings, 'utf8')) : hostSettings(fs.readFileSync(path.join(chromeStage, 'host-settings.js'), 'utf8')));
      fs.writeFileSync(path.join(chromeStage, 'host-settings.js'), 'globalThis.GuthonBridgeHostSettings = ' + JSON.stringify(rules, null, 2) + ';\n');
      const buildId = verified.catalog.components.bridge.buildId;
      if (buildId) {
        const background = path.join(chromeStage, 'background.js');
        fs.writeFileSync(background, 'globalThis.GuthonBridgeSourceBuildId = ' + JSON.stringify(buildId) + ';\n' + fs.readFileSync(background, 'utf8'));
      }
      saveJson(path.join(chromeStage, 'managed-install.json'), { schemaVersion: 1,
        installId: previous.installId || crypto.randomUUID(), version: manifest.version,
        sourceBuildId: buildId,
        archiveSha256: verified.catalog.assets[ASSETS.bridge].sha256 });
    }
    if (mode === 'script' && files[ASSETS.script]) {
      scriptDirectory = path.join(root, 'scripts', verified.release.version + '-' + crypto.randomUUID());
      ownedDirectory(root, 'scripts', path.basename(scriptDirectory));
      for (const name of [ASSETS.script, ASSETS.requirements]) fs.copyFileSync(files[name], path.join(scriptDirectory, name));
      fs.writeFileSync(path.join(scriptDirectory, 'GuthonCodeTool-checksums.txt'), verified.checksumsBytes);
      fs.writeFileSync(path.join(scriptDirectory, 'GuthonCodeTool-checksums.signature.json'), verified.signatureBytes);
      const prepared = await scriptPrepare(path.join(scriptDirectory, ASSETS.script), {
        storageRoot: scriptStorageRoot, pythonPath, onProgress,
      });
      if (prepared.version !== verified.catalog.components.tool.version) throw new Error('调试脚本版本不一致');
      const buildId = verified.catalog.components.tool.buildId;
      if (buildId && prepared.buildId !== buildId) throw new Error('调试脚本与发行清单的构建标识不一致');
      scriptRuntime = prepared.runtime;
    }
    return { verified, plan, files, chromeStage, scriptDirectory, scriptRuntime, processRunner };
  } catch (error) {
    if (chromeStage) fs.rmSync(chromeStage, { recursive: true, force: true });
    if (scriptDirectory) fs.rmSync(scriptDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function applyUpdate(prepared, root, { mode, platform = process.platform, arch = process.arch,
  bundledTrustFile, trustStorageRoot = root, installNexus, switchBackend, previousBackend, deferNexus = false, onProgress = () => {} } = {}) {
  const { verified, files, plan } = prepared;
  const record = { schemaVersion: 1, operationId: crypto.randomUUID(), release: verified.release, phase: 'APPLYING',
    startedAt: new Date().toISOString(), completed: [], pendingReload: false,
    nexusVersion: verified.catalog.components.nexus.version,
    nexusBuildId: verified.catalog.components.nexus.buildId, previousBackend };
  const journal = path.join(root, 'operation.json');
  saveJson(journal, record);
  try {
    if (plan.find(item => item.id === 'tool')?.update) {
      let backend;
      if (mode === 'script') backend = { ...prepared.scriptRuntime, version: verified.catalog.components.tool.version };
      else {
        const downloader = async (_, target) => { const source = files[assetNameFor(platform, arch, verified.release)]; fs.copyFileSync(source, target); return fs.statSync(target).size; };
        const requester = async url => {
          const item = verified.release.assets.find(asset => asset.url === url);
          if (item?.name === 'GuthonCodeTool-checksums.txt') return verified.checksumsBytes;
          if (item?.name === 'GuthonCodeTool-checksums.signature.json') return verified.signatureBytes;
          throw new Error('未准备的更新元数据');
        };
        backend = await installRelease({ release: verified.release, storageRoot: root, alreadyLocked: true,
          expectedBuildId: verified.catalog.components.tool.buildId, activeToolPath: previousBackend?.toolPath,
          platform, arch, bundledTrustFile, trustStorageRoot, downloader, requester, processRunner: prepared.processRunner, onProgress });
      }
      const previous = await switchBackend(backend);
      record.previousBackend = previous;
      record.completed.push('tool'); saveJson(journal, record);
    }
    if (prepared.chromeStage) {
      const chrome = managedChrome(root);
      if (fs.existsSync(chrome.directory) && !chrome.version) throw new Error('目标 Chrome 目录未托管，禁止覆盖');
      const backup = path.join(root, 'chrome', '.backup-' + crypto.randomUUID());
      record.chrome = { directory: chrome.directory, backup, stage: prepared.chromeStage, previousVersion: chrome.version };
      saveJson(journal, record);
      if (fs.existsSync(chrome.directory)) fs.renameSync(chrome.directory, backup);
      try { fs.renameSync(prepared.chromeStage, chrome.directory); }
      catch (error) { if (fs.existsSync(backup)) fs.renameSync(backup, chrome.directory); throw error; }
      const installed = managedChrome(root);
      saveJson(path.join(root, 'chrome', 'reload-request.json'), { installId: installed.installId,
        version: installed.version, requestedAt: Date.now() });
      record.completed.push('bridge'); saveJson(journal, record);
    }
    if (files[ASSETS.nexus]) {
      if (deferNexus) {
        record.phase = 'READY_NEXUS'; saveJson(journal, record); return record;
      }
      record.phase = 'INSTALLING_NEXUS'; saveJson(journal, record);
      await installNexus(files[ASSETS.nexus]);
      record.completed.push('nexus'); record.pendingReload = true;
    }
    record.phase = 'INSTALLED'; record.finishedAt = new Date().toISOString();
    saveJson(journal, record);
    return record;
  } catch (error) {
    record.phase = 'PARTIAL'; record.error = error.message;
    saveJson(journal, record); throw error;
  } finally {
    if (prepared.chromeStage && fs.existsSync(prepared.chromeStage)) fs.rmSync(prepared.chromeStage, { recursive: true, force: true });
  }
}

function interruptedUpdate(root, loadedNexusVersion, loadedNexusBuildId) {
  const record = readJson(path.join(root, 'operation.json'));
  if (!record) return undefined;
  // An interrupted directory swap can be restored using only our exact owned paths.
  const item = record.chrome;
  if (item && ['APPLYING', 'PARTIAL', 'INSTALLING_NEXUS'].includes(record.phase)) {
    const parent = path.join(root, 'chrome');
    if (item.directory !== path.join(parent, 'extension') || path.dirname(item.backup) !== parent
        || !path.basename(item.backup).startsWith('.backup-')) throw new Error('更新恢复记录路径无效');
    if (fs.existsSync(item.backup) && fs.lstatSync(item.backup).isSymbolicLink()) throw new Error('更新备份不能是链接');
    if (!fs.existsSync(item.directory) && fs.existsSync(item.backup)) fs.renameSync(item.backup, item.directory);
  }
  if (loadedNexusVersion && record.nexusVersion
      && (compareVersions(loadedNexusVersion, record.nexusVersion) > 0
          || (loadedNexusVersion === record.nexusVersion && (!record.nexusBuildId || record.nexusBuildId === loadedNexusBuildId)))
      && ['INSTALLING_NEXUS', 'INSTALLED'].includes(record.phase)) {
    record.phase = 'INSTALLED'; record.pendingReload = false;
    if (!record.completed.includes('nexus')) record.completed.push('nexus');
    saveJson(path.join(root, 'operation.json'), record);
  }
  return record;
}

module.exports = { updateRoot, readJson, saveJson, managedChrome, updatePlan, hostSettings,
  prepareUpdate, applyUpdate, interruptedUpdate, withUpdateLock, ownedDirectory,
  LIFECYCLE_STATES, evaluateComponentCompatibility, componentLifecycleStates };
