const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {createRequire}=require('node:module');
const {WorkspaceRegistry,workspaceSnapshot,refreshDiscoveredRuntime}=require('../src/workspace-registry');
const {WindowWorkspaceSelection,windowToolHome,workspaceSetupCard}=require('../src/tool-workspace');
const {ApiSourceUI}=require('../src/api/source-ui');
const {ApiEditorState}=require('../src/api/editor-state');
const {escapeHtml}=require('../src/api/project-card');
const {ToolProcessClient}=require('../src/tool-process-client');

function fixture(t) {
  // Keep path resolution away from host mount points such as macOS /home.
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'guthon-view-fixture-'));
  t.after(()=>fs.rmdirSync(temp));
  const home=path.join(temp,'home'),root=path.join(home,'var');
  const checkout=key=>path.join(root,key,'checkout');
  const extension=path.resolve(__dirname,'../src/extension.js'),requireFromExtension=createRequire(extension);
  const source=fs.readFileSync(extension,'utf8'),activate=fs.readFileSync(path.resolve(__dirname,'../src/api/activate.js'),'utf8');
  const requests=[],commands=[],state=new Map();let registryReads=0;let cardProvider,failedKey,statusError,summaryError;let response={ok:true,workspaces:[
    {workspaceKey:'a',name:'甲',sourceMode:'api',root:path.join(root,'a'),checkoutPath:checkout('a')},
    {workspaceKey:'b',name:'乙',sourceMode:'api',root:path.join(root,'b'),checkoutPath:checkout('b')},
    {workspaceKey:'old',name:'旧项目',sourceMode:'svn',root:path.join(root,'old'),executionReady:false}],configErrors:[]};
  class EventEmitter {constructor(){this.event=()=>({dispose(){}});}fire(){}dispose(){}}
  class TreeItem {constructor(label){this.label=label;}}
  const document={uri:{scheme:'file',fsPath:path.join(checkout('a'),'unsaved.gss')},isDirty:true,version:2};
  const vscode={EventEmitter,TreeItem,TreeItemCollapsibleState:{None:0},
    workspace:{workspaceFolders:[{uri:{scheme:'file',fsPath:root}}],textDocuments:[document],getConfiguration:()=>({get:(key,fallback)=>key==='toolHome'?home:fallback})},
    commands:{executeCommand:async(...args)=>commands.push(args)},
    window:{createTreeView:()=>({dispose(){}}),registerWebviewViewProvider:(_id,provider)=>{cardProvider=provider;return {dispose(){}};},showErrorMessage:message=>{throw new Error(message);}}};
  const context={extensionPath:path.resolve(__dirname,'..'),workspaceState:{get:(key,fallback)=>state.get(key)??fallback,update:async(key,value)=>state.set(key,value)}};
  const run=async(key,action,payload)=>{
    requests.push({key,action,payload});
    if(action==='status' && key===failedKey)throw statusError || new Error('当前项目状态无法读取');
    if(action==='editor-state')return {editorToken:'token-'+key};
    if(action==='session')return {authenticated:true,session:{userName:'Fixture'}};
    if(action==='catalog')return {objects:[{path:'test.gss',sourceType:'procedure'}]};
    return {checkoutPath:checkout(key),settings:{serverUrl:'https://fixture.invalid',systemIds:['A'],allSystems:false},
      summary:{sourceCount:1,changedCount:key==='a'?1:0,uploadableCount:key==='a'?1:0},files:[]};
  };
  const editorState=new ApiEditorState({vscode,run});
  const ui=new ApiSourceUI({vscode,run,editorState});
  const tool={toolPath:'/tool',toolHome:home};
  const syncStart=activate.indexOf('  async function syncWorkspaces('),syncEnd=activate.indexOf('  return {run,readProjectSummary',syncStart);
  const syncContext=vm.createContext({ui,path,getTool:async()=>tool,mcpSessionHost:{sync:async()=>{}},workspaceSyncGeneration:0});
  vm.runInContext(activate.slice(syncStart,syncEnd)+';globalThis.synchronize=syncWorkspaces;',syncContext);
  const api={sourceTree:ui,run,editorState,syncWorkspaces:syncContext.synchronize,readProjectSummary:async key=>{
    if(summaryError)throw summaryError;
    return run(key,'status');
  }};
  const localWorkspaceFolders=()=>vscode.workspace.workspaceFolders.map(item=>item.uri.fsPath);
  const sandbox=vm.createContext({path,vscode,context,WorkspaceRegistry,WindowWorkspaceSelection,ToolProcessClient,
    workspaceSnapshot,refreshDiscoveredRuntime,extensionDisposed:false,
    localWorkspaceFolders,windowToolHome,workspaceSetupCard,
    configuredToolFromSettings:()=>windowToolHome(vscode.workspace.getConfiguration(),localWorkspaceFolders())?tool:undefined,
    processClient:{request:async()=>{registryReads++;if(response instanceof Error)throw response;return response;}},
    runTool:()=>assert.fail('unexpected tool command'),toolOutput:()=>({appendLine(){}}),
    openToolDiagnostic:()=>assert.fail('project selection should not open a diagnostic file'),
    bridgeOutput:{append(){}},resolveBridgeScript:()=>'',createBridgeProcess:()=>({isRunning:()=>false}),
    require:name=>{
      if(name==='./api/activate')return {activateApi:options=>{ui.onStatus=options.onStatus;return api;}};
      if(name==='./legacy-project')return {registerLegacyProjects:()=>({sync:async()=>{},children:async()=>[{label:'旧项目源码'}]})};
      return requireFromExtension(name);
    }});
  const start=source.indexOf('  const workspaceRegistry ='),end=source.indexOf('  // 排序方式变化',start);
  vm.runInContext(source.slice(start,end)+';globalThis.views={refresh:refreshApiWorkspaces,afterDelete:refreshDeletedWorkspace,selection,projectOverview,projectCard,workspaceRegistry};',sandbox);
  const views=sandbox.views;
  views.cardProvider=cardProvider;
  const cardView={webview:{onDidReceiveMessage:callback=>{cardView.receive=callback;return {dispose(){}};},postMessage:async()=>{}}};
  views.cardProvider.resolveWebviewView(cardView);
  t.after(async()=>{views.projectCard.dispose();views.projectOverview.dispose();ui.dispose();await editorState.close();});
  return {views,ui,api,requests,commands,state,document,editorState,cardView,home,
    setFolder(directory){vscode.workspace.workspaceFolders=[{uri:{scheme:'file',fsPath:directory}}];},
    get registryReads(){return registryReads;},setResponse(value,{invalidate=true}={}){response=value;if(invalidate)views.workspaceRegistry.invalidate();},
    failStatus(key,error){failedKey=key;statusError=error;},failSummary(error){summaryError=error;},get response(){return response;}};
}

test('root view lists all projects, keeps one current source and retains dirty A documents when choosing B or SVN',async t=>{
  const f=fixture(t);await f.views.refresh();
  assert.equal(f.views.projectOverview.provider.getChildren().length,3);
  assert.equal(f.views.cardProvider.currentKey,undefined);assert.deepEqual(await f.ui.getChildren(),[]);
  await f.views.selection.select('a',{switchWindow:true});await f.views.refresh();
  assert.equal(f.views.cardProvider.currentKey,'a');assert.equal(f.ui.selectedWorkspaceKey,'a');
  await f.views.selection.select('b',{switchWindow:true});await f.views.refresh();
  assert.equal(f.views.cardProvider.currentKey,'b');assert.equal(f.ui.selectedWorkspaceKey,'b');
  assert.equal(f.editorState.documents('a',f.editorState.workspaces.get('a'))[0].dirty,true);
  await f.views.selection.select('old',{switchWindow:true});await f.views.refresh();
  assert.equal(f.views.cardProvider.currentKey,'old');assert.match(f.cardView.webview.html,/SVN.*源码操作/);
  assert.equal(f.ui.selectedWorkspaceKey,'');assert.match((await f.ui.getChildren())[0].label,/SVN/);
  assert.equal(f.requests.filter(item=>item.key==='old').length,0);
  assert.equal(f.document.isDirty,true);assert.equal(f.ui.workspaces.size,2);
  assert.equal(f.commands.some(args=>args[0]==='vscode.openFolder'),false);
});

test('deleting the current project clears both panels immediately for every source mode',async t=>{
  for(const sourceMode of ['api','svn','database']) {
    const f=fixture(t);
    const key=sourceMode==='api'?'a':'old';
    f.setResponse({...f.response,workspaces:f.response.workspaces.map(workspace=>workspace.workspaceKey===key
      ? {...workspace,sourceMode,executionReady:true}:workspace)});
    await f.views.selection.select(key,{switchWindow:true});
    await f.views.refresh();
    assert.equal(f.views.cardProvider.currentKey,key);
    assert.ok((await f.ui.getChildren()).length);
    const scope=f.views.selection.syncScope();
    f.setResponse({...f.response,workspaces:f.response.workspaces.filter(workspace=>workspace.workspaceKey!==key)},{invalidate:false});
    const refreshing=f.views.afterDelete(key,scope);
    assert.match(f.cardView.webview.html,/请从项目总览选择/);
    assert.deepEqual(await f.ui.getChildren(),[]);
    await refreshing;
    assert.equal(f.views.cardProvider.currentKey,undefined);
    assert.equal(f.views.selection.diagnosticKey,'');
    assert.equal(f.views.projectOverview.provider.selectedKey,'');
    assert.ok(!f.views.projectOverview.provider.getChildren().some(row=>row.key===key));
    assert.equal(f.commands.filter(args=>args[1]==='gushenCompletion.hasCurrentProject').at(-1)[2],false);
    await f.views.selection.select('b',{switchWindow:true});
    await f.views.refresh();
    assert.equal(f.views.cardProvider.currentKey,'b');
  }
});

test('deleting a background project preserves the window selection',async t=>{
  const f=fixture(t);
  await f.views.selection.select('b',{switchWindow:true});
  await f.views.refresh();
  f.setResponse({...f.response,workspaces:f.response.workspaces.filter(workspace=>workspace.workspaceKey!=='a')},{invalidate:false});
  await f.views.afterDelete('a',f.views.selection.syncScope());
  assert.equal(f.views.cardProvider.currentKey,'b');
  assert.equal(f.ui.selectedWorkspaceKey,'b');
});

test('an unrelated folder offers setup and never reads the inherited data directory',async t=>{
  const f=fixture(t);
  f.setFolder('/new-home/new-workspace');
  f.setResponse(new Error('旧配置缺少文件：source-tables.yaml'));
  await f.views.refresh();
  assert.equal(f.registryReads,0);
  assert.deepEqual(f.requests,[]);
  assert.match(f.cardView.webview.html,/当前开发目录尚未初始化/);
  assert.match(f.cardView.webview.html,/初始化此文件夹/);
  assert.doesNotMatch(f.cardView.webview.html,/source-tables/);
  const row=f.views.projectOverview.provider.getChildren()[0];
  assert.equal(f.views.projectOverview.provider.getTreeItem(row).command.command,'gushenCompletion.setupTool');
  await f.cardView.receive({action:'setupCurrent'});
  await f.cardView.receive({action:'setupBrowse'});
  assert.deepEqual(f.commands.filter(args=>args[0]==='gushenCompletion.setupTool'),
    [['gushenCompletion.setupTool','current'],['gushenCompletion.setupTool','browse']]);
});

test('invalid active configuration shows a diagnostic without selecting B or issuing its API calls',async t=>{
  const f=fixture(t);await f.views.selection.select('a',{switchWindow:true});await f.views.refresh();
  f.setResponse({...f.response,workspaces:f.response.workspaces.filter(item=>item.workspaceKey!=='a'),
    configErrors:[{workspaceKey:'a',code:'CONFIG_INVALID',message:'甲的路径无效'}]});
  await f.views.refresh();
  assert.equal(f.views.cardProvider.currentKey,undefined);assert.equal(f.views.selection.diagnosticKey,'a');
  assert.match(f.cardView.webview.html,/甲的路径无效/);assert.equal(f.ui.selectedWorkspaceKey,'');
  assert.equal(f.requests.filter(item=>item.key==='b' && item.action==='session').length,0);
  assert.equal(f.views.projectOverview.provider.getChildren().length,3);
  await f.cardView.receive({workspaceKey:'a',action:'pull'});
  assert.equal(f.commands.some(args=>args[0]==='gushenCompletion.pullApiSource'),false);
});

test('global configuration failure clears stale targets and recovers after a valid refresh',async t=>{
  const f=fixture(t);await f.views.selection.select('a',{switchWindow:true});await f.views.refresh();
  const valid=f.response;f.setResponse(new Error('CONFIG_AUTHORITY_CONFLICT'));await f.views.refresh();
  assert.equal(f.views.projectOverview.provider.getChildren()[0].kind,'global');
  assert.equal(f.views.cardProvider.currentKey,undefined);assert.match(f.cardView.webview.html,/CONFIG_AUTHORITY_CONFLICT/);
  assert.ok(f.cardView.webview.html.includes(`title="${escapeHtml(f.home)}"`));
  assert.equal(f.ui.selectedWorkspaceKey,'');assert.equal(f.document.isDirty,true);
  f.setResponse(valid);await f.views.refresh();
  assert.equal(f.views.cardProvider.currentKey,'a');assert.equal(f.ui.selectedWorkspaceKey,'a');
});

test('a current-project state failure preserves the other selectable projects',async t=>{
  const f=fixture(t);f.failStatus('a');await f.views.selection.select('a',{switchWindow:true});await f.views.refresh();
  assert.equal(f.views.projectOverview.provider.error,undefined);
  assert.equal(f.views.projectOverview.provider.getChildren().filter(item=>item.kind==='project').length,2);
  assert.equal(f.views.cardProvider.currentKey,undefined);assert.match(f.cardView.webview.html,/状态无法读取/);
  await f.views.selection.select('b',{switchWindow:true});await f.views.refresh();
  assert.equal(f.views.cardProvider.currentKey,'b');assert.equal(f.ui.selectedWorkspaceKey,'b');
});

test('API path failures retain the project and route recovery to its validated paths',async t=>{
  const f=fixture(t);await f.views.selection.select('a',{switchWindow:true});await f.views.refresh();
  const codeRoot=path.resolve('tool'),checkoutPath=path.join(codeRoot,'<checkout>');
  const error=Object.assign(new Error('API配置和源码必须在工具仓库之外的显式toolHome'),{
    code:'API_PRIVATE_HOME_REQUIRED',details:{codeRoot,checkoutPath},
  });
  f.failSummary(error);
  await f.views.cardProvider.refresh();
  assert.equal(f.views.projectOverview.provider.selectedKey,'a');
  assert.match(f.cardView.webview.html,/<h2>甲<\/h2>/);
  assert.match(f.cardView.webview.html,/&lt;checkout&gt;/);
  assert.doesNotMatch(f.cardView.webview.html,/请从项目总览选择/);
  assert.match(f.cardView.webview.html,/切换本地数据目录/);
  await f.cardView.receive({workspaceKey:'b',action:'reconnect'});
  await f.cardView.receive({workspaceKey:'a',action:'openConflict',path:'/ignored'});
  await f.cardView.receive({workspaceKey:'a',action:'reconnect'});
  assert.deepEqual(f.commands.filter(([command])=>['gushenCompletion.openWorkspace','gushenCompletion.setupTool'].includes(command)),[
    ['gushenCompletion.openWorkspace',checkoutPath],['gushenCompletion.setupTool','reconnect','a'],
  ]);
  f.failStatus('a',error);
  await f.views.refresh();
  assert.match(f.cardView.webview.html,/&lt;checkout&gt;/);
  assert.match(f.cardView.webview.html,/API_PRIVATE_HOME_REQUIRED/);
  f.failSummary(undefined);
  f.failStatus(undefined);
  await f.views.refresh();
  assert.equal(f.views.cardProvider.currentKey,'a');
  assert.doesNotMatch(f.cardView.webview.html,/切换本地数据目录/);
});

test('legacy project service sends updates to SVN or DATABASE while keeping the selected key', async () => {
  const {registerLegacyProjects}=require('../src/legacy-project');
  const calls=[],subscriptions=[];
  const output=[];
  class EventEmitter {constructor(){this.event=()=>({dispose(){}});}fire(){}dispose(){}}
  const svn={workspaceKey:'projects.svn',sourceMode:'svn',displayName:'SVN Fixture',
    checkoutLayout:'manifest-working-copies',scopeManifestReady:true,workingCopies:[{id:'root',root:'/fixture/checkout',localSubdir:'.'}]};
  const db={workspaceKey:'projects.db',sourceMode:'database',displayName:'DATABASE Fixture'};
  const legacy=registerLegacyProjects({
    vscode:{EventEmitter,workspace:{textDocuments:[]},
      window:{showInformationMessage(){},showErrorMessage:message=>{throw new Error(message);}}},
    context:{subscriptions},getTool:()=>({toolHome:'/fixture',toolPath:'/tool'}),
    processClient:{request:async (_tool,command,args,key,_input,options)=>{
      calls.push({command,args,key});
      options.onOutput('[SVN] 正在索引\n');
      return {ok:true};
    }},
    sourceTree:{refresh(){}},getWorkspaces:async()=>[svn,db],getSelected:async()=>svn,
    refreshProjects:async()=>{},runTool:async (command,args,_visible,key)=>{calls.push({command,args,key});return true;},
    getOutput:()=>({show:preserve=>output.push(preserve),appendLine:line=>output.push(line),append:text=>output.push(text)}),
  });
  try {
    const beforeCheckout={...svn,scopeManifestReady:false,workingCopies:[],capabilities:{'svn.browse':true}};
    assert.match((await legacy.children(beforeCheckout))[0].label,/尚未签出源码/);
    assert.equal(calls.length,0);
    await legacy.action(svn,'pull');
    await legacy.action(db,'pull');
    assert.deepEqual(calls,[
      {command:'svn',args:['refresh'],key:'projects.svn'},
      {command:'sync-all',args:[],key:'projects.db'},
    ]);
    assert.equal(output[0],true);
    assert.equal(output[2],'[SVN] 正在索引\n');
  } finally {for(const subscription of subscriptions)subscription.dispose();}
});

test('explicit SVN comparison opens both snapshots with PAGE projection, raw override, and remote orientation', async () => {
  const { registerLegacyProjects } = require('../src/legacy-project');
  const subscriptions = [];
  const comparisons = [];
  class EventEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
  const workspaceKey = 'projects.demo';
  const sourcePath = 'systems/SYS/pages/PG.json';
  const baseContent = '{"script":"if (a \\u0026\\u0026 b)\\n  return true;"}';
  const workingContent = '{"script":"if (a && b)\\n  return false;"}';
  const readableBaseContent = 'if (a && b)\n  return true;';
  const readableWorkingContent = 'if (a && b)\n  return false;';
  let response = { ok: true, workspaceKey, path: sourcePath,
    baseContent, workingContent, readableBaseContent, readableWorkingContent, diff: 'unified patch' };
  let provider;
  const legacy = registerLegacyProjects({
    vscode: {
      EventEmitter, Uri: { from: value => value }, window: {},
      workspace: { textDocuments: [], registerTextDocumentContentProvider(scheme, candidate) {
        if (scheme === 'guthon-svn-review-diff') provider = candidate;
        return { dispose() {} };
      } },
      commands: { async executeCommand(command, left, right) {
        assert.equal(command, 'vscode.diff');
        assert.equal(left.scheme, 'guthon-svn-review-diff');
        assert.equal(right.scheme, left.scheme);
        comparisons.push({ left, right, contents: [left, right].map(uri => provider.provideTextDocumentContent(uri)) });
      } },
    },
    context: { subscriptions }, getTool: () => ({ toolHome: '/fixture' }), sourceTree: { refresh() {} },
    processClient: { async request(_tool, command, args, key) {
      assert.equal(key, workspaceKey);
      assert.equal(command, 'svn');
      assert.deepEqual(args, ['diff', '--path', sourcePath, ...(response.comparison === 'remote' ? ['--remote'] : [])]);
      return response;
    } },
  });
  try {
    await legacy.diff({ workspaceKey }, sourcePath);
    await legacy.diff({ workspaceKey }, sourcePath, { raw: true });
    // A failed projection on either populated side displays the raw pair.
    response = { ...response, readableWorkingContent: '' };
    await legacy.diff({ workspaceKey }, sourcePath);
    // Remote removal compares the saved working copy with an empty HEAD side.
    response = { ok: true, workspaceKey, path: sourcePath, comparison: 'remote',
      localContent: workingContent, remoteContent: '', readableLocalContent: readableWorkingContent, readableRemoteContent: '' };
    await legacy.diff({ workspaceKey }, sourcePath, { remote: true });
    assert.deepEqual(comparisons.map(value => value.contents), [
      [readableBaseContent, readableWorkingContent], [baseContent, workingContent],
      [baseContent, workingContent], [readableWorkingContent, ''],
    ]);
    assert.match(comparisons[0].left.path, /SVN BASE\.md$/);
    assert.match(comparisons[1].right.path, /工作副本\.json$/);
    assert.match(comparisons[3].right.path, /SVN HEAD\.md$/);
    assert.equal(provider.writeFile, undefined);
  } finally { for (const subscription of subscriptions) subscription.dispose(); }
});

test('SVN submission lists selected paths without opening differences and retains scoped review', async () => {
  const { registerLegacyProjects } = require('../src/legacy-project');
  class EventEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
  const subscriptions = [], requests = [], picks = [], confirmations = [], diffTabs = [], output = [];
  const workspace = { workspaceKey: 'projects.demo', displayName: 'Demo', checkoutLayout: 'manifest-working-copies',
    sourceMode:'svn',capabilities:{'svn.platform_save':true},sourceUpload:{enabled:true} };
  const candidates = [
    { id: 'target', path: 'pages/target.json', workingCopyId: 'trade' },
    { id: 'nearby', path: 'pages/nearby.json', workingCopyId: 'trade' },
    { id: 'other', path: 'pages/other.json', workingCopyId: 'shared' },
  ];
  let accept = true;
  let selectGroup = false;
  const legacy = registerLegacyProjects({
    vscode: { EventEmitter, Uri: { from: value => value },
      workspace: { textDocuments: [], registerTextDocumentContentProvider: () => ({ dispose() {} }),
        openTextDocument: async () => assert.fail('unexpected result editor') },
      commands: { async executeCommand(command, _before, _after, title) {
        assert.equal(command, 'vscode.diff');
        diffTabs.push(title);
      } },
      window: {
        showInformationMessage: () => {}, showTextDocument: async () => assert.fail('unexpected result editor'),
        showQuickPick: async (items, options) => { picks.push({ items, options }); return selectGroup ? items : items.slice(-1); },
        showInputBox: async () => 'fixture message',
        showWarningMessage: async (title, options, action) => { confirmations.push({ title, options }); return accept ? action : undefined; },
      },
    },
    context: { subscriptions }, getTool: () => ({ toolHome: '/fixture' }), sourceTree: { refresh() {} },
    getWorkspaces:async()=>[workspace],
    refreshProjects: async () => {},
    getOutput: () => ({showResult:(title, lines) => output.push([title,...lines].join('\n'))}),
    processClient: { async request(_tool, command, args, key, input) {
      assert.equal(command, 'svn');
      assert.equal(key, workspace.workspaceKey);
      requests.push({ args, input });
      if (args[0] === 'scm-session') return { ok: true, sessionId: 'session' };
      if (args[0].endsWith('-preview')) return { ok: true, sessionId: 'session', selectionToken: 'token', candidates };
      if (args[0] === 'diff') return { ok: true, workspaceKey: key, path: args[2], baseContent: 'old', workingContent: 'new' };
      if (args[0] === 'platform-save') return {ok:true,deliveryId:'delivery',revisions:['9','10']};
      return { ok: true };
    } },
  });
  const writes = () => requests.filter(({ args }) => ['revert', 'platform-save'].includes(args[0]));
  try {
    for (const action of ['revert', 'platform-save']) {
      const previousDiffs = diffTabs.length;
      await legacy.review(workspace, action, { sourcePath: candidates[0].path, workingCopyIds: ['trade'] });
      assert.deepEqual(writes().at(-1).args, [action, '--session', 'session', '--selection-token', 'token', '--candidate', 'target']);
      assert.equal(confirmations.at(-1).options.detail, candidates[0].path);
      assert.equal(diffTabs.length, previousDiffs + Number(action === 'revert'));
    }
    assert.deepEqual(writes()[1].input, { message: 'fixture message' });
    assert.match(output[0], /SVN 撤回结果[\s\S]*已撤回 1 个文件/);
    assert.match(output[1], /SVN 提交结果[\s\S]*回执编号：delivery[\s\S]*r9、r10/);
    assert.equal(picks.length, 0);
    accept = false;
    await legacy.review(workspace, 'revert', { sourcePath: candidates[0].path });
    assert.equal(writes().length, 2);
    assert.equal(picks.length, 0);

    accept = true;
    selectGroup = true;
    const previousDiffs = diffTabs.length;
    await legacy.review(workspace, 'platform-save', { workingCopyIds: ['trade'], scopeLabel: '贸易系统' });
    assert.deepEqual(picks[0].items.map(({ item }) => item.id), ['target', 'nearby']);
    assert.match(picks[0].options.title, /贸易系统/);
    assert.deepEqual(requests.filter(({ args }) => args[0] === 'platform-save-preview').at(-1).args,
      ['platform-save-preview', '--session', 'session', '--working-copy', 'trade']);
    assert.deepEqual(writes().at(-1).args.slice(-4), ['--candidate', 'target', '--candidate', 'nearby']);
    assert.equal(confirmations.at(-1).options.detail, 'pages/target.json\npages/nearby.json');
    assert.equal(diffTabs.length, previousDiffs);
    selectGroup = false;
    await legacy.review(workspace, 'revert');
    assert.deepEqual(picks[1].items.map(({ item }) => item.id), ['target', 'nearby', 'other']);

    const requestCount = requests.length;
    await legacy.review(workspace, 'revert', { workingCopyIds: [] });
    await legacy.updateRemote({ ...workspace, sourceMode: 'svn' }, '', []);
    assert.equal(requests.length, requestCount);
  } finally { for (const subscription of subscriptions) subscription.dispose(); }
});

test('DATABASE Workcopy delivery opens the checklist and opens the difference only when selected', async t => {
  const { registerLegacyProjects } = require('../src/legacy-project');
  class EventEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
  const workspace = { workspaceKey: 'projects.db', displayName: 'Fixture', sourceMode: 'database', workcopyDir: '/fixture/workcopy' };
  const target = workspace.workcopyDir + '/service';
  const subscriptions = [], calls = [], opened = [];
  const selections = ['package', 'diff'];
  const legacy = registerLegacyProjects({
    vscode: { EventEmitter, Uri: { file: fsPath => ({ fsPath }) },
      workspace: { textDocuments: [], openTextDocument: async uri => uri },
      window: {
        showOpenDialog: async () => [{ fsPath: target }],
        showQuickPick: async items => {
          if (!items.some(item => item.action)) return items[0];
          const action = selections.shift();
          return items.find(item => item.action === action);
        },
        showTextDocument: async document => opened.push(document.fsPath),
        showErrorMessage: assert.fail,
      } },
    context: { subscriptions }, getTool: () => ({ toolHome: '/fixture' }), sourceTree: { refresh() {} },
    processClient: { async request(_tool, command, args, key) {
      calls.push({ command, args, key });
      if (command === 'legacy-source') return {ok:true,items:[]};
      return { ok: true, output: target + (args[0] === 'package' ? '/delivery.md' : '/diff.md') };
    } },
  });
  t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
  await legacy.action(workspace, 'changes');
  assert.deepEqual(opened, [target + '/delivery.md']);
  await legacy.action(workspace, 'changes');
  assert.deepEqual(opened, [target + '/delivery.md', target + '/diff.md']);
  assert.deepEqual(calls.map(({ command, args, key }) => [command, args[0], key]), [
    ['legacy-source', 'review-workcopies', workspace.workspaceKey], ['workcopy', 'package', workspace.workspaceKey],
    ['legacy-source', 'review-workcopies', workspace.workspaceKey],
    ['workcopy', 'diff', workspace.workspaceKey],
  ]);
});

test('DATABASE upload shows one approval and rechecks the reviewed mirror before sending', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const {createHash} = require('node:crypto');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/project',
        sourceUpload:{enabled:true,origin:'https://platform.test'},
        workcopyDir:'/fixture/project/source/workcopy', displayName:'Fixture'};
    const record = {recordId:4, sourceId:'FN-1', sourceType:'procedure', sourcePath:'proc/source.vm',
        name:'Example', trustedBaseline:false, needsMerge:true};
    const target = {origin:'https://platform.test', systemId:'SYS-1', dataSourceId:'DS-1',
        procedureAlias:'pkg.proc', funId:'sample', procedureId:'PR-1', version:'native-v1',
        contentHash:createHash('sha256').update('before').digest('hex')};
    const subscriptions = [], calls = [], errors = [], confirmations = [], uploads = [], output = [];
    let confirmed = false, stale = false, provider, mode = 'manual', preflights = 0;
    const matchingTab = {...target, pageOrigin:target.origin, contextId:'ctx'};
    let contexts = [matchingTab];
    const legacy = registerLegacyProjects({
        reviewDatabaseUpload:async (_vscode, entries) => entries.map(({path}) => path),
        getOutput:() => ({appendLine:line => output.push(line)}),
        databasePublicationMode:async () => mode,
        async databaseBridgeRequest(_home, route) {
            if (route.startsWith('/pageContext?')) return {contexts};
            if (route === '/databaseSourcePreflight') {preflights++; return {native:target};}
            assert.fail('unexpected Bridge route');
        },
        async databasePublicationRequest(_home, route, input) {
            if (route === '/databaseProcedureOperations') return {operations:[]};
            assert.equal(route, '/databaseProcedurePublish');
            uploads.push(input);
            return {target, state:'VERIFIED'};
        },
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getWorkspaces:async () => [workspace],
        sourceTree:{refresh() {}},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            Uri:{from:value => value}, workspace:{textDocuments:[], registerTextDocumentContentProvider(scheme,value) {
                if (scheme === 'guthon-database-review-diff') provider = value;
                return {dispose() {}};
            }}, commands:{async executeCommand(command, left, right) {
                assert.equal(command, 'vscode.diff');
                assert.equal(provider.provideTextDocumentContent(left), 'before');
                assert.equal(provider.provideTextDocumentContent(right), 'after');
            }}, window:{
                showQuickPick:async items => items[0],
                async showWarningMessage(_message, options, action) {
                    confirmations.push(action);
                    assert.match(options.detail, /右侧已经合并/);
                    return confirmed ? action : undefined;
                },
                showInformationMessage(_message, options) {assert.equal(options, undefined);},
                showErrorMessage:message => errors.push(message),
            }},
        processClient:{async request(_tool, command, [action], key, input) {
            assert.equal(command, 'legacy-source');
            assert.equal(key, workspace.workspaceKey);
            calls.push({action,input});
            if (action === 'review-workcopies') return {ok:true, items:[record]};
            if (action === 'catalog') return {ok:true, navigationGroups:{
                systemIdsByName:{'主数据':'SYS-1','交易':'SYS-2'},
                dataSourceIdsByName:{'业务库':'DS-1','其他库':'DS-2'},
            }};
            if (action === 'publish-confirm' && stale) throw new Error('同步镜像已发生变化，请重新审阅');
            return {ok:true, baseContent:'before', content:'after', reviewId:'review-1', sourceHash:'hash-1',
                pageOrigins:[target.origin], databaseIdentity:{system_id:'SYS-1', data_source_id:'DS-1',
                    source_alias_id:'pkg.proc', fun_id:'sample'}};
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.action(workspace, 'upload');
    assert.deepEqual(calls.map(({action}) => action), ['review-workcopies', 'publish-preview']);
    assert.deepEqual(confirmations, ['保存到谷神平台']);
    assert.deepEqual(uploads, []);
    confirmed = true;
    stale = true;
    await legacy.action(workspace, 'upload');
    assert.match(errors.pop(), /同步镜像已发生变化/);
    assert.match(output.at(-1), /未发送保存请求 · 同步镜像已发生变化/);
    assert.deepEqual(uploads, []);
    stale = false;
    contexts = [{...matchingTab, systemId:'', dataSourceId:'', mode:'platform'}];
    await legacy.action(workspace, 'upload');
    assert.deepEqual(errors, []);
    assert.equal(confirmations.length, 3);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].compareMirror, true);
    assert.equal(uploads[0].reviewId, 'review-1');

    const priorPreflights = preflights;
    for (const [tabs, message] of [
        [[], /没有收到.*打开 https:\/\/platform\.test.*登录/],
        [[{...matchingTab, pageOrigin:'https://other.test'}], /https:\/\/other\.test.*使用 https:\/\/platform\.test/],
        [[matchingTab, {...matchingTab, contextId:'another'}], /2 个与项目平台地址匹配的页签.*保留一个/],
    ]) {
        contexts = tabs;
        await legacy.action(workspace, 'upload');
        assert.match(errors.pop(), message);
        assert.match(output.at(-1), message);
    }
    for (const [availability, message] of [
        ['bridge-stopped', /还没启动.*命令面板/],
        ['bridge-unreachable', /无法通过 Guthon Bridge.*同一端口和配对令牌/],
        ['closed', /当前项目已关闭源码上传.*更多功能/],
    ]) {
        mode = availability;
        await legacy.action(workspace, 'upload');
        assert.match(errors.pop(), message);
        assert.match(output.at(-1), message);
    }
    assert.equal(preflights, priorPreflights);
    assert.equal(uploads.length, 1);
});

test('project upload menu requires the confirmed DATABASE address and writes only the current setting', async () => {
    const { configureSourceUpload } = require('../src/workspace-source-upload');
    const workspace = { workspaceKey: 'projects.db', displayName: 'Fixture', sourceMode: 'database' };
    const origin = 'https://platform.test:8443';
    let saved, checkedScope = false, confirm = false;
    const options = {
        workspace,
        vscode: { window: {
            showQuickPick: async choices => choices.find(choice => choice.enabled),
            async showInputBox({ validateInput }) {
                assert.ok(validateInput(origin + '/guthon'));
                assert.equal(validateInput(origin), '');
                return origin;
            },
            async showWarningMessage(_message, info, action) {
                assert.ok(info.detail.includes(origin));
                return confirm ? action : undefined;
            },
        } },
        async assertScope() { checkedScope = true; },
        async request(payload) {
            const result = { ok: true, ...workspace, revision: 'reviewed-project', pageOrigins: [] };
            if (payload.action === 'upload-show') return { ...result, sourceUpload: { enabled: false, origin: '' } };
            assert.equal(checkedScope, true);
            saved = payload;
            return { ...result, sourceUpload: { enabled: true, origin } };
        },
    };
    assert.equal(await configureSourceUpload(options), false);
    assert.equal(saved, undefined);
    confirm = true;
    assert.equal(await configureSourceUpload(options), true);
    assert.deepEqual(saved, { action: 'upload-save', revision: 'reviewed-project', enabled: true, origin });
});

function databaseScmFixture() {
    const group = {}, stagedGroup = {};
    const control = { inputBox: {}, createResourceGroup: id => id === 'database-staged' ? stagedGroup : group,
        dispose() { this.disposed = true; } };
    return { control, group, stagedGroup, scm: { createSourceControl: () => control } };
}

test('DATABASE SCM releases completed uploads and reverts while their notifications remain open', {timeout:3000}, async t => {
    const { registerLegacyProjects } = require('../src/legacy-project');
    const { group, scm } = databaseScmFixture();
    const workspace = { workspaceKey:'projects.db', sourceMode:'database', displayName:'Fixture',
        sourceUpload:{enabled:true,origin:'https://platform.test'},
        root:'/fixture/project', databaseCheckout:true, checkoutPath:'/fixture/project/checkout', capabilities:{'workcopy.open':true} };
    const records = new Map(['upload', 'next', 'revert-one', 'revert-two'].map((name, index) => {
        const sourcePath = `${name}/source.vm`;
        return [sourcePath, { recordId:index + 1, sourceId:name, sourceType:'procedure', sourcePath, name }];
    }));
    const subscriptions = [], notices = [], saves = [], reverts = [];
    const origin = 'https://platform.test';
    const target = { origin, dataSourceId:'DS-1', procedureAlias:'pkg.fixture', funId:'sample', version:'v1' };
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}),
        getWorkspaces:async () => [workspace], getSelected:async () => workspace, sourceTree:{refresh() {}},
        databasePublicationMode:async () => 'manual',
        reviewDatabaseUpload:async (_vscode, entries) => entries.map(entry => entry.path),
        databaseBridgeRequest:async (_home, route) => route.startsWith('/pageContext?')
            ? {contexts:[{contextId:'paired', pageOrigin:origin}]} : {native:target},
        async databasePublicationRequest(_home, _route, input) {
            if (_route === '/databaseProcedureOperations') return {operations:[]};
            records.delete(input.sourcePath);
            saves.push(input.sourceId);
            return {target, state:'VERIFIED', canCompareReadback:true};
        },
        vscode:{scm, Uri:{from:value => value},
            EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            commands:{async executeCommand() {}}, workspace:{textDocuments:[],
                registerTextDocumentContentProvider() {return {dispose() {}};}},
            window:{
                async showWarningMessage(_message, _options, button) {return button;},
                showInformationMessage(message, ...actions) {
                    if (saves.length > notices.length) assert.deepEqual(actions, ['查看上传回读差异']);
                    notices.push(message);
                    return new Promise(() => {});
                },
            },
        },
        processClient:{async request(_tool, command, [action], _key, input) {
            assert.equal(command, 'legacy-source');
            if (action === 'review-workcopies') return {ok:true, items:[...records.values()]};
            if (action === 'revert-preview') return {ok:true, reviewId:input.sourceId};
            if (action === 'revert-confirm') {
                records.delete(input.sourcePath);
                reverts.push(input.sourceId);
                return {ok:true, restored:true};
            }
            assert.ok(['publish-preview','publish-confirm'].includes(action));
            return {ok:true, reviewId:'review', sourceHash:'hash', baseContent:'old', content:'new',
                pageOrigins:[origin], databaseIdentity:{data_source_id:'DS-1'}};
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.sync(workspace, [workspace]);
    const first = legacy.databaseScmAction('upload', [group.resourceStates[0]]);
    await Promise.all([
        legacy.databaseScmAction('upload', []),
        legacy.databaseScmAction('upload-all', []),
        legacy.databaseScmAction('upload', [{resourceUri:{query:'path=removed'}}]),
    ]);
    await assert.rejects(legacy.databaseScmAction('revert', []), /正在审阅/);
    await first;
    assert.deepEqual(saves, ['upload']);
    await legacy.databaseScmAction('upload', [group.resourceStates[0]]);
    await legacy.databaseScmAction('revert', [group.resourceStates[0]]);
    await legacy.databaseScmAction('revert', [group.resourceStates[0]]);
    assert.deepEqual(saves, ['upload', 'next']);
    assert.deepEqual(reverts, ['revert-one', 'revert-two']);
    assert.equal(notices.length, 4);
    assert.deepEqual(group.resourceStates, []);
});

test('DATABASE SCM opens readonly diffs and restores only confirmed, current selected changes', async t => {
    const { registerLegacyProjects } = require('../src/legacy-project');
    const { control, group, scm } = databaseScmFixture();
    const workspace = { workspaceKey: 'projects.db', sourceMode: 'database', displayName: 'Fixture',
        root: '/fixture/db', readonlyDir: '/fixture/db/readonly', workcopyDir: '/fixture/db/workcopy',
        capabilities: { 'workcopy.open': true } };
    const page = { recordId: 1, sourceType: 'page', sourceId: 'PG-1', sourcePath: 'page/raw.json', name: 'Form' };
    const procedure = { recordId: 2, sourceType: 'procedure', sourceId: 'PR-1', sourcePath: 'proc/source.vm', funId: 'run' };
    const dirty = { ...page, recordId: 3, sourceId: 'PG-2', sourcePath: 'dirty/raw.json' };
    const untouched = { ...page, recordId: 4, sourceId: 'PG-3', sourcePath: 'other/raw.json' };
    const changes = new Map([page, procedure, dirty, untouched].map(item => [item.sourcePath, item]));
    const subscriptions = [], sent = [], reports = [], diffs = [];
    let approve = false;
    let selected = workspace;
    const legacy = registerLegacyProjects({
        getOutput:() => ({showResult:(title,lines) => reports.push([title,...lines].join('\n'))}),
        context: { subscriptions }, sourceTree: { refresh() {} }, getSelected: async () => selected,
        getTool: () => ({ toolHome: '/fixture' }), getWorkspaces: async () => [workspace],
        vscode: { scm, Uri: { from: value => value },
            EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
            workspace: {
                textDocuments: [{ isDirty: true, uri: { scheme: 'file', fsPath: workspace.workcopyDir + '/' + dirty.sourcePath } }],
                registerTextDocumentContentProvider() { return { dispose() {} }; },
                async openTextDocument(document) { return document; },
            },
            commands: { async executeCommand(...args) { diffs.push(args); } },
            window: {
                async showWarningMessage(message, options, action) {
                    assert.match(message, /2 项/);
                    assert.match(options.detail, /dirty\/raw\.json · 已保留/);
                    assert.doesNotMatch(options.detail, /other\/raw\.json/);
                    if (approve) return action;
                },
                showTextDocument:async()=>assert.fail('unexpected result editor'),
            },
        },
        processClient: { async request(_tool, command, [action], key, input) {
            assert.equal(command, 'legacy-source');
            assert.equal(key, workspace.workspaceKey);
            if (action === 'review-workcopies') return { ok: true, items: [...changes.values()] };
            if (action === 'edit-comparison') {
                assert.deepEqual(input, { recordId: 2, sourceId: procedure.sourceId, sourcePath: procedure.sourcePath,
                    publicationDiff: false, compareMirror: true });
                return { ok: true, available: true, changed: true, baseContent: 'mirror', content: 'local' };
            }
            assert.notEqual(input.sourceId, dirty.sourceId);
            assert.notEqual(input.sourceId, untouched.sourceId);
            if (action === 'revert-preview') return { ok: true, reviewId: input.sourceId };
            assert.equal(action, 'revert-confirm');
            assert.equal(input.reviewId, input.sourceId);
            sent.push(input.sourceId);
            if (input.sourceId === procedure.sourceId) throw new Error('同步镜像或工作副本已变化');
            changes.delete(input.sourcePath);
            return { ok: true, restored: true };
        } },
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.sync(workspace, [workspace]);
    assert.equal(control.count, 4);
    const rows = group.resourceStates.slice(0, 3);
    for (const preserveFocus of [true, false]) {
        await legacy.databaseScmAction('diff', [...rows[1].command.arguments, preserveFocus]);
        assert.deepEqual(diffs.at(-1).slice(0, 3).map(arg => arg.scheme || arg),
            ['vscode.diff', 'guthon-database-review-diff', 'guthon-database-review-diff']);
        assert.deepEqual(diffs.at(-1)[4], {preserveFocus});
    }
    await legacy.databaseScmAction('diff', [rows[1]]);
    assert.equal(diffs.at(-1)[4], undefined);
    const staleUri = {...rows[1].resourceUri, query: new URLSearchParams({
        path: procedure.sourcePath, scope: 'stale-scope',
    }).toString()};
    await assert.rejects(legacy.databaseScmAction('diff', [staleUri, false]), /请选择当前 DATABASE 项目/);
    assert.equal(diffs.length, 3);
    await legacy.databaseScmAction('revert', rows);
    assert.deepEqual(sent, []);
    approve = true;
    await legacy.databaseScmAction('revert', rows);
    assert.deepEqual(sent, [page.sourceId, procedure.sourceId]);
    assert.match(reports[0], /已退回 1 项 · 待核对或保留 2 项/);
    assert.match(reports[0], /proc\/source\.vm · 退回未确认/);
    assert.equal(control.count, 3);
    selected = undefined;
    await legacy.sync(undefined, [workspace]);
    assert.equal(control.disposed, true);
    await assert.rejects(legacy.databaseScmAction('revert', [rows[1]]), /请先选择/);
});

test('DATABASE SCM shows decoded PAGE scripts and reopens the exact raw snapshots', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const {group, scm} = databaseScmFixture();
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', displayName:'Fixture',
        capabilities:{'workcopy.open':true}};
    const record = {recordId:1, sourceType:'page', sourceId:'PG-1', sourcePath:'form/raw.json', name:'Form'};
    const before = '{"pageId":"PG-1","pageType":1,"afterSaveScript":"a();\\nold();","id":9007199254740993}';
    const after = '{"pageId":"PG-1","pageType":1,"afterSaveScript":"a();\\nnew();","id":9007199254740993}';
    const subscriptions = [], diffs = [], providers = new Map();
    const groupState = {};
    let selected = workspace;
    const legacy = registerLegacyProjects({
        context:{subscriptions}, sourceTree:{refresh() {}}, getTool:() => ({toolHome:'/fixture'}),
        getWorkspaces:async () => [workspace], getSelected:async () => selected,
        vscode:{scm, Uri:{from:value => value}, EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            workspace:{textDocuments:[], registerTextDocumentContentProvider(scheme, provider) {
                providers.set(scheme, provider);
                return {dispose() {}};
            }}, window:{tabGroups:{activeTabGroup:groupState}},
            commands:{async executeCommand(command, left, right, title, options) {
                assert.equal(command, 'vscode.diff');
                groupState.activeTab = {input:{original:left, modified:right}};
                diffs.push({scheme:left.scheme, title, options,
                    texts:[left,right].map(uri => providers.get(uri.scheme).provideTextDocumentContent(uri))});
            }}},
        processClient:{async request(_tool, _command, [action], _key, input) {
            if (action === 'review-workcopies') return {ok:true, items:[record]};
            if (action === 'edit-comparison') {
                assert.equal(input.pageSnapshots, true);
                return {ok:true, available:true, changed:true, baseContent:before, content:after};
            }
            assert.equal(action, 'page-diff');
            assert.deepEqual(input, {recordId:1, sourceId:record.sourceId, sourcePath:record.sourcePath, before, after});
            return {ok:true, view:'readable', before:'a();\nold();', after:'a();\nnew();'};
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.sync(workspace, [workspace]);
    await legacy.databaseScmAction('diff', [...group.resourceStates[0].command.arguments, true]);
    assert.equal(diffs[0].scheme, 'guthon-database-page-diff');
    assert.deepEqual(diffs[0].texts, ['a();\nold();', 'a();\nnew();']);
    assert.deepEqual(diffs[0].options, {preserveFocus:true});
    selected = {...workspace, workspaceKey:'projects.other'};
    await assert.rejects(legacy.showDatabaseRawPageDiff(), /项目已切换/);
    selected = workspace;
    await legacy.showDatabaseRawPageDiff();
    assert.equal(diffs[1].scheme, 'guthon-database-review-diff');
    assert.match(diffs[1].title, /原始源码对比/);
    assert.deepEqual(diffs[1].texts, [before, after]);
});

test('DATABASE SCM uploads the intended group without a picker and binds staged Workcopy hashes', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const {control, group, stagedGroup, scm} = databaseScmFixture();
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', displayName:'Fixture',
        sourceUpload:{enabled:true,origin:'https://platform.test'},
        root:'/fixture/db', workcopyDir:'/fixture/db/workcopy', capabilities:{'workcopy.open':true}};
    const records = new Map(['first','second','third'].map((name, index) => [name, {
        recordId:index + 1, sourceId:name, sourceType:'procedure', sourcePath:`${name}/source.vm`,
        funId:name, sourceHash:`hash-${name}`,
    }]));
    const origin = 'https://platform.test';
    const snapshots = [], confirmed = [], saved = [], documents = [], subscriptions = [];
    let approve = false;
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getWorkspaces:async () => [workspace],
        getSelected:async () => workspace, sourceTree:{refresh() {}}, databasePublicationMode:async () => 'manual',
        async reviewDatabaseUpload() { assert.fail('SCM already supplied the upload scope'); },
        async databaseBridgeRequest(_home, route, input) {
            if (route.startsWith('/pageContext?')) return {contexts:[{contextId:'paired', pageOrigin:origin}]};
            return {native:{origin, dataSourceId:'DS-1', procedureAlias:'pkg.fixture',
                funId:input.sourceId, version:'v1'}};
        },
        async databasePublicationRequest(_home, route, input) {
            if (route === '/databaseProcedureOperations') return {operations:[]};
            assert.equal(route, '/databaseProcedurePublish');
            if (input.sourceId === 'second') {
                return {state:'NOT_WRITTEN', reason:'CHECKED_OUT_BY_OTHER', target:{procedureAlias:'pkg.fixture',funId:'second'}};
            }
            saved.push(input.sourceId);
            if (input.sourceId === 'first') records.get('first').sourceHash = 'new-edit-after-save';
            else records.delete(input.sourceId);
            return {state:'VERIFIED',target:{procedureAlias:'pkg.fixture',funId:input.sourceId}};
        },
        vscode:{scm, Uri:{from:value => value}, EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            commands:{async executeCommand(command) {assert.equal(command, 'vscode.diff');}},
            workspace:{textDocuments:documents, async openTextDocument(doc) {return doc;},
                registerTextDocumentContentProvider() {return {dispose() {}};}},
            window:{async showWarningMessage(_message, options, confirm) {
                confirmed.push(options.detail);
                return approve ? confirm : undefined;
            }, showInformationMessage() {}, async showTextDocument() {}}},
        processClient:{async request(_tool, _command, [action], _key, input) {
            if (action === 'review-workcopies') return {ok:true, items:[...records.values()].map(record => ({...record}))};
            const record = records.get(input.sourceId);
            if (action === 'publish-confirm') {
                assert.equal(input.sourceHash, record.sourceHash);
                return {ok:true};
            }
            assert.equal(action, 'publish-preview');
            snapshots.push(input.sourceId);
            return {ok:true, reviewId:'review', sourceHash:record.sourceHash, baseContent:'old', content:'new',
                pageOrigins:[origin], databaseIdentity:{data_source_id:'DS-1'}};
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.sync(workspace, [workspace]);
    const names = resourceGroup => resourceGroup.resourceStates.map(row => row.resourceUri.path.split('/').at(-1));
    assert.equal(stagedGroup.hideWhenEmpty, true);
    await legacy.databaseScmAction('upload', [control]);
    assert.deepEqual(snapshots.splice(0), ['first','second','third']);
    assert.equal(confirmed.length, 1);
    assert.deepEqual(saved, []);

    documents.push({isDirty:true, uri:{scheme:'file', fsPath:`${workspace.workcopyDir}/first/source.vm`}});
    await assert.rejects(legacy.databaseScmAction('stage', [group.resourceStates[0]]), /未保存的修改/);
    documents.length = 0;
    await legacy.databaseScmAction('stage', [group.resourceStates[0]]);
    assert.deepEqual(names(stagedGroup), ['first.gss']);
    assert.deepEqual(names(group), ['second.gss','third.gss']);
    await legacy.sync(undefined, [workspace]);
    await legacy.sync(workspace, [workspace]);
    assert.deepEqual(names(stagedGroup), ['first.gss']);
    assert.equal(control.count, 3);
    await legacy.databaseScmAction('upload', [group]);
    assert.deepEqual(snapshots.splice(0), ['second','third']);
    approve = true;
    await legacy.databaseScmAction('upload', [control]);
    assert.deepEqual(snapshots.splice(0), ['first']);
    assert.deepEqual(saved, ['first']);
    assert.deepEqual(names(stagedGroup), []);
    assert.ok(names(group).includes('first.gss'));

    await legacy.databaseScmAction('stage', [group]);
    assert.equal(names(stagedGroup).length, 3);
    await legacy.databaseScmAction('unstage', [stagedGroup]);
    assert.deepEqual(names(stagedGroup), []);
    await legacy.databaseScmAction('stage', [group.resourceStates[1]]);
    records.get('second').sourceHash = 'changed-after-stage';
    await legacy.databaseScmAction('refresh', [control]);
    assert.match(stagedGroup.resourceStates[0].decorations.tooltip, /请重新暂存/);
    await assert.rejects(legacy.databaseScmAction('upload', [stagedGroup]), /暂存源码已变化.*second/);
    assert.deepEqual(snapshots, []);
    await legacy.databaseScmAction('stage', [stagedGroup.resourceStates[0]]);
    await legacy.databaseScmAction('upload', [stagedGroup]);
    assert.deepEqual(snapshots.splice(0), ['second']);
    assert.deepEqual(names(stagedGroup), ['second.gss']);
    approve = false;
    await legacy.databaseScmAction('upload-all', [control]);
    assert.deepEqual(snapshots, ['first','second','third']);
    assert.deepEqual(saved, ['first']);
});

test('DATABASE SCM batches selected PAGE and procedure uploads with one confirmation and no object open in Chrome', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const {createHash} = require('node:crypto');
    const { group, scm } = databaseScmFixture();
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', displayName:'Fixture',
        sourceUpload:{enabled:true,origin:'https://platform.test'},
        capabilities: {'workcopy.open':true}};
    const origin = 'https://platform.test';
    const page = {recordId:1, sourceType:'page', sourceId:'PG-FORM', sourcePath:'form/raw.json', name:'Form'};
    const procedure = {recordId:2, sourceType:'procedure', sourceId:'PR-FN', sourcePath:'proc/source.vm', name:'Function'};
    const blocked = {...page, recordId:3, sourceId:'PG-BLOCKED', sourcePath:'blocked/raw.json', name:'Blocked'};
    const conflicted = {...page, recordId:4, sourceId:'PG-CONFLICT', sourcePath:'conflict/raw.json', name:'Conflict'};
    const unselected = {...page, recordId:5, sourceId:'PG-OTHER', sourcePath:'other/raw.json', name:'Other'};
    const nativePage = {pageId:'PG-FORM', pageAlias:'Form', systemId:'SYS-1', origin, version:'page-v1'};
    const nativeProcedure = {procedureId:'PR-1', procedureAlias:'pkg.proc', funId:'fn', systemId:'SYS-1',
        dataSourceId:'DS-1', origin, version:'proc-v1', contentHash:createHash('sha256').update('before').digest('hex')};
    const subscriptions = [], confirmations = [], sends = [], errors = [], reports = [], output = [];
    const legacy = registerLegacyProjects({
        getOutput:() => ({appendLine:line => output.push(line),showResult:(title,lines) => reports.push([title,...lines].join('\n'))}),
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getWorkspaces:async () => [workspace],
        sourceTree:{refresh() {}}, getSelected:async () => workspace, databasePublicationMode:async () => 'manual',
        async reviewDatabaseUpload() { assert.fail('SCM already supplied the selected files'); },
        async databaseBridgeRequest(_home, route, input) {
            if (route.startsWith('/pageContext?')) return {contexts:[
                {contextId:'platform', mode:'platform', pageOrigin:origin, systemId:'', dataSourceId:''},
            ]};
            if (route === '/databaseSourcePreflight') {
                assert.equal(input.contextId, 'platform');
                assert.equal(input.threeWay, true);
                if (input.sourceId === blocked.sourceId) throw new Error('目标页面不在项目同步范围');
                if (input.sourceId === conflicted.sourceId) return {native:{
                    ...nativePage, pageId:'PG-CONFLICT', latestContent:'{"pageType":1}',
                    merge:{state:'CONFLICT', conflicts:[{kind:'value', path:'/views/rows/0/component/fields/1/width'}], conflictCount:1},
                }};
                return {native:input.sourceId === page.sourceId ? nativePage : nativeProcedure};
            }
            assert.fail(route);
        },
        async databasePublicationRequest(_home, route, input) {
            if (route === '/databaseProcedureOperations') return {operations:[]};
            assert.equal(route, '/databaseProcedurePublish');
            sends.push(input.sourceId);
            return input.sourceId === page.sourceId ? {target:nativePage, state:'VERIFIED',
                pageDifferences:{total:341, reviewCount:2, formatCount:339, changes:[]}}
                : {target:nativeProcedure, state:'NOT_WRITTEN', reason:'CHECKED_OUT_BY_OTHER'};
        },
        vscode:{scm, EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            Uri:{from:value => value},
            commands:{async executeCommand(command, _left, right) {
                assert.equal(command,'vscode.diff');
                assert.equal(right.scheme,'guthon-database-page-diff');
            }},
            workspace:{textDocuments:[], async openTextDocument(doc) {return doc;},
                registerTextDocumentContentProvider() {return {dispose() {}};},
                registerFileSystemProvider() {return {dispose() {}};},
            },
            window:{
                async showWarningMessage(message, options, action) {
                    confirmations.push({message, detail:options.detail});
                    return action;
                },
                showTextDocument:async()=>assert.fail('unexpected result editor'),
                showErrorMessage:message => errors.push(message),
            }},
        processClient:{async request(_tool, command, [action], key, input) {
            assert.equal(command, 'legacy-source');
            assert.equal(key, workspace.workspaceKey);
            if (action === 'review-workcopies') return {ok:true, items:[page, procedure, blocked, conflicted, unselected]};
            if (action === 'catalog') return {ok:true, navigationGroups:{systemIdsByName:{'Other':'SYS-3'}}};
            if (action === 'page-diff') return {ok:true, view:'readable', before:'before', after:'after'};
            assert.ok(['publish-preview', 'publish-confirm'].includes(action));
            const isPage = input.sourceId !== procedure.sourceId;
            return {ok:true, sourceHash:'source', reviewId:'review', pageOrigins:[origin],
                baseContent:isPage ? '{"pageType":1}' : 'before', content:isPage ? '{"pageType":1}' : 'after',
                databaseIdentity:{system_id:input.sourceId === blocked.sourceId ? 'SYS-3' : 'SYS-1',
                    data_source_id:isPage ? '' : 'DS-1', source_alias_id:'pkg.proc', fun_id:'fn'}};
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.sync(workspace, [workspace]);
    await legacy.databaseScmAction('upload', group.resourceStates.slice(0, 4));
    assert.deepEqual(errors, []);
    assert.deepEqual(sends, ['PG-FORM', 'PR-FN']);
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0].message, /2 项/);
    assert.match(confirmations[0].detail, /blocked\/raw\.json · 未进入本次上传/);
    assert.match(confirmations[0].detail, /conflict\/raw\.json · 未进入本次上传/);
    assert.equal(output.filter(line => line.includes('/views/rows/0/component/fields/1/width')).length, 1);
    assert.equal(output.filter(line => line.includes('目标页面不在项目同步范围')).length, 1);
    const result = reports.find(report => report.startsWith('DATABASE 上传结果'));
    assert.match(result, /总耗时/);
    assert.equal(output.filter(line => line.includes('谷神与本地只读源码均已更新') && line.includes('回读需核对 2 项，平台格式整理 339 项')).length, 1);
    assert.equal(output.filter(line => line.includes('这个函数已被其他账号签出')).length, 1);
    assert.doesNotMatch(result, /谷神与本地只读源码均已更新|这个函数已被其他账号签出/);
});

test('DATABASE checkout previews and confirms selected upload readback differences', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', displayName:'Fixture',
        databaseCheckout:true, checkoutPath:'/fixture/db/checkout'};
    const sourceIdentity = {recordId:4, sourceId:'PG-FORM', sourcePath:'page/raw.json'};
    const target = {pageId:'PG-FORM', pageAlias:'PG-FORM'};
    const operation = {operationId:'a'.repeat(64), state:'SAVED_WITH_DIFFERENCES', canCompareReadback:true, target};
    const archived = {operationId:'b'.repeat(64), state:'SAVED_WITH_DIFFERENCES', target};
    const submittedContent = JSON.stringify({pageType:1, title:'local'});
    const actualContent = JSON.stringify({pageType:1, title:'saved'});
    const calls = [], diffs = [], subscriptions = [], notices = [];
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getSelected:async () => workspace,
        getWorkspaces:async () => [workspace], sourceTree:{refresh() {}}, databasePublicationMode:async () => 'manual',
        databasePublicationRequest:async (_home, route) => route === '/databaseProcedureOperations' ? {operations:[archived, operation]}
            : {sourceIdentity, target, submittedContent, actualContent,
                pageDifferences:{total:1, changes:[{pointer:'/title',kind:'modified'}]}},
        processClient:{async request(_tool, _command, [action], _key, input) {
            if (action === 'review-workcopies') return {ok:true, items:[]};
            calls.push({action,input});
            if (action === 'reapply-preview') return {ok:true, state:'READY', reviewId:'review',
                baseContent:actualContent, content:submittedContent};
            return {ok:true, sourceHash:'saved'};
        }},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            Uri:{from:value=>value}, commands:{async executeCommand(_command, _left, _right, title) {diffs.push(title);}},
            workspace:{textDocuments:[], registerTextDocumentContentProvider:() => ({dispose() {}})},
            window:{
                async showQuickPick(items, options) {
                    if (options?.canPickMany) return [items[0]];
                    return items.find(item => item.differences) || items[0];
                },
                async showInformationMessage(message, action) {notices.push(message); return action;},
                async showWarningMessage(_message, _options, action) {return action;},
                showErrorMessage:assert.fail,
            }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.action(workspace, 'changes');
    assert.deepEqual(calls.map(call => call.action), ['reapply-preview', 'reapply-confirm']);
    assert.deepEqual(calls[0].input, {...sourceIdentity, operationId:operation.operationId, paths:['/title']});
    assert.deepEqual(calls[1].input, {...sourceIdentity, operationId:operation.operationId, paths:['/title'], reviewId:'review'});
    assert.equal(diffs.length, 2);
    assert.match(notices.at(-1), /已重新应用/);
});

test('DATABASE PAGE readback shows both comparisons and only reapplies explicitly safe readback changes', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', displayName:'Fixture',
        databaseCheckout:true, checkoutPath:'/fixture/db/checkout'};
    const sourceIdentity = {recordId:4, sourceId:'PG-FORM', sourcePath:'page/raw.json'};
    const target = {pageId:'PG-FORM', pageAlias:'Form'};
    const operation = {operationId:'a'.repeat(64), state:'VERIFIED', canCompareReadback:true, target};
    const calls = [], diffs = [], reports = [], subscriptions = [], choices = [];
    let nextAction;
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getSelected:async () => workspace,
        getWorkspaces:async () => [workspace], sourceTree:{refresh() {}}, databasePublicationMode:async () => 'manual',
        databasePublicationRequest:async (_home, route, input) => route === '/databaseProcedureOperations' ? {operations:[operation]}
            : input.includeBefore ? {baseContent:'{"title":"old"}'} : {
            sourceIdentity, target, submittedContent:'{"title":"local"}', actualContent:'{"title":"saved"}',
            pageDifferences:{total:1, changes:[{pointer:'/wrong',kind:'modified',canReapply:true}]},
            pageComparison:{
                submitted:{total:1, formatCount:0, changes:[{pointer:'/title',kind:'modified',label:'标题',before:'"old"',after:'"local"',canReapply:false}]},
                readback:{total:3, formatCount:2, changes:[
                    {pointer:'/title',kind:'modified',label:'标题',before:'"local"',after:'"saved"',canReapply:true},
                    {pointer:'/fields',kind:'collection',label:'字段',before:'["A"]',after:'["B"]',canReapply:false},
                ], formatChanges:[{pointer:'/empty',kind:'removed',label:'空配置',before:'{}',after:'（缺省）',canReapply:false}]},
            },
        },
        processClient:{async request(_tool, _command, [action], _key, input) {
            if (action === 'review-workcopies') return {ok:true, items:[]};
            calls.push({action,input});
            if (action === 'reapply-preview') return {ok:true, state:'READY', reviewId:'review', baseContent:'{}', content:'{"title":"local"}'};
            return {ok:true, sourceHash:'saved'};
        }},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            Uri:{from:value=>value}, commands:{async executeCommand(_command, _left, _right, title) {diffs.push(title);}},
            workspace:{textDocuments:[], registerTextDocumentContentProvider:() => ({dispose() {}}),
                async openTextDocument(document) {return document;}},
            window:{
                async showTextDocument(document) {reports.push(document.content);},
                async showQuickPick(items, options) {
                    if (options?.canPickMany) {
                        assert.deepEqual(items.map(item => item.change.pointer), ['/title']);
                        return items;
                    }
                    if (options?.title === '上传回读差异') {
                        choices.push(items.map(item => item.action));
                        const selected = items.find(item => item.action === nextAction);
                        nextAction = undefined;
                        return selected;
                    }
                    return items.find(item => item.differences) || items[0];
                },
                async showInformationMessage() {}, async showWarningMessage(_message, _options, action) {return action;},
                showErrorMessage:assert.fail,
            }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    for (const action of ['summary', 'submitted', 'readback', 'format', 'reapply']) {
        const previous = choices.length;
        nextAction = action;
        await legacy.action(workspace, 'changes');
        assert.equal(choices.length, previous + 1);
    }
    assert.match(reports[0], /本次提交 · 上传前平台版本 → 上传候选/);
    assert.match(reports[0], /实际保存 · 上传候选 → 谷神实际保存/);
    assert.match(reports[0], /标题 · \/title · 变更[\s\S]*之前："local"[\s\S]*之后："saved"/);
    assert.match(reports[0], /字段 · \/fields · 集合内容或顺序变化/);
    assert.match(reports[0], /需核对 3 项，平台格式整理 2 项/);
    assert.match(reports[0], /另有 1 项差异未列出/);
    assert.doesNotMatch(reports[0], /空配置/);
    assert.match(reports[1], /空配置 · \/empty/);
    assert.match(reports[1], /另有 1 项未列出/);
    assert.deepEqual(choices[0], ['summary', 'readback', 'submitted', 'format', 'reapply']);
    assert.match(diffs[0], /上传前平台版本 ↔ 上传候选/);
    assert.match(diffs[1], /上传候选 ↔ 谷神实际保存/);
    assert.deepEqual(calls[0].input.paths, ['/title']);
    assert.deepEqual(calls.map(call => call.action), ['reapply-preview', 'reapply-confirm']);
});

test('DATABASE historical PAGE comparison explains missing upload base and does not offer unsafe reapply', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', displayName:'Fixture',
        databaseCheckout:true, checkoutPath:'/fixture/db/checkout'};
    const target = {pageId:'PG-FORM', pageAlias:'Form'};
    const operation = {operationId:'a'.repeat(64), canCompareReadback:true, target};
    const subscriptions = [], reports = [];
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getSelected:async () => workspace,
        getWorkspaces:async () => [workspace], sourceTree:{refresh() {}}, databasePublicationMode:async () => 'manual',
        databasePublicationRequest:async (_home, route) => route === '/databaseProcedureOperations' ? {operations:[operation]} : {
            target, sourceIdentity:{sourcePath:'page/raw.json'}, submittedContent:'{}', actualContent:'{}',
            pageComparison:{submitted:null, readback:{total:1,formatCount:0,changes:[{pointer:'/id',kind:'modified',canReapply:false}]}},
        },
        processClient:{async request() {return {ok:true,items:[]};}},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            workspace:{textDocuments:[], registerTextDocumentContentProvider:() => ({dispose() {}}),
                async openTextDocument(document) {return document;}},
            window:{async showTextDocument(document) {reports.push(document.content);},
                async showQuickPick(items, options) {
                    if (options?.title === '上传回读差异') {
                        assert.deepEqual(items.map(item => item.action), ['summary', 'readback']);
                        return items[0];
                    }
                    return items.find(item => item.differences) || items[0];
                }, showErrorMessage:assert.fail},
        },
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.action(workspace, 'changes');
    assert.match(reports[0], /上传前平台正文未记录/);
});

test('DATABASE can close an unchanged upload only after the user confirms the verified original version', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', displayName:'Fixture'};
    const target = {origin:'https://platform.test', systemId:'SYS-1', dataSourceId:'DS-1',
        procedureAlias:'pkg.proc', funId:'example'};
    const operation = {operationId:'a'.repeat(64), state:'PLATFORM_UNKNOWN', target};
    const subscriptions = [], checks = [], notices = [];
    let confirm = false;
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), sourceTree:{refresh() {}},
        databasePublicationMode:async () => 'manual',
        async databaseBridgeRequest() {
            return {contexts:[{contextId:'ctx', pageOrigin:target.origin, systemId:'SYS-1', dataSourceId:'DS-1'}]};
        },
        async databasePublicationRequest(_home, route, input) {
            if (route === '/databaseProcedureOperations') return {operations:[operation]};
            assert.equal(route, '/databaseProcedureVerify');
            checks.push(input.closeUnchanged);
            return {...operation, state:input.closeUnchanged ? 'CLOSED_UNCHANGED' : 'PLATFORM_UNKNOWN',
                reason:'PLATFORM_BASE_UNCHANGED'};
        },
        processClient:{async request(_tool, command, args) {
            assert.equal(command, 'legacy-source');
            assert.deepEqual(args, ['review-workcopies']);
            return {ok:true,items:[]};
        }},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            workspace:{textDocuments:[]}, window:{
                showQuickPick:async (items, options) => options.canPickMany ? [items[0]] : items[0],
                showWarningMessage:async (_message, _options, action) => confirm ? action : undefined,
                showInformationMessage:async message => notices.push(message),
                showErrorMessage:assert.fail,
            }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.action(workspace, 'changes');
    assert.deepEqual(checks, [undefined]);
    assert.match(notices.at(-1), /与上传前一致/);
    confirm = true;
    await legacy.action(workspace, 'changes');
    assert.deepEqual(checks, [undefined, undefined, true]);
    assert.match(notices.at(-1), /上传记录已关闭/);
});

test('DATABASE retries only the pending mirror operation after connection recovery', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', databaseCheckout:true};
    const item = {operationId:'a'.repeat(64), state:'MIRROR_PENDING', target:{procedureAlias:'pkg', funId:'fn'},
        canCompareReadback:true, reason:'MIRROR_FAILED', mirrorMessage:'源库连接被拒绝（localhost:3306）'};
    const subscriptions = [], notices = [], checks = [];
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getSelected:async () => workspace,
        getOutput:() => ({showResult() {}}), sourceTree:{refresh() {}}, databasePublicationMode:async () => 'closed',
        async databasePublicationRequest(_home, route, input) {
            if (route === '/databaseProcedureOperations') return {operations:[item]};
            assert.equal(route, '/databaseProcedureVerify');
            checks.push(input);
            return checks.length === 1 ? item : {state:'VERIFIED', target:item.target};
        },
        processClient:{async request() {return {ok:true,items:[]};}},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            workspace:{textDocuments:[]}, window:{
                showQuickPick:async (items, options) => options.canPickMany ? items : items[0],
                showInformationMessage:async (message, ...actions) => {
                    notices.push([message,...actions]);
                    return actions[0];
                },
                showErrorMessage:assert.fail,
            }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.action(workspace, 'changes');
    assert.deepEqual(checks, Array(2).fill({workspaceKey:workspace.workspaceKey, operationId:item.operationId}));
    assert.match(notices[0][0], /源库连接被拒绝.*3306/);
    assert.deepEqual(notices[0].slice(1), ['重新核验并更新本地源码','查看上传回读差异']);
    assert.match(notices[1][0], /谷神与本地源码均已更新/);
});

test('DATABASE verifies selected upload records and confirms closure only for unchanged source', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db', displayName:'Fixture'};
    const origin = 'https://platform.test';
    const operations = ['PG-FIRST', 'PG-SECOND', 'PG-MIRROR', 'PG-ERROR', 'PG-UNSELECTED'].map((pageId, index) => ({
        operationId:String(index + 1).repeat(64),
        state:index === 2 ? 'MIRROR_PENDING' : 'PLATFORM_UNKNOWN',
        target:{origin, systemId:'SYS-1', pageId, pageAlias:pageId},
    }));
    const subscriptions = [], checks = [], reports = [], confirmations = [];
    const legacy = registerLegacyProjects({
        getOutput:() => ({showResult:(title,lines) => reports.push([title,...lines].join('\n'))}),
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), sourceTree:{refresh() {}},
        databasePublicationMode:async () => 'manual',
        async databaseBridgeRequest() {
            return {contexts:[{contextId:'ctx', pageOrigin:origin, systemId:'SYS-1'}]};
        },
        async databasePublicationRequest(_home, route, input) {
            if (route === '/databaseProcedureOperations') return {operations};
            assert.equal(route, '/databaseProcedureVerify');
            const item = operations.find(item => item.operationId === input.operationId);
            checks.push([item.target.pageId, input.closeUnchanged === true, input.contextId]);
            if (item.target.pageId === 'PG-ERROR') throw new Error('谷神页签已关闭');
            if (item.state === 'MIRROR_PENDING') return {...item, state:'VERIFIED'};
            return {...item, state:input.closeUnchanged ? 'CLOSED_UNCHANGED' : item.state, reason:'PLATFORM_BASE_UNCHANGED'};
        },
        processClient:{async request() {return {ok:true,items:[]};}},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            workspace:{textDocuments:[], openTextDocument:async doc => doc}, window:{
                showQuickPick:async (items, options) => options.canPickMany ? items.slice(0, 4) : items[0],
                showWarningMessage:async (_message, {detail}, action) => { confirmations.push(detail); return action; },
                showTextDocument:async()=>assert.fail('unexpected result editor'),
                showErrorMessage:assert.fail,
            }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.action(workspace, 'changes');
    assert.deepEqual(checks, [
        ['PG-FIRST', false, 'ctx'], ['PG-SECOND', false, 'ctx'], ['PG-MIRROR', false, undefined], ['PG-ERROR', false, 'ctx'],
        ['PG-FIRST', true, 'ctx'], ['PG-SECOND', true, 'ctx'],
    ]);
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0], /PG-FIRST\nPG-SECOND/);
    assert.match(reports[0], /PG-MIRROR · 谷神与本地只读源码均已更新/);
    assert.match(reports[0], /PG-ERROR · 未能检查 · 谷神页签已关闭/);
    assert.doesNotMatch(reports[0], /PG-UNSELECTED/);
});

test('DATABASE conflict action previews a local merge and confirms only while the Workcopy is saved', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const { group, scm } = databaseScmFixture();
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/project',
        workcopyDir:'/fixture/project/source/workcopy', displayName:'Fixture', capabilities:{'workcopy.open':true}};
    const record = {recordId:4, sourceId:'FN-1', sourceType:'procedure', sourcePath:'proc/source.vm',
        name:'Example', trustedBaseline:true, needsMerge:true};
    const subscriptions = [], calls = [], documents = [];
    let provider, approve = false, dirty = false, resolution = 'auto';
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getWorkspaces:async () => [workspace],
        getSelected:async () => workspace, sourceTree:{refresh() {}},
        vscode:{scm, EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            Uri:{from:value => value}, workspace:{textDocuments:documents, registerTextDocumentContentProvider(scheme, value) {
                if (scheme === 'guthon-database-review-diff') provider = value;
                return {dispose() {}};
            }}, commands:{async executeCommand(command, left, right, title) {
                assert.equal(command, 'vscode.diff');
                const candidate = title.includes('自动合并候选');
                assert.equal(provider.provideTextDocumentContent(left), candidate ? 'local' : 'mirror');
                assert.equal(provider.provideTextDocumentContent(right), candidate ? 'merged' : 'local');
                assert.match(title, /自动合并候选|当前同步镜像/);
            }}, window:{showQuickPick:async items => items.find(item => item.action === resolution),
                async showInformationMessage(_message, confirm) {
                    if (dirty && confirm) documents.push({isDirty:true, uri:{scheme:'file', fsPath:`${workspace.workcopyDir}/${record.sourcePath}`}});
                    return approve ? confirm : undefined;
                },
                async showWarningMessage(_message, options, confirm) {
                    assert.equal(options.modal, true);
                    assert.equal(confirm, '采用同步镜像内容');
                    return approve ? confirm : undefined;
                }}},
        processClient:{async request(_tool, command, [action], _key, input) {
            assert.equal(command, 'legacy-source');
            if (action === 'review-workcopies') return {ok:true, items:[record]};
            if (action === 'edit-comparison') return {ok:true, available:true, changed:true, baseContent:'mirror', content:'local',
                baseHash:'mirror-hash', sourceHash:'local-hash'};
            calls.push(action);
            assert.equal(input.resolution, resolution);
            if (action === 'merge-preview') {
                assert.equal(input.expectedMirrorHash, 'mirror-hash');
                assert.equal(input.expectedSourceHash, 'local-hash');
                return {ok:true,state:'READY',reviewId:resolution, baseContent:'local', content:'merged'};
            }
            assert.equal(action, 'merge-confirm');
            assert.equal(input.reviewId, resolution);
            return {ok:true,state:'MERGED'};
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.sync(workspace, [workspace]);
    const invoke = () => legacy.databaseScmAction('merge', group.resourceStates[0].command.arguments);
    await invoke();
    assert.deepEqual(calls, ['merge-preview']);
    approve = dirty = true;
    await assert.rejects(invoke(), /未保存的修改/);
    assert.deepEqual(calls, ['merge-preview','merge-preview']);
    documents.length = 0;
    dirty = false;
    await invoke();
    resolution = 'manual';
    await legacy.resolveDatabaseMerge(workspace, record);
    assert.deepEqual(calls.slice(2), ['merge-preview','merge-confirm','merge-preview','merge-confirm']);
    resolution = 'mirror';
    await legacy.resolveDatabaseMerge(workspace, record);
    assert.deepEqual(calls.slice(-2), ['merge-preview','merge-confirm']);
});

test('DATABASE PAGE conflict from the source tree opens editable JSON and confirms the saved Workcopy in place', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/project',
        workcopyDir:'/fixture/project/source/workcopy', capabilities:{'workcopy.open':true}};
    const record = {recordId:4, sourceId:'PG-1', sourceType:'page', sourcePath:'page/raw.json',
        name:'Page', needsMerge:true};
    const page = value => JSON.stringify({pageId:record.sourceId,pageType:'1',value});
    const subscriptions = [], diffs = [], calls = [];
    let editor, saved = false;
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getWorkspaces:async () => [workspace],
        getSelected:async () => workspace, sourceTree:{refresh() {}},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            Uri:{from:value => ({...value, toString:() => JSON.stringify(value)})}, FileChangeType:{Changed:1},
            workspace:{textDocuments:[], registerTextDocumentContentProvider() {return {dispose() {}};},
                registerFileSystemProvider(_scheme, value) {editor = value; return {dispose() {}};}},
            commands:{async executeCommand(command, left, right) {
                assert.equal(command, 'vscode.diff');
                diffs.push([left,right]);
            }},
            window:{showQuickPick:async items => items.find(item => item.label === '打开原始源码手工合并'),
                async showInformationMessage(_message, action) {
                    if (!action) return;
                    assert.equal(action, '保留本地内容');
                    const [left,right] = diffs.at(-1);
                    assert.match(left.path, /baseline\.json$/);
                    assert.equal(right.scheme, 'guthon-database-edit');
                    await editor.writeFile(right, Buffer.from(page('merged')));
                    return action;
                }}},
        processClient:{async request(_tool, _command, [action], _key, input) {
            calls.push(action);
            if (action === 'review-workcopies') return {ok:true,items:[record]};
            if (action === 'edit-comparison') return {ok:true,available:true,changed:true,baseHash:'mirror-hash',
                sourceHash:'local-hash',baseContent:page('mirror'),content:page('local')};
            if (action === 'page-diff') return {ok:true,view:'readable',before:'mirror projection',after:'local projection'};
            if (action === 'edit-read') return {ok:true,editable:true,language:'json',content:page(saved?'merged':'local'),
                sourceHash:saved?'saved-hash':'local-hash'};
            if (action === 'edit-save') {
                assert.equal(input.sourceHash, 'local-hash');
                assert.equal(input.content, page('merged'));
                saved = true;
                return {ok:true,sourceHash:'saved-hash'};
            }
            if (action === 'merge-preview') {
                assert.equal(input.resolution, 'manual');
                assert.equal(input.expectedMirrorHash, 'mirror-hash');
                assert.equal(input.expectedSourceHash, 'saved-hash');
                return {ok:true,state:'READY',reviewId:'saved-review'};
            }
            assert.equal(action, 'merge-confirm');
            assert.equal(input.reviewId, 'saved-review');
            return {ok:true,state:'MERGED'};
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.openWorkcopy({kind:'legacy-database-object',workspace,record,conflict:true}, true);
    assert.equal(diffs.length, 2);
    assert.match(diffs[0][0].path, /baseline\.md$/);
    assert.equal(calls.filter(action => action === 'page-diff').length, 1);
    assert.deepEqual(calls.filter(action => action === 'edit-save' || action.startsWith('merge-')),
        ['edit-save','merge-preview','merge-confirm']);
});

test('successful DATABASE sync opens comparison against the new mirror and keeps Workcopy editable', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/project',
        workcopyDir:'/fixture/project/source/workcopy', displayName:'Fixture'};
    const record = {recordId:4, sourceId:'FN-1', sourceType:'procedure', sourcePath:'proc/source.vm',
        name:'Example', trustedBaseline:false, needsMerge:true};
    const subscriptions = [], calls = [];
    let leftProvider, editor, synced = false, merged;
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getTool:() => ({toolHome:'/fixture'}), getWorkspaces:async () => [workspace],
        getSelected:async () => workspace, sourceTree:{refresh() {}}, refreshProjects:async () => {},
        async runTool() {synced = true; return true;},
        vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            Uri:{from:value => ({...value, toString:() => JSON.stringify(value)})}, FileChangeType:{Changed:1},
            workspace:{textDocuments:[], registerTextDocumentContentProvider(scheme, value) {
                if (scheme === 'guthon-database-review-diff') leftProvider = value;
                return {dispose() {}};
            }, registerFileSystemProvider(_scheme, value) {editor = value; return {dispose() {}};}},
            commands:{async executeCommand(command, left, right) {
                assert.equal(command, 'vscode.diff');
                assert.equal(leftProvider.provideTextDocumentContent(left), 'new mirror');
                assert.equal((await editor.readFile(right)).toString(), 'old local');
                await editor.writeFile(right, Buffer.from('merged result'));
            }}, window:{showErrorMessage:assert.fail}},
        processClient:{async request(_tool, _command, [action], _key, input) {
            assert.equal(synced, true);
            calls.push(action);
            if (action === 'review-workcopies') return {ok:true, items:[record]};
            if (action === 'edit-comparison') {
                assert.equal(input.compareMirror, true);
                return {ok:true, changed:true, available:true, baseContent:'new mirror', content:'old local'};
            }
            if (action === 'edit-read') return {ok:true, editable:true, content:'old local', language:'guthon-gss', sourceHash:'old'};
            if (action === 'edit-save') {
                assert.equal(input.sourceHash, 'old');
                merged = input.content;
                return {ok:true, sourceHash:'merged'};
            }
            assert.fail(action);
        }},
    });
    t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
    await legacy.action(workspace, 'pull');
    assert.deepEqual(calls, ['review-workcopies', 'edit-comparison', 'edit-read', 'edit-save']);
    assert.equal(merged, 'merged result');
});

test('project settings route DATABASE and SVN credentials to the selected source provider', async () => {
  const {registerLegacyProjects}=require('../src/legacy-project');
  class Emitter {constructor(){this.event=()=>({dispose(){}});}fire(){}dispose(){}}
  for (const [mode,address] of [['database','mysql://db.example:3306/master'],['svn','https://svn.example/repos/project']]) {
    const workspace={workspaceKey:'ws-'+mode,displayName:mode,sourceMode:mode,configuration:{schemaVersion:3}};
    const calls=[],fields=[],subscriptions=[];
    const value={ok:true,workspaceKey:workspace.workspaceKey,sourceMode:mode,revision:'rev',
      connection:{},sourceTablesConfigured:false,systemAliases:[]};
    const values=[address,'fixture-user','fixture-private-value'];
    const legacy=registerLegacyProjects({
      vscode:{EventEmitter:Emitter,workspace:{textDocuments:[]},window:{
        showQuickPick:()=>assert.fail('connection menu should go directly to the connection input'),
        showInputBox:async options=>{fields.push(options);return values.shift();},
        showInformationMessage(){},showErrorMessage:assert.fail,showWarningMessage:assert.fail}},
      context:{subscriptions},getTool:()=>({toolHome:'/fixture',toolPath:'/tool'}),
      processClient:{request:async (_tool,command,args,key,input)=>{calls.push({command,args,key,input});return value;}},
      sourceTree:{refresh(){}},getWorkspaces:async()=>[workspace],getSelected:async()=>workspace,
      refreshProjects:async()=>{},runTool:()=>assert.fail('settings do not pull source'),
    });
    try {
      await legacy.action(workspace,'connection');
      assert.match(fields[0].title,mode==='database'?/主数据数据库/:/SVN 仓库地址/);
      assert.equal(fields[2].password,true);
      assert(calls.every(call=>call.key===workspace.workspaceKey));
      assert.equal(calls[0].input.action,'show');
      const settings=calls[1].input.connection;
      assert.equal(settings.username,'fixture-user');
      assert.equal(settings.password,'fixture-private-value');
      assert.equal(calls.length,2);
      if(mode==='database') {
        assert.equal(settings.database,'master');
      } else {
        assert.equal(settings.repositoryUrl,address);
      }
    } finally {for(const subscription of subscriptions)subscription.dispose();}
  }
});

test('DATABASE and SVN scope pickers preserve the selected project and save before pulling', async () => {
  const {configureSourceScope}=require('../src/project-source-settings');
  for(const [mode,selected] of [['database','SYS'],['svn','systems/SYS']]) {
    const workspace={workspaceKey:'ws-'+mode,displayName:'fixture',sourceMode:mode};
    const calls=[];
    const current={workspaceKey:workspace.workspaceKey,sourceMode:mode,revision:'rev',
      options:[{id:selected,label:selected}],systemAliases:[],scopePaths:[]};
    const vscode={window:{showQuickPick:async (rows,options)=>{
      assert.equal(options.canPickMany,true);return rows;
    },showInformationMessage:message=>calls.push(message)}};
    await configureSourceScope({vscode,workspace,request:async input=>{
      calls.push(input);return current;
    },refreshProjects:async()=>calls.push('refresh')});
    assert.deepEqual(calls.slice(0,3),[
      {action:'scope-list'},{action:'scope-save',sourceMode:mode,revision:'rev',selected:[selected]},'refresh',
    ]);
  }
});

test('SVN scope picker shows one flat choice for a shared datasource and its subsystems',async()=>{
  const {configureSourceScope}=require('../src/project-source-settings');
  const workspace={workspaceKey:'ws-svn',displayName:'SVN fixture',sourceMode:'svn'};
  const calls=[];
  const choices=[
    {id:'datasources/trade',label:'贸易系统',paths:['datasources/trade','systems/domestic','systems/global']},
    {id:'public',label:'公共源码',paths:['public']},
    {id:'skill',label:'开发建议',paths:['skill']},
  ];
  await configureSourceScope({workspace,vscode:{QuickPickItemKind:{Separator:-1},window:{
    showQuickPick:async rows=>{
      assert.deepEqual(rows.map(row=>row.label),['贸易系统','公共源码','开发建议']);
      assert(rows.every(row=>!row.picked));
      return [rows[0]];
    },showInformationMessage(){},
  }},request:async payload=>{
    if(payload.action==='scope-save')calls.push([payload.selected,payload.optionsRevision]);
    return {workspaceKey:'ws-svn',sourceMode:'svn',revision:'v1',scopePaths:['.'],scopeConfigured:false,options:choices,optionsRevision:'catalog'};
  },refreshProjects:async()=>{}});
  assert.deepEqual(calls,[[choices[0].paths,'catalog']]);
});

test('inline DATABASE and SVN logins use the configured backend and preserve the exact project identity', async()=>{
  const {registerLegacyProjects}=require('../src/legacy-project');
  class Emitter {constructor(){this.event=()=>({dispose(){}});}fire(){}dispose(){}}
  for (const [mode,serverUrl] of [['database','mysql://db.example:3306/master'],['svn','https://svn.example/repos/project']]) {
    const workspace={workspaceKey:'ws-'+mode,sourceMode:mode,configuration:{schemaVersion:3}};
    const subscriptions=[],calls=[];
    const legacy=registerLegacyProjects({
      vscode:{EventEmitter:Emitter,workspace:{textDocuments:[]},window:{}},
      context:{subscriptions},getTool:()=>({toolHome:'/fixture',toolPath:'/tool'}),
      processClient:{request:async (_tool,command,args,key,input)=>{
        calls.push({command,args,key,input});return {ok:true,workspaceKey:key,sourceMode:mode,revision:'checked'};
      }},
      sourceTree:{refresh(){}},getWorkspaces:async()=>[workspace],getSelected:async()=>workspace,
      refreshProjects:async()=>calls.push('refresh'),runTool:()=>assert.fail('login must not start syncing'),
    });
    try {
      await legacy.login(workspace,{serverUrl,userId:' fixture-user ',password:'fixture-secret'});
      assert.deepEqual(calls.map(item=>item.input?.action || item),['show','login','refresh']);
      assert.equal(calls[1].command,'workspace-source-settings');
      assert.equal(calls[1].key,workspace.workspaceKey);
      assert.equal(calls[1].input.revision,'checked');
      assert.deepEqual(calls[1].input.connection,mode==='database'
        ? {type:'mysql',host:'db.example',port:3306,database:'master',username:'fixture-user',password:'fixture-secret'}
        : {repositoryUrl:serverUrl,username:'fixture-user',password:'fixture-secret'});
    } finally {for(const subscription of subscriptions)subscription.dispose();}
  }
});
