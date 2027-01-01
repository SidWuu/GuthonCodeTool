const crypto = require('node:crypto');
const path = require('node:path');

const ALLOWED_DIALECT_VERSIONS = Object.freeze(['', '1.5', '2.0', '3.0.0']);
const COMPLEXITY_RULE_CODES = new Set(['GUTHON015', 'GUTHON016', 'GUTHON017', 'GUTHON018']);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function normalizeByRule(rawByRule) {
  if (Array.isArray(rawByRule)) return rawByRule;
  if (!rawByRule || typeof rawByRule !== 'object') return [];
  return Object.entries(rawByRule)
    .filter(([code, entry]) => Boolean(code) && entry && typeof entry === 'object')
    .map(([code, entry]) => ({ code, ...entry }))
    .sort((a, b) => ((Number(b.count) || 0) - (Number(a.count) || 0)) || String(a.code).localeCompare(String(b.code)));
}

function normalizeImpactData(raw, workspaceKey = '') {
  if (!raw || typeof raw !== 'object') {
    return {
      workspaceKey,
      dialect: { platformVersion: null, dialect: null, confirmed: false, source: 'unspecified', fallbackMode: 'common' },
      executed: false,
      status: 'not-executed',
      summary: { totalFragments: 0, blockedFragments: 0, errorCount: 0, warningCount: 0 },
      byRule: [],
      hotspots: [],
      findings: [],
      truncated: false,
      reason: '未获取到影响评估结果',
    };
  }
  const executed = raw.executed === true;
  const status = !executed && raw.status === 'clean' ? 'not-executed' : (raw.status || (executed ? 'clean' : 'not-executed'));
  const summary = raw.summary || {};
  return {
    workspaceKey: raw.workspaceKey || workspaceKey,
    dialect: raw.dialect || { platformVersion: null, dialect: null, confirmed: false, source: 'unspecified', fallbackMode: 'common' },
    executed,
    status,
    summary: {
      totalFragments: Number(summary.totalFragments) || 0,
      blockedFragments: Number(summary.blockedFragments) || 0,
      errorCount: Number(summary.errorCount) || 0,
      warningCount: Number(summary.warningCount) || 0,
    },
    byRule: normalizeByRule(raw.byRule),
    hotspots: Array.isArray(raw.hotspots) ? raw.hotspots : [],
    findings: Array.isArray(raw.findings) ? raw.findings : [],
    truncated: raw.truncated === true,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
  };
}

function filterImpactData(data, ruleCode = '') {
  const normalized = normalizeImpactData(data, data?.workspaceKey || '');
  const code = typeof ruleCode === 'string' ? ruleCode.trim() : '';
  if (!code) return normalized;
  return {
    ...normalized,
    activeRule: code,
    hotspots: normalized.hotspots.filter((item) => Array.isArray(item.codes) && item.codes.includes(code)),
    findings: normalized.findings.filter((item) => String(item.code || '') === code),
  };
}

function resolveJumpTarget(sourcePath, workspaceRoot = '') {
  const raw = typeof sourcePath === 'string' ? sourcePath.trim() : '';
  if (!raw || raw.includes('\0')) return '';
  if (!workspaceRoot) return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(raw);
  const root = path.resolve(workspaceRoot);
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('目标文件路径超出当前工作区目录边界');
  }
  return resolved;
}

function impactPanelHtml(rawData, {
  nonce = crypto.randomBytes(18).toString('base64'),
  selectedDialect = '',
  selectedRule = '',
  workspaceName = '',
  loading = false,
} = {}) {
  const e = escapeHtml;
  const full = normalizeImpactData(rawData, rawData?.workspaceKey || '');
  const filtered = filterImpactData(full, selectedRule);
  const dialectInfo = full.dialect || {};
  const dialectText = dialectInfo.dialect
    ? `${dialectInfo.dialect}${dialectInfo.platformVersion && dialectInfo.platformVersion !== dialectInfo.dialect ? `（平台 ${dialectInfo.platformVersion}）` : ''}`
    : '公共集合（未确认方言）';
  const dialectValue = ALLOWED_DIALECT_VERSIONS.includes(selectedDialect) ? selectedDialect : '';

  const statusBanner = loading
    ? '<div class="banner info">正在评估当前项目的复杂度与规则影响…</div>'
    : !full.executed || full.status === 'env-error' || full.status === 'not-executed'
      ? `<div class="banner error">评估未完成（${e(full.status)}）${full.reason ? `：${e(full.reason)}` : ''}</div>`
      : full.truncated
        ? '<div class="banner warn">结果已按上限截断，仅展示前序命中热点与明细。</div>'
        : '';

  const ruleButtons = [
    `<button type="button" class="rule-pill${!selectedRule ? ' active' : ''}" data-rule="">全部规则 (${full.byRule.reduce((sum, item) => sum + (Number(item.count) || 0), 0)})</button>`,
    ...full.byRule.map((rule) => {
      const code = String(rule.code || '');
      const sev = String(rule.severity || 'warning').toLowerCase();
      const active = selectedRule === code ? ' active' : '';
      const complexityClass = COMPLEXITY_RULE_CODES.has(code) ? ' complexity' : '';
      return `<button type="button" class="rule-pill ${e(sev)}${complexityClass}${active}" data-rule="${e(code)}" title="${e(rule.mode || sev)}">${e(code)} <span>${e(rule.count ?? 0)}</span></button>`;
    }),
  ].join('');

  const hotspotRows = filtered.hotspots.length
    ? filtered.hotspots.map((spot) => {
      const codes = Array.isArray(spot.codes) ? spot.codes : [];
      const firstFinding = filtered.findings.find((f) =>
        (f.sourcePath ?? f.path) === spot.sourcePath && (f.jsonPointer ?? '') === (spot.jsonPointer ?? ''));
      const line = Number(spot.line) || Number(firstFinding?.line) || 1;
      const column = Number(spot.column) || Number(firstFinding?.column) || 1;
      const codeBadges = codes.map((code) => `<span class="badge${COMPLEXITY_RULE_CODES.has(code) ? ' complexity' : ''}">${e(code)}</span>`).join(' ');
      return `<tr class="jump-row" tabindex="0" data-jump-path="${e(spot.sourcePath || '')}" data-jump-line="${e(line)}" data-jump-column="${e(column)}">
        <td class="source-cell"><div class="source-name">${e(spot.sourceName || spot.sourceId || spot.sourcePath)}</div><div class="source-path" title="${e(spot.sourcePath)}">${e(spot.sourcePath)}</div></td>
        <td>${e(spot.fragmentType || '-')}</td>
        <td class="num">${e(spot.lineCount ?? '-')}</td>
        <td class="num">${e(spot.maxNesting ?? '-')}</td>
        <td class="num"><span class="err">${e(spot.errorCount ?? 0)}</span> / <span class="warn">${e(spot.warningCount ?? 0)}</span></td>
        <td class="codes-cell">${codeBadges || '-'}</td>
      </tr>`;
    }).join('')
    : `<tr><td colspan="6" class="empty-cell">${selectedRule ? `规则 ${e(selectedRule)} 下暂无复杂度热点` : '当前范围内无复杂度或规则热点'}</td></tr>`;

  const findingRows = filtered.findings.slice(0, 200).map((item) => {
    const line = Number(item.line) || 1;
    const column = Number(item.column) || 1;
    const sev = String(item.severity || 'warning').toLowerCase();
    return `<tr class="jump-row" tabindex="0" data-jump-path="${e(item.sourcePath ?? item.path ?? '')}" data-jump-line="${e(line)}" data-jump-column="${e(column)}">
      <td class="source-path" title="${e(item.path)}">${e(item.path)}</td>
      <td class="num">${e(line)}:${e(column)}</td>
      <td><span class="badge ${e(sev)}">${e(item.code || '-')}</span></td>
      <td>${e(item.message || '')}</td>
    </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 14px 16px; color: var(--vscode-foreground, #c5cad3); background: var(--vscode-editor-background, #1e1e1e); font: 12px/1.5 var(--vscode-font-family, sans-serif); }
.header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 12px; }
.header h1 { margin: 0; font-size: 15px; font-weight: 600; }
.meta { color: var(--vscode-descriptionForeground, #9da5b4); font-size: 11px; }
.controls { display: flex; align-items: center; gap: 8px; }
select, button { font: inherit; color: var(--vscode-foreground, #c5cad3); background: var(--vscode-dropdown-background, #2a2d35); border: 1px solid var(--vscode-widget-border, #3c424d); border-radius: 3px; padding: 4px 8px; cursor: pointer; }
button:hover { background: var(--vscode-list-hoverBackground, #333844); }
.banner { padding: 8px 10px; border-radius: 4px; margin-bottom: 12px; border: 1px solid var(--vscode-widget-border, #3c424d); }
.banner.error { border-color: var(--vscode-errorForeground, #f48771); color: var(--vscode-errorForeground, #f48771); }
.banner.warn { border-color: var(--vscode-editorWarning-foreground, #cca700); color: var(--vscode-editorWarning-foreground, #cca700); }
.banner.info { color: var(--vscode-descriptionForeground, #9da5b4); }
.kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(120px, 1fr)); gap: 10px; margin-bottom: 14px; }
@media (max-width: 600px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.kpi-card { padding: 10px 12px; border: 1px solid var(--vscode-widget-border, #3c424d); border-radius: 5px; background: var(--vscode-editorWidget-background, #252526); }
.kpi-label { font-size: 11px; color: var(--vscode-descriptionForeground, #9da5b4); }
.kpi-value { font-size: 20px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
.kpi-value.err, .err { color: var(--vscode-errorForeground, #f48771); }
.kpi-value.warn, .warn { color: var(--vscode-editorWarning-foreground, #cca700); }
.section-title { font-size: 13px; font-weight: 600; margin: 14px 0 8px; }
.rule-filters { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.rule-pill { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 12px; font-size: 11px; }
.rule-pill.active { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); border-color: transparent; }
.rule-pill.complexity { border-color: var(--vscode-editorWarning-foreground, #cca700); }
table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--vscode-widget-border, #3c424d); vertical-align: top; }
th { font-size: 11px; color: var(--vscode-descriptionForeground, #9da5b4); font-weight: 600; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.jump-row { cursor: pointer; }
.jump-row:hover { background: var(--vscode-list-hoverBackground, #2a2d2e); }
.source-name { font-weight: 600; }
.source-path { font-size: 11px; color: var(--vscode-descriptionForeground, #9da5b4); word-break: break-all; }
.badge { display: inline-block; padding: 1px 6px; border-radius: 3px; font-size: 11px; border: 1px solid var(--vscode-widget-border, #3c424d); margin: 1px 2px 1px 0; }
.badge.error { color: var(--vscode-errorForeground, #f48771); border-color: var(--vscode-errorForeground, #f48771); }
.badge.warning, .badge.complexity { color: var(--vscode-editorWarning-foreground, #cca700); border-color: var(--vscode-editorWarning-foreground, #cca700); }
.empty-cell { text-align: center; color: var(--vscode-descriptionForeground, #9da5b4); padding: 16px; }
</style>
</head>
<body>
<header class="header">
  <div>
    <h1>复杂度与规则影响评估 · ${e(workspaceName || full.workspaceKey || '未选择项目')}</h1>
    <div class="meta">工作区：${e(full.workspaceKey || '-')} · 当前方言：${e(dialectText)}</div>
  </div>
  <div class="controls">
    <label for="dialect-select">评估方言</label>
    <select id="dialect-select" aria-label="评估方言">
      <option value=""${dialectValue === '' ? ' selected' : ''}>自动 / 当前方言</option>
      <option value="1.5"${dialectValue === '1.5' ? ' selected' : ''}>1.5</option>
      <option value="2.0"${dialectValue === '2.0' ? ' selected' : ''}>2.0</option>
      <option value="3.0.0"${dialectValue === '3.0.0' ? ' selected' : ''}>3.0.0</option>
    </select>
    <button type="button" id="refresh-btn">重新评估</button>
  </div>
</header>
${statusBanner}
<section class="kpi-grid" aria-label="评估摘要">
  <div class="kpi-card"><div class="kpi-label">总片段数</div><div class="kpi-value">${e(full.summary.totalFragments)}</div></div>
  <div class="kpi-card"><div class="kpi-label">阻断片段</div><div class="kpi-value err">${e(full.summary.blockedFragments)}</div></div>
  <div class="kpi-card"><div class="kpi-label">错误数</div><div class="kpi-value err">${e(full.summary.errorCount)}</div></div>
  <div class="kpi-card"><div class="kpi-label">警告数</div><div class="kpi-value warn">${e(full.summary.warningCount)}</div></div>
</section>
<section aria-label="按规则筛选">
  <div class="section-title">规则分布（点击筛选）</div>
  <div class="rule-filters">${ruleButtons}</div>
</section>
<section aria-label="复杂度与规则热点">
  <div class="section-title">复杂度热点（GUTHON015–018 及规则命中）</div>
  <table>
    <thead>
      <tr><th>源码 / 片段</th><th>类型</th><th class="num">行数</th><th class="num">最大嵌套</th><th class="num">错误 / 警告</th><th>命中规则</th></tr>
    </thead>
    <tbody>${hotspotRows}</tbody>
  </table>
</section>
${findingRows ? `<section aria-label="规则明细">
  <div class="section-title">命中明细（点击跳转到源码行）</div>
  <table>
    <thead><tr><th>文件</th><th class="num">行:列</th><th>规则</th><th>说明</th></tr></thead>
    <tbody>${findingRows}</tbody>
  </table>
</section>` : ''}
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const dialectSelect = document.getElementById('dialect-select');
dialectSelect?.addEventListener('change', () => {
  vscode.postMessage({ type: 'changeDialect', guthonVersion: dialectSelect.value });
});
document.getElementById('refresh-btn')?.addEventListener('click', () => {
  vscode.postMessage({ type: 'refresh', guthonVersion: dialectSelect?.value || '' });
});
for (const pill of document.querySelectorAll('.rule-pill')) {
  pill.addEventListener('click', () => {
    vscode.postMessage({ type: 'filterRule', ruleCode: pill.dataset.rule || '' });
  });
}
for (const row of document.querySelectorAll('.jump-row')) {
  const jump = () => {
    const sourcePath = row.dataset.jumpPath || '';
    if (!sourcePath) return;
    vscode.postMessage({
      type: 'jump',
      sourcePath,
      line: Number(row.dataset.jumpLine) || 1,
      column: Number(row.dataset.jumpColumn) || 1,
    });
  };
  row.addEventListener('click', jump);
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      jump();
    }
  });
}
</script>
</body>
</html>`;
}

async function handleImpactPanelMessage(message, { onChangeDialect, onRefresh, onFilterRule, onJump } = {}) {
  if (!message || typeof message !== 'object') return false;
  if (message.type === 'changeDialect') {
    const version = ALLOWED_DIALECT_VERSIONS.includes(message.guthonVersion) ? message.guthonVersion : '';
    await onChangeDialect?.(version);
    return true;
  }
  if (message.type === 'refresh') {
    const version = ALLOWED_DIALECT_VERSIONS.includes(message.guthonVersion) ? message.guthonVersion : '';
    await onRefresh?.(version);
    return true;
  }
  if (message.type === 'filterRule') {
    const code = typeof message.ruleCode === 'string' && /^[A-Z0-9_-]{0,32}$/.test(message.ruleCode) ? message.ruleCode : '';
    await onFilterRule?.(code);
    return true;
  }
  if (message.type === 'jump') {
    const sourcePath = typeof message.sourcePath === 'string' ? message.sourcePath.trim() : '';
    if (!sourcePath) return false;
    const line = Math.max(1, Number(message.line) || 1);
    const column = Math.max(1, Number(message.column) || 1);
    await onJump?.({ sourcePath, line, column });
    return true;
  }
  return false;
}

// The IDE window can reconnect to a different checkout with the same project key.
function workspaceIdentity(workspace) {
  if (!workspace?.workspaceKey) return '';
  return JSON.stringify([workspace.workspaceKey, workspace.sourceMode, workspace.spaceRoot, workspace.root,
    workspace.checkoutPath, workspace.providerSourceRoot, workspace.workspaceBinding?.digest]);
}

class ImpactAssessmentPanel {
  constructor({ vscode, runBackend, log = () => {} }) {
    this.vscode = vscode;
    this.runBackend = runBackend;
    this.log = log;
    this.panels = new Map();
  }

  closeStale(isCurrent) {
    for (const [key, state] of this.panels) {
      if (!isCurrent(key, state.identity)) state.close();
    }
  }

  async open(workspace, options = {}) {
    const workspaceKey = workspace?.workspaceKey || '';
    if (!workspaceKey) {
      this.vscode.window.showInformationMessage?.('请先选择当前项目后再打开影响评估');
      return undefined;
    }
    const workspaceName = workspace?.name || workspace?.displayName || workspaceKey;
    const workspaceRoot = workspace?.providerSourceRoot || workspace?.checkoutPath || workspace?.root || '';
    const identity = workspaceIdentity(workspace);
    const existing = this.panels.get(workspaceKey);
    if (existing?.identity === identity) {
      existing.panel.reveal?.();
      await existing.reload(options.guthonVersion ?? existing.selectedDialect);
      return existing.panel;
    }
    existing?.close();

    const panel = this.vscode.window.createWebviewPanel(
      'guthonImpactAssessment',
      `影响评估 · ${workspaceName}`,
      this.vscode.ViewColumn?.One ?? 1,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    const state = {
      panel,
      workspaceKey,
      workspaceName,
      workspaceRoot,
      identity,
      close: () => {
        if (this.panels.get(workspaceKey) !== state) return;
        this.panels.delete(workspaceKey);
        state.generation++;
        panel.dispose?.();
      },
      selectedDialect: ALLOWED_DIALECT_VERSIONS.includes(options.guthonVersion) ? options.guthonVersion : '',
      selectedRule: '',
      data: null,
      generation: 0,
      render: (loading = false) => {
        panel.webview.html = impactPanelHtml(state.data, {
          selectedDialect: state.selectedDialect,
          selectedRule: state.selectedRule,
          workspaceName: state.workspaceName,
          loading,
        });
      },
      reload: async (dialectVersion = state.selectedDialect) => {
        const generation = ++state.generation;
        state.selectedDialect = ALLOWED_DIALECT_VERSIONS.includes(dialectVersion) ? dialectVersion : '';
        state.render(true);
        const args = ['--limit', String(options.limit || 200)];
        if (state.selectedDialect) args.unshift('--guthon-version', state.selectedDialect);
        try {
          const result = await this.runBackend(workspaceKey, 'impact-assess', args);
          if (generation !== state.generation) return;
          if (result?.workspaceKey && result.workspaceKey !== workspaceKey) throw new Error('影响评估返回的项目不匹配');
          state.data = normalizeImpactData(result, workspaceKey);
        } catch (error) {
          if (generation !== state.generation) return;
          this.log(`影响评估执行失败 · ${workspaceKey} · ${error.message}`);
          state.data = normalizeImpactData({
            workspaceKey,
            executed: false,
            status: /unknown command|unrecognized arguments|invalid choice|不支持/i.test(String(error.message || '')) ? 'not-executed' : 'env-error',
            reason: error.message,
          }, workspaceKey);
        }
        state.render(false);
      },
    };
    this.panels.set(workspaceKey, state);

    const msgDisposable = panel.webview.onDidReceiveMessage((message) => {
      if (this.panels.get(workspaceKey) !== state) return;
      void handleImpactPanelMessage(message, {
        onChangeDialect: async (version) => {
          state.selectedRule = '';
          await state.reload(version);
        },
        onRefresh: async (version) => {
          await state.reload(version);
        },
        onFilterRule: async (code) => {
          state.selectedRule = code;
          state.render(false);
        },
        onJump: async ({ sourcePath, line, column }) => {
          try {
            if (!path.isAbsolute(state.workspaceRoot)) return;
            const generation = state.generation;
            const target = resolveJumpTarget(sourcePath, state.workspaceRoot);
            if (!target) return;
            const document = await this.vscode.workspace.openTextDocument(this.vscode.Uri.file(target));
            if (generation !== state.generation) return;
            const position = new this.vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1));
            const selection = new this.vscode.Range(position, position);
            await this.vscode.window.showTextDocument(document, { selection, preview: true });
          } catch (error) {
            if (this.panels.get(workspaceKey) !== state) return;
            this.vscode.window.showErrorMessage?.(`无法跳转到源码：${error.message}`);
          }
        },
      });
    });

    panel.onDidDispose?.(() => {
      state.generation++;
      msgDisposable?.dispose?.();
      if (this.panels.get(workspaceKey) === state) this.panels.delete(workspaceKey);
    });

    await state.reload(state.selectedDialect);
    return panel;
  }

  dispose() {
    for (const state of this.panels.values()) state.close();
  }
}

module.exports = {
  ALLOWED_DIALECT_VERSIONS,
  COMPLEXITY_RULE_CODES,
  ImpactAssessmentPanel,
  workspaceIdentity,
  escapeHtml,
  filterImpactData,
  handleImpactPanelMessage,
  impactPanelHtml,
  normalizeImpactData,
  resolveJumpTarget,
};
