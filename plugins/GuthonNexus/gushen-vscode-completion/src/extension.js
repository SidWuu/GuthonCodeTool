const { timedOutput, operationTimer, indexResultSummary, databaseSyncProgress, openDiagnosticLog } = require('./output-logging');
const { withOperationProgress } = require('./operation-progress');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const {
  filterItems,
  findHoverItems,
  getCurrentWord,
  itemBodyToSnippet,
  itemDocumentation,
  itemFilterText,
  itemLabel,
  itemSortText,
  mergeCompletionData,
  resolveRoute,
  shouldProvideApiCompletions,
} = require('./rules');
const { editableSourceSelector } = require('./selector');
const {
  enrichCompletionData,
  mergeApiCompletionItems,
  filterItemsByDialect,
  formatDialectProvenance,
  dialectDocumentationSuffix,
} = require('./api-completion');
const { workspaceRoot } = require('./workspace-root');
const { prepareWorkspaceSetup, promptWorkspaceCreation, WindowWorkspaceSelection, windowToolHome, muteWorkspaceSounds, restoreWorkspaceSounds, workspaceSetupCard, hasWorkspaceConfigFiles, pickWorkspaceSourceMode } = require('./tool-workspace');
const { databaseHandler } = require('./database-query');
const { ToolJsonClient } = require('./tool-json-client');
const { createBridgeProcess, resolveBridgeScript } = require('./bridge-process');
const {
  normalizeExecutionMode, runtimeSelectionOptions, resolveDevelopmentRuntime, resolvePackagedTool, packagedToolInDirectory, resolveScriptRuntime, initializationRuntimeInDirectory,
  writeRuntimeDescriptor, runtimeConfigurationTarget, installedToolEnvironment, toolArguments,
} = require('./tool-runtime');
const { ToolProcessClient } = require('./tool-process-client');
const { prepareScriptRuntime } = require('./script-runtime');
const { createUpdateCenter, stopForComponentChange } = require('./update-center');
const { createOnboarding, recordTeamSetup } = require('./onboarding');
const { workspaceTeamSource, openTeamSyncTerminal, setupRequirements, verifyTeamSetup, teamSourceKey, governanceReady } = require('./onboarding-team');
const {
  UPDATE_SOURCES,
  verifyExecutable,
  readUpdateState,
  rollbackPackagedTool,
  withUpdateLock,
} = require('./tool-updater');
const { WorkspaceRegistry, workspaceSnapshot, refreshDiscoveredRuntime } = require('./workspace-registry');

const TOOL_COMMANDS = {
  setup: 'setup',
  workspaceCreate: 'workspace-create',
  workspaceDelete: 'workspace-delete',
  workspaceSourceMode: 'workspace-source-mode',
  reindex: 'reindex',
  exportMarkdown: 'export-markdown',
  exportSchema: 'export-schema',
  exportBillTypes: 'export-bill-type',
  exportSystemScripts: 'export-system-script',
  exportViews: 'export-view',
  doctor: 'doctor',
  diagnose: 'diagnose',
  pullLog: 'pull-log',
};
const TOOL_LABELS = {
  setup: '设置工作空间',
  reindex: '重建索引',
  'sync-all': '更新 DATABASE 源码',
  'export-markdown': '导出源码索引文档',
  'export-schema': '导出表结构',
  'export-bill-type': '导出单据类型',
  'export-system-script': '导出系统脚本',
  'export-view': '导出视图源码',
  doctor: '检查本地环境',
  diagnose: '执行源码逻辑排查',
  'workspace-create': '添加工作区',
  'workspace-delete': '删除工作区',
  search: '搜索工作区完整索引',
  'context-pack': '生成 AI 上下文',
  'database-target-configure': '配置数据库排查',
};
let toolQueue = Promise.resolve();
const activeToolRuns = new Set();
let applicationUpdateRunning = false;
let toolOutputChannel = null;

// 复用同一个输出通道：每条命令都新建通道会持续泄漏，并反复把焦点抢到输出面板。
function toolOutput() {
  if (!toolOutputChannel) {
    toolOutputChannel = timedOutput(vscode.window.createOutputChannel('GuthonCodeTool'));
  }
  return toolOutputChannel;
}

function toolRunKey(command, workspaceKey) {
  return `${command}::${workspaceKey || ''}`;
}

function reportToolAlreadyRunning(command, workspaceKey, labelOverride = '') {
  const message = `已有${labelOverride || TOOL_LABELS[command] || command}正在执行：${workspaceKey || '当前工作区'}，本次点击已忽略。`;
  toolOutput().appendLine(message);
  vscode.window.showInformationMessage(message);
}

function claimToolRun(command, workspaceKey, labelOverride = '') {
  if (applicationUpdateRunning) {
    reportToolAlreadyRunning('tool-update', '', 'GuthonCodeTool 更新或回退');
    return null;
  }
  const runKey = toolRunKey(command, workspaceKey);
  const sourceCommands = new Set(['api','reindex','workspace-delete','export-schema','export-view','export-bill-type','export-system-script']);
  const selectedScope = workspaceKey || '__all__';
  const scopeBusy = sourceCommands.has(command) && [...activeToolRuns].some((key) => {
    const [otherCommand, otherScope] = key.split('::');
    return sourceCommands.has(otherCommand) && (selectedScope==='__all__' || !otherScope || otherScope==='__all__' || otherScope===selectedScope);
  });
  if (activeToolRuns.has(runKey) || scopeBusy) {
    reportToolAlreadyRunning(command, workspaceKey, labelOverride);
    return null;
  }
  activeToolRuns.add(runKey);
  return () => activeToolRuns.delete(runKey);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function loadRules(context) {
  const configuredPath = vscode.workspace
    .getConfiguration('gushenCompletion')
    .get('rulesPath', '');
  const rulesPath = configuredPath || path.join(context.extensionPath, 'rules.json');
  return readJson(rulesPath);
}

let completionDataCache = null;
let activeApiServices;

function loadData(context) {
  const dataDir = path.join(context.extensionPath, 'data');
  const indexPath = path.join(dataDir, 'index.json');
  const manualDataPath = path.join(dataDir, 'manual.json');
  const bundledOfficialDataPath = path.join(dataDir, 'official-api.json');
  const officialDataPath = context.globalStorageUri ? require('./official-update').getOfficialCatalogPath(context,bundledOfficialDataPath) : bundledOfficialDataPath;
  // 补全与悬停都会读取这份数据；按文件签名缓存，避免每次请求同步解析数百 KB JSON。
  const signature = [indexPath, manualDataPath, officialDataPath]
    .map((file) => {
      try {
        const stats = fs.statSync(file);
        return `${file}:${stats.size}:${stats.mtimeMs}`;
      } catch {
        return 'missing';
      }
    })
    .join('|');
  if (completionDataCache?.signature === signature) return completionDataCache.value;
  const manualData = fs.existsSync(manualDataPath) ? readJson(manualDataPath) : {};
  const value = enrichCompletionData(mergeCompletionData(readJson(indexPath), manualData), readJson(officialDataPath));
  completionDataCache = { signature, value };
  return value;
}

function completionRange(document, position, currentWord) {
  return new vscode.Range(
    position.line,
    position.character - currentWord.length,
    position.line,
    position.character
  );
}

function toCompletionItem(item, range, route, currentWord, dialectFilter = null) {
  const kind = item.completionKind === 'function' ? vscode.CompletionItemKind.Function : item.completionKind === 'module' ? vscode.CompletionItemKind.Class : vscode.CompletionItemKind.Snippet;
  const completion = new vscode.CompletionItem(itemLabel(item), kind);
  const baseDetail = item.apiPath || `${item.language}/${item.group}`;
  const provenance = formatDialectProvenance(dialectFilter);
  completion.detail = provenance ? `${baseDetail} · ${provenance}` : baseDetail;
  completion.documentation = new vscode.MarkdownString(itemDocumentation(item) + dialectDocumentationSuffix(dialectFilter));
  completion.insertText = new vscode.SnippetString(itemBodyToSnippet(item.body));
  completion.range = range;
  completion.sortText = itemSortText(item, route, currentWord);
  completion.filterText = itemFilterText(item, currentWord);
  return completion;
}

function createProvider(context, loadReferences = async () => [], resolveDialect = () => null) {
  return {
    async provideCompletionItems(document, position, token) {
      const lineText = document.lineAt(position.line).text;
      const currentWord = getCurrentWord(lineText, position.character);
      if (!shouldProvideApiCompletions(currentWord)) {
        return [];
      }
      const rules = loadRules(context);
      const languageId = document.languageId === 'guthon-gss' ? 'java' : document.languageId;
      const route = resolveRoute(rules, languageId, currentWord);
      const version = document.version;
      const base = loadData(context)[route.source] || [];
      let references = [];
      try {
        references = await loadReferences(document);
      } catch (error) {
        toolOutput().appendLine(`项目 API 补全参考读取失败：${error.message}`);
      }
      if (token?.isCancellationRequested || document.version !== version) return [];
      const dialectFilter = typeof resolveDialect === 'function' ? resolveDialect(document) : null;
      const merged = mergeApiCompletionItems(base, references.filter(item => item.language === route.source));
      const data = {[route.source]: filterItemsByDialect(merged, dialectFilter)};
      const items = filterItems(data, route, currentWord);
      const range = completionRange(document, position, currentWord);

      return items.map((item) => toCompletionItem(item, range, route, currentWord, dialectFilter));
    },
  };
}

function createHoverProvider(context, resolveDialect = () => null) {

  return {
    provideHover(document, position) {
      const range = document.getWordRangeAtPosition(
        position,
        /[$A-Za-z_][\w$]*(?:\.[A-Za-z_]\w*)+/
      );
      if (!range) return undefined;

      const languageId = document.languageId === 'guthon-gss' ? 'java' : document.languageId;
      const dialectFilter = typeof resolveDialect === 'function' ? resolveDialect(document) : null;
      const items = filterItemsByDialect(
        findHoverItems(loadData(context), languageId, document.getText(range)),
        dialectFilter
      );
      if (!items.length) return undefined;

      const documentation = [...new Set(items.map(itemDocumentation))].join('\n\n---\n\n')
        + dialectDocumentationSuffix(dialectFilter);
      return new vscode.Hover(new vscode.MarkdownString(documentation), range);
    },
  };
}

async function configuredRuntime(config, mode, options = {}) {
  let runtime;
  mode = normalizeExecutionMode(mode);
  if (mode === 'source-development') {
    let developmentRoot = config.get('developmentRoot', '');
    if (options.selectDevelopment) {
      const selected = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, title: '选择 GuthonCodeTool 源码仓库根目录' });
      if (!selected) return undefined;
      developmentRoot = selected[0].fsPath;
      try {
        runtime = resolveDevelopmentRuntime(developmentRoot);
      } catch (error) {
        vscode.window.showErrorMessage(`所选源码目录不可用：${error.message}`);
        return undefined;
      }
    } else {
      try {
        runtime = resolveDevelopmentRuntime(developmentRoot);
      } catch {
        const selected = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, title: '选择 GuthonCodeTool 源码仓库根目录' });
        if (!selected) return undefined;
        developmentRoot = selected[0].fsPath;
        try {
          runtime = resolveDevelopmentRuntime(developmentRoot);
        } catch (error) {
          vscode.window.showErrorMessage(error.message);
          return undefined;
        }
      }
    }
    return { runtime, configuration: { developmentRoot } };
  } else if (mode === 'script') {
    const pythonPath = config.get('scriptPythonPath', '');
    let scriptPath = config.get('scriptToolPath', '');
    if (!options.prepareScript) {
      try {
        return { runtime: resolveScriptRuntime(pythonPath, scriptPath), configuration: {} };
      } catch (error) {
        vscode.window.showErrorMessage(`调试环境不可用：${error.message}。请通过“选择运行方式”重新选择调试脚本。`);
        return undefined;
      }
    }
    const savedScriptMissing = scriptPath && !fs.existsSync(scriptPath);
    if (savedScriptMissing) options.onSetupOutput?.(`已保存的调试脚本不存在，请重新选择 · ${scriptPath}`);
    if (options.selectScript || !scriptPath || savedScriptMissing) {
      const script = await vscode.window.showOpenDialog({
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
        filters: { 'GuthonCodeTool 调试脚本': ['pyz'] },
        title: '选择 GuthonCodeTool-python.pyz',
      });
      if (!script?.length) return undefined;
      scriptPath = script[0].fsPath;
    }
    try {
      options.onSetupOutput?.(`核对调试脚本 · ${scriptPath}`);
      const { runtime, version } = await withOperationProgress(vscode, {
        title: '准备 GuthonCodeTool 调试环境',
      }, progress => prepareScriptRuntime(scriptPath, {
        storageRoot: options.scriptStorageRoot, pythonPath, onProgress: message => progress.report({ message }),
      }));
      return { runtime, version, configuration: { scriptPythonPath: runtime.toolPath, scriptToolPath: runtime.toolEntry } };
    } catch (error) {
      const message = `无法准备调试环境：${error.message}`;
      options.onSetupOutput?.(message);
      vscode.window.showErrorMessage(message);
      return undefined;
    }
  } else {
    let toolPath = resolvePackagedTool(options.packagedPath || config.get('toolPath', ''));
    let version;
    let selectPackaged = options.selectPackaged || !toolPath;
    if (!selectPackaged && options.probePackaged) {
      try {
        version = await verifyExecutable(toolPath);
      } catch (error) {
        vscode.window.showWarningMessage(`当前发行应用不可用：${error.message}。请重新选择。`);
        selectPackaged = true;
      }
    }
    if (selectPackaged) {
      const selected = await vscode.window.showOpenDialog({
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
        filters: process.platform === 'win32' ? { '可执行文件': ['exe'] } : undefined,
        title: process.platform === 'win32'
          ? '选择 GuthonCodeTool EXE 可执行文件'
          : '选择 macOS 可执行文件 GuthonCodeTool',
      });
      if (!selected) return undefined;
      const candidate = resolvePackagedTool(selected[0].fsPath);
      if (!candidate) {
        vscode.window.showErrorMessage(`所选路径下没有可用的 GuthonCodeTool 可执行文件：${selected[0].fsPath}。Windows 请选择 EXE，macOS 请选择解压后的 GuthonCodeTool。`);
        return undefined;
      }
      toolPath = candidate;
      try {
        version = await verifyExecutable(toolPath);
      } catch (error) {
        vscode.window.showErrorMessage(`所选发行应用不可用：${error.message}`);
        return undefined;
      }
    }
    return { runtime: { mode: 'packaged', toolPath }, version, configuration: { toolPath } };
  }
}

async function pickExecutionMode(currentMode, entryOnly = false) {
  const modes = [
    { label: '发行模式', description: '调用打包的 GuthonCodeTool 应用', value: 'packaged' },
    { label: '开发模式', description: '使用源码和仓库的 .venv', value: 'source-development' },
    { label: '调试模式', description: '选择 Release 的 pyz，自动准备隔离的 Python 运行环境', value: 'script' },
  ];
  return entryOnly
    ? modes.find(item => item.value === currentMode)
    : vscode.window.showQuickPick(modes, { title: '选择 Guthon Nexus 运行模式' });
}

async function initializationRuntime(config, directory, scriptStorageRoot, reuseSelection, onSetupOutput) {
  const preferredMode = normalizeExecutionMode(config.get('executionMode', 'packaged'));
  const selection = reuseSelection ? undefined : initializationRuntimeInDirectory(directory, preferredMode);
  if (!selection) {
    const mode = reuseSelection ? preferredMode : (await pickExecutionMode(preferredMode))?.value;
    if (!mode) return undefined;
    const selected = await configuredRuntime(config, mode, {
      selectPackaged: !reuseSelection, selectDevelopment: !reuseSelection, selectScript: !reuseSelection,
      probePackaged: true, prepareScript: true, scriptStorageRoot, onSetupOutput,
    });
    return selected && { ...selected, configuration: { ...selected.configuration, executionMode: mode } };
  }
  const { runtime } = selection;
  if (runtime.mode === 'packaged') {
    try {
      await withOperationProgress(vscode, { title: '正在检查 GuthonCodeTool' },
        () => verifyExecutable(runtime.toolPath));
    } catch (error) {
      await vscode.window.showErrorMessage(`发行应用无法启动：${runtime.toolPath}。原因：${error.message}`);
      return undefined;
    }
  }
  return selection;
}

async function applyRuntimeSelection(config, selection, scope) {
  for (const [key, value] of Object.entries(selection.configuration)) {
    const targets = vscode.ConfigurationTarget;
    const configuredScope = runtimeConfigurationTarget(config, key, targets);
    const target = scope === targets.Workspace && configuredScope === targets.WorkspaceFolder
      ? configuredScope : scope ?? configuredScope;
    const current = target === targets.Workspace ? config.inspect?.(key)?.workspaceValue : config.get(key, '');
    if (current !== value) {
      await config.update(key, value, target);
    }
  }
}

function localWorkspaceFolders() {
  const folders = vscode.workspace.workspaceFolders || [];
  return folders.every(item => item.uri.scheme === 'file') ? folders.map(item => item.uri.fsPath) : null;
}

let activeRuntimeMetadata = () => ({});

async function configuredTool(options = {}) {
  const config = vscode.workspace.getConfiguration('gushenCompletion');
  const toolHome = options.toolHome || windowToolHome(config, localWorkspaceFolders());
  if (!toolHome) {
    vscode.window.showInformationMessage('请在 Nexus 侧栏初始化或连接这个工作区');
    return undefined;
  }
  const mode = normalizeExecutionMode(config.get('executionMode', 'packaged'));
  const selected = await configuredRuntime(config, mode);
  if (!selected) return undefined;
  await applyRuntimeSelection(config, selected);
  const runtime = selected.runtime;
  const tool = { ...runtime, toolHome, env: installedToolEnvironment(toolHome) };
  if (options.writeDescriptor !== false) writeRuntimeDescriptor(tool, typeof activeRuntimeMetadata === 'function' ? activeRuntimeMetadata(tool) : undefined);
  return tool;
}

async function syncWorkspaceTeamRules(tool, { runTool, state, extraArgs = [], confirm = false, setupRoot, request, entry }) {
  const key = teamSourceKey(tool.toolHome);
  const saved = state.get(key);
  let source, bundleId;
  try {
    const requirements = setupRequirements(setupRoot || workspaceRoot(tool.toolHome), saved || process.env.GUTHON_TEAM_MARKETPLACE_URL);
    bundleId = requirements.report?.bundleId;
    if (entry && (entry.bundleId !== bundleId || requirements.source && entry.source !== requirements.source)) {
      throw new Error('确认期间团队来源或安装配置已变化，请重新检查');
    }
    source = entry ? (entry.local ? {local:true} : entry.source)
      : await workspaceTeamSource(vscode.window, requirements.source, false, {allowLocal:!!setupRoot && requirements.allowLocal});
    if (source?.local) {
      if (!setupRoot || !setupRequirements(setupRoot, state.get(key) || process.env.GUTHON_TEAM_MARKETPLACE_URL).allowLocal) {
        throw new Error('此目录需要团队规则，请先连接团队仓库');
      }
      const ok = await runTool(TOOL_COMMANDS.setup, [...extraArgs, '--no-team-sync'], confirm, '', null, undefined, tool);
      return ok && {local:true};
    }
  } catch (error) {
    await vscode.window.showErrorMessage(`无法初始化工作空间：${error.message}`);
    return false;
  }
  let completed = false;
  let terminalStarted = false;
  while (source) {
    const args = [...extraArgs, '--team-source', source];
    try {
      completed = await runTool(TOOL_COMMANDS.setup, args, confirm, '', null, undefined, tool);
      break;
    } catch (error) {
      if (error.code !== 'TEAM_GIT_AUTH_REQUIRED') throw error;
      if (setupRoot) await state.update(key, source);
      const action = await vscode.window.showErrorMessage(
        '团队仓库需要 Git 认证或读取权限。可在终端完成认证和同步，也可更换仓库地址。',
        '在终端认证并同步', '更换仓库地址');
      if (action === '在终端认证并同步') {
        openTeamSyncTerminal(vscode.window, tool, args);
        terminalStarted = true;
        if (setupRoot && request) {
          let notice = '请在终端完成团队认证和同步，随后核对原开发目录。';
          while (await vscode.window.showInformationMessage(notice, '核对并继续') === '核对并继续') {
            try {
              if (await verifyTeamSetup(setupRoot, request)) { completed = true; break; }
              notice = '原开发目录的配置、团队规则或 Git 门禁尚未就绪，请检查终端结果。';
            } catch (failure) {
              notice = `无法核对原开发目录：${failure.message}`;
            }
          }
        }
        break;
      }
      if (action !== '更换仓库地址') return false;
      source = await workspaceTeamSource(vscode.window, source, true);
      confirm = false;
    }
  }
  if ((completed || terminalStarted) && source !== saved) {
    try {
      await state.update(key, source);
    } catch (error) {
      await vscode.window.showWarningMessage(`保存团队仓库地址失败：${error.message}`);
    }
  }
  if (completed && bundleId) {
    const root=setupRoot || workspaceRoot(tool.toolHome);
    if (setupRequirements(root,source).report?.bundleId===bundleId) recordTeamSetup(root,bundleId);
  }
  return completed;
}

async function runToolCommand(
  processClient,
  command,
  extraArgs = [],
  askForConfirmation = true,
  workspaceKey = '',
  claimedRunRelease = null,
  stdinPayload = undefined,
  configuredToolOverride = undefined
) {
  const teamSync = command === TOOL_COMMANDS.setup && extraArgs.includes('--team-source');
  const workspaceSetup = command === TOOL_COMMANDS.setup;
  const databaseSync = command === 'sync-all';
  const label = teamSync && !askForConfirmation ? '团队规则同步' : TOOL_LABELS[command] || command;
  const release = claimedRunRelease || claimToolRun(command, workspaceKey);
  if (!release) return false;
  if (askForConfirmation) {
    const confirmed = await vscode.window.showWarningMessage(`确认${label}？`, { modal: true }, '执行');
    if (confirmed !== '执行') {
      release();
      return false;
    }
  }
  const tool = configuredToolOverride || await configuredTool();
  if (!tool) {
    release();
    return false;
  }
  const output = toolOutput();
  const modeLabel = {
    'source-development': '开发模式', script: '调试模式', packaged: '发行模式',
  }[tool.mode] || tool.mode;
  const execute = async (token, progress) => {
    const elapsed = operationTimer();
    const syncProgress = databaseSync ? databaseSyncProgress(output, progress) : null;
    if (databaseSync) output.show(true);
    const start = `运行：${command}${workspaceKey ? ` · ${workspaceKey}` : ''}（${modeLabel}）`;
    output.appendLine(start);
    try {
      const result = await processClient.request(tool, command, extraArgs, workspaceKey, stdinPayload, {
        onOutput: syncProgress?.append || (value => output.append(value)),
        token,
      });
      if (teamSync && (result.governance !== 'ready' ||
          !governanceReady(workspaceRoot(tool.toolHome), result.governanceDetail))) {
        throw new Error('后端未确认团队规范同步完成，请更新 GuthonCodeTool 运行入口');
      }
      if (syncProgress) {
        syncProgress.flush();
        output.showResult('DATABASE 源码更新完成', [
          workspaceKey && `工作区：${workspaceKey}`,
          ...syncProgress.summary(result),
          `总耗时 ${elapsed()}`,
        ]);
      } else {
        const summary = indexResultSummary(command, result);
        if (summary !== undefined) output.appendLine(summary);
        else if (result?.stdout) output.append(result.stdout);
        else output.appendLine(JSON.stringify(result, null, 2));
        output.appendLine(`GuthonCodeTool 完成：${command}`);
      }
      if (teamSync && !askForConfirmation) vscode.window.showInformationMessage('团队规则和开发门禁已同步');
      else vscode.window.showInformationMessage(`GuthonCodeTool 完成：${command}`);
      return command === 'workspace-create' ? result : true;
    } catch (error) {
      const target = workspaceKey ? ` · ${workspaceKey}` : '';
      output.show(true);
      const errorCode = (workspaceSetup || databaseSync) && error.code ? `[${error.code}] ` : '';
      const failure = `${label}${error.code === 'OPERATION_CANCELLED' ? '已取消' : '失败'}${target}（${modeLabel}）：${errorCode}${error.message}`;
      if (syncProgress) {
        const {phase, activity, diagnostics} = syncProgress.failure(error.message);
        output.appendLine([failure, phase, activity && `最后进度：${activity}`, `总耗时 ${elapsed()}`].filter(Boolean).join(' · '));
        for (const line of diagnostics) output.appendLine(`后端信息：${line}`);
      } else {
        output.appendLine(failure);
      }
      let readback = '';
      if (workspaceSetup && ['SETUP_REQUEST_TIMEOUT', 'SETUP_STAGE_TIMEOUT'].includes(error.code)) {
        try {
          const status = await processClient.request(tool, 'configuration-info', [], '', undefined, { timeoutMs: 8000 });
          if (status?.ok !== true || typeof status.initialized !== 'boolean') {
            throw new Error('后端没有返回有效的配置状态');
          }
          readback = status.initialized ? `配置可读取 · ${status.path} · 开发目录 ${status.workspaceRoot}`
            : `统一工作空间尚未初始化 · ${status.path}`;
        } catch (statusError) {
          readback = `配置状态无法确认：${statusError.message}`;
        }
        output.appendLine(`初始化超时后回读 · 数据目录 ${tool.toolHome} · ${readback}`);
      }
      if (teamSync && error.code === 'TEAM_GIT_AUTH_REQUIRED') throw error;
      if (error.code === 'OPERATION_CANCELLED') vscode.window.showInformationMessage(`${label}已取消${target}。详情见“输出 → GuthonCodeTool”`);
      else vscode.window.showErrorMessage(`${label}失败${target}（${modeLabel}）：${error.message}${readback ? ` · ${readback}` : ''}。详情见“输出 → GuthonCodeTool”`);
      return false;
    } finally {
      if (!databaseSync) output.appendLine(`本次命令完整耗时：${elapsed()}`);
    }
  };
  const progressExecute = () => command === 'reindex' || teamSync || databaseSync
    ? withOperationProgress(vscode, {title:`${label}${workspaceKey ? ' · '+workspaceKey : ''}`,cancellable:command === 'reindex'}, (progress, token) => execute(token, progress))
    : execute();
  const pending = toolQueue.then(progressExecute, progressExecute);
  toolQueue = pending.catch(() => false);
  return pending.finally(release);
}

function configuredToolFromSettings() {
  const config = vscode.workspace.getConfiguration('gushenCompletion');
  const toolHome = windowToolHome(config, localWorkspaceFolders());
  if (!hasWorkspaceConfigFiles(toolHome)) return undefined;
  try {
    const mode = normalizeExecutionMode(config.get('executionMode', 'packaged'));
    const runtime = mode === 'source-development'
      ? resolveDevelopmentRuntime(config.get('developmentRoot', ''))
      : mode === 'script'
        ? resolveScriptRuntime(config.get('scriptPythonPath', ''), config.get('scriptToolPath', ''))
        : { mode: 'packaged', toolPath: resolvePackagedTool(config.get('toolPath', '')) };
    if (!runtime.toolPath || !fs.existsSync(runtime.toolPath)) return undefined;
    return { ...runtime, toolHome, env: installedToolEnvironment(toolHome) };
  } catch {
    return undefined;
  }
}


function activate(context) {
  let extensionDisposed = false;
  const nexusBuild = require('./extension-build').registerExtensionBuild(vscode,context);
  const processClient = new ToolProcessClient();
  const runtimeMetadata = tool => ({
    nexusVersion: nexusBuild.version,
    ...processClient.runtimeMetadata(tool),
  });
  activeRuntimeMetadata = runtimeMetadata;
    const configureWorkspaceSound = () => {
        if (extensionDisposed) return Promise.resolve();
        return muteWorkspaceSounds(vscode, localWorkspaceFolders(), context).catch(error => {
            toolOutput().appendLine(`无法关闭当前工作空间的 IDE 提示音 · ${error.message}`);
        });
    };
  const openToolDiagnostic = operation => openDiagnosticLog(context.logUri?.fsPath, operation, error => {
    toolOutput().appendLine(`无法写入本次 DATABASE 诊断文件 · ${error}`);
  });
  const runTool = (...args) => runToolCommand(processClient, ...args);
  const initialConfig = vscode.workspace.getConfiguration('gushenCompletion');
  if (initialConfig.get('executionMode', 'packaged') === 'development') {
    void initialConfig.update('executionMode', 'source-development', vscode.ConfigurationTarget.Global);
  }
  let referenceCatalog;
  let onWorkspaceRefresh;
  const resolveDocumentDialect = (document) => referenceCatalog?.dialectFilter(document) || null;
  const provider = createProvider(context, document => referenceCatalog?.data(document) || [], resolveDocumentDialect);
  const disposable = vscode.languages.registerCompletionItemProvider(
    editableSourceSelector,
    provider,
    '.'
  );
  const hoverDisposable = vscode.languages.registerHoverProvider(
    editableSourceSelector,
    createHoverProvider(context, resolveDocumentDialect)
  );
  const bridgeOutput = timedOutput(vscode.window.createOutputChannel('Guthon Bridge'));
  toolOutput().appendLine(`已加载 Nexus ${nexusBuild.version} · ${nexusBuild.buildId}`);
  const workspaceRegistry = new WorkspaceRegistry(async (tool) => {
    const result = await processClient.request(tool, 'workspaces');
    const snapshot = workspaceSnapshot(result);
    if (!extensionDisposed && vscode.workspace.isTrusted && hasWorkspaceConfigFiles(tool.toolHome)) {
      try {
        const confirmed = await processClient.confirmRuntime(tool);
        if (!extensionDisposed && vscode.workspace.isTrusted) {
          refreshDiscoveredRuntime(tool, configuredToolFromSettings(), {nexusVersion:nexusBuild.version, ...confirmed});
        }
      } catch (error) {
        toolOutput().appendLine(`运行入口描述更新失败，请核对本地配置与目录权限 · ${error.message}`);
      }
    }
    return snapshot;
  });
  const projectOverview=require('./project-overview').registerProjectOverview({vscode,context});
  let projectCard;
  const bridge = createBridgeProcess({
    scriptPath: resolveBridgeScript(context.extensionPath),
    getPort: () => vscode.workspace.getConfiguration('gushenCompletion').get('bridgePort', 17361),
    onOutput: (text) => bridgeOutput.append(text),
    onError: (error) => vscode.window.showErrorMessage(`Guthon Bridge 启动失败：${error.message}`),
    onExit: (code) => {
      if (code) vscode.window.showErrorMessage(`Guthon Bridge 已退出（退出码 ${code}），请查看输出面板`);
    },
    onStateChange: () => {void vscode.commands.executeCommand('setContext','gushenCompletion.bridgeRunning',bridge.isRunning());projectCard?.refresh();},
  });
  void vscode.commands.executeCommand('setContext','gushenCompletion.bridgeRunning',bridge.isRunning());
  const refreshToolData = () => {workspaceRegistry.invalidate();projectCard?.refresh();};
  const apiServices = activeApiServices = require('./api/activate').activateApi({vscode,context,getTool:async()=>configuredToolFromSettings(),processClient,
    openLegacyOriginalSource:item=>loadLegacyProjects().sourceMenuAction('open',item),
    getOutput:toolOutput,onUpdated:()=>projectCard?.refresh(),onStatus:(key,status)=>projectOverview.provider.updateSummary(key,status)});
  const allWorkspaces = async () => {
    const tool=configuredToolFromSettings();if(!tool)return [];
    return (await workspaceRegistry.getSnapshot(tool)).workspaces;
  };
  let refreshGeneration=0;
  const selection=new WindowWorkspaceSelection({getWorkspaces:allWorkspaces,state:context.workspaceState,
    getScope:()=>configuredToolFromSettings()?.toolHome || '',
    getFolders:()=> (vscode.workspace.workspaceFolders || []).map(item=>item.uri.fsPath),window:vscode.window,
    onChange:()=>{projectCard?.invalidate();void refreshApiWorkspaces();}});
  const scopedWorkspaces=async()=>{const selected=await selection.current();return selected?[selected]:[];};
  const databaseStatusProcessClient = new ToolProcessClient();
  let legacyProjects;
  const loadLegacyProjects = () => legacyProjects ||= require('./legacy-project').registerLegacyProjects({
    vscode, context, getTool: configuredToolFromSettings, processClient, sourceTree: apiServices.sourceTree,
    databaseStatusProcessClient,
    getWorkspaces: allWorkspaces, getSelected: () => selection.current(), runTool, getOutput: toolOutput,
    openToolDiagnostic,
    databaseBridgeRequest: (home, route, payload) => bridge.request(home, route, payload),
    databasePublicationRequest: (home, route, payload) => bridge.request(home, route, payload),
    databasePublicationMode: async (home, workspaceKey) => {
        if (!home) return 'bridge-stopped';
        try {
            const query = new URLSearchParams({workspaceKey});
            return (await bridge.request(home, `/databaseProcedureCapabilities?${query}`)).mode === 'manual' ? 'manual' : 'closed';
        } catch (error) {
            bridgeOutput.appendLine(`DATABASE 上传能力检查失败 · ${workspaceKey} · ${error.message}`);
            return error.code === 'BRIDGE_NOT_RUNNING' ? 'bridge-stopped' : 'bridge-unreachable';
        }
    },
    refreshProjects: async () => { workspaceRegistry.invalidate(); await refreshApiWorkspaces(); },
    onStatus: (key, status, workspace) => {
      projectOverview.provider.updateSummary(key, status);
      projectCard?.updateLegacyStatus(workspace,status);
    },
  });
  projectCard=require('./api/project-card').registerProjectCard({vscode,context,api:apiServices,getWorkspaces:scopedWorkspaces,
    onLegacyAction:(workspace,action)=>loadLegacyProjects().action(workspace,action),
    onLegacyLogin:(workspace,credentials)=>loadLegacyProjects().login(workspace,credentials),
    getDiagnostic:()=>projectOverview.provider.diagnostic(),getSetup:()=>projectOverview.provider.setup,onSummary:(key,status)=>projectOverview.provider.updateSummary(key,status)});
  apiServices.sourceTree.onStagingChanged=key=>projectCard.stagingChanged(key);
  function setSourceMenuContexts(workspace) {
    const mode=workspace?.sourceMode || (workspace?'api':'');
    const managed=workspace?.executionReady===true && workspace.configuration?.schemaVersion===3;
    const svnManifest=mode==='svn' && workspace.checkoutLayout==='manifest-working-copies'
      && workspace.executionReady===true;
    return Promise.all(Object.entries({
      currentSourceIsApi:mode==='api',
      currentSourceUploadEnabled:!require('./workspace-source-upload').uploadPermission(workspace),
      currentProjectHasManagedSourceSettings:managed,
      currentProjectCanChooseSourceScope:mode==='api' || (managed && (mode==='database' || svnManifest)),
      currentSvnUsesManifest:svnManifest,
      currentSvnHasWorkingCopies:svnManifest && !!workspace.workingCopies?.length,
    }).map(([name,value])=>vscode.commands.executeCommand('setContext',`gushenCompletion.${name}`,value)));
  }
  const refreshApiWorkspaces = async()=>{
    const generation=++refreshGeneration;
    let snapshot,selected,tool;
    try {
      tool=configuredToolFromSettings();
      snapshot=tool?await workspaceRegistry.getSnapshot(tool):{workspaces:[],configErrors:[]};
      selected=await selection.current();
      if(generation!==refreshGeneration)return;
      const apiWorkspaces=snapshot.workspaces.filter(item=>!item.sourceMode || item.sourceMode==='api');
      const selectedApi=selected && (!selected.sourceMode || selected.sourceMode==='api');
      const folders = localWorkspaceFolders();
      const config = vscode.workspace.getConfiguration('gushenCompletion');
      const setup = tool ? undefined : workspaceSetupCard(folders, windowToolHome(config, folders));
      projectOverview.provider.setSnapshot(snapshot,selected?.workspaceKey || '',selection.diagnosticKey,setup);
      if(typeof onWorkspaceRefresh==='function')onWorkspaceRefresh(selected, snapshot.workspaces);
      if (snapshot.workspaces.some(item => item.sourceMode === 'svn' && item.executionReady === true) ||
          (selected?.sourceMode === 'database' && selected.executionReady === true)) loadLegacyProjects();
      const legacyUpdate = legacyProjects?.sync(selected, snapshot.workspaces);
      apiServices.sourceTree.setProjectPresentation(selected,projectOverview.provider.diagnostic(),legacyProjects);
      await Promise.all([
        legacyUpdate,
        apiServices.syncWorkspaces(apiWorkspaces,selectedApi?selected.workspaceKey:''),
        vscode.commands.executeCommand('setContext','gushenCompletion.needsWorkspaceSetup',!!setup),
        vscode.commands.executeCommand('setContext','gushenCompletion.hasCurrentProject',!!selected),
        setSourceMenuContexts(selected),
      ]);
      if(generation!==refreshGeneration)return;
      await projectCard.refresh();
    } catch(error) {
      if(generation!==refreshGeneration)return;
      const key=error.workspaceKey || selected?.workspaceKey;
      if(snapshot && key)projectOverview.provider.setProjectError(key,error);
      else projectOverview.provider.setError(error, tool?.toolHome);
      if(typeof onWorkspaceRefresh==='function')onWorkspaceRefresh(undefined, projectOverview.provider.snapshot.workspaces);
      apiServices.sourceTree.setSelectedWorkspace('');
      apiServices.sourceTree.setProjectPresentation(undefined,projectOverview.provider.diagnostic());
      await Promise.all([
        legacyProjects?.sync(undefined, []),
        vscode.commands.executeCommand('setContext','gushenCompletion.needsWorkspaceSetup',false),
        vscode.commands.executeCommand('setContext','gushenCompletion.hasCurrentProject',false),
        setSourceMenuContexts(undefined),
      ]);
      if(generation!==refreshGeneration)return;
      projectCard.invalidate();await projectCard.refresh();
    }
  };
  const refreshDeletedWorkspace = async (key,scope)=>{
    if(selection.syncScope()!==scope)return;
    refreshGeneration++;
    workspaceRegistry.invalidate();
    apiServices.editorState.workspaces.delete(key);
    const saved=selection.forgetDeleted(key);
    if(saved) {
      projectCard.clearSelection();
      apiServices.sourceTree.setSelectedWorkspace('');
      apiServices.sourceTree.setProjectPresentation(undefined,undefined,legacyProjects);
    }
    await Promise.all([saved,refreshApiWorkspaces()]);
  };
  const foldersChanged = vscode.workspace.onDidChangeWorkspaceFolders?.(() => {
    void configureWorkspaceSound();
    void refreshApiWorkspaces();
  });
  if (foldersChanged) context.subscriptions.push(foldersChanged);
  // 排序方式变化、静音偏好或运行配置变化时同步刷新，避免保留陈旧状态。
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration?.((event) => {
    if (extensionDisposed) return;
    if (event.affectsConfiguration('gushenCompletion.sourceTreeOrder')) {
      apiServices.sourceTree.invalidate();
      apiServices.sourceTree.refresh();
    }
    if (event.affectsConfiguration('gushenCompletion.muteWorkspaceSounds')) {
      const mute = vscode.workspace.getConfiguration('gushenCompletion').get('muteWorkspaceSounds', true);
      if (mute) void configureWorkspaceSound();
    }
    if (event.affectsConfiguration('gushenCompletion.toolHome') || event.affectsConfiguration('gushenCompletion.executionMode')) {
      workspaceRegistry.invalidate();
      void refreshApiWorkspaces();
    }
  }) || { dispose() {} });
  const updateCenter = createUpdateCenter({ vscode, context, bridge, processClient,
    getTool: configuredToolFromSettings, loadedVersion: nexusBuild.version, loadedBuildId: nexusBuild.buildId,
    isBusy: () => activeToolRuns.size > 0 || apiServices.sourceUpdateInProgress(),
    restartToolHosts: () => apiServices.restartToolHosts([databaseStatusProcessClient]),
    setBusy: value => { applicationUpdateRunning = value; },
    refresh: () => projectCard?.refresh(),
    log: message => toolOutput().appendLine(message) });

  const refreshLocalWorkspaceViews = async () => {refreshToolData();apiServices.sourceTree.refresh();await refreshApiWorkspaces();projectCard.refresh();};
  const assistantClient = new ToolJsonClient({getTool:async()=>configuredToolFromSettings(),processClient});
  const selectWorkspace = (workspaceKey,options) => selection.select(workspaceKey || '',options);
  const {workspaceKeyFrom,projectMenuHandler,projectSourceHandler,projectToolHandler,projectDiagnosisHandler}=require('./api/project-actions');
  const {assertWorkspaceSaved,deleteWorkspace}=require('./workspace-delete');
  const selectedToolCommand = command => projectToolHandler({vscode,selectWorkspace,runTool,command});
  const projectMenu = command => projectMenuHandler({vscode,selectWorkspace,command});
  const projectAction=require('./api/project-actions');
  const sourceMenuAction = (legacyAction,apiCommand,fromOverview) => projectSourceHandler({
    vscode,selectWorkspace,legacyAction,apiCommand,fromOverview,
    onLegacyAction:(workspace,action)=>loadLegacyProjects().action(workspace,action),
  });
  context.subscriptions.push(
    ...['showProjectChecks','showProjectHistory','showProjectIndex'].map(command=>vscode.commands.registerCommand(`gushenCompletion.${command}`,async value=>{
      const workspace=await selectWorkspace(workspaceKeyFrom(value));
      if(!workspace)return;
      if(command==='showProjectChecks')return vscode.commands.executeCommand('gushenCompletion.runDoctor',workspace.workspaceKey);
      if(command==='showProjectIndex') {
        try {return await projectAction.showProjectIndex({vscode,workspace,client:assistantClient});}
        catch(error) {return vscode.window.showErrorMessage(`索引管理失败：${error.message}`);}
      }
      if(workspace.sourceMode && workspace.sourceMode!=='api')return loadLegacyProjects().action(workspace,'history');
      return projectAction.showProjectHistory({vscode,workspace});
    }))
  );
  referenceCatalog=new (require('./api/platform-reference').PlatformReferences)(apiServices, {
    getWorkspaces: () => workspaceRegistry.value?.workspaces || [],
    getToolHome: () => vscode.workspace.getConfiguration('gushenCompletion').get('toolHome', ''),
    getWorkspaceRoot: () => {
      const tool = configuredToolFromSettings();
      return tool?.toolHome ? workspaceRoot(tool.toolHome) : '';
    },
  });
  const { RuleDiagnosticsManager } = require('./rule-diagnostics');
  const { ImpactAssessmentPanel } = require('./impact-panel');
  const runM1Backend = async (workspaceKey, command, args = []) => {
    const tool = configuredToolFromSettings();
    if (!tool) throw new Error('请先配置 GuthonCodeTool 运行模式和本地数据目录');
    return processClient.request(tool, command, args, workspaceKey);
  };
  const impactPanel = new ImpactAssessmentPanel({
    vscode,
    runBackend: runM1Backend,
    log: (message) => toolOutput().appendLine(message),
  });
  const ruleDiagnostics = new RuleDiagnosticsManager({
    vscode,
    impactPanel,
    runBackend: runM1Backend,
    getWorkspace: async (key) => {
      const workspaces = await allWorkspaces();
      return workspaces.find((item) => item.workspaceKey === key) || selection.current();
    },
    onHealthChange: (key, health) => {
      projectOverview.provider.updateHealth(key, health);
      projectCard?.updateHealth?.(key, health);
    },
    log: (message) => toolOutput().appendLine(message),
  });
  onWorkspaceRefresh = (selected, workspaces) => {
    ruleDiagnostics.setActiveWorkspace(selected, workspaces);
    if (selected?.workspaceKey) {
      void ruleDiagnostics.refreshHealth(selected.workspaceKey, { workspace: selected, includeLint: false });
    }
  };
  context.subscriptions.push(vscode.languages.registerHoverProvider(editableSourceSelector,{
    async provideHover(document,position,token) {
      const range=document.getWordRangeAtPosition(position,/[$A-Za-z_][\w$]*(?:\.[A-Za-z_]\w*)+/);if(!range)return;
      const word=document.getText(range),version=document.version,language=document.languageId==='guthon-gss'?'java':document.languageId;
      const items=(await referenceCatalog.data(document)).filter(item=>item.apiPath===word&&item.language===language);
      if(!items.length || token?.isCancellationRequested || document.version!==version)return;
      const dialectSuffix = dialectDocumentationSuffix(referenceCatalog.dialectFilter(document));
      return new vscode.Hover(new vscode.MarkdownString(items.map(item=>'**'+item.signature+'**\n\n'+item.officialDocumentation).join('\n\n---\n\n') + dialectSuffix),range);
    }
  }));
  apiServices.setSelectWorkspace(selectWorkspace);
  require('./api/navigation').createApiNavigation({vscode,context,api:apiServices,selectWorkspace,getWorkspaces:allWorkspaces,getTool:configuredToolFromSettings,bridge,
    locateLegacy:(workspace,identity)=>loadLegacyProjects().locate(workspace,identity),
    legacyDefinitions:(workspace,target,document)=>loadLegacyProjects().procedureDefinitionUris(workspace,target,document),
    legacyAction:(workspace,action)=>loadLegacyProjects().action(workspace,action),
    legacySourceAction:(action,item)=>loadLegacyProjects().sourceMenuAction(action,item)});
  void refreshApiWorkspaces().catch(error=>vscode.window.showErrorMessage(`API 工作区初始化失败：${error.message}`));
  function svnAction(action) {
    return async (value, explicitPath, remote) => {
      try {
        const uri = value?.resourceUri || value;
        const key = workspaceKeyFrom(value) || uri?.authority;
        const workspace = await selectWorkspace(key);
        const params = new URLSearchParams(uri?.query);
        const sourcePath = explicitPath || params.get('path');
        if (workspace?.sourceMode === 'svn') return await action(loadLegacyProjects(), workspace, sourcePath, remote, params, value);
      } catch (error) { return vscode.window.showErrorMessage(error.message); }
    };
  }
  const reviewSvnFile = action => svnAction((service, workspace, sourcePath, _remote, params) => {
    if (!sourcePath) return;
    const workingCopyId = params.get('workingCopyId');
    return service.review(workspace, action, { sourcePath, workingCopyIds: workingCopyId ? [workingCopyId] : undefined });
  });
  const reviewSvnChanges = action => svnAction((service, workspace, _path, _remote, _params, value) => {
    if (action === 'platform-save' && value?.guthonWorkingCopyIds === undefined) return service.action(workspace, 'upload');
    return service.review(workspace, action, { workingCopyIds: value?.guthonWorkingCopyIds, scopeLabel: value?.guthonLabel });
  });
  const databaseScmAction = action => async (...args) => {
    try { return await loadLegacyProjects().databaseScmAction(action, args); }
    catch (error) { return vscode.window.showErrorMessage(`谷神 DATABASE：${error.message}`); }
  };
  const databaseServices = {vscode, selectWorkspace, selection, getTool:configuredToolFromSettings, processClient, claimToolRun, refresh:refreshToolData};
  const toolCommands = [
    vscode.commands.registerCommand('gushenCompletion.openSvnDocument', async target => {
      try {
        const workspace = await selectWorkspace(target.workspaceKey);
        if (workspace?.sourceMode !== 'svn') throw new Error('请选择 SVN 项目');
        return await loadLegacyProjects().virtualFs.open(target);
      } catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.openLocalPageEditor', async target => {
      try {
        const workspace=await selectWorkspace(target.workspaceKey);
        if(workspace?.sourceMode!=='svn')throw new Error('请选择 SVN 项目');
        return await loadLegacyProjects().editSvnPage(workspace,target.object);
      } catch(error) {return vscode.window.showErrorMessage(error.message);}
    }),
    vscode.commands.registerCommand('gushenCompletion.syncLegacySourceNode',async item=>{
      try {
        const workspace=await selection.current();
        if(!workspace || !['svn','database'].includes(workspace.sourceMode))throw new Error('请选择当前项目的源码节点');
        return await loadLegacyProjects().updateNode(workspace,item);
      } catch(error){return vscode.window.showErrorMessage(error.message);}
    }),
    vscode.commands.registerCommand('gushenCompletion.resolveSvnSourceConflict',async item=>{
      try {return await loadLegacyProjects().resolveSvnSourceConflict(item);}
      catch(error){return vscode.window.showErrorMessage(error.message);}
    }),
    vscode.commands.registerCommand('gushenCompletion.showSvnSourceInheritance',async item=>{
      try {return await loadLegacyProjects().sourceMenuAction('inheritance',item);}
      catch(error){return vscode.window.showErrorMessage(error.message);}
    }),
    vscode.commands.registerCommand('gushenCompletion.openDatabaseWorkcopy', async item => {
      try { return await loadLegacyProjects().openWorkcopy(item); }
      catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.handleExcludedDatabaseSource', async item => {
        if (item?.kind !== 'legacy-database-object') return databaseScmAction('diff')(item);
        try { return await loadLegacyProjects().openWorkcopy(item, true); }
        catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.showDatabaseWorkcopyDiff', async item => {
      try { return await loadLegacyProjects().openWorkcopy(item,true); }
      catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.resolveDatabaseSourceConflict', async (...args) => {
      const [item] = args;
      if (item?.kind !== 'legacy-database-object') return databaseScmAction('merge')(...args);
      try {
        const workspace = await selection.current();
        if (workspace?.sourceMode !== 'database' || workspace.workspaceKey !== item.workspace?.workspaceKey
            || workspace.root !== item.workspace?.root) throw new Error('当前项目已切换，请重新选择源码');
        return await loadLegacyProjects().resolveDatabaseMerge(workspace, item.record);
      } catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.verifyDatabaseScm', databaseScmAction('verify')),
    vscode.commands.registerCommand('gushenCompletion.refreshDatabaseScm', databaseScmAction('refresh')),
    vscode.commands.registerCommand('gushenCompletion.showDatabaseScmDiff', databaseScmAction('diff')),
    vscode.commands.registerCommand('gushenCompletion.openDatabaseChangeInNexus', databaseScmAction('open')),
    vscode.commands.registerCommand('gushenCompletion.showDatabaseRawPageDiff', async () => {
      try { return await loadLegacyProjects().showDatabaseRawPageDiff(); }
      catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.uploadDatabaseScm', databaseScmAction('upload')),
    vscode.commands.registerCommand('gushenCompletion.uploadAllDatabaseScm', databaseScmAction('upload-all')),
    vscode.commands.registerCommand('gushenCompletion.stageDatabaseScm', databaseScmAction('stage')),
    vscode.commands.registerCommand('gushenCompletion.unstageDatabaseScm', databaseScmAction('unstage')),
    vscode.commands.registerCommand('gushenCompletion.restageDatabaseScm', databaseScmAction('stage')),
    vscode.commands.registerCommand('gushenCompletion.revertDatabaseScm', databaseScmAction('revert')),
    vscode.commands.registerCommand('gushenCompletion.showDatabaseProcedureCallers', async item => {
      try { return await loadLegacyProjects().sourceMenuAction('references',item); }
      catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.openLegacyDocument', async item => {
      try { return await loadLegacyProjects().openLocal(item); }
      catch (error) { return vscode.window.showErrorMessage(error.message); }
    }),
    vscode.commands.registerCommand('gushenCompletion.saveSvnToGuthon', reviewSvnChanges('platform-save')),
    vscode.commands.registerCommand('gushenCompletion.revertSvnChanges', reviewSvnChanges('revert')),
    vscode.commands.registerCommand('gushenCompletion.showSvnDiff', svnAction((service, workspace, sourcePath, remote) => service.diff(workspace, sourcePath, { remote }))),
    vscode.commands.registerCommand('gushenCompletion.openSvnConflictMerge', svnAction((service, workspace, sourcePath) => service.conflict(workspace, sourcePath))),
    vscode.commands.registerCommand('gushenCompletion.openSvnChangeInNexus', svnAction((service, w, _path, _remote, params) => service.openSvnChange(w,params.get('path'),params))),
    vscode.commands.registerCommand('gushenCompletion.revertSingleSvnChange', reviewSvnFile('revert')),
    vscode.commands.registerCommand('gushenCompletion.saveSelectedSvnNexusChanges', reviewSvnFile('platform-save')),
    vscode.commands.registerCommand('gushenCompletion.markSvnConflictResolved', svnAction((service, w, path) => path && service.resolveConflict(w,path))),
    vscode.commands.registerCommand('gushenCompletion.updateAllSvnChanges', svnAction((service, workspace, _path, _remote, params, value) => {
      const workingCopyId = params.get('workingCopyId');
      return service.updateRemote(workspace, '', value?.guthonWorkingCopyIds ?? (workingCopyId ? [workingCopyId] : undefined));
    })),
    vscode.commands.registerCommand('gushenCompletion.updateSingleSvnChange',svnAction((service,w,path,_remote,params)=>
      path && service.updateRemote(w,path,[params.get('workingCopyId')].filter(Boolean)))),
    vscode.commands.registerCommand('gushenCompletion.showSvnHistory', svnAction((service, w, path) => path && service.history(w,path))),
    vscode.commands.registerCommand('gushenCompletion.showSvnRawDiff', svnAction((service, w, path) => path && service.diff(w,path,{raw:true}))),
    vscode.commands.registerCommand('gushenCompletion.searchProjects',()=>projectOverview.provider.search()),
    vscode.commands.registerCommand('gushenCompletion.refreshProjects',async()=>{workspaceRegistry.invalidate();await refreshApiWorkspaces();}),
    vscode.commands.registerCommand('gushenCompletion.openProjectConfiguration',async(value='')=>{
      const tool=configuredToolFromSettings();if(!tool)return vscode.window.showErrorMessage('请先设置本地数据目录');
      const key=workspaceKeyFrom(value);
      const names=['guthon.json','products.yaml','projects.yaml','sync.yaml','datasource.yaml','source-tables.yaml','database-testing.yaml'];
      const files=names.map(name=>({label:name,file:path.join(tool.toolHome,'config',name)})).filter(item=>fs.existsSync(item.file));
      if(!files.length)return vscode.window.showErrorMessage('当前数据目录没有可检查的配置文件');
      const preferred=key.startsWith('products.')?'products.yaml':key.startsWith('projects.')?'projects.yaml':'';
      files.sort((a,b)=>Number(b.label===preferred)-Number(a.label===preferred));
      const selected=files.length===1?files[0]:await vscode.window.showQuickPick(files,{title:'检查当前工作空间配置',placeHolder:'修复后点击项目总览的刷新按钮'});
      if(selected)await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(selected.file)),{preview:false});
    }),
    vscode.commands.registerCommand('gushenCompletion.switchWorkspace',async(value='')=>{
      try {
        const key=typeof value==='string'?value:value?.workspaceKey || '';
        const diagnostic=key && projectOverview.provider.snapshot.configErrors.find(item=>item.workspaceKey===key);
        if(diagnostic)return await selection.inspectDiagnostic(key);
        return await selection.select(key,{switchWindow:true});
      }
      catch(error) {return vscode.window.showErrorMessage(`工作区切换失败：${error.message}`);}
    }),
    vscode.commands.registerCommand('gushenCompletion.projectMenuOpenCheckout',projectMenu('openApiCheckout')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuSourceConnection',sourceMenuAction('connection','configureApiSource')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuSourceScope',sourceMenuAction('scope','selectApiSystems')),
    vscode.commands.registerCommand('gushenCompletion.updateOverviewProjectSource',sourceMenuAction('pull','pullApiSource',true)),
    vscode.commands.registerCommand('gushenCompletion.uploadOverviewProjectSource',sourceMenuAction('upload','uploadApiSource',true)),
    ...['manageDatabaseProxies','selectDatabaseProxy'].map(command =>
      vscode.commands.registerCommand(`gushenCompletion.${command}`, async () => {
        try {
          const tool = configuredToolFromSettings();
          if (!tool) throw new Error('请先设置本地数据目录');
          const project = command === 'selectDatabaseProxy';
          const workspace = project ? await selection.current() : undefined;
          if (project && !workspace) throw new Error('请先选择当前项目');
          const client = new ToolJsonClient({getTool:() => tool, processClient});
          const {configureDatabaseProxy} = require('./database-proxy');
          await configureDatabaseProxy(vscode.window, workspace, async payload => {
            if (tool.toolHome !== configuredToolFromSettings()?.toolHome ||
                (project && (await selection.current())?.workspaceKey !== workspace.workspaceKey)) {
              throw new Error('当前项目或数据目录已切换，请重新打开数据库代理设置');
            }
            const saved = await client.run(workspace?.workspaceKey || '', 'workspace-source-settings', [], payload);
            if (['proxy-select','proxy-delete','proxy-save'].includes(payload.action)) {
              refreshToolData();
              await refreshApiWorkspaces();
            }
            return saved;
          });
        } catch (error) { return vscode.window.showErrorMessage('数据库代理设置失败 · ' + error.message); }
      })),
    vscode.commands.registerCommand('gushenCompletion.configureSourceUpload', async value => {
      try {
        const tool = configuredToolFromSettings();
        const workspace = await selection.current();
        if (!tool || !workspace) throw new Error('请先选择当前项目');
        const requested = workspaceKeyFrom(value);
        if (requested && requested !== workspace.workspaceKey) throw new Error('当前项目已切换，请重新打开上传开关');
        const assertScope = async () => {
          const current = await selection.current();
          if (configuredToolFromSettings()?.toolHome !== tool.toolHome || current?.workspaceKey !== workspace.workspaceKey
              || current.root !== workspace.root || current.sourceMode !== workspace.sourceMode) {
            throw new Error('当前项目已切换，请重新打开上传开关');
          }
        };
        await assertScope();
        const { configureSourceUpload } = require('./workspace-source-upload');
        const client = new ToolJsonClient({ getTool: () => tool, processClient });
        if (!await configureSourceUpload({ vscode, workspace, assertScope,
            request: payload => client.run(workspace.workspaceKey, 'workspace-source-settings', [], payload) })) return;
        refreshToolData();
        await refreshApiWorkspaces();
        return vscode.window.showInformationMessage(`${workspace.displayName} · 源码上传设置已保存`);
      } catch (error) { return vscode.window.showErrorMessage(`源码上传设置失败：${error.message}`); }
    }),
    vscode.commands.registerCommand('gushenCompletion.projectMenuConfigureDatabaseDiagnosis',projectMenu('configureDatabaseDiagnosis')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuReferenceSettings',projectMenu('configureReferenceAssets')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuCheckSystemMenu',projectMenu('showApiSystemMenu')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuSyncModuleParameters',projectMenu('syncModuleParameters')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuSyncPlatformReferences',projectMenu('syncPlatformReferences')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuLogout',projectMenu('logoutApiSource')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuSvnScope',sourceMenuAction('svn-scope')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuSvnRemote',sourceMenuAction('svn-remote')),
    vscode.commands.registerCommand('gushenCompletion.projectMenuSvnLoginCache',sourceMenuAction('svn-login-cache')),
    vscode.commands.registerCommand('gushenCompletion.configureProject', async value => {
      try {
        const workspace=await selectWorkspace(workspaceKeyFrom(value));
        if(!workspace)return;
        if(workspace.sourceMode && workspace.sourceMode!=='api') {
          if(workspace.configuration?.format==='unified') {
            const document=await vscode.workspace.openTextDocument(vscode.Uri.file(workspace.configuration.path));
            return await vscode.window.showTextDocument(document,{preview:true});
          }
          return await vscode.commands.executeCommand('gushenCompletion.openProjectConfiguration',workspace.workspaceKey);
        }
        return await projectAction.showConfiguration({vscode,client:assistantClient,workspace});
      } catch(error) {return vscode.window.showErrorMessage(`项目设置失败：${error.message}`);}
    }),
    vscode.commands.registerCommand('gushenCompletion.showProjectActions', async () => {
      try {return await require('./api/project-actions').showProjectActions({vscode,getWorkspaces:scopedWorkspaces,bridge});}
      catch(error) {return vscode.window.showErrorMessage(`项目操作失败：${error.message}`);}
    }),
    vscode.commands.registerCommand('gushenCompletion.openOnboarding', () => onboarding.open()),
    vscode.commands.registerCommand('gushenCompletion.showDiagnosisHistory', async (workspaceValue = '') => {
      try {
        const key = workspaceKeyFrom(workspaceValue);
        const selected = await selectWorkspace(key);
        if (!selected) return;
        const {showDiagnosisHistory} = require('./diagnosis-history-view');
        return await showDiagnosisHistory({vscode, client: assistantClient, workspaceKey: selected.workspaceKey});
      } catch (error) {return vscode.window.showErrorMessage(`诊断历史读取失败：${error.message}`);}
    }),
    vscode.commands.registerCommand('gushenCompletion.showPullHistory', async (workspaceKey = '') => {
      try {
        const selected = await selectWorkspace(typeof workspaceKey === 'string' ? workspaceKey : workspaceKey?.guthonWorkspaceKey || workspaceKey?.workspaceKey || '');
        if (!selected) return;
        const {showPullHistory} = require('./pull-history-view');
        return await showPullHistory({vscode,client:assistantClient,workspaceKey:selected.workspaceKey,workspaceRoot:selected.root});
      } catch (error) {return vscode.window.showErrorMessage(`拉取历史读取失败：${error.message}`);}
    }),
    ...['archive', 'restore'].map((action) => vscode.commands.registerCommand(
      `gushenCompletion.${action}PullHistory`, async (workspaceValue = '') => {
        try {
          const key = typeof workspaceValue === 'string' ? workspaceValue : workspaceValue?.guthonWorkspaceKey || workspaceValue?.workspaceKey || '';
          const selected = await selectWorkspace(key);
          if (!selected) return;
          const {maintainPullHistory} = require('./pull-history-view');
          return await maintainPullHistory({vscode,client:assistantClient,workspaceKey:selected.workspaceKey,action});
        } catch (error) {return vscode.window.showErrorMessage(`拉取历史维护失败：${error.message}`);}
      }
    )),
    vscode.commands.registerCommand('gushenCompletion.selectExecutionMode', async (value = false) => {
      const selectEntry=value===true;
      const config = vscode.workspace.getConfiguration('gushenCompletion');
      const currentMode = normalizeExecutionMode(config.get('executionMode', 'packaged'));
      const selected = await pickExecutionMode(currentMode, selectEntry);
      if (!selected) return;
      const folders = localWorkspaceFolders();
      const toolHome = windowToolHome(config, folders);
      const selectingPackagedForWindow = !selectEntry && selected.value === 'packaged' && (!toolHome || currentMode !== 'packaged');
      const directory = selectingPackagedForWindow ? toolHome || workspaceSetupCard(folders, toolHome).directory : '';
      const packagedPath = directory && packagedToolInDirectory(directory);
      const selection = await configuredRuntime(config, selected.value, {
        ...runtimeSelectionOptions(selected.value, selectEntry),
        ...(selectingPackagedForWindow ? { packagedPath, selectPackaged: !packagedPath } : {}),
        prepareScript: true, scriptStorageRoot: context.globalStorageUri.fsPath,
      });
      if (!selection) return;
      const runtime = selection.runtime;
      if (!selectEntry) selection.configuration.executionMode = runtime.mode;
      const extraHosts = [databaseStatusProcessClient];
      const runtimeChanged = currentMode !== runtime.mode || Object.entries(selection.configuration)
        .some(([key, value]) => key !== 'executionMode' && config.get(key, '') !== value)
        || apiServices.hasDifferentBackend(selection.version, extraHosts);
      if (runtimeChanged && !await apiServices.restartToolHosts(extraHosts)) {
        return vscode.window.showInformationMessage('ToolHost 正在处理请求，运行方式未更改。请等待当前任务完成后再切换。');
      }
      await applyRuntimeSelection(config, selection, folders?.length ? vscode.ConfigurationTarget.Workspace : undefined);
      if (toolHome) {
        const metadata = typeof runtimeMetadata === 'function' ? runtimeMetadata({ ...runtime, toolHome }) : {};
        writeRuntimeDescriptor({ ...runtime, toolHome }, runtimeChanged
          ? { nexusVersion: metadata.nexusVersion, toolVersion: selection.version } : metadata);
      }
      if (runtimeChanged && toolHome && bridge.isRunning()) await bridge.restart({ ...runtime, toolHome });
      refreshToolData();
      apiServices.sourceTree.refresh();
      await refreshApiWorkspaces();
      return vscode.window.showInformationMessage(selectEntry ? '已更新当前入口' : `已切换为${selected.label}`);
    }),
    vscode.commands.registerCommand('gushenCompletion.restartDevelopmentToolHost', async () => {
      const mode = normalizeExecutionMode(vscode.workspace.getConfiguration('gushenCompletion').get('executionMode', 'packaged'));
      if (mode !== 'source-development') {
        return vscode.window.showInformationMessage('此命令仅用于开发模式');
      }
      if (!await apiServices.restartToolHosts()) {
        return vscode.window.showInformationMessage('开发 ToolHost 仍在处理请求，请完成后重试');
      }
      if (bridge.isRunning()) {
        const currentTool = configuredToolFromSettings();
        if (currentTool) await bridge.restart(currentTool);
      }
      refreshToolData();
      await refreshApiWorkspaces();
      return vscode.window.showInformationMessage('开发 ToolHost 已切换到当前源码');
    }),
    vscode.commands.registerCommand('gushenCompletion.selectUpdateSource', async () => {
      const config = vscode.workspace.getConfiguration('gushenCompletion');
      if (normalizeExecutionMode(config.get('executionMode', 'packaged')) === 'source-development') {
        return vscode.window.showInformationMessage('开发模式从当前 developmentRoot 本地源码构建插件；发行和调试模式可选择 GitHub/Gitee。');
      }
      const current = config.get('updateSource', 'gitee');
      const selected = await vscode.window.showQuickPick(
        Object.entries(UPDATE_SOURCES).map(([value, provider]) => ({
          label: provider.label,
          description: value === current ? '当前更新源' : '',
          value,
        })),
        { title: '选择 GuthonCodeTool 更新源' }
      );
      if (!selected || selected.value === current) return;
      await config.update('updateSource', selected.value, vscode.ConfigurationTarget.Global);
      refreshToolData();
      return vscode.window.showInformationMessage(`GuthonCodeTool 更新源已切换为 ${selected.label}`);
    }),
    vscode.commands.registerCommand('gushenCompletion.checkToolUpdate', () => updateCenter.open()),
    vscode.commands.registerCommand('gushenCompletion.checkSourceHelper', () =>
      require('./api/mcp-check').showSourceHelper({vscode,getTool:configuredToolFromSettings})),
    vscode.commands.registerCommand('gushenCompletion.rollbackToolUpdate', async () => {
      const settings = () => vscode.workspace.getConfiguration('gushenCompletion');
      const isBusy = () => activeToolRuns.size > 0 || apiServices.sourceUpdateInProgress();
      if (isBusy()) {
        return vscode.window.showWarningMessage('当前有 GuthonCodeTool 或源码操作正在执行，请完成后再回退');
      }
      if (applicationUpdateRunning) {
        return vscode.window.showInformationMessage('GuthonCodeTool 更新或回退正在执行，本次点击已忽略');
      }
      const storageRoot = context.globalStorageUri.fsPath;
      const state = readUpdateState(storageRoot);
      const rollbackPath = resolvePackagedTool(state.previousPath || '');
      if (!rollbackPath || !state.previousVersion) {
        return vscode.window.showInformationMessage('暂无可回退的 GuthonCodeTool 版本');
      }
      const config = settings();
      const currentPath = config.get('toolPath', '');
      const toolHome = windowToolHome(config, localWorkspaceFolders());
      if (normalizeExecutionMode(config.get('executionMode', 'packaged')) !== 'packaged'
          || (state.activePath && currentPath !== state.activePath)) {
        return vscode.window.showWarningMessage('请先切换到发行模式，并核对当前入口是否与上次更新的应用一致');
      }
      const assertCurrent = () => {
        const latest = settings();
        if (normalizeExecutionMode(latest.get('executionMode', 'packaged')) !== 'packaged'
            || latest.get('toolPath', '') !== currentPath
            || windowToolHome(latest, localWorkspaceFolders()) !== toolHome) {
          throw new Error('运行配置已改变，请重新确认回退入口');
        }
        if (isBusy()) throw new Error('当前工具或源码操作正在执行，请完成后再回退');
      };
      const confirmed = await vscode.window.showWarningMessage(
        `确认回退到 GuthonCodeTool ${state.previousVersion}？`,
        { modal: true },
        '回退'
      );
      if (confirmed !== '回退') return false;
      if (applicationUpdateRunning) return vscode.window.showInformationMessage('正在更新或回退，请稍后再试');
      applicationUpdateRunning = true;
      let bridgeWasRunning = false;
      try {
        const warning = await withUpdateLock(storageRoot, async () => {
          assertCurrent();
          await rollbackPackagedTool({ storageRoot, extensionPath: context.extensionPath, state, currentPath,
            stopTool: async () => {
              assertCurrent();
              bridgeWasRunning = bridge.isRunning();
              await stopForComponentChange({ bridge, home: toolHome, assertCurrent,
                restartToolHosts: () => apiServices.restartToolHosts([databaseStatusProcessClient]) });
            },
            selectToolPath: toolPath => {
              assertCurrent();
              const target = settings();
              return target.update('toolPath', toolPath, runtimeConfigurationTarget(target, 'toolPath', vscode.ConfigurationTarget));
            },
          });
          const tool = { mode: 'packaged', toolPath: rollbackPath, toolHome, toolVersion: state.previousVersion };
          refreshToolData();
          try {
            apiServices.sourceTree.refresh();
            if (toolHome) writeRuntimeDescriptor(tool, runtimeMetadata(tool));
            if (bridgeWasRunning) bridge.start(tool);
            await refreshApiWorkspaces();
          } catch (error) {
            return `应用已回退，但运行状态刷新失败：${error.message}`;
          }
        });
        if (warning) return vscode.window.showWarningMessage(warning);
        return vscode.window.showInformationMessage(`GuthonCodeTool 已回退到 ${state.previousVersion}`);
      } catch (error) {
        return vscode.window.showErrorMessage(`GuthonCodeTool 回退失败：${error.message}`);
      } finally {
        applicationUpdateRunning = false;
        if (bridgeWasRunning && !bridge.isRunning()) {
          try {
            const currentTool = configuredToolFromSettings();
            if (currentTool) bridge.start(currentTool);
          } catch (error) {
            toolOutput().appendLine(`Bridge 需手动重启：${error.message}`);
          }
        }
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.syncTeamRules', async () => {
      if (!vscode.workspace.isTrusted) return vscode.window.showErrorMessage('请先信任当前工作区，再同步团队规则');
      const tool = configuredToolFromSettings();
      if (!tool) return vscode.window.showInformationMessage('请先在 Nexus 初始化或连接当前工作空间');
      try {
        const config = await processClient.request(tool, 'configuration-info');
        if (config?.ok !== true || config.initialized !== true || config.mode !== 'unified') {
          throw new Error('当前数据目录需要可用的统一工作空间配置');
        }
        return await syncWorkspaceTeamRules(tool, { runTool, state: context.globalState });
      } catch (error) {
        return vscode.window.showErrorMessage(`团队规则同步失败：${error.message}`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.setupTool', async (action, workspaceKey) => {
      const config = vscode.workspace.getConfiguration('gushenCompletion');
      const previousToolHome = config.get('toolHome', '');
      const folders = localWorkspaceFolders();
      const toolHome = windowToolHome(config, folders);
      const reconnect = action === 'reconnect';
      const currentTool = reconnect ? configuredToolFromSettings() : undefined;
      if (reconnect && (!currentTool || typeof workspaceKey !== 'string' || !workspaceKey)) {
        return vscode.window.showErrorMessage('请先选择可用的工具入口和需要重新连接的 API 项目');
      }
      let setup;
      const output = toolOutput();
      const reportSetup = message => output.appendLine(`[工作空间] ${message}`);
      try {
        const target = !reconnect && action !== 'browse' && (action === 'current' || !hasWorkspaceConfigFiles(toolHome))
          ? workspaceSetupCard(folders, toolHome) : undefined;
        if (target?.openDevelopmentRoot) {
          reportSetup(`当前打开的是数据目录 ${target.directory}，请打开开发目录 ${target.workspaceRoot}`);
          return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target.workspaceRoot), { forceReuseWindow: true });
        }
        setup = await prepareWorkspaceSetup(config, vscode.window, {
          toolHome, directory: target?.directory, workspaceDirectory: target?.workspaceDirectory,
          browse: action === 'browse', existingOnly: reconnect,
        });
        if (setup && setup.mode !== 'refresh') {
          reportSetup(`核对数据目录 · ${setup.toolHome}`);
          const configDirectory = path.join(setup.toolHome, 'config');
          for (const directory of [setup.toolHome, configDirectory]) {
            const stat = fs.statSync(directory, { throwIfNoEntry: false });
            if (stat && !stat.isDirectory()) throw new Error(`目录已被文件占用：${directory}`);
          }
          const developmentRoot = workspaceRoot(setup.toolHome, setup.workspaceDirectory);
          reportSetup(`开发目录 · ${developmentRoot}`);
        }
      } catch (error) {
        reportSetup(`目录预检失败：${error.message}`);
        return vscode.window.showErrorMessage(error.message);
      }
      if (!setup) return;
      if (setup.mode === 'refresh') return refreshLocalWorkspaceViews();
      const binding = config.inspect?.('executionMode');
      const reuseSelection = setup.workspaceDirectory &&
        (binding?.workspaceFolderValue !== undefined || binding?.workspaceValue !== undefined);
      const selected = reconnect ? { runtime: currentTool, configuration: {} }
        : await initializationRuntime(config, setup.toolHome, context.globalStorageUri?.fsPath, reuseSelection, reportSetup);
      if (!selected) return;
      const tool = { ...selected.runtime, toolHome: setup.toolHome, env: installedToolEnvironment(setup.toolHome) };
      reportSetup(tool.mode === 'script'
        ? `实际调试入口 · pyz ${tool.toolEntry} · Python ${tool.toolPath}`
        : `实际运行入口 · ${tool.toolEntry || tool.toolPath}`);
      let workspaces, entry, localSetup = false;
      if (setup.mode === 'switch') {
        try {
          const result = await processClient.request(tool, 'workspaces');
          if (result?.ok !== true || !Array.isArray(result.workspaces)) {
            throw new Error('工作区列表无效：缺少 ok=true 或 workspaces 数组');
          }
          workspaces = result.workspaces;
          if (reconnect) {
            const project = workspaces.find(item => item.workspaceKey === workspaceKey && (item.sourceMode || 'api') === 'api');
            if (!project) throw new Error('所选数据目录没有登记当前 API 项目');
            for (const directory of [project.checkoutPath, project.contextDir]) {
              if (typeof directory !== 'string' || !path.isAbsolute(directory) || !fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
                throw new Error(`原项目的源码或项目数据目录不可用：${directory || project.name || workspaceKey}`);
              }
            }
            const status = await processClient.request(tool, 'api', ['status', '--stdin'], workspaceKey, { summaryOnly: true, changesOnly: true });
            if (status?.ok !== true || status.workspaceKey !== workspaceKey) throw new Error('无法确认原 API 项目的本地状态');
          }
        } catch (error) {
          reportSetup(`读取已有工作空间失败：${error.message}`);
          return vscode.window.showErrorMessage(`读取已有工作空间失败：${error.message}`);
        }
      } else {
        if (!vscode.workspace.isTrusted) {
          return vscode.window.showErrorMessage('请先信任当前工作区，再初始化团队规则和开发门禁。');
        }
        const args = [];
        if (setup.workspaceDirectory && setup.workspaceDirectory !== 'var') {
          try {
            const capabilities = await processClient.request(tool, 'configuration-info');
            if (!path.isAbsolute(capabilities?.workspaceRoot || '')) {
              throw new Error('所选 GuthonCodeTool 后端版本不支持自定义开发目录');
            }
          } catch (error) {
            reportSetup(`无法初始化当前开发目录：${error.message}`);
            await vscode.window.showErrorMessage(`无法初始化当前开发目录：${error.message}`);
            return;
          }
          args.push('--workspace-directory', setup.workspaceDirectory);
        }
        const setupRoot=workspaceRoot(setup.toolHome, setup.workspaceDirectory);
        if (projectCard?.askEntry) {
          try {
            const saved=context.globalState.get(teamSourceKey(tool.toolHome));
            const requirements=setupRequirements(setupRoot,saved || process.env.GUTHON_TEAM_MARKETPLACE_URL);
            entry=await projectCard.askEntry({kind:'initialize',root:setupRoot,home:tool.toolHome,
              runtime:tool.toolEntry ? `${tool.toolEntry} · ${tool.toolPath}` : tool.toolPath,
              source:requirements.source,allowLocal:requirements.allowLocal});
            if(!entry)return;
            entry.bundleId=requirements.report?.bundleId;
            if(!vscode.workspace.isTrusted || config.get('toolHome','')!==previousToolHome ||
                JSON.stringify(localWorkspaceFolders())!==JSON.stringify(folders) || hasWorkspaceConfigFiles(tool.toolHome)) {
              throw new Error('当前目录、信任状态或数据配置已变化，请重新核对后连接');
            }
          } catch(error) {return vscode.window.showErrorMessage(error.message);}
        }
        const completed = await syncWorkspaceTeamRules(tool, { runTool, state: context.globalState, extraArgs: args,
          confirm: !entry, entry, setupRoot, request: command => processClient.request(tool, command) });
        if (!completed) return;
        localSetup = completed.local === true;
        if (!vscode.workspace.isTrusted || config.get('toolHome', '') !== previousToolHome ||
            JSON.stringify(localWorkspaceFolders()) !== JSON.stringify(folders)) {
          return vscode.window.showErrorMessage('当前窗口的目录或信任状态已变化，请重新连接已初始化的开发目录');
        }
      }
      try {
        if (reconnect) {
          const activeTool = configuredToolFromSettings();
          if (!activeTool || ['toolHome','toolPath','toolEntry','mode'].some(key => activeTool[key] !== currentTool[key])) {
            throw new Error('当前运行入口或本地数据目录已更改，请重新连接');
          }
        }
        if (previousToolHome !== tool.toolHome) {
          await apiServices.reset();
          await processClient.stop();
          selection.clear();
          refreshGeneration++;
          projectCard?.invalidate();
        }
        const localBinding = folders?.length && (reconnect || setup.workspaceDirectory || !windowToolHome({get: () => tool.toolHome}, folders));
        const scope = localBinding ? vscode.ConfigurationTarget.Workspace : undefined;
        await applyRuntimeSelection(config, selected, scope);
        writeRuntimeDescriptor(tool, typeof runtimeMetadata === 'function' ? runtimeMetadata(tool) : undefined);
        const homeScope = runtimeConfigurationTarget(config, 'toolHome', vscode.ConfigurationTarget);
        await config.update('toolHome', tool.toolHome, homeScope === vscode.ConfigurationTarget.WorkspaceFolder ? homeScope : scope ?? homeScope);
        await configureWorkspaceSound();
      } catch (error) {
        reportSetup(`Nexus 保存工作空间配置失败：${error.message}`);
        return vscode.window.showErrorMessage(`Nexus 保存工作空间配置失败：${error.message}`);
      }
      if (bridge.isRunning() && previousToolHome !== tool.toolHome) await bridge.restart(tool);
      if (reconnect) {
        workspaceRegistry.invalidate();
        try {
          await selection.select(workspaceKey, { switchWindow: true });
        } catch (error) {
          return vscode.window.showErrorMessage(`数据目录已连接，恢复项目选择失败：${error.message}`);
        }
      }
      await refreshLocalWorkspaceViews();
      if (!vscode.workspace.workspaceFolders?.length) {
        const next = await vscode.window.showInformationMessage(
          '数据目录已就绪。打开开发目录后即可添加或选择项目。', '打开开发目录'
        );
        if (next === '打开开发目录') {
          await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(workspaceRoot(tool.toolHome)), { forceReuseWindow: true });
        }
        return;
      }
      if (setup.mode === 'setup') {
        if (entry) {
          if (entry.proceed) return vscode.commands.executeCommand('gushenCompletion.addWorkspace');
          return vscode.window.showInformationMessage(localSetup ? '本地工具已初始化，团队规则尚未同步。' : '工具与团队规范已就绪。');
        }
        const next = await vscode.window.showInformationMessage(
          localSetup ? '本地工具已初始化，团队规则尚未同步。是否现在添加第一个项目？'
            : '工作区已初始化，团队规则和开发门禁已同步。是否现在添加第一个项目？',
          '立即添加',
          '稍后'
        );
        if (next === '立即添加') {
          return vscode.commands.executeCommand('gushenCompletion.addWorkspace');
        }
      }
      if (setup.mode === 'switch') {
        if (reconnect) return vscode.window.showInformationMessage(`已连接本地数据目录：${tool.toolHome}`);
        return vscode.window.showInformationMessage(`已读取 ${workspaces.length} 个工作区及其现有索引状态`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.addWorkspace', async () => {
      const tool = await configuredTool();
      if (!tool) return false;
      const scope=selection.syncScope(), revision=selection.revision;
      const unchanged=()=>scope===selection.syncScope() && revision===selection.revision;
      let request;
      try {
        const configuration = await processClient.request(tool, 'configuration-info');
        if (!unchanged()) throw new Error('工作空间已切换，请重新添加');
        request = await promptWorkspaceCreation(vscode.window, configuration, projectCard.askEntry);
        if (!unchanged() || !vscode.workspace.isTrusted) throw new Error('目录、项目选择或信任状态已变化，请核对后添加');
      } catch (error) {
        await vscode.window.showErrorMessage(`添加项目失败：${error.message}`);
        return false;
      }
      if (!request) return false;
      const {proceed, ...definition}=request;
      const created = await runTool(
        TOOL_COMMANDS.workspaceCreate,
        [],
        false,
        '',
        null,
        definition,
        tool
      );
      if (!created) return false;
      workspaceRegistry.invalidate();
      if(proceed) {
        try {
          if(!unchanged() || !vscode.workspace.isTrusted || created.ok!==true || !created.workspaceKey
              || created.workspace?.sourceMode!==definition.sourceMode || created.workspace.name!==definition.name
              || !created.workspace.root || !created.workspace.workspaceBinding?.digest) {
            throw new Error('当前窗口或创建回执无法核对');
          }
          const selected=await selection.select(created.workspaceKey,{switchWindow:true,created:created.workspace});
          if(!selected)throw new Error('创建期间本窗口已切换');
          await projectCard.focus();
          return true;
        } catch(error) {
          await refreshApiWorkspaces();
          await vscode.window.showWarningMessage(`已添加「${definition.name}」。${error.message}，请从项目列表选择原项目继续，无需重复创建。`);
          return true;
        }
      }
      await refreshApiWorkspaces();

      const nextStep = {
        api: '请选择新项目，配置平台地址并登录。',
        svn: '请选择新项目，在当前项目卡片填写 SVN 地址并登录，再选择同步范围。',
        database: '请选择新项目，在当前项目卡片填写主数据连接并登录，再选择同步范围。',
      }[definition.sourceMode];
      vscode.window.showInformationMessage(`已添加「${definition.name}」 · ${definition.sourceMode.toUpperCase()}。${nextStep}`);
      return true;
    }),
    vscode.commands.registerCommand('gushenCompletion.openProjectDirectory', async value => {
      try {
        const workspace = await selectWorkspace(workspaceKeyFrom(value));
        if (workspace) await vscode.commands.executeCommand('gushenCompletion.openWorkspace', workspace.root);
      } catch (error) {
        await vscode.window.showErrorMessage(`无法打开项目目录：${error.message}`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.migrateProjectDocs', async () => {
      try {
        const { migrateProjectDocs } = require('./project-docs-migration');
        return await migrateProjectDocs({ vscode, getTool: configuredToolFromSettings,
          getCurrentWorkspace: () => selection.current(), workspace: await selection.current() });
      } catch (error) {
        return vscode.window.showErrorMessage(`项目文档迁移未完成：${error.message}`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.changeWorkspaceSourceMode', async value => {
      const tool = configuredToolFromSettings();
      if (!tool) return;
      const client = new ToolJsonClient({getTool:()=>tool,processClient});
      const {changeWorkspaceSourceMode,upgradeLegacyConfiguration}=require('./workspace-source-mode');
      let workspace,sourceMode;
      try {
        workspace=await selectWorkspace(workspaceKeyFrom(value));
        if(!workspace)return;
        const config=await client.run('','configuration-info');
        const currentMode=workspace.sourceMode || 'api';
        const legacyConfig=config.mode==='legacy' && ['svn','database'].includes(currentMode);
        const allowed=legacyConfig?['api']:config.workspaceSourceModes;
        if(!Array.isArray(allowed) || !allowed.some(mode=>mode!==currentMode)) {
          return vscode.window.showInformationMessage('请先将配置升级到支持三种同步方式的版本');
        }
        sourceMode=await pickWorkspaceSourceMode(vscode.window,allowed,currentMode);
        if(!sourceMode)return;
        const assertReady=async()=>{
          if(configuredToolFromSettings()?.toolHome!==tool.toolHome)throw new Error('数据目录已切换，请重新选择项目');
          if(activeToolRuns.size || applicationUpdateRunning)throw new Error('请等待当前工具操作完成后再切换');
          assertWorkspaceSaved(vscode,workspace,apiServices.editorState,legacyProjects);
          if(apiServices.editorState.workspaces.has(workspace.workspaceKey))await apiServices.editorState.flush(workspace.workspaceKey);
        };
        if(legacyConfig) {
          const offlineClient=new ToolJsonClient({getTool:()=>tool});
          if(!await upgradeLegacyConfiguration({vscode,client:offlineClient,workspace,assertReady}))return;
          workspaceRegistry.invalidate();
          workspace=await selectWorkspace(workspace.workspaceKey);
          if(!workspace)return;
        }
        const result=await changeWorkspaceSourceMode({vscode,workspace,sourceMode,assertReady,
          request:payload=>client.run('',TOOL_COMMANDS.workspaceSourceMode,[],payload)});
        if(!result?.changed) {
          if(legacyConfig)await refreshLocalWorkspaceViews();
          return;
        }
        apiServices.editorState.workspaces.delete(workspace.workspaceKey);
        await refreshLocalWorkspaceViews();
        if(result.retained?.length) {
          return vscode.window.showWarningMessage(`已切换到 API。以下旧文件未能移入废纸篓，可在确认后手动清理：\n${result.retained.join('\n')}`,{modal:true});
        }
        return vscode.window.showInformationMessage(`「${workspace.name}」的同步方式已改为 ${sourceMode.toUpperCase()}${result.trashPaths ? '。请重新登录、选择范围，再点击“更新源码”。' : ''}`);
      } catch(error) {
        if (['WORKSPACE_MODE_MIGRATION_REQUIRED','WORKSPACE_API_RESET_PATH_INVALID'].includes(error.code)
            && workspace?.sourceMode === 'svn' && sourceMode === 'api') {
          const action = '复制迁移预检命令';
          const chosen = await vscode.window.showWarningMessage(error.message, action);
          if (chosen === action) {
            const powershell = process.platform === 'win32';
            const quote = value => powershell ? "'" + value.replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'";
            const args = toolArguments(tool, 'svn-api-migration', ['preflight'], workspace.workspaceKey);
            await vscode.env.clipboard.writeText((powershell ? '& ' : '') + [tool.toolPath, ...args].map(quote).join(' '));
          }
        } else {
          await vscode.window.showErrorMessage(`修改同步方式失败：${error.message}`);
        }
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.deleteWorkspace', async (workspaceValue) => {
      const tool=configuredToolFromSettings();
      if(!tool)return;
      const scope=selection.syncScope();
      let workspace;
      try {workspace=await selectWorkspace(workspaceKeyFrom(workspaceValue));}
      catch(error) {return vscode.window.showErrorMessage(`无法选择项目：${error.message}`);}
      if(!workspace)return;
      const client=new ToolJsonClient({getTool:()=>tool,processClient});
      return deleteWorkspace({vscode,workspace,
        request:payload=>client.run('',TOOL_COMMANDS.workspaceDelete,[],payload),
        assertSaved:()=>assertWorkspaceSaved(vscode,workspace,apiServices.editorState,legacyProjects),
        assertTool:()=>{
          if(configuredToolFromSettings()?.toolHome!==tool.toolHome)throw new Error('数据目录已切换，请重新预览删除范围');
        },
        refresh:()=>refreshDeletedWorkspace(workspace.workspaceKey,scope)});
    }),
    vscode.commands.registerCommand('gushenCompletion.configureDatabaseDiagnosis', databaseHandler(databaseServices)),
    vscode.commands.registerCommand('gushenCompletion.queryDatabaseDbx', databaseHandler(databaseServices, true)),
    vscode.commands.registerCommand('gushenCompletion.startBridge', async () => {
      const tool = await configuredTool();
      if (!tool) return;
      try {
        bridge.start(tool);
        bridgeOutput.show(true);
        const status = await bridge.waitForReady(tool.toolHome);
        const action = await vscode.window.showInformationMessage(`Guthon Bridge 已启动：http://127.0.0.1:${status.port}`, '复制配对令牌');
        if (action === '复制配对令牌') await vscode.env.clipboard.writeText(bridge.pairingToken(tool.toolHome));
      } catch (error) {
        return vscode.window.showErrorMessage(`Guthon Bridge 启动失败：${error.message}`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.stopBridge', async () => {
      if (!await bridge.stop()) return vscode.window.showInformationMessage('Guthon Bridge 未运行');
      return vscode.window.showInformationMessage('Guthon Bridge 已停止');
    }),
    vscode.commands.registerCommand('gushenCompletion.exportMarkdown', selectedToolCommand(TOOL_COMMANDS.exportMarkdown)),
    vscode.commands.registerCommand('gushenCompletion.exportSchema', selectedToolCommand(TOOL_COMMANDS.exportSchema)),
    vscode.commands.registerCommand('gushenCompletion.exportBillTypes', selectedToolCommand(TOOL_COMMANDS.exportBillTypes)),
    vscode.commands.registerCommand('gushenCompletion.exportSystemScripts', selectedToolCommand(TOOL_COMMANDS.exportSystemScripts)),
    vscode.commands.registerCommand('gushenCompletion.exportViews', selectedToolCommand(TOOL_COMMANDS.exportViews)),
    vscode.commands.registerCommand('gushenCompletion.runRuleLint', async (value = '', options = {}) => {
      try {
        const workspace = await selectWorkspace(workspaceKeyFrom(value));
        if (!workspace) return undefined;
        return await ruleDiagnostics.runWorkspaceLint(workspace.workspaceKey, {
          mode: options?.mode || 'full',
          target: options?.target || '',
          workspace,
        });
      } catch (error) {
        return vscode.window.showErrorMessage(`规范检查未完成：${error.message}`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.showProjectHealth', async (value = '', options) => {
      try {
        const workspace = await selectWorkspace(workspaceKeyFrom(value));
        if (!workspace) return undefined;
        return await ruleDiagnostics.showProjectHealth(workspace.workspaceKey, { workspace, report:options?.report===true });
      } catch (error) {
        return vscode.window.showErrorMessage(`项目健康状态读取失败：${error.message}`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.openImpactAssessment', async (value = '', options = {}) => {
      try {
        const workspace = await selectWorkspace(workspaceKeyFrom(value));
        if (!workspace) return undefined;
        return await impactPanel.open(workspace, options);
      } catch (error) {
        return vscode.window.showErrorMessage(`影响评估打开失败：${error.message}`);
      }
    }),
    vscode.commands.registerCommand('gushenCompletion.runDoctor', async (workspaceValue = '') => {
      const workspaceKey = typeof workspaceValue === 'string' ? workspaceValue : workspaceValue?.guthonWorkspaceKey || '';
      const release = claimToolRun(TOOL_COMMANDS.doctor, workspaceKey);
      if (!release) return;
      try {
        const tool = await configuredTool({writeDescriptor: false});
        if (!tool) return;
        const signature = () => {
          const settings = vscode.workspace.getConfiguration('gushenCompletion');
          return JSON.stringify(['executionMode', 'toolHome', 'toolPath', 'developmentRoot', 'scriptPythonPath', 'scriptToolPath']
            .map(key => settings.get(key, '')));
        };
        const runtime = signature(), {showEnvironmentCheck} = require('./environment-check');
        return await showEnvironmentCheck({vscode, workspaceKey,
          client: new ToolJsonClient({getTool: async () => tool, processClient}),
          isCurrent: () => signature() === runtime});
      } catch (error) { return vscode.window.showErrorMessage(`环境检查未完成：${error.message}`); }
      finally { release(); }
    }),
    vscode.commands.registerCommand('gushenCompletion.runDiagnosis', projectDiagnosisHandler({vscode,selectWorkspace,runTool,command:TOOL_COMMANDS.diagnose})),
    vscode.commands.registerCommand('gushenCompletion.expandProjectSource', async () => {
      return vscode.commands.executeCommand('gushenCompletion.sourceView.focus');
    }),
    vscode.commands.registerCommand('gushenCompletion.openWorkspace', (workspaceRoot) =>
      vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(workspaceRoot))),
    vscode.commands.registerCommand('gushenCompletion.refreshToolView', async () => {
      await refreshLocalWorkspaceViews();
    }),
    vscode.commands.registerCommand('gushenCompletion.editConfig', async (filename) => {
      const toolHome = windowToolHome(vscode.workspace.getConfiguration('gushenCompletion'), localWorkspaceFolders());
      if (!toolHome) return vscode.window.showErrorMessage('请先执行 “Guthon Nexus: 设置/切换工作空间”');
      const file = path.join(toolHome, 'config', filename);
      if (!fs.existsSync(file)) return vscode.window.showErrorMessage(`配置文件不存在：${file}。请先执行 “Guthon Nexus: 设置/切换工作空间”`);
      return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
    }),
    vscode.commands.registerCommand('gushenCompletion.openToolHome', () => {
      const toolHome = windowToolHome(vscode.workspace.getConfiguration('gushenCompletion'), localWorkspaceFolders());
      if (!toolHome) return vscode.window.showErrorMessage('请先执行 “Guthon Nexus: 设置/切换工作空间”');
      if (!fs.existsSync(toolHome)) {
        return vscode.window.showErrorMessage(`本地数据目录不存在：${toolHome}。请重新执行 “Guthon Nexus: 设置/切换工作空间” 选择现有目录`);
      }
      return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(toolHome));
    }),
  ];

  const onboarding = createOnboarding({ vscode, context, getTool: configuredToolFromSettings,
    client: assistantClient, bridge, runtimeMetadata });
  const startEnvironmentBridge = async () => {
    if (!vscode.workspace.isTrusted || !vscode.workspace.getConfiguration('gushenCompletion').get('autoStartBridge', false)) return;
    const tool = configuredToolFromSettings();
    if (!tool) return;
    writeRuntimeDescriptor(tool, runtimeMetadata(tool));
    bridge.start(tool);
    await bridge.waitForReady(tool.toolHome);
  };
  const restoreSoundsCmd = vscode.commands.registerCommand('gushenCompletion.restoreWorkspaceSounds', async () => {
    const result = await restoreWorkspaceSounds(vscode, context);
    void vscode.window.showInformationMessage(
      result.hadSnapshot ? '已恢复此工作区之前的提示音设置。' : '已清除此工作区的静音覆盖，恢复 IDE 默认提示音设置。'
    );
  });
  const initializeInstalledEnvironment = async () => {
    if (extensionDisposed) return;
    await configureWorkspaceSound();
    if (extensionDisposed) return;
    try { await startEnvironmentBridge(); }
    catch (error) { if (!extensionDisposed) void vscode.window.showErrorMessage(`Guthon Bridge 自动启动失败：${error.message}`); }
    if (!extensionDisposed) await onboarding.openIfNeeded();
  };
  const onboardingTrust = vscode.workspace.onDidGrantWorkspaceTrust?.(() => {
    if (!extensionDisposed) void initializeInstalledEnvironment().catch(error => vscode.window.showErrorMessage(error.message));
  });
  context.subscriptions.push(
    { dispose: () => { extensionDisposed = true; activeRuntimeMetadata = () => ({}); } },
    disposable,
    hoverDisposable,
    restoreSoundsCmd,
    ruleDiagnostics,
    impactPanel,
    projectCard,
    projectOverview,
    updateCenter,
    onboarding,
    ...(onboardingTrust ? [onboardingTrust] : []),
    bridgeOutput,
    bridge,
    processClient,
    { dispose: () => { toolOutputChannel?.dispose(); toolOutputChannel = null; } },
    ...toolCommands
  );
  void initializeInstalledEnvironment().catch(error => { if (!extensionDisposed) vscode.window.showErrorMessage(error.message); });
}

async function deactivate() {const api=activeApiServices;activeApiServices=undefined;await api?.dispose();}

module.exports = {
  activate,
  createHoverProvider,
  createProvider,
  deactivate,
};
