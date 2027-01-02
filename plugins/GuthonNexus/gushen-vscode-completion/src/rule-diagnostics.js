const path = require('node:path');
const { workspaceIdentity } = require('./impact-panel');

const COLLECTION_NAME = 'Guthon Rules';
const VALID_LINT_STATUSES = new Set(['clean', 'warning', 'error', 'env-error', 'not-executed']);

function isUnsupportedCommandError(error) {
  const message = String(error?.message || '');
  return /unknown command|unrecognized arguments|invalid choice|not supported|COMMAND_NOT_FOUND|不支持/i.test(message);
}

function normalizeDialectInfo(dialect) {
  if (!dialect || typeof dialect !== 'object') {
    return { platformVersion: null, dialect: null, confirmed: false, source: 'unspecified', fallbackMode: 'common' };
  }
  const normalized = typeof dialect.dialect === 'string' && dialect.dialect.trim() ? dialect.dialect.trim() : null;
  return {
    platformVersion: typeof dialect.platformVersion === 'string' && dialect.platformVersion.trim() ? dialect.platformVersion.trim() : null,
    dialect: normalized,
    confirmed: dialect.confirmed === true && Boolean(normalized),
    source: typeof dialect.source === 'string' ? dialect.source : 'unspecified',
    fallbackMode: dialect.fallbackMode ?? (normalized ? null : 'common'),
  };
}

function normalizeLintResult(raw, workspaceKey = '') {
  if (!raw || typeof raw !== 'object') {
    return {
      ok: false,
      status: 'not-executed',
      executed: false,
      exitCode: null,
      mode: 'full',
      workspaceKey,
      dialect: normalizeDialectInfo(null),
      checkedCount: 0,
      errorCount: 0,
      warningCount: 0,
      guardOutputFormat: 'json',
      findings: [],
      reason: '未获取到规范检查结果',
    };
  }
  const findings = Array.isArray(raw.findings) ? raw.findings.filter((item) => item && typeof item === 'object') : [];
  const computedErrors = findings.filter((item) => String(item.severity || '').toLowerCase() === 'error').length;
  const computedWarnings = findings.filter((item) => String(item.severity || '').toLowerCase() === 'warning').length;
  const errorCount = Number.isInteger(raw.errorCount) ? raw.errorCount : computedErrors;
  const warningCount = Number.isInteger(raw.warningCount) ? raw.warningCount : computedWarnings;
  const executed = raw.executed === true;
  const rawStatus = VALID_LINT_STATUSES.has(raw.status) ? raw.status : '';
  let status;
  if (rawStatus === 'env-error') {
    status = 'env-error';
  } else if (!executed || rawStatus === 'not-executed') {
    status = 'not-executed';
  } else if (rawStatus === 'error' || errorCount > 0) {
    status = 'error';
  } else if (rawStatus === 'warning' || warningCount > 0) {
    status = 'warning';
  } else if (rawStatus === 'clean' && executed) {
    status = 'clean';
  } else {
    status = 'not-executed';
  }
  return {
    ok: raw.ok === true && status !== 'env-error' && status !== 'not-executed',
    status,
    executed,
    exitCode: Number.isInteger(raw.exitCode) ? raw.exitCode : null,
    mode: typeof raw.mode === 'string' && raw.mode ? raw.mode : 'full',
    workspaceKey: typeof raw.workspaceKey === 'string' && raw.workspaceKey ? raw.workspaceKey : workspaceKey,
    dialect: normalizeDialectInfo(raw.dialect),
    checkedCount: Number.isInteger(raw.checkedCount) ? raw.checkedCount : 0,
    errorCount,
    warningCount,
    guardOutputFormat: typeof raw.guardOutputFormat === 'string' ? raw.guardOutputFormat : 'json',
    findings,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
  };
}

function lintStatusSummary(result) {
  const normalized = normalizeLintResult(result, result?.workspaceKey || '');
  const reasonSuffix = normalized.reason ? `：${normalized.reason}` : '';
  switch (normalized.status) {
    case 'clean':
      return `规范检查通过（已检 ${normalized.checkedCount} 项，0 错误，0 警告）`;
    case 'warning':
      return `规范检查发现 ${normalized.warningCount} 个警告`;
    case 'error':
      return `规范检查发现 ${normalized.errorCount} 个错误${normalized.warningCount ? `、${normalized.warningCount} 个警告` : ''}`;
    case 'env-error':
      return `规范检查环境异常${reasonSuffix}`;
    default:
      return `规范检查未执行${reasonSuffix}`;
  }
}

function resolveFindingPath(filePath, workspaceRoot) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return '';
  if (path.isAbsolute(raw)) return path.normalize(raw);
  return workspaceRoot ? path.resolve(workspaceRoot, raw) : raw;
}

function toDiagnosticsByFile(vscode, findings, workspaceRoot = '') {
  const grouped = new Map();
  for (const finding of Array.isArray(findings) ? findings : []) {
    const resolved = resolveFindingPath(finding?.path, workspaceRoot);
    if (!resolved) continue;
    const line = Math.max(0, (Number(finding.line) || 1) - 1);
    const column = Math.max(0, (Number(finding.column) || 1) - 1);
    const range = new vscode.Range(line, column, line, column + 1);
    const severityKey = String(finding.severity || '').toLowerCase();
    const severity = severityKey === 'error'
      ? vscode.DiagnosticSeverity.Error
      : severityKey === 'warning'
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Information;
    const message = String(finding.message || finding.code || '谷神规范问题');
    const diagnostic = new vscode.Diagnostic(range, message, severity);
    diagnostic.source = COLLECTION_NAME;
    if (finding.code) diagnostic.code = String(finding.code);
    const list = grouped.get(resolved) || [];
    list.push(diagnostic);
    grouped.set(resolved, list);
  }
  return [...grouped.entries()].map(([filePath, list]) => [vscode.Uri.file(filePath), list]);
}

function formatDialectBadge(dialectObj) {
  const info = normalizeDialectInfo(dialectObj);
  if (info.dialect) return info.dialect;
  return '未确认';
}

function formatHealthStatusBar({ workspaceKey = '', workspaceName = '', health = null, lint = null } = {}) {
  if (!workspaceKey) {
    return {
      visible: false,
      text: '$(shield) Guthon 未选择项目',
      tooltip: '选择当前工作区后查看方言、规范治理与规则检查状态',
    };
  }
  const dialectInfo = normalizeDialectInfo(health?.dialect || lint?.dialect);
  const dialectText = formatDialectBadge(dialectInfo);
  const gov = health?.governance;
  const pendingCount = Number.isInteger(health?.pendingOperations?.count) ? health.pendingOperations.count : 0;
  const rawLint = lint || (health?.lint ? { ...health.lint, executed: health.lint.status !== 'not-executed' && health.lint.status !== 'env-error' && health.lint.executed !== false } : null);
  const effLint = rawLint ? normalizeLintResult(rawLint, workspaceKey) : null;

  const govConflictCount = gov
    ? (Number.isInteger(gov.conflictCount) ? gov.conflictCount : (Array.isArray(gov.conflicts) ? gov.conflicts.length : 0))
    : 0;
  const segments = [`方言 ${dialectText}`];
  if (gov) {
    if (gov.installed === false) {
      segments.push('规范未安装');
    } else if (govConflictCount > 0) {
      segments.push(`规范冲突 ${govConflictCount}`);
    } else if (gov.standardsVersion) {
      segments.push(`规范 ${gov.standardsVersion}`);
    } else if (gov.status) {
      segments.push(`规范 ${gov.status}`);
    }
  }
  if (pendingCount > 0) {
    segments.push(`待核验 ${pendingCount}`);
  }

  let lintSegment = '未检查';
  if (effLint) {
    if (effLint.status === 'env-error') {
      lintSegment = '检查异常';
    } else if (effLint.status === 'not-executed' || !effLint.executed) {
      lintSegment = '未检查';
    } else if (effLint.status === 'error' || effLint.errorCount > 0) {
      lintSegment = `错误 ${effLint.errorCount}${effLint.warningCount ? ` / 警告 ${effLint.warningCount}` : ''}`;
    } else if (effLint.status === 'warning' || effLint.warningCount > 0) {
      lintSegment = `警告 ${effLint.warningCount}`;
    } else if (effLint.status === 'clean' && effLint.executed) {
      lintSegment = '检查通过';
    }
  }
  segments.push(lintSegment);

  const hasError = health?.status === 'error' || effLint?.status === 'error' || effLint?.status === 'env-error' || (effLint?.errorCount || 0) > 0;
  const hasWarning = health?.status === 'warning'
    || effLint?.status === 'warning'
    || (effLint?.warningCount || 0) > 0
    || pendingCount > 0
    || gov?.installed === false
    || govConflictCount > 0
    || !dialectInfo.confirmed;
  const notExecuted = !effLint || effLint.status === 'not-executed' || !effLint.executed;

  const icon = hasError ? '$(error)' : hasWarning ? '$(warning)' : notExecuted ? '$(question)' : '$(shield)';
  const tooltipLines = [
    `项目：${workspaceName || workspaceKey} (${workspaceKey})`,
    `方言：${dialectText}${dialectInfo.platformVersion ? `（平台 ${dialectInfo.platformVersion}）` : ''}${dialectInfo.confirmed ? '' : '（未确认，按公共集合校验）'}`,
  ];
  if (gov) {
    tooltipLines.push(`规范治理：${gov.installed === false ? '未安装' : gov.status || '已安装'}${gov.standardsVersion ? ` · 规范 ${gov.standardsVersion}` : ''}${gov.pluginVersion ? ` · 插件 ${gov.pluginVersion}` : ''}${govConflictCount > 0 ? ` · 冲突 ${govConflictCount}` : ''}`);
  }
  if (health?.index) {
    tooltipLines.push(`索引：${health.index.complete ? '完整' : health.index.ready ? '已就绪（部分待解析）' : '未就绪'}${Number.isInteger(health.index.sourceCount) ? ` · ${health.index.sourceCount} 源码` : ''}${Number.isInteger(health.index.diagnosticCount) && health.index.diagnosticCount > 0 ? ` · 诊断 ${health.index.diagnosticCount}` : ''}`);
  }
  tooltipLines.push(`待核验操作：${pendingCount}${pendingBreakdown(health?.pendingOperations)}`);
  tooltipLines.push(`规范检查：${effLint ? lintStatusSummary(effLint) : '尚未执行'}`);
  tooltipLines.push('点击查看项目健康状态、运行规范检查或打开影响评估');

  return {
    visible: true,
    text: `${icon} ${segments.join(' · ')}`,
    tooltip: tooltipLines.join('\n'),
    severity: hasError ? 'error' : hasWarning ? 'warning' : notExecuted ? 'unknown' : 'healthy',
  };
}

function escapeMarkdown(value) {
  return String(value ?? '').replace(/[\\`*_\[\]<>|()]/g, '\\$&').replace(/[\r\n]+/g, ' ');
}

function pendingBreakdown(pending) {
  if (!Array.isArray(pending?.items) || pending.items.length !== pending.count) return '';
  let uploads = 0, requests = 0;
  for (const item of pending.items) {
    if (item?.operationKind === 'upload' || item?.operationKind === 'module-upload') uploads++;
    if (item?.operationKind === 'platform-request') requests++;
  }
  if (!uploads && !requests) return '';
  const other = pending.count - uploads - requests;
  const labels = [uploads && `上传 ${uploads} 批`, requests && `平台请求 ${requests} 项`, other && `其他 ${other} 项`];
  return '（' + labels.filter(Boolean).join('，') + '）';
}

function healthReportMarkdown({ workspaceKey, workspaceName = '', health = null, governance = null, lint = null } = {}) {
  const dialectInfo = normalizeDialectInfo(health?.dialect || governance?.dialect || lint?.dialect);
  const lines = [
    '# 项目健康与规范状态',
    '',
    `- 工作区：\`${escapeMarkdown(workspaceKey || '未选择')}\`${workspaceName ? `（${escapeMarkdown(workspaceName)}）` : ''}`,
    `- 同步方式：${escapeMarkdown(health?.sourceMode || '未知')}`,
    `- 方言：${escapeMarkdown(formatDialectBadge(dialectInfo))}${dialectInfo.platformVersion ? `（平台 ${escapeMarkdown(dialectInfo.platformVersion)}）` : ''}${dialectInfo.confirmed ? ' · 已确认' : ' · 未确认（回退公共集合）'}`,
    `- 综合状态：${escapeMarkdown(health?.status || '未知')}`,
    '',
    '## 规范与治理',
  ];
  const gov = health?.governance;
  const detailGov = governance || (gov && (gov.linter || gov.apiIndex || gov.gitHook || gov.hookRuntime) ? gov : null);
  if (detailGov) {
    const installedVer = detailGov.standards?.installedVersion ?? detailGov.standardsVersion;
    const publishedVer = detailGov.standards?.publishedVersion ?? detailGov.publishedStandardsVersion;
    const hasUpdate = detailGov.standards?.upToDate === false || detailGov.updateAvailable === true;
    const linterInstalled = detailGov.linter?.installed ?? detailGov.linter?.present ?? false;
    const linterValid = detailGov.linter?.bundleValid ?? detailGov.linter?.valid;
    const apiIndexInstalled = detailGov.apiIndex?.installed ?? detailGov.apiIndex?.present ?? false;
    const apiIndexValid = detailGov.apiIndex?.valid ?? detailGov.apiIndex?.available;
    const gitHook = detailGov.preCommit || detailGov.gitHook;
    const hookApplicable = gitHook ? (gitHook.applicable ?? gitHook.isGitRepo) : undefined;
    const hookInstalled = gitHook ? (gitHook.installed ?? gitHook.hooksPathConfigured) : false;
    const hostHook = detailGov.hostHook || detailGov.hookRuntime;
    const hookObserved = hostHook ? (hostHook.observed ?? hostHook.present ?? false) : Boolean(detailGov.hookObserved);
    const issues = Array.isArray(detailGov.issues) && detailGov.issues.length
      ? detailGov.issues
      : [...(Array.isArray(detailGov.errors) ? detailGov.errors : []), ...(Array.isArray(detailGov.warnings) ? detailGov.warnings : [])];
    lines.push(
      `- 安装状态：${detailGov.installed ? '已安装' : '未安装'}（${escapeMarkdown(detailGov.status || detailGov.governance || '未知')}）`,
      `- 规范版本：${escapeMarkdown(installedVer || '未记录')}${publishedVer ? ` / 发布 ${escapeMarkdown(publishedVer)}` : ''}${hasUpdate ? '（有更新）' : ''}`,
      `- Linter：${linterInstalled ? (linterValid === false ? '已安装但完整性异常' : '正常') : '未安装'}`,
      `- API 索引：${apiIndexInstalled ? (apiIndexValid === false ? '已安装但格式无效' : `有效（schema v${escapeMarkdown(detailGov.apiIndex?.schemaVersion ?? '?')}）`) : '未安装'}`,
      `- Git Pre-commit：${hookApplicable === false ? '不适用' : gitHook?.gitConfigConflict ? 'core.hooksPath 冲突' : hookInstalled ? '已安装' : '未安装'}`,
      `- Host Hook：${hostHook?.versionMatchesBootstrap === false ? '最近启动版本与工作区不一致' :
        hostHook?.stale || hostHook?.ready === false ? '最近启动未就绪' :
        hookObserved ? (hostHook?.ready ? '已观测且就绪（仅代表最近一次启动）' : '已观测') : '尚未观测到触发'}`,
    );
    if (gitHook?.gitConfigConflict) {
      lines.push(`- 当前提交检查目录为 ${escapeMarkdown(gitHook.hooksPath || gitHook.gitConfigConflict)}，团队使用 .githooks。请让维护人保留并接入已有检查，再同步团队规则。无需重装工具。`);
    }
    if (detailGov.installed && (!hookObserved || hostHook?.stale || hostHook?.ready === false)) {
      lines.push('- 仅在 AI 工具报 GUTHON901 时，请检查所用客户端的 Guard 插件和项目会话。此项不影响 Nexus 手动上传。');
    }
    if (Array.isArray(detailGov.conflicts) && detailGov.conflicts.length) {
      lines.push(`- 托管文件冲突（${detailGov.conflicts.length}）：${detailGov.conflicts.map(escapeMarkdown).join('、')}`);
    }
    if (issues.length) {
      lines.push('', '### 治理问题');
      for (const issue of issues) {
        const text = typeof issue === 'string' ? issue : (issue?.message || JSON.stringify(issue));
        lines.push(`- ${escapeMarkdown(text)}`);
      }
    }
  } else if (gov) {
    const conflictsNum = Number.isInteger(gov.conflictCount) ? gov.conflictCount : (Array.isArray(gov.conflicts) ? gov.conflicts.length : 0);
    lines.push(
      `- 安装状态：${gov.installed === false ? '未安装' : '已安装'}（${escapeMarkdown(gov.status || '未知')}）`,
      `- 规范版本：${escapeMarkdown(gov.standardsVersion || '未记录')}`,
      `- 冲突数：${conflictsNum}`,
      `- Host Hook 已观测：${(gov.hookObserved ?? gov.hookRuntime?.present) ? '是' : '否'}`,
    );
  } else {
    lines.push('- 后端暂未返回治理详情。');
  }

  lines.push('', '## 索引与待核验操作');
  if (health?.index) {
    lines.push(
      `- 索引状态：${health.index.complete ? '完整' : health.index.ready ? '已就绪（部分待解析）' : '未就绪'}`,
      `- 源码数：${health.index.sourceCount ?? '未知'} · 诊断数：${health.index.diagnosticCount ?? 0}`,
    );
  } else {
    lines.push('- 索引状态：未返回');
  }
  const pending = health?.pendingOperations;
  lines.push(`- 待核验操作数：${pending?.count ?? 0}${pendingBreakdown(pending)}`);
  if (Array.isArray(pending?.items) && pending.items.length) {
    for (const item of pending.items.slice(0, 20)) {
      const summary = typeof item === 'string'
        ? item
        : [
            item.operationId || item.id || '',
            item.status || item.state || item.stage || '',
            item.summary || item.sourcePath || item.path || (Array.isArray(item.paths) && item.paths.length ? item.paths.slice(0, 3).join(', ') : ''),
          ].filter(Boolean).join(' ').trim();
      lines.push(`  - ${escapeMarkdown(summary)}`);
    }
  }

  lines.push('', '## 规范检查');
  const effLint = lint ? normalizeLintResult(lint, workspaceKey) : (health?.lint ? normalizeLintResult({ ...health.lint, executed: health.lint.status !== 'not-executed' && health.lint.status !== 'env-error' && health.lint.executed !== false }, workspaceKey) : null);
  lines.push(`- 结果：${escapeMarkdown(effLint ? lintStatusSummary(effLint) : '尚未执行')}`);
  if (effLint?.findings?.length) {
    lines.push('', '| 文件 | 行:列 | 级别 | 规则 | 说明 |', '| --- | --- | --- | --- | --- |');
    for (const item of effLint.findings.slice(0, 100)) {
      lines.push(`| ${escapeMarkdown(item.path)} | ${Number(item.line) || 1}:${Number(item.column) || 1} | ${escapeMarkdown(item.severity)} | ${escapeMarkdown(item.code)} | ${escapeMarkdown(item.message)} |`);
    }
  }
  return lines.join('\n');
}

class RuleDiagnosticsManager {
  constructor({ vscode, runBackend, impactPanel, getWorkspace = async () => undefined, onHealthChange = () => {}, log = () => {} }) {
    this.vscode = vscode;
    this.runBackend = runBackend;
    this.impactPanel = impactPanel;
    this.getWorkspace = getWorkspace;
    this.onHealthChange = onHealthChange;
    this.log = log;
    this.collection = vscode.languages.createDiagnosticCollection(COLLECTION_NAME);
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.statusBar.command = 'gushenCompletion.showProjectHealth';
    this.healthByWorkspace = new Map();
    this.lintByWorkspace = new Map();
    this.bindings = new Map();
    this.generation = 0;
    this.activeWorkspaceKey = '';
    this.activeWorkspaceName = '';
    this.disposed = false;
    // Discovery is asynchronous. Stop old panel actions as soon as the home changes.
    this.homeChange = vscode.workspace.onDidChangeConfiguration?.(event => {
      if (!event.affectsConfiguration('gushenCompletion.toolHome')) return;
      this.setActiveWorkspace(undefined, []);
    });
  }

  _updateStatusBar(workspaceKey = this.activeWorkspaceKey, workspaceName = this.activeWorkspaceName) {
    if (this.disposed) return;
    const formatted = formatHealthStatusBar({
      workspaceKey,
      workspaceName,
      health: workspaceKey ? this.healthByWorkspace.get(workspaceKey) : null,
      lint: workspaceKey ? this.lintByWorkspace.get(workspaceKey) : null,
    });
    this.statusBar.text = formatted.text;
    this.statusBar.tooltip = formatted.tooltip;
    if (formatted.visible) this.statusBar.show();
    else this.statusBar.hide();
  }

  setActiveWorkspace(workspace, workspaces) {
    if (this.disposed) return;
    const key = workspace?.workspaceKey || '';
    const name = workspace?.name || workspace?.displayName || key;
    const identity = workspaceIdentity(workspace);
    // A command names one project. Only a full registry refresh can retire other keys.
    const registry = workspaces && new Map(workspaces.map(item => [item.workspaceKey, workspaceIdentity(item)]));
    const isCurrent = (id, binding) => id === key ? binding === identity : !registry || registry.get(id) === binding;
    this.impactPanel?.closeStale(isCurrent);
    if (key !== this.activeWorkspaceKey || identity !== this.bindings.get(key)) {
      this.generation++;
      this.collection.clear();
    }
    for (const [id, binding] of this.bindings) {
      if (isCurrent(id, binding)) continue;
      this.bindings.delete(id);
      this.healthByWorkspace.delete(id);
      this.lintByWorkspace.delete(id);
      this.onHealthChange(id, undefined);
    }
    if (key) this.bindings.set(key, identity);
    this.activeWorkspaceKey = key;
    this.activeWorkspaceName = name;
    this._updateStatusBar(key, name);
  }

  getHealth(workspaceKey) {
    if (!workspaceKey) return undefined;
    const health = this.healthByWorkspace.get(workspaceKey);
    const lint = this.lintByWorkspace.get(workspaceKey);
    if (!health && !lint) return undefined;
    return {
      ...(health || { workspaceKey }),
      ...(lint ? { lint: { status: lint.status, executed: lint.executed, errorCount: lint.errorCount, warningCount: lint.warningCount, reason: lint.reason }, dialect: health?.dialect || lint.dialect } : {}),
    };
  }

  async refreshHealth(workspaceKey, options = {}) {
    if (this.disposed || !workspaceKey) {
      this.setActiveWorkspace(null);
      return null;
    }
    const started = this.generation;
    const workspace = options.workspace || await this.getWorkspace(workspaceKey);
    if (this.disposed || started !== this.generation || workspace?.workspaceKey !== workspaceKey) return null;
    const workspaceName = workspace.name || workspace.displayName || workspaceKey;
    if (options.activate !== false) this.setActiveWorkspace(workspace);
    else {
      const identity = workspaceIdentity(workspace);
      if (this.bindings.has(workspaceKey) && this.bindings.get(workspaceKey) !== identity) return null;
      this.bindings.set(workspaceKey, identity);
    }
    const generation = this.generation;
    try {
      const args = options.includeLint === false ? ['--no-lint'] : [];
      const payload = await this.runBackend(workspaceKey, 'project-health', args);
      if (this.disposed || generation !== this.generation) return null;
      if (payload?.workspaceKey && payload.workspaceKey !== workspaceKey) return null;
      if (payload && typeof payload === 'object') {
        const merged = { ...payload, workspaceKey: payload.workspaceKey || workspaceKey };
        this.healthByWorkspace.set(workspaceKey, merged);
        if (workspaceKey === this.activeWorkspaceKey) this._updateStatusBar(workspaceKey, workspaceName);
        this.onHealthChange(workspaceKey, this.getHealth(workspaceKey));
        return merged;
      }
    } catch (error) {
      if (this.disposed || generation !== this.generation) return null;
      this.log(`项目健康状态读取降级 · ${workspaceKey} · ${error.message}`);
      const fallback = {
        workspaceKey,
        sourceMode: workspace?.sourceMode || 'api',
        dialect: normalizeDialectInfo(null),
        governance: null,
        index: workspace?.index || null,
        pendingOperations: { count: 0, items: [] },
        lint: { status: 'not-executed', executed: false, errorCount: 0, warningCount: 0, reason: isUnsupportedCommandError(error) ? '后端版本暂不支持 project-health' : error.message },
        status: 'warning',
        degraded: true,
        reason: error.message,
      };
      this.healthByWorkspace.set(workspaceKey, fallback);
      if (workspaceKey === this.activeWorkspaceKey) this._updateStatusBar(workspaceKey, workspaceName);
      this.onHealthChange(workspaceKey, this.getHealth(workspaceKey));
      return fallback;
    }
    return null;
  }

  async runWorkspaceLint(workspaceKey, options = {}) {
    if (this.disposed) return normalizeLintResult(null, workspaceKey);
    if (!workspaceKey) throw new Error('请先选择当前项目后再运行规范检查');
    const mode = options.mode === 'incremental' ? 'incremental' : 'full';
    const target = typeof options.target === 'string' ? options.target.trim() : '';
    const started = this.generation;
    const workspace = options.workspace || await this.getWorkspace(workspaceKey);
    if (this.disposed || started !== this.generation || workspace?.workspaceKey !== workspaceKey) return;
    this.setActiveWorkspace(workspace);
    const generation = this.generation;
    const workspaceRoot = options.workspaceRoot || workspace.root || '';
    const workspaceName = workspace?.name || workspace?.displayName || workspaceKey;
    const args = ['--format', 'json', '--mode', mode];
    if (target) args.push('--target', target);

    let normalized;
    try {
      const raw = await this.runBackend(workspaceKey, 'lint', args);
      normalized = normalizeLintResult(raw, workspaceKey);
    } catch (error) {
      const structured = error?.details && typeof error.details === 'object' && ('status' in error.details || 'findings' in error.details)
        ? error.details
        : null;
      if (structured) {
        normalized = normalizeLintResult(structured, workspaceKey);
      } else {
        const unsupported = isUnsupportedCommandError(error);
        normalized = normalizeLintResult({
          ok: false,
          status: unsupported ? 'not-executed' : 'env-error',
          executed: false,
          mode,
          workspaceKey,
          findings: [],
          reason: unsupported ? '当前后端版本暂不支持结构化 lint 命令，请更新 GuthonCodeTool' : error.message,
        }, workspaceKey);
      }
      if (this.disposed || generation !== this.generation) return;
      this.log(`规范检查异常 · ${workspaceKey} · ${normalized.status} · ${normalized.reason || error.message}`);
    }

    if (this.disposed || generation !== this.generation || normalized.workspaceKey !== workspaceKey) return;
    this.lintByWorkspace.set(workspaceKey, normalized);

    if (mode === 'full' || !target) {
      this.collection.clear();
    } else {
      const resolvedTarget = resolveFindingPath(target, workspaceRoot);
      if (resolvedTarget) this.collection.delete(this.vscode.Uri.file(resolvedTarget));
    }
    for (const [uri, diagnostics] of toDiagnosticsByFile(this.vscode, normalized.findings, workspaceRoot)) {
      this.collection.set(uri, diagnostics);
    }

    this._updateStatusBar(workspaceKey, workspaceName);
    this.onHealthChange(workspaceKey, this.getHealth(workspaceKey));

    if (options.showSummary !== false) {
      const summary = lintStatusSummary(normalized);
      if (normalized.status === 'error' || normalized.status === 'env-error') {
        void this.vscode.window.showErrorMessage?.(`${workspaceName}：${summary}`);
      } else if (normalized.status === 'warning' || normalized.status === 'not-executed') {
        void this.vscode.window.showWarningMessage?.(`${workspaceName}：${summary}`);
      } else if (normalized.status === 'clean' && normalized.executed) {
        void this.vscode.window.showInformationMessage?.(`${workspaceName}：${summary}`);
      }
    }
    return normalized;
  }

  async readGovernanceStatus(workspaceKey) {
    try {
      return await this.runBackend(workspaceKey, 'governance-status', []);
    } catch (error) {
      this.log(`治理状态读取降级 · ${workspaceKey} · ${error.message}`);
      return null;
    }
  }

  async showProjectHealth(workspaceKey, options = {}) {
    if (!workspaceKey) {
      this.vscode.window.showInformationMessage?.('请先选择当前项目');
      return undefined;
    }
    const started = this.generation;
    const workspace = options.workspace || await this.getWorkspace(workspaceKey);
    if (this.disposed || started !== this.generation || workspace?.workspaceKey !== workspaceKey) return;
    const workspaceName = workspace.name || workspace.displayName || workspaceKey;
    this.setActiveWorkspace(workspace);
    const generation = this.generation;
    const [health, governance] = await Promise.all([
      this.refreshHealth(workspaceKey, { workspace, activate: false }),
      this.readGovernanceStatus(workspaceKey),
    ]);
    if (this.disposed || generation !== this.generation || !health) return;
    const lint = this.lintByWorkspace.get(workspaceKey) || null;
    const dialectLabel = formatDialectBadge(health?.dialect || governance?.dialect || lint?.dialect);
    const pendingCount = Number.isInteger(health?.pendingOperations?.count) ? health.pendingOperations.count : 0;
    const lintSummary = lint ? lintStatusSummary(lint) : (health?.lint ? lintStatusSummary({ ...health.lint, executed: health.lint.status !== 'not-executed' && health.lint.status !== 'env-error' && health.lint.executed !== false }) : '尚未执行');
    const items = [
      { label: '$(list-unordered) 查看完整健康与治理报告', description: `方言 ${dialectLabel} · 待核验 ${pendingCount}`, detail: lintSummary, action: 'report' },
      { label: '$(shield) 运行全量规范检查', description: '将结构化规则结果写入「问题」面板', action: 'lint-full' },
      { label: '$(graph) 打开复杂度与规则影响评估', description: '查看复杂度热点（GUTHON015–018）与规则分布', action: 'impact' },
      { label: '$(warning) 打开「问题」面板', description: '查看 Guthon Rules 诊断列表', action: 'problems' },
      { label: '$(sync) 同步团队规则', description: '更新工作区规范、Linter 与 API 索引', action: 'sync-rules' },
    ];
    const selected = options.report ? {action:'report'} : await this.vscode.window.showQuickPick(items, {
      title: `项目健康与规范状态 · ${workspaceName}`,
      placeHolder: `方言 ${dialectLabel} · ${lintSummary}`,
      matchOnDescription: true,
    });
    if (!selected || this.disposed || generation !== this.generation) return undefined;
    if (selected.action === 'lint-full') {
      return this.runWorkspaceLint(workspaceKey, { mode: 'full', workspace });
    }
    if (selected.action === 'impact') {
      return this.vscode.commands.executeCommand('gushenCompletion.openImpactAssessment', workspaceKey);
    }
    if (selected.action === 'problems') {
      return this.vscode.commands.executeCommand('workbench.actions.view.problems');
    }
    if (selected.action === 'sync-rules') {
      return this.vscode.commands.executeCommand('gushenCompletion.syncTeamRules');
    }
    const content = healthReportMarkdown({ workspaceKey, workspaceName, health, governance, lint });
    const document = await this.vscode.workspace.openTextDocument({ language: 'markdown', content });
    if (this.disposed || generation !== this.generation) return;
    return this.vscode.window.showTextDocument(document, { preview: true });
  }

  dispose() {
    this.disposed = true;
    this.homeChange?.dispose();
    this.collection.dispose();
    this.statusBar.dispose();
    this.healthByWorkspace.clear();
    this.lintByWorkspace.clear();
    this.bindings.clear();
  }
}

module.exports = {
  COLLECTION_NAME,
  RuleDiagnosticsManager,
  formatDialectBadge,
  formatHealthStatusBar,
  healthReportMarkdown,
  pendingBreakdown,
  isUnsupportedCommandError,
  lintStatusSummary,
  normalizeDialectInfo,
  normalizeLintResult,
  toDiagnosticsByFile,
};
