const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const {
  clearDialectFilterCache,
  resolveDialectFilter,
  filterItemsByDialect,
  normalizeDialect,
} = require('../src/api-completion');
const { PlatformReferences } = require('../src/api/platform-reference');
const {
  COLLECTION_NAME,
  RuleDiagnosticsManager,
  formatHealthStatusBar,
  healthReportMarkdown,
  lintStatusSummary,
  normalizeLintResult,
} = require('../src/rule-diagnostics');
const { environmentReportMarkdown, showEnvironmentCheck } = require('../src/environment-check');
const {
  ImpactAssessmentPanel,
  filterImpactData,
  handleImpactPanelMessage,
  impactPanelHtml,
  resolveJumpTarget,
} = require('../src/impact-panel');
const { ProjectOverview } = require('../src/project-overview');
const { cardModel, projectCardHtml, ProjectCardProvider } = require('../src/api/project-card');

function createTempGuthonWorkspace(t, { versions = null, apiIndex = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-m1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (versions !== null || apiIndex !== null) {
    fs.mkdirSync(path.join(dir, '.guthon'), { recursive: true });
  }
  if (versions !== null) {
    fs.writeFileSync(path.join(dir, '.guthon', 'api-versions.json'), JSON.stringify(versions), 'utf8');
  }
  if (apiIndex !== null) {
    fs.writeFileSync(path.join(dir, '.guthon', 'api-index.json'), JSON.stringify(apiIndex), 'utf8');
  }
  return dir;
}

const SAMPLE_API_INDEX = {
  schemaVersion: 2,
  versions: {
    '1.5': {
      apis: [
        '$vs.util.isNull',
        '$vs.dbTools.callProc',
        'SQLTools.isNull',
      ],
    },
    '2.0': {
      apis: [
        '$vs.util.isNull',
        '$vs.dbTools.globalTransContinue',
        'SQLTools.isNull',
        'SQLTools.isEmpty',
      ],
    },
  },
};

function loadExtensionProviders() {
  const file = path.join(__dirname, '../src/extension.js');
  const nativeRequire = createRequire(file);
  const vscode = {
    CompletionItemKind: { Function: 1, Class: 2, Snippet: 3 },
    Range: class { constructor(...args) { this.args = args; } },
    CompletionItem: class { constructor(label, kind) { Object.assign(this, { label, kind }); } },
    MarkdownString: class { constructor(value) { this.value = value; } },
    SnippetString: class { constructor(value) { this.value = value; } },
    Hover: class { constructor(contents, range) { Object.assign(this, { contents, range }); } },
    window: { createOutputChannel: () => ({ appendLine() {} }) },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
  };
  const loaded = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(file, 'utf8'),
    {
      require: (name) => (name === 'vscode' ? vscode : nativeRequire(name)),
      module: loaded,
      exports: loaded.exports,
      process,
      console,
      Buffer,
      setTimeout,
      clearTimeout,
    },
    { filename: file }
  );
  return {
    createProvider: loaded.exports.createProvider,
    createHoverProvider: loaded.exports.createHoverProvider,
    context: { extensionPath: path.join(__dirname, '..') },
  };
}

function makeDocument(lineText, fsPath, languageId = 'guthon-gss') {
  return {
    languageId,
    version: 1,
    uri: { scheme: 'file', fsPath },
    lineAt: () => ({ text: lineText }),
    getWordRangeAtPosition: (_pos, regex) => {
      const match = regex.exec(lineText);
      return match ? { start: match.index, end: match.index + match[0].length, text: match[0] } : undefined;
    },
    getText: (range) => (range?.text ?? lineText),
  };
}

// ---------------------------------------------------------------------------
// 1. P0-02: Workspace-aware Dialect Filtering in Completion & Hover
// ---------------------------------------------------------------------------

test('resolveDialectFilter maps 1.5, 2.0, 3.0.0/3.*, and unspecified common set accurately', (t) => {
  clearDialectFilterCache();
  const root = createTempGuthonWorkspace(t, {
    apiIndex: SAMPLE_API_INDEX,
    versions: {
      workspaces: {
        'projects.v15': '1.5',
        'projects.v20': '2.0',
        'projects.v300': '3.0.0',
        'projects.v32': '3.2.1',
      },
    },
  });

  assert.equal(normalizeDialect('1.5'), '1.5');
  assert.equal(normalizeDialect('2.0'), '2.0');
  assert.equal(normalizeDialect('3.0.0'), '2.0');
  assert.equal(normalizeDialect('3.1'), '2.0');
  assert.equal(normalizeDialect(''), null);

  const f15 = resolveDialectFilter(root, 'projects.v15');
  assert.equal(f15.active, true);
  assert.equal(f15.dialect, '1.5');
  assert.equal(f15.label, '1.5');
  assert.equal(f15.allows('$vs.dbTools.callProc'), true);
  assert.equal(f15.allows('$vs.dbTools.globalTransContinue'), false);
  assert.equal(f15.allows('$vs.util.isNull'), true);

  const f20 = resolveDialectFilter(root, 'projects.v20');
  assert.equal(f20.dialect, '2.0');
  assert.equal(f20.label, '2.0');
  assert.equal(f20.allows('$vs.dbTools.globalTransContinue'), true);
  assert.equal(f20.allows('$vs.dbTools.callProc'), false);

  const f300 = resolveDialectFilter(root, 'projects.v300');
  assert.equal(f300.dialect, '2.0');
  assert.equal(f300.platformVersion, '3.0.0');
  assert.match(f300.label, /2\.0/);
  assert.equal(f300.allows('$vs.dbTools.globalTransContinue'), true);
  assert.equal(f300.allows('$vs.dbTools.callProc'), false);

  const f32 = resolveDialectFilter(root, 'projects.v32');
  assert.equal(f32.dialect, '2.0');
  assert.equal(f32.allows('$vs.dbTools.globalTransContinue'), true);

  const fCommon = resolveDialectFilter(root, 'projects.unregistered');
  assert.equal(fCommon.active, true);
  assert.equal(fCommon.dialect, null);
  assert.equal(fCommon.confirmed, false);
  assert.equal(fCommon.label, '公共集合（未确认方言）');
  assert.equal(fCommon.allows('$vs.util.isNull'), true);
  assert.equal(fCommon.allows('$vs.dbTools.globalTransContinue'), false);
  assert.equal(fCommon.allows('$vs.dbTools.callProc'), false);
});

test('completion & hover filter per workspace without cross-contamination and show provenance', async (t) => {
  clearDialectFilterCache();
  const root = createTempGuthonWorkspace(t, {
    apiIndex: SAMPLE_API_INDEX,
    versions: {
      workspaces: {
        'projects.old15': '1.5',
        'projects.new20': '3.0.0',
      },
    },
  });
  const dir15 = path.join(root, 'workspace', 'old15');
  const dir20 = path.join(root, 'workspace', 'new20');
  const dirUnk = path.join(root, 'workspace', 'unknown');
  for (const dir of [dir15, dir20, dirUnk]) fs.mkdirSync(dir, { recursive: true });

  const workspaces = new Map([
    ['projects.old15', { root: dir15 }],
    ['projects.new20', { root: dir20 }],
    ['projects.unknown', { root: dirUnk }],
  ]);
  const api = {
    editorState: {
      workspaces,
      documentPath: (_key, state, doc) => (doc.uri.fsPath.startsWith(state.root) ? path.relative(state.root, doc.uri.fsPath) : ''),
    },
    sourceTree: { indexGenerations: new Map([['projects.old15', 'g1'], ['projects.new20', 'g1'], ['projects.unknown', 'g1']]) },
    run: async () => ({
      items: [
        { language: 'java', apiPath: '$vs.dbTools.callProc', prefix: '$vs.dbTools.callProc', signature: 'callProc()', body: '$vs.dbTools.callProc()' },
        { language: 'java', apiPath: '$vs.dbTools.globalTransContinue', prefix: '$vs.dbTools.globalTransContinue', signature: 'globalTransContinue()', body: '$vs.dbTools.globalTransContinue()' },
      ],
    }),
  };
  const refs = new PlatformReferences(api);
  const { createProvider, createHoverProvider, context } = loadExtensionProviders();
  const provider = createProvider(context, (doc) => refs.data(doc), (doc) => refs.dialectFilter(doc));
  const hoverProvider = createHoverProvider(context, (doc) => refs.dialectFilter(doc));

  const doc15 = makeDocument('$vs.dbTools.', path.join(dir15, 'proc.gss'));
  const doc20 = makeDocument('$vs.dbTools.', path.join(dir20, 'proc.gss'));
  const docUnk = makeDocument('$vs.dbTools.', path.join(dirUnk, 'proc.gss'));

  // 1.5 project: callProc allowed, globalTransContinue filtered out
  const items15 = await provider.provideCompletionItems(doc15, { line: 0, character: '$vs.dbTools.'.length });
  assert.ok(items15.some((i) => i.detail.includes('$vs.dbTools.callProc')));
  assert.ok(!items15.some((i) => i.detail.includes('$vs.dbTools.globalTransContinue')));
  assert.match(items15[0].detail, /方言 1\.5/);
  assert.match(items15[0].documentation.value, /谷神方言：1\.5/);

  // Switch immediately to 3.0.0 (2.0) project: globalTransContinue allowed, callProc filtered out
  const items20 = await provider.provideCompletionItems(doc20, { line: 0, character: '$vs.dbTools.'.length });
  assert.ok(items20.some((i) => i.detail.includes('$vs.dbTools.globalTransContinue')));
  assert.ok(!items20.some((i) => i.detail.includes('$vs.dbTools.callProc')));
  assert.match(items20[0].detail, /方言 2\.0/);

  // Switch back to 1.5: still isolated, zero cross-contamination
  const items15Again = await provider.provideCompletionItems(doc15, { line: 0, character: '$vs.dbTools.'.length });
  assert.ok(items15Again.some((i) => i.detail.includes('$vs.dbTools.callProc')));
  assert.ok(!items15Again.some((i) => i.detail.includes('$vs.dbTools.globalTransContinue')));

  // Unspecified project: common set excludes both version-exclusive symbols
  const itemsUnk = await provider.provideCompletionItems(docUnk, { line: 0, character: '$vs.dbTools.'.length });
  assert.ok(!itemsUnk.some((i) => i.detail.includes('$vs.dbTools.callProc')));
  assert.ok(!itemsUnk.some((i) => i.detail.includes('$vs.dbTools.globalTransContinue')));

  const commonUnkDoc = makeDocument('$vs.util.', path.join(dirUnk, 'proc.gss'));
  const utilItemsUnk = await provider.provideCompletionItems(commonUnkDoc, { line: 0, character: '$vs.util.'.length });
  assert.ok(utilItemsUnk.some((i) => i.detail.includes('$vs.util.isNull')));
  assert.match(utilItemsUnk[0].detail, /公共集合（未确认方言）/);

  // Hover filtering & provenance
  const hoverCallProc15 = hoverProvider.provideHover(makeDocument('$vs.dbTools.callProc', path.join(dir15, 'proc.gss')), { line: 0, character: 12 });
  assert.ok(hoverCallProc15);
  assert.match(hoverCallProc15.contents.value, /谷神方言：1\.5/);
  const hoverCallProc20 = hoverProvider.provideHover(makeDocument('$vs.dbTools.callProc', path.join(dir20, 'proc.gss')), { line: 0, character: 12 });
  assert.equal(hoverCallProc20, undefined);

  const hoverGlobal20 = hoverProvider.provideHover(makeDocument('$vs.dbTools.globalTransContinue', path.join(dir20, 'proc.gss')), { line: 0, character: 12 });
  assert.ok(hoverGlobal20);
  assert.match(hoverGlobal20.contents.value, /谷神方言：2\.0/);
  const hoverGlobal15 = hoverProvider.provideHover(makeDocument('$vs.dbTools.globalTransContinue', path.join(dir15, 'proc.gss')), { line: 0, character: 12 });
  assert.equal(hoverGlobal15, undefined);
});

test('absent api-index.json stays completely backward-compatible without filtering', (t) => {
  clearDialectFilterCache();
  const root = createTempGuthonWorkspace(t);
  const filter = resolveDialectFilter(root, 'projects.any');
  assert.equal(filter.active, false);
  assert.equal(filter.hasApiIndex, false);
  const items = [{ apiPath: '$vs.dbTools.callProc' }, { apiPath: '$vs.dbTools.globalTransContinue' }];
  assert.deepEqual(filterItemsByDialect(items, filter), items);
});

// ---------------------------------------------------------------------------
// 2. P0-03 & P1-07: Rule Diagnostics & Project Health StatusBar
// ---------------------------------------------------------------------------

function createMockVscode() {
  const collections = new Map();
  const statusItems = [];
  const messages = { info: [], warn: [], error: [] };
  const commands = [];
  const openedDocs = [];
  return {
    collections,
    statusItems,
    messages,
    commands,
    openedDocs,
    vscode: {
      StatusBarAlignment: { Left: 1, Right: 2 },
      DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
      ViewColumn: { One: 1 },
      Uri: { file: (fsPath) => ({ scheme: 'file', fsPath, toString: () => `file://${fsPath}` }) },
      Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
      Range: class {
        constructor(startLine, startCol, endLine, endCol) {
          if (typeof startLine === 'object') {
            this.start = startLine;
            this.end = startCol;
          } else {
            this.start = { line: startLine, character: startCol };
            this.end = { line: endLine, character: endCol };
          }
        }
      },
      Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
      languages: {
        createDiagnosticCollection(name) {
          const entries = new Map();
          const col = {
            name,
            entries,
            set(uri, diags) { entries.set(uri.fsPath, diags); },
            delete(uri) { entries.delete(uri.fsPath); },
            clear() { entries.clear(); },
            dispose() { col.disposed = true; entries.clear(); },
          };
          collections.set(name, col);
          return col;
        },
      },
      window: {
        createStatusBarItem(alignment, priority) {
          const item = {
            alignment,
            priority,
            visible: false,
            show() { item.visible = true; },
            hide() { item.visible = false; },
            dispose() { item.disposed = true; },
          };
          statusItems.push(item);
          return item;
        },
        showInformationMessage: (msg) => { messages.info.push(msg); },
        showWarningMessage: (msg) => { messages.warn.push(msg); },
        showErrorMessage: (msg) => { messages.error.push(msg); },
        showQuickPick: async (items) => items[0],
        showTextDocument: async (doc, opts) => { openedDocs.push({ doc, opts }); return doc; },
      },
      workspace: {
        openTextDocument: async (arg) => ({ arg }),
      },
      commands: {
        executeCommand: async (...args) => { commands.push(args); },
      },
    },
  };
}

test('rule-diagnostics handles all 5 statuses and never shows passed when not-executed or env-error', async () => {
  // Pure normalization invariant: executed === false can NEVER become clean
  const forgedClean = normalizeLintResult({ ok: true, status: 'clean', executed: false, findings: [] }, 'projects.a');
  assert.equal(forgedClean.status, 'not-executed');
  assert.doesNotMatch(lintStatusSummary(forgedClean), /通过|clean/i);

  const envErr = normalizeLintResult({ ok: false, status: 'env-error', executed: false, reason: 'python missing', findings: [] }, 'projects.a');
  assert.equal(envErr.status, 'env-error');
  assert.match(lintStatusSummary(envErr), /环境异常/);
  assert.doesNotMatch(lintStatusSummary(envErr), /通过/);

  const mock = createMockVscode();
  let nextResponse = null;
  const healthUpdates = [];
  const manager = new RuleDiagnosticsManager({
    vscode: mock.vscode,
    runBackend: async (_key, cmd) => {
      if (cmd === 'lint') return nextResponse;
      if (cmd === 'project-health') {
        return {
          workspaceKey: 'projects.a',
          sourceMode: 'api',
          dialect: { platformVersion: '3.0.0', dialect: '2.0', confirmed: true },
          governance: { installed: true, status: 'ready', standardsVersion: '2026.12.25.1', pluginVersion: '1.2.3', conflictCount: 0, hookObserved: true },
          index: { ready: true, complete: true, diagnosticCount: 0, sourceCount: 42 },
          pendingOperations: { count: 2, items: [{ operationId: 'op-1', status: 'pending' }] },
          lint: { status: 'warning', errorCount: 0, warningCount: 1 },
          status: 'warning',
        };
      }
      return {};
    },
    getWorkspace: async () => ({ workspaceKey: 'projects.a', name: '示例项目', root: '/workspace/a' }),
    onHealthChange: (key, h) => healthUpdates.push({ key, h }),
  });

  const col = mock.collections.get(COLLECTION_NAME);
  const statusBar = mock.statusItems[0];
  assert.ok(col);
  assert.equal(statusBar.command, 'gushenCompletion.showProjectHealth');

  // 1) error status with findings
  nextResponse = {
    ok: true,
    status: 'error',
    executed: true,
    exitCode: 1,
    mode: 'full',
    workspaceKey: 'projects.a',
    dialect: { platformVersion: '3.0.0', dialect: '2.0', confirmed: true },
    checkedCount: 5,
    errorCount: 1,
    warningCount: 1,
    findings: [
      { path: 'systems/S/a.gss', line: 12, column: 4, code: 'GUTHON001', severity: 'error', message: '禁止直接赋值 $result' },
      { path: 'systems/S/a.gss', line: 20, column: 1, code: 'GUTHON006', severity: 'warning', message: '未知 API' },
    ],
  };
  const errRes = await manager.runWorkspaceLint('projects.a');
  assert.equal(errRes.status, 'error');
  const fileDiags = col.entries.get(path.resolve('/workspace/a', 'systems/S/a.gss'));
  assert.equal(fileDiags.length, 2);
  assert.equal(fileDiags[0].severity, mock.vscode.DiagnosticSeverity.Error);
  assert.equal(fileDiags[0].code, 'GUTHON001');
  assert.equal(fileDiags[0].range.start.line, 11);
  assert.equal(fileDiags[0].range.start.character, 3);
  assert.equal(fileDiags[1].severity, mock.vscode.DiagnosticSeverity.Warning);
  assert.match(statusBar.text, /方言 2\.0/);
  assert.match(statusBar.text, /错误 1/);

  // 2) warning status
  nextResponse = { ok: true, status: 'warning', executed: true, errorCount: 0, warningCount: 2, findings: [] };
  assert.equal((await manager.runWorkspaceLint('projects.a')).status, 'warning');
  assert.match(statusBar.text, /警告 2/);

  // 3) clean status (executed: true)
  nextResponse = { ok: true, status: 'clean', executed: true, checkedCount: 10, errorCount: 0, warningCount: 0, findings: [] };
  assert.equal((await manager.runWorkspaceLint('projects.a')).status, 'clean');
  assert.match(statusBar.text, /检查通过/);

  // 4) env-error status
  nextResponse = { ok: false, status: 'env-error', executed: false, reason: 'linter missing', findings: [] };
  assert.equal((await manager.runWorkspaceLint('projects.a')).status, 'env-error');
  assert.match(statusBar.text, /检查异常/);
  assert.doesNotMatch(statusBar.text, /检查通过/);

  // 5) not-executed status
  nextResponse = { ok: false, status: 'not-executed', executed: false, reason: 'no target', findings: [] };
  assert.equal((await manager.runWorkspaceLint('projects.a')).status, 'not-executed');
  assert.match(statusBar.text, /未检查/);
  assert.doesNotMatch(statusBar.text, /检查通过/);

  // refreshHealth populates status bar with dialect, standards version, pendingOps
  await manager.refreshHealth('projects.a');
  assert.match(statusBar.text, /方言 2\.0/);
  assert.match(statusBar.text, /规范 2026\.12\.25\.1/);
  assert.match(statusBar.text, /待核验 2/);
  assert.ok(healthUpdates.length > 0);

  // formatHealthStatusBar with unconfirmed dialect
  const unconfirmed = formatHealthStatusBar({
    workspaceKey: 'projects.u',
    health: { dialect: { confirmed: false }, governance: { installed: false }, pendingOperations: { count: 0 }, lint: { status: 'not-executed', executed: false } },
  });
  assert.match(unconfirmed.text, /方言 未确认/);
  assert.match(unconfirmed.text, /规范未安装/);
  assert.match(unconfirmed.text, /未检查/);

  manager.dispose();
  assert.equal(col.disposed, true);
  assert.equal(statusBar.disposed, true);
});

// ---------------------------------------------------------------------------
// 3. environment-check.js: team-governance check
// ---------------------------------------------------------------------------

test('environment-check accepts team-governance check label and dispatches syncTeamRules action', async () => {
  const report = {
    ok: true,
    workspaceKey: 'projects.demo',
    coverage: 'LOCAL_DEPENDENCIES_ONLY',
    health: 'WARN',
    checks: [
      { name: 'python', status: 'PASS', required: true, message: 'python ready' },
      { name: 'team-governance', status: 'WARN', required: false, message: '规范版本可更新', action: 'governance' },
    ],
  };
  const md = environmentReportMarkdown(report, 'projects.demo');
  assert.match(md, /团队规范治理/);
  assert.match(md, /规范版本可更新/);

  const calls = [];
  await showEnvironmentCheck({
    workspaceKey: 'projects.demo',
    client: { async run() { return report; } },
    vscode: {
      StatusBarAlignment: { Left: 1 },
      commands: { async executeCommand(...args) { calls.push(args); } },
      workspace: { async openTextDocument(doc) { return doc; } },
      window: {
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        async showQuickPick(items) {
          const govItem = items.find((item) => item.check?.name === 'team-governance');
          assert.ok(govItem);
          assert.match(govItem.label, /团队规范治理/);
          assert.equal(govItem.detail, '同步团队规则');
          return govItem;
        },
        async showTextDocument(doc) { return doc; },
      },
    },
  });
  assert.deepEqual(calls, [['gushenCompletion.syncTeamRules']]);
});

// ---------------------------------------------------------------------------
// 4. P2-02: Impact Assessment Panel
// ---------------------------------------------------------------------------

test('impact-panel renders KPIs, escapes HTML, filters rules, and dispatches jump safely', async () => {
  const sampleData = {
    workspaceKey: 'projects.demo',
    dialect: { platformVersion: '3.0.0', dialect: '2.0', confirmed: true },
    executed: true,
    status: 'warning',
    summary: { totalFragments: 88, blockedFragments: 2, errorCount: 3, warningCount: 9 },
    byRule: [
      { code: 'GUTHON015', severity: 'warning', count: 4, mode: 'warn' },
      { code: 'GUTHON001', severity: 'error', count: 3, mode: 'error' },
    ],
    hotspots: [
      {
        sourceId: 'P1',
        sourcePath: 'systems/S/<evil>.gss',
        sourceName: '<script>alert(1)</script>',
        fragmentType: 'procedure',
        lineCount: 410,
        maxNesting: 8,
        errorCount: 1,
        warningCount: 3,
        codes: ['GUTHON015', 'GUTHON016'],
        line: 42,
      },
      {
        sourceId: 'P2',
        sourcePath: 'systems/S/clean_err.gss',
        sourceName: '保存单据',
        fragmentType: 'procedure',
        lineCount: 90,
        maxNesting: 2,
        errorCount: 2,
        warningCount: 0,
        codes: ['GUTHON001'],
        line: 15,
      },
    ],
    findings: [
      { path: 'systems/S/<evil>.gss', line: 42, column: 3, code: 'GUTHON015', severity: 'warning', message: '函数过长 <b>410</b>' },
      { path: 'systems/S/clean_err.gss', line: 15, column: 1, code: 'GUTHON001', severity: 'error', message: '直接赋值 $result' },
    ],
    truncated: false,
    reason: '',
  };

  const html = impactPanelHtml(sampleData, { nonce: 'fixed-nonce', selectedDialect: '3.0.0', workspaceName: '演示<项目>' });
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'nonce-fixed-nonce'; script-src 'nonce-fixed-nonce'"/);
  assert.match(html, /88/);
  assert.match(html, /GUTHON015/);
  assert.match(html, /GUTHON016/);
  assert.match(html, /410/);
  assert.match(html, /演示&lt;项目&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<b>410</b>'), false);
  assert.match(html, /<option value="3\.0\.0" selected>/);

  // Rule filter narrows hotspots & findings
  const filtered = filterImpactData(sampleData, 'GUTHON015');
  assert.equal(filtered.hotspots.length, 1);
  assert.equal(filtered.hotspots[0].sourceId, 'P1');
  assert.equal(filtered.findings.length, 1);
  assert.equal(filtered.findings[0].code, 'GUTHON015');

  // Message dispatch & path traversal protection
  const dispatched = [];
  await handleImpactPanelMessage({ type: 'changeDialect', guthonVersion: '1.5' }, { onChangeDialect: (v) => dispatched.push(['dialect', v]) });
  await handleImpactPanelMessage({ type: 'filterRule', ruleCode: 'GUTHON015' }, { onFilterRule: (c) => dispatched.push(['rule', c]) });
  await handleImpactPanelMessage({ type: 'jump', sourcePath: 'systems/S/a.gss', line: 18, column: 5 }, { onJump: (j) => dispatched.push(['jump', j]) });
  assert.deepEqual(dispatched, [
    ['dialect', '1.5'],
    ['rule', 'GUTHON015'],
    ['jump', { sourcePath: 'systems/S/a.gss', line: 18, column: 5 }],
  ]);
  assert.throws(() => resolveJumpTarget('../../etc/passwd', '/workspace/demo'), /超出当前工作区目录边界/);

  // Full ImpactAssessmentPanel lifecycle & jump execution
  const mock = createMockVscode();
  let messageHandler;
  let webviewHtml = '';
  mock.vscode.window.createWebviewPanel = () => ({
    webview: {
      get html() { return webviewHtml; },
      set html(v) { webviewHtml = v; },
      onDidReceiveMessage(cb) { messageHandler = cb; return { dispose() {} }; },
    },
    onDidDispose() {},
    reveal() {},
    dispose() {},
  });
  const backendCalls = [];
  const panelMgr = new ImpactAssessmentPanel({
    vscode: mock.vscode,
    runBackend: async (key, cmd, args) => {
      backendCalls.push({ key, cmd, args });
      return sampleData;
    },
  });
  await panelMgr.open({ workspaceKey: 'projects.demo', name: '演示项目', root: '/workspace/demo' });
  assert.equal(backendCalls.length, 1);
  assert.equal(backendCalls[0].cmd, 'impact-assess');
  assert.match(webviewHtml, /GUTHON015/);

  await messageHandler({ type: 'jump', sourcePath: 'systems/S/clean_err.gss', line: 15, column: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mock.openedDocs.length, 1);
  assert.equal(mock.openedDocs[0].doc.arg.fsPath, path.resolve('/workspace/demo', 'systems/S/clean_err.gss'));
  assert.equal(mock.openedDocs[0].opts.selection.start.line, 14);
  assert.equal(mock.openedDocs[0].opts.selection.start.character, 1);
  panelMgr.dispose();
});

// ---------------------------------------------------------------------------
// 5. ProjectOverview & ProjectCard: Additive Health Metadata
// ---------------------------------------------------------------------------

test('ProjectOverview and ProjectCard surface health metadata when present and stay backward-compatible when absent', async () => {
  class EventEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
  class TreeItem { constructor(label) { this.label = label; } }
  const vscode = { EventEmitter, TreeItem, TreeItemCollapsibleState: { None: 0 }, ThemeIcon: class { constructor(id) { this.id = id; } } };
  const workspace = {
    workspaceKey: 'projects.a',
    name: '项目甲',
    sourceMode: 'api',
    root: '/home/var/a',
    workspaceBinding: { digest: 'd1' },
  };
  const status = {
    settings: { serverUrl: 'https://project.invalid', systemIds: ['S1'], allSystems: false },
    summary: { sourceCount: 10, changedCount: 0, uploadableCount: 0 },
    files: [],
  };

  // Without health metadata: identical legacy presentation
  const overview = new ProjectOverview({ vscode });
  overview.setSnapshot({ workspaces: [workspace], configErrors: [] }, 'projects.a');
  const baseItem = overview.getTreeItem(overview.getChildren()[0]);
  assert.equal(baseItem.description, 'API · 状态待检查');

  const baseCardHtml = projectCardHtml(cardModel(workspace, status), { nonce: 'n1' });
  assert.equal(baseCardHtml.includes('health-summary'), false);
  assert.deepEqual(
    [.../<nav class="project-tools"[^>]*>([\s\S]*?)<\/nav>/.exec(baseCardHtml)[1].matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]),
    ['search', 'changes', 'history', 'scope', 'index', 'doctor']
  );

  // With health metadata: additive dialect, standardsVersion, pendingOps, lint
  const health = {
    workspaceKey: 'projects.a',
    dialect: { platformVersion: '3.0.0', dialect: '2.0', confirmed: true },
    governance: { installed: true, status: 'ready', standardsVersion: '2026.12.25.1', conflictCount: 0 },
    pendingOperations: { count: 3, items: [] },
    lint: { status: 'error', executed: true, errorCount: 2, warningCount: 1 },
    status: 'error',
  };
  overview.updateHealth('projects.a', health);
  const richItem = overview.getTreeItem(overview.getChildren()[0]);
  assert.match(richItem.description, /2\.0/);
  assert.match(richItem.description, /待核验 3/);
  assert.match(richItem.description, /2 错/);
  assert.match(richItem.tooltip, /方言：2\.0/);
  assert.match(richItem.tooltip, /规范：2026\.12\.25\.1/);

  const richCardHtml = projectCardHtml(cardModel(workspace, status, { authenticated: true, session: { userName: 'Tester' } }, health), { nonce: 'n2' });
  assert.match(richCardHtml, /class="health-summary"/);
  assert.match(richCardHtml, /方言 2\.0/);
  assert.match(richCardHtml, /规范 2026\.12\.25\.1/);
  assert.match(richCardHtml, /待核验 3/);
  assert.match(richCardHtml, /错误 2/);
  // Still exactly 6 common tools
  assert.deepEqual(
    [.../<nav class="project-tools"[^>]*>([\s\S]*?)<\/nav>/.exec(richCardHtml)[1].matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]),
    ['search', 'changes', 'history', 'scope', 'index', 'doctor']
  );

  // ProjectCardProvider.updateHealth re-renders active workspace card
  const provider = new ProjectCardProvider({
    context: { extensionPath: path.resolve(__dirname, '..') },
    vscode: { commands: {} },
    getWorkspaces: async () => [workspace],
    api: { readProjectSummary: async () => status, run: async () => ({ authenticated: true, session: { userName: 'Tester' } }) },
  });
  provider.view = { webview: { html: '' } };
  await provider.refresh();
  assert.equal(provider.view.webview.html.includes('class="health-summary"'), false);
  provider.updateHealth('projects.a', health);
  assert.match(provider.view.webview.html, /方言 2\.0/);
  assert.match(provider.view.webview.html, /待核验 3/);
  provider.dispose();
});

test('cross-layer contract compatibility: backend dict byRule, absolute path boundary, backend governance schema, and version normalization', () => {
  // 1. Backend lint_runner.py emits byRule as a dict; impactPanelHtml must render rule pills
  const dictByRulePayload = {
    workspaceKey: 'projects.demo',
    dialect: { platformVersion: '3.0.0', dialect: '2.0', confirmed: true },
    executed: true,
    status: 'warning',
    summary: { totalFragments: 5, blockedFragments: 0, errorCount: 0, warningCount: 3 },
    byRule: {
      GUTHON006: { count: 2, severity: 'warning', fragments: 2, sampleMessage: 'legacy api' },
      GUTHON015: { count: 1, severity: 'warning', fragments: 1, sampleMessage: 'deep nesting' },
    },
    hotspots: [{ sourceId: 'P1', sourcePath: 'systems/S/a.gss', sourceName: 'A', fragmentType: 'procedure', lineCount: 120, maxNesting: 5, errorCount: 0, warningCount: 2, codes: ['GUTHON006'] }],
    findings: [{ path: 'systems/S/a.gss', line: 10, column: 1, code: 'GUTHON006', severity: 'warning', message: 'legacy api' }],
  };
  const html = impactPanelHtml(dictByRulePayload, { nonce: 'n-dict' });
  assert.match(html, /data-rule="GUTHON006"/);
  assert.match(html, /data-rule="GUTHON015"/);
  assert.match(html, /全部规则 \(3\)/);

  // 2. Absolute paths outside workspaceRoot must be rejected by resolveJumpTarget
  assert.throws(() => resolveJumpTarget('/etc/passwd', '/workspace/demo'), /超出当前工作区目录边界/);
  assert.equal(resolveJumpTarget('/workspace/demo/systems/S/a.gss', '/workspace/demo'), path.resolve('/workspace/demo/systems/S/a.gss'));

  // 3. Backend team_governance.py schema renders accurately in healthReportMarkdown
  const backendGov = {
    installed: true,
    status: 'warning',
    standardsVersion: '2026.12.25.1',
    publishedStandardsVersion: '2026.12.26.1',
    updateAvailable: true,
    linter: { present: true, valid: true },
    apiIndex: { present: true, available: true, schemaVersion: 1 },
    gitHook: { isGitRepo: true, hooksPathConfigured: true, gitConfigConflict: false },
    hookRuntime: { present: true, valid: true, ready: true },
    conflicts: ['.guthon/config.json'],
    conflictCount: 1,
    hookObserved: true,
    warnings: ['团队规范有新版本可更新'],
    errors: [],
  };
  const md = healthReportMarkdown({
    workspaceKey: 'projects.demo',
    health: {
      sourceMode: 'api',
      status: 'warning',
      dialect: { platformVersion: '2.0', dialect: '2.0', confirmed: true },
      governance: backendGov,
      index: { ready: true, complete: true, sourceCount: 12, diagnosticCount: 0 },
      pendingOperations: {
        count: 1,
        items: [{ kind: 'api-upload', operationId: 'op-99', stage: 'REMOTE_VERIFIED_LOCAL_CONFLICT', paths: ['a.vm'] }],
      },
      lint: { status: 'clean', executed: true, errorCount: 0, warningCount: 0 },
    },
    governance: backendGov,
  });
  assert.match(md, /2026\.12\.25\.1 \/ 发布 2026\.12\.26\.1（有更新）/);
  assert.match(md, /Linter：正常/);
  assert.match(md, /API 索引：有效（schema v1）/);
  assert.match(md, /Git Pre-commit：已安装/);
  assert.match(md, /Host Hook：已观测且就绪/);
  const stale = healthReportMarkdown({workspaceKey:'projects.demo', governance:{
    ...backendGov, gitHook:{isGitRepo:true,hooksPathConfigured:false,gitConfigConflict:'.git/hooks'},
    hookRuntime:{present:true,ready:true,stale:true,versionMatchesBootstrap:false}},
    health:{pendingOperations:{count:3,items:[
      {operationKind:'upload'}, {operationKind:'module-upload'}, {operationKind:'platform-request'},
    ]}},
  });
  assert.match(stale, /core\.hooksPath.*冲突/);
  assert.match(stale, /Host Hook：.*版本/);
  assert.doesNotMatch(stale, /已观测且就绪/);
  assert.match(stale, /GUTHON901.*所用客户端.*不影响 Nexus 手动上传/);
  assert.doesNotMatch(stale, /Codex CLI|\s\/hooks/);
  assert.match(stale, /上传 2 批.*平台请求 1 项/);
  assert.match(md, /团队规范有新版本可更新/);
  assert.match(md, /op-99 REMOTE\\_VERIFIED\\_LOCAL\\_CONFLICT a\.vm/);

  // 4. normalizeDialect parity with backend workspace_dialect.py
  assert.equal(normalizeDialect('v1.5.2'), '1.5');
  assert.equal(normalizeDialect('v2.0.1'), '2.0');
  assert.equal(normalizeDialect('v3.0.0'), '2.0');
});

test('impact jumps use the physical checkout and match the exact fragment, even after panel disposal', async () => {
  const mock = createMockVscode();
  let message, dispose, html, finish;
  mock.vscode.window.createWebviewPanel = () => ({
    webview: {
      set html(value) { html = value; },
      onDidReceiveMessage(handler) { message = handler; return { dispose() {} }; },
    },
    onDidDispose(handler) { dispose = handler; },
  });
  const result = {
    executed: true, status: 'warning',
    hotspots: [{ sourcePath: 'D/source.vm', jsonPointer: '/b', codes: ['GUTHON018'] }],
    findings: ['/a', '/b'].map((jsonPointer, i) => ({
      path: 'D/source.vm#' + jsonPointer + '.vm', sourcePath: 'D/source.vm', jsonPointer,
      code: 'GUTHON018', line: i + 7, column: 4,
    })),
  };
  const panel = new ImpactAssessmentPanel({ vscode: mock.vscode, runBackend: async () => result });
  await panel.open({ workspaceKey: 'db', root: '/project', checkoutPath: '/project/checkout' });
  assert.match(html, /data-jump-path="D\/source.vm" data-jump-line="8" data-jump-column="4"/);
  assert.doesNotMatch(html, /data-jump-path="[^"]*#/);
  message({ type: 'jump', sourcePath: 'D/source.vm', line: 8, column: 4 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.openedDocs[0].doc.arg.fsPath, path.resolve('/project/checkout/D/source.vm'));
  panel.runBackend = () => new Promise(resolve => { finish = resolve; });
  const pending = panel.open({ workspaceKey: 'db' });
  const loading = html;
  dispose();
  finish(result);
  await pending;
  assert.equal(html, loading);
});

test('registered source roots resolve dialects without editor state or source-mode markers', async t => {
  const spaceRoot = createTempGuthonWorkspace(t, {
    apiIndex: SAMPLE_API_INDEX,
    versions: { workspaces: { old: '1.5', latest: '3.0.0', current: '2.0' } },
  });
  const home = path.dirname(spaceRoot);
  const entries = [['old', 'database'], ['latest', 'svn'], ['current', 'api'], ['unknown', 'database']];
  const workspaces = entries.map(([workspaceKey, sourceMode], i) => {
    const root = path.join(spaceRoot, 'workspace', '项目' + (i === 1 ? '10' : i + 1));
    const sourceRoots = [{ path: path.join(root, 'checkout') }];
    if (sourceMode === 'svn') sourceRoots.push({path: path.join(spaceRoot, 'second-wc')});
    for (const dir of sourceRoots) fs.mkdirSync(dir.path, {recursive: true});
    return {workspaceKey, sourceMode, root, sourceRoots, spaceRoot};
  });
  const calls = [];
  const api = {editorState: {workspaces: new Map()}, sourceTree: {indexGenerations: new Map()},
    run: async (key) => { calls.push(key); return {items: []}; }};
  const refs = new PlatformReferences(api, {
    getWorkspaces: () => workspaces, getToolHome: () => home, getWorkspaceRoot: () => spaceRoot,
  });
  const physical = (i, source = 0) => makeDocument('$vs.dbTools.', path.join(workspaces[i].sourceRoots[source].path, 'part.gss'));
  const { createProvider, createHoverProvider, context } = loadExtensionProviders();
  const provider = createProvider(context, d => refs.data(d), d => refs.dialectFilter(d));
  const hover = createHoverProvider(context, d => refs.dialectFilter(d));
  for (const [i, expected] of [[0, '1.5'], [1, '2.0 (3.0.0)'], [2, '2.0'], [3, '公共集合（未确认方言）'], [0, '1.5']]) {
    const doc = physical(i);
    const filter = refs.dialectFilter(doc);
    assert.equal(filter.workspaceKey, workspaces[i].workspaceKey);
    assert.equal(filter.label, expected);
    const items = await provider.provideCompletionItems(doc, {line: 0, character: '$vs.dbTools.'.length});
    const has = name => items.some(item => item.detail.includes(name));
    assert.equal(has('$vs.dbTools.callProc'), i === 0);
    assert.equal(has('$vs.dbTools.globalTransContinue'), i === 1 || i === 2);
    const target = makeDocument('$vs.dbTools.callProc', doc.uri.fsPath);
    assert.equal(Boolean(hover.provideHover(target, {line: 0, character: 13})), i === 0);
  }
  assert.equal(refs.dialectFilter(physical(1, 1)).workspaceKey, 'latest');
  assert.deepEqual(calls, ['current']);
  const marker = path.join(workspaces[0].root, 'context');
  fs.mkdirSync(marker);
  fs.writeFileSync(path.join(marker, 'source-mode.json'), JSON.stringify({workspaceKey: 'current'}));
  assert.equal(refs.dialectFilter(physical(0)).workspaceKey, 'old');
  workspaces.push({...workspaces[2], sourceRoots: workspaces[0].sourceRoots});
  assert.equal(refs.dialectFilter(physical(0)).confirmed, false);
  assert.deepEqual(await refs.data(physical(0)), []);
  assert.equal(refs.dialectFilter(makeDocument('', workspaces[0].root + '-copy/proc.gss')).confirmed, false);
  assert.deepEqual(calls, ['current']);
});

test('virtual editors bind the registered project, mode and DATABASE home before choosing dialect', async t => {
  const spaceRoot = createTempGuthonWorkspace(t, {apiIndex: SAMPLE_API_INDEX,
    versions: {workspaces: {db: '1.5', svn: '3.0.0', api: '2.0'}}});
  const home = path.dirname(spaceRoot);
  const workspaces = [['db','database'],['svn','svn'],['api','api']].map(([workspaceKey,sourceMode]) => ({
    workspaceKey, sourceMode, spaceRoot, root: path.join(spaceRoot, workspaceKey),
  }));
  const calls = [];
  const refs = new PlatformReferences({sourceTree: {indexGenerations: new Map()},
    run: async key => {calls.push(key);return {items: []};}}, {
    getWorkspaces: () => workspaces, getToolHome: () => home, getWorkspaceRoot: () => spaceRoot,
  });
  for (const [mode, key, folder, expected] of [
    ['database','db',home,'1.5'], ['svn','svn','','2.0'], ['api','api','','2.0'],
    ['database','db',home+'-old',null], ['database','db','',null], ['svn','db','',null],
    ['api','db','',null], ['database','missing',home,null],
  ]) {
    const doc = {uri: {scheme:'guthon-'+mode+'-edit', authority:key, query:new URLSearchParams({home:folder}).toString()}};
    assert.equal(refs.dialectFilter(doc)?.dialect ?? null, expected, mode + ' ' + key);
    await refs.data(doc);
  }
  assert.deepEqual(calls, ['api']);
});

test('late references from the previous toolHome cannot populate a reused project key', async t => {
  const workspaces = ['1.5', '2.0'].map(version => {
    const spaceRoot = createTempGuthonWorkspace(t, {apiIndex:SAMPLE_API_INDEX,
      versions:{default:'1.5',workspaces:{}}});
    return {workspaceKey:'shared',sourceMode:'api',root:path.join(spaceRoot, 'project'),spaceRoot,
      dialect:{source:'workspace-config',platformVersion:version,confirmed:true}};
  });
  let current = workspaces[0], finish, calls = 0;
  const refs = new PlatformReferences({sourceTree:{indexGenerations:new Map([['shared','generation']])},
    run: async () => {
      calls++;
      if (calls === 1) return new Promise(resolve => { finish = resolve; });
      return {items:[{apiPath:'$vs.util.isNull',description:'new home'}]};
    }}, {getWorkspaces:() => [current],getWorkspaceRoot:()=>current.spaceRoot});
  const doc = {uri:{scheme:'guthon-api-edit',authority:'shared'}};
  assert.equal(refs.dialectFilter(doc).dialect,'1.5');
  const prior = refs.data(doc);
  current = workspaces[1];
  assert.equal(refs.dialectFilter(doc).dialect,'2.0');
  assert.equal(refs.dialectFilter({uri:{scheme:'untitled'}}).confirmed,false);
  assert.equal((await refs.data(doc))[0].description,'new home');
  finish({items:[{apiPath:'$vs.util.isNull',description:'old home'}]});
  assert.deepEqual(await prior,[]);
  assert.equal((await refs.data(doc))[0].description,'new home');
  assert.equal(calls,2);
  fs.writeFileSync(path.join(current.spaceRoot,'.guthon/api-versions.json'),JSON.stringify({workspaces:{shared:'1.5'}}));
  assert.equal(refs.dialectFilter(doc).dialect,'1.5');
  assert.equal(refs.dialectFilter(doc).source,'api-versions');
});

function assessmentWorkspace(root, digest = 'a') {
  return {workspaceKey: 'projects.demo', name: path.basename(root), root, checkoutPath: path.join(root, 'checkout'),
    sourceMode: 'database', workspaceBinding: {digest: digest.repeat(64)}};
}

function assessmentWindow() {
  const mock = createMockVscode();
  mock.vscode.window.createWebviewPanel = () => {
    const panel = {
      webview: {onDidReceiveMessage(handler) { panel.receive = handler; return {dispose() {}}; }},
      onDidDispose(handler) { panel.closed = handler; },
      dispose() { panel.disposed = true; panel.closed(); },
    };
    return panel;
  };
  return mock;
}

test('impact assessment rebinds same-key projects and ignores old panel messages', async t => {
  const mock = assessmentWindow();
  const a = assessmentWorkspace(createTempGuthonWorkspace(t));
  const b = assessmentWorkspace(createTempGuthonWorkspace(t));
  const sourcePath = 'D/source.vm';
  let count = 0;
  const manager = new ImpactAssessmentPanel({vscode: mock.vscode, runBackend: async key => ({
    workspaceKey: key, executed: true, status: 'warning', hotspots: [{sourcePath, sourceName: 'result-' + ++count}],
  })});
  t.after(() => manager.dispose());
  const old = await manager.open(a);
  const current = await manager.open(b);
  assert.match(current.webview.html, /result-2/);
  current.receive({type: 'jump', sourcePath});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.openedDocs[0].doc.arg.fsPath, path.join(b.checkoutPath, sourcePath));
  old.receive({type: 'jump', sourcePath});
  old.receive({type: 'refresh'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.openedDocs.length, 1);
  assert.equal(count, 2);
  assert.equal(old.disposed, true);
  assert.equal(await manager.open({...b}), current);
  assert.notEqual(await manager.open(assessmentWorkspace(b.root, 'b')), current);
});

test('impact assessment invalidates open panels and pending jumps when the selected binding changes', async t => {
  const mock = assessmentWindow();
  const a = assessmentWorkspace(createTempGuthonWorkspace(t));
  const b = assessmentWorkspace(a.root, 'b');
  const sourcePath = 'D/source.vm';
  const runBackend = async key => ({workspaceKey: key, executed: true, status: 'warning', hotspots: [{sourcePath}]});
  const manager = new ImpactAssessmentPanel({vscode: mock.vscode, runBackend});
  const diagnostics = new RuleDiagnosticsManager({vscode: mock.vscode, runBackend, impactPanel: manager});
  t.after(() => { manager.dispose(); diagnostics.dispose(); });
  diagnostics.setActiveWorkspace(a);
  const panel = await manager.open(a);
  let finish;
  mock.vscode.workspace.openTextDocument = arg => new Promise(resolve => { finish = () => resolve({arg}); });
  panel.receive({type: 'jump', sourcePath});
  await new Promise(resolve => setImmediate(resolve));
  diagnostics.setActiveWorkspace(b);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.openedDocs.length, 0);
  assert.equal(panel.disposed, true);
});

test('diagnostics discard clean results across roots, including a switch through no selection', async t => {
  const mock = createMockVscode();
  const a = assessmentWorkspace(createTempGuthonWorkspace(t));
  const b = assessmentWorkspace(createTempGuthonWorkspace(t));
  const key = a.workspaceKey;
  let detail, published;
  mock.vscode.window.showQuickPick = async items => { detail = items[0].detail; };
  const manager = new RuleDiagnosticsManager({
    vscode: mock.vscode, onHealthChange: (_, value) => { published = value; },
    runBackend: async (workspaceKey, command, args) => {
      if (command === 'lint') return {workspaceKey, executed: true, status: 'clean', checkedCount: 12};
      if (command === 'governance-status') return {workspaceKey};
      return {workspaceKey, lint: args.includes('--no-lint') ? {executed: false, status: 'not-executed'}
        : {executed: true, status: 'error', errorCount: 1}};
    },
  });
  t.after(() => manager.dispose());
  manager.setActiveWorkspace(a);
  await manager.runWorkspaceLint(key, {workspace: a});
  await manager.refreshHealth(key, {workspace: {...a}, includeLint: false});
  assert.match(mock.statusItems[0].text, /检查通过/);
  manager.setActiveWorkspace(undefined);
  manager.setActiveWorkspace(b);
  await manager.refreshHealth(key, {workspace: b, includeLint: false});
  assert.equal(published.lint.status, 'not-executed');
  assert.doesNotMatch(mock.statusItems[0].text, /检查通过/);
  await manager.showProjectHealth(key, {workspace: b});
  assert.match(detail, /1 个错误/);
  assert.equal(published.lint.status, 'error');
  assert.doesNotMatch(projectCardHtml(cardModel(b, {}, undefined, published)), /检查通过/);
});

test('diagnostics reject late health and lint results after a binding-only change', async t => {
  const mock = createMockVscode();
  const a = assessmentWorkspace(createTempGuthonWorkspace(t));
  const b = assessmentWorkspace(a.root, 'b');
  const key = a.workspaceKey, updates = [];
  const lint = {workspaceKey: key, status: 'error', executed: true,
    findings: [{path: 'old.gss', severity: 'error', message: 'old'}]};
  let release, pending = false;
  const manager = new RuleDiagnosticsManager({
    vscode: mock.vscode, onHealthChange: (_, value) => updates.push(value),
    runBackend: async (_, command) => {
      if (pending) await new Promise(resolve => release.push(resolve));
      return command === 'lint' ? lint : {workspaceKey: key, lint: {status: 'clean', executed: true}};
    },
  });
  t.after(() => manager.dispose());
  manager.setActiveWorkspace(a);
  await manager.runWorkspaceLint(key, {workspace: a, showSummary: false});
  assert.equal(mock.collections.get(COLLECTION_NAME).entries.size, 1);
  pending = true; release = [];
  const jobs = [manager.refreshHealth(key, {workspace: a}), manager.runWorkspaceLint(key, {workspace: a})];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(release.length, 2);
  manager.setActiveWorkspace(b);
  const before = updates.length;
  release.forEach(finish => finish());
  await Promise.all(jobs);
  assert.equal(updates.length, before);
  assert.equal(mock.collections.get(COLLECTION_NAME).entries.size, 0);
  assert.equal(manager.getHealth(key), undefined);
  assert.match(mock.statusItems[0].text, /未检查/);
  assert.deepEqual(mock.messages.error, []);
});

test('diagnostics invalidate the old window before a new home finishes discovery', async t => {
  const mock = assessmentWindow();
  let changed, choose;
  mock.vscode.workspace.onDidChangeConfiguration = listener => {
    changed = listener;
    return {dispose() { changed = undefined; }};
  };
  mock.vscode.window.showQuickPick = () => new Promise(resolve => { choose = resolve; });
  const workspace = assessmentWorkspace(createTempGuthonWorkspace(t));
  const runBackend = async workspaceKey => ({workspaceKey, executed: true, status: 'clean'});
  const impact = new ImpactAssessmentPanel({vscode: mock.vscode, runBackend});
  const manager = new RuleDiagnosticsManager({vscode: mock.vscode, runBackend, impactPanel: impact});
  t.after(() => { impact.dispose(); manager.dispose(); });
  manager.setActiveWorkspace(workspace);
  const panel = await impact.open(workspace);
  const picker = manager.showProjectHealth(workspace.workspaceKey, {workspace});
  await new Promise(resolve => setImmediate(resolve));
  changed?.({affectsConfiguration: name => name === 'gushenCompletion.toolHome'});
  choose({action: 'impact'});
  await picker;
  assert.deepEqual(mock.commands, []);
  assert.equal(panel.disposed, true);
  assert.equal(mock.statusItems[0].visible, false);
  assert.equal(manager.getHealth(workspace.workspaceKey), undefined);
});

test('impact assessment keeps independent keys in one home and rebinds only the replaced project', async t => {
  const mock = assessmentWindow();
  const home = createTempGuthonWorkspace(t);
  const a = {...assessmentWorkspace(path.join(home, 'A')), spaceRoot: home};
  const b = {...assessmentWorkspace(path.join(home, 'B')), spaceRoot: home, workspaceKey: 'projects.other'};
  const calls = [];
  const runBackend = async workspaceKey => {
    calls.push(workspaceKey);
    return {workspaceKey, executed: true, status: 'warning', hotspots: [{sourcePath: 'D/source.vm'}]};
  };
  const impact = new ImpactAssessmentPanel({vscode: mock.vscode, runBackend});
  const manager = new RuleDiagnosticsManager({vscode: mock.vscode, runBackend, impactPanel: impact});
  t.after(() => { impact.dispose(); manager.dispose(); });
  manager.setActiveWorkspace(a);
  const first = await impact.open(a);
  manager.setActiveWorkspace(b, [a, b]);
  const other = await impact.open(b);
  assert.equal(first.disposed, undefined);
  for (const panel of [first, other]) panel.receive({type: 'jump', sourcePath: 'D/source.vm'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(mock.openedDocs.map(item => item.doc.arg.fsPath),
    [a, b].map(item => path.join(item.checkoutPath, 'D/source.vm')));
  const replacement = {...a, providerSourceRoot: path.join(home, 'new-source')};
  manager.setActiveWorkspace(b, [replacement, b]);
  assert.equal(first.disposed, true);
  assert.equal(other.disposed, undefined);
  first.receive({type: 'refresh'});
  assert.equal(await impact.open({...b}), other);
  assert.deepEqual(calls, [a.workspaceKey, b.workspaceKey, b.workspaceKey]);
  manager.setActiveWorkspace(replacement, [replacement]);
  assert.equal(other.disposed, true);
});

test('impact assessment ignores late callbacks from a replaced home without invalidating another window', async t => {
  const mock = assessmentWindow();
  let changeHome, finish, requests = 0;
  mock.vscode.workspace.onDidChangeConfiguration = listener => {
    changeHome = listener;
    return {dispose() {}};
  };
  const a = assessmentWorkspace(createTempGuthonWorkspace(t));
  const b = assessmentWorkspace(createTempGuthonWorkspace(t));
  const runBackend = async workspaceKey => {
    if (++requests === 2) return new Promise(resolve => { finish = resolve; });
    return {workspaceKey, executed: true, status: 'warning', hotspots: [{sourceName: 'current-result'}]};
  };
  const impact = new ImpactAssessmentPanel({vscode: mock.vscode, runBackend});
  const manager = new RuleDiagnosticsManager({vscode: mock.vscode, runBackend, impactPanel: impact});
  const independent = new ImpactAssessmentPanel({vscode: mock.vscode, runBackend});
  t.after(() => { independent.dispose(); impact.dispose(); manager.dispose(); });
  manager.setActiveWorkspace(a);
  const old = await impact.open(a);
  const pending = impact.open(a);
  const loading = old.webview.html;
  const untouched = await independent.open(a);
  changeHome?.({affectsConfiguration: name => name === 'gushenCompletion.toolHome'});
  assert.equal(old.disposed, true);
  assert.equal(untouched.disposed, undefined);
  manager.setActiveWorkspace(b);
  const next = await impact.open(b);
  finish({workspaceKey: a.workspaceKey, executed: true, hotspots: [{sourceName: 'obsolete-result'}]});
  await pending;
  old.receive({type: 'refresh'});
  old.receive({type: 'jump', sourcePath: 'D/source.vm'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(old.webview.html, loading);
  assert.match(next.webview.html, /current-result/);
  assert.doesNotMatch(next.webview.html, /obsolete-result/);
  assert.equal(mock.openedDocs.length, 0);
  assert.equal(requests, 4);
});

test('M1 invalidates a replaced checkout before source views finish syncing', async t => {
  const mock = assessmentWindow();
  const a = assessmentWorkspace(createTempGuthonWorkspace(t));
  const b = assessmentWorkspace(createTempGuthonWorkspace(t));
  const runBackend = async workspaceKey => ({workspaceKey, executed: true, status: 'clean'});
  const impact = new ImpactAssessmentPanel({vscode: mock.vscode, runBackend});
  const manager = new RuleDiagnosticsManager({vscode: mock.vscode, runBackend, impactPanel: impact});
  t.after(() => { impact.dispose(); manager.dispose(); });
  manager.setActiveWorkspace(a);
  const old = await impact.open(a);
  const source = fs.readFileSync(path.join(__dirname, '../src/extension.js'), 'utf8');
  const refresh = source.slice(source.indexOf('  const refreshApiWorkspaces ='), source.indexOf('  const refreshDeletedWorkspace ='));
  let finish;
  const pending = vm.runInNewContext(refresh + 'refreshApiWorkspaces()', {
    refreshGeneration: 0, configuredToolFromSettings: () => ({}), workspaceRegistry: {getSnapshot: async () => ({workspaces: [b]})},
    selection: {current: async () => b}, localWorkspaceFolders: () => [], legacyProjects: undefined,
    vscode: {workspace: {getConfiguration: () => ({})}, commands: mock.vscode.commands},
    projectOverview: {provider: {setSnapshot() {}, diagnostic() {}, setProjectError(_, error) { throw error; }}}, setSourceMenuContexts() {}, projectCard: {refresh() {}},
    apiServices: {sourceTree: {setProjectPresentation() {}}, syncWorkspaces: () => new Promise(resolve => { finish = resolve; })},
    onWorkspaceRefresh: (selected, workspaces) => manager.setActiveWorkspace(selected, workspaces),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof finish, 'function');
  old.receive({type: 'jump', sourcePath: 'D/source.vm'});
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await pending;
  assert.equal(mock.openedDocs.length, 0);
  assert.equal(old.disposed, true);
});
