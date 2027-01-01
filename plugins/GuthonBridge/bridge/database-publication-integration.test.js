const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {once} = require('node:events');
const {webcrypto,createHash} = require('node:crypto');
const {spawn, execFile} = require('node:child_process');
const runFile = require('node:util').promisify(execFile);
const {consume} = require('../extension/event-client');

const root = path.resolve(__dirname, '../../..');
const nexus = '../../GuthonNexus/gushen-vscode-completion/src';
const {createBridgeProcess} = require(nexus + '/bridge-process');
const {registerLegacyProjects} = require(nexus + '/legacy-project');
const {ToolProcessClient} = require(nexus + '/tool-process-client');
const {openDiagnosticLog} = require(nexus + '/output-logging');
const entry = path.join(root, 'scripts/guthon_tool.py');
const fixture = path.join(root, 'tests/ci/fixtures/database_publication.py');
const envPython = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const python = fs.existsSync(envPython) ? envPython : process.platform === 'win32' ? 'python' : 'python3';

async function freePort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function fixtureCommand(home, action) {
  const {stdout} = await runFile(python, ['-B', fixture, action, home], {encoding:'utf8', timeout:10000});
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

// Every case owns its tool home, Bridge process, port and browser context.
test.describe('DATABASE publication', {concurrency: 3}, () => {
  for (const sourceType of ['procedure', 'procedure-archive', 'procedure-empty', 'procedure-preserve', 'procedure-materialize',
    'form', 'form-with-alias', 'service', 'form-with-differences', 'form-merge', 'form-merge-later-edit', 'first-form', 'first-dialog']) {
    test(`DATABASE ${sourceType} publishes reviewed checkout through Nexus, paired browser and precise refresh`,
      {timeout:45000}, t => publish(t, sourceType));
  }
});

async function publish(t, sourceType) {
  const isPage = !sourceType.startsWith('procedure');
  const emptyProcedure = sourceType === 'procedure-empty';
  const inheritedProcedure = ['procedure-preserve', 'procedure-materialize'].includes(sourceType);
  const materializeProcedure = sourceType === 'procedure-materialize';
  const nativeProcedure = inheritedProcedure || emptyProcedure;
  const isService = sourceType === 'service';
  const aliasedForm = sourceType === 'form-with-alias';
  const differs = sourceType === 'form-with-differences';
  const merges = sourceType.startsWith('form-merge');
  const laterDuringMerge = sourceType === 'form-merge-later-edit';
  const firstPageSave = sourceType.startsWith('first-');
  const pageType = isService ? 0 : sourceType === 'first-dialog' ? 3 : 1;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-publish-e2e-')));
  const client = new ToolProcessClient();
  let server, worker;
  async function stopBridge() {
    if (worker) vm.runInContext('publishedTabs.clear(); clearTimeout(eventRetry); eventConnection?.abort()', worker);
    worker = undefined;
    if (server?.exitCode === null) {server.kill(); await once(server, 'exit');}
    server = undefined;
  }
  t.after(async () => {
    await stopBridge();
    await client.stop();
    fs.rmSync(home, {recursive:true, force:true});
  });
  const workspace = await fixtureCommand(home, firstPageSave || inheritedProcedure ? `setup-${sourceType}`
    : emptyProcedure ? 'setup-empty-procedure' : aliasedForm ? 'setup-aliased' : 'setup');
  const {workspaceKey:key} = workspace;
  const tool = {toolPath:python, toolEntry:entry, toolHome:home, mode:'packaged', env:{PYTHONDONTWRITEBYTECODE:'1'}};
  const call = (command, args, input) => client.request(tool, command, args, key, input);
  const {items} = await call('legacy-source', ['catalog','--type',isPage ? 'page' : 'procedure']);
  const record = isPage ? items.find(item => item.sourceId === (isService ? 'PG-SERVICE' : 'PG-FORM')) : items[0];
  const {recordId, sourceId, sourcePath} = record;
  const pageAlias = aliasedForm ? 'fixture.form' : sourceId;
  const source = {recordId, sourceId, sourcePath};
  const edit = (action, input) => call('legacy-source', [action], {...source, ...input});
  assert.equal(workspace.databaseCheckout, true);
  assert.equal(workspace.readonlyDir, workspace.checkoutPath);
  assert.equal(workspace.workcopyDir, workspace.checkoutPath);
  const workcopy = path.join(workspace.checkoutPath, sourcePath);
  const baseline = await edit('edit-read');
  const product = inheritedProcedure ? JSON.parse(fs.readFileSync(path.join(home, 'database-fixture.json'), 'utf8')).product_source_content : undefined;
  if (inheritedProcedure && !materializeProcedure) {
      const projected = await edit('edit-read', {procedureSourceView:'effective'});
      assert.equal(projected.content, baseline.content.replace('@inherit();', product));
  }
  const modalSaveDefaults = {isDisDbClick:0, isDisabled:0, isHide:0, isMoreBnt:0, pcAndH5:0};
  const editPage = (model, value) => {
    if (isService) model.compScript = value;
    else {
      model.buttons[0].name = value;
      model.buttons[0].serviceEvents = {afterSaveScript:`// Save event\n#return(${JSON.stringify(value)})`};
    }
    if (merges) model.modalSaveBnt = {name:'Save', ...modalSaveDefaults};
    return JSON.stringify(model);
  };
  const frozen = isPage ? editPage(JSON.parse(baseline.content), '提交候选')
    : inheritedProcedure && !materializeProcedure ? baseline.content.replace('project_before()', 'edited_project()')
    : "#return('提交候选')\n" + '// GSS\n'.repeat(11000);
  const persisted = differs ? editPage(JSON.parse(frozen), '实际保存的内容')
    : aliasedForm ? JSON.stringify({...JSON.parse(frozen), pageAliasId:pageAlias}) : frozen;
  const later = isPage ? editPage(JSON.parse(frozen), 'later') : "#return('later')";
  let saved;
  if (sourceType === 'form') {
    // A direct checkout edit can be reviewed against its stored baseline.
    fs.mkdirSync(path.dirname(workcopy), {recursive:true});
    fs.writeFileSync(workcopy, JSON.stringify(JSON.parse(frozen), null, 4));
    const {items:[untracked]} = await call('legacy-source', ['review-workcopies']);
    assert.equal(untracked.trustedBaseline, true);
    assert.equal(untracked.needsReview, false);
  } else if (!materializeProcedure) {
    saved = await edit('edit-save', {sourceHash:baseline.sourceHash, content:frozen});
  }

  let port, pairingToken, writes = 0, readbacks = 0, appliedOperationId, letReadProveOperation = false;
  let missingProcedureBody = false;
  const oldVersion = firstPageSave ? null : isPage ? 'page-v1' : 'native-v1';
  const newVersion = isPage ? 'page-v2' : 'native-v2';
  let platform = {version:oldVersion, content:baseline.content, product};
  let pageSaveRejection, holdPageReadback = false;
  let checkoutOwner, productAfterCheckout;
  let browserContextId, simulateConfirm = false, confirmHook, choice = 'candidate';
  const preflightReceipts = [];
  const identity = 'a'.repeat(32);
  const origin = 'https://platform.test';
  const capabilities = '/databaseProcedureCapabilities?workspaceKey=' + encodeURIComponent(key);
  const setUpload = async (enabled, address = origin) => {
    const state = await call('workspace-source-settings', [], {action:'upload-show'});
    return call('workspace-source-settings', [], {action:'upload-save', revision:state.revision, enabled,
      ...(enabled ? {origin:address} : {})});
  };
  const tab = {id:1,url:origin + '/guthon/'};
  const metadata = {mode:isPage ? 'platform' : 'procedure',systemId:isPage ? 'SYS-OTHER' : '',dataSourceId:isPage ? '' : '0001'};
  const messages = [], errors = [], summaries = [], subscriptions = [], outputLines = [], bridgeOutput = [];
  const diagnosticFiles = [];
  t.after(() => subscriptions.forEach(item => item.dispose()));
  async function bridge(route, payload, extraHeaders) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method:payload === undefined ? 'GET' : 'POST', headers:{Authorization:`Bearer ${pairingToken}`,
        'Content-Type':'application/json', ...extraHeaders},
      body:payload === undefined ? undefined : JSON.stringify(payload), signal:AbortSignal.timeout(12000),
    });
    const result = await response.json();
    if (!response.ok || result.ok === false) throw new Error(result.message);
    return result;
  }

  async function startBridge(simulated, pair = true, mode = 'packaged') {
    port = await freePort();
    const start = `const {spawnSync} = require('node:child_process');
      const {startBridge} = require('./server');
      startBridge({refreshDatabaseMirror(_target, evidence) {
        const r = spawnSync(process.env.GUTHON_TOOL_PATH, ['-B', ${JSON.stringify(fixture)}, 'refresh', process.env.GUTHON_TOOL_HOME],
          {encoding:'utf8', input:JSON.stringify(evidence), timeout:10000});
        if (r.status !== 0) throw new Error(r.stderr || String(r.error));
        return JSON.parse(r.stdout);
      }});`;
    server = spawn(process.execPath, simulated ? ['-e',start] : ['server.js'], {cwd:__dirname,
      env:{...process.env, GUTHON_TOOL_HOME:home, GUTHON_TOOL_PATH:python, GUTHON_TOOL_ENTRY:entry,
        GUTHON_TOOL_MODE:mode,
        GUTHON_BRIDGE_PORT:String(port), PYTHONDONTWRITEBYTECODE:'1'}, stdio:['ignore','pipe','ignore']});
    server.stdout.on('data', chunk => bridgeOutput.push(String(chunk)));
    const deadline = Date.now() + 5000;
    while (true) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {}
      if (Date.now() > deadline || server.exitCode !== null) assert.fail('Bridge startup failed');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    pairingToken = fs.readFileSync(path.join(workspace.spaceRoot, 'nexus/bridge/token'), 'utf8').trim();
    if (!pair) return;

    const native = vm.createContext({location:{origin,pathname:'/guthon/'}, URLSearchParams, AbortSignal, TextEncoder, btoa,
      document:{querySelectorAll:()=>[{__vue__:{$store:{state:{modeDev:{systemId:'SYS-1'}}}}}]},
      async fetch(url, request) {
        const {body} = request;
        if (isPage) {
          let data;
          if (url.endsWith('/models/list.htm')) {
            assert.equal(body.get('systemId'), 'SYS-1');
            data = {list:[{pages:[{pageId:sourceId, pageType, pageAliasId:isService || aliasedForm ? pageAlias : null}]}]};
          } else if (url.endsWith('getPageModuleXml.htm')) {
            if (writes) readbacks++;
            if (writes && holdPageReadback) throw new Error('Native PAGE readback unavailable');
            const bean = {isProduct:0, pageAliasId:pageAlias, ...JSON.parse(platform.content)};
            if (!isService) {
                const row = bean.views.rows[0];
                row.style.showBorder = 0;
                Object.assign(row.component.fields[0], {isDefaultLike:1, sortable:1, isDisAdvSearch:0});
                Object.assign(row.component.datasource.fields[0], {isPk:0, isJoinTable:0});
                if (pageType === 3 && writes) {
                  row.component.datasource.pks[0].isPick = 0;
                  bean.modalSaveBnt.isProduct = 0;
                }
            }
            data = sourceType === 'first-dialog' && platform.version === null ? {bean} : {bean,version:platform.version};
          } else {
            assert.equal(url, '/develop/dev/models/savePageModuleXml.htm');
            assert.equal(body.get('pageId'), sourceId);
            assert.equal(body.get('pageVersion'), platform.version ?? '');
            assert.equal(body.get('flag'), '0');
            assert.equal(body.get('isAutoCompile'), isService ? null : '1');
            assert.equal(body.has('isBase64'), false);
            const content = body.get('json');
            const submitted = JSON.parse(aliasedForm ? persisted : frozen);
            if (merges) {
              const {sourceHash} = require('./database-source-publish');
              const target = {pageId:sourceId, pageAlias:sourceId};
              assert.equal(sourceHash(target, content), sourceHash(target, JSON.stringify({...submitted, title:'Platform title'})));
            } else {
              assert.deepEqual(JSON.parse(content), isService ? {isProduct:0, ...submitted} : submitted);
            }
            if (pageSaveRejection) return {ok:true,text:async () => JSON.stringify(pageSaveRejection)};
            writes++;
            platform = {version:newVersion, content:differs ? persisted : content};
            data = {version:newVersion};
          }
          return {ok:true,text:async () => JSON.stringify({code:0,data})};
        }
        if (nativeProcedure) {
          if (url.endsWith('getFunInfo.htm')) {
            if (writes) readbacks++;
            return {ok:true,json:async () => ({code:0,data:{bean:{procedureId:'PR-1',funId:'sample',
              versionMac:platform.version,checkOutUserId:checkoutOwner,
              ...(writes || inheritedProcedure ? {funScript:platform.content} : {}),
              ...(inheritedProcedure ? {prodScript:platform.product} : {})}}})};
          }
          if (url.endsWith('/isLogin.htm')) return {ok:true,json:async () => ({code:0,data:{user:{userId:'FIXTURE'}}})};
          if (url.endsWith('/checkOut.htm')) {
            checkoutOwner = 'FIXTURE';
            if (productAfterCheckout !== undefined) platform.product = productAfterCheckout;
            return {ok:true,json:async () => ({code:0})};
          }
          if (url.endsWith('/saveFunScript.htm')) {
            assert.equal(checkoutOwner, 'FIXTURE');
            assert.equal(body.get('versionMac'), oldVersion);
            assert.equal(body.get('procedureId'), 'PR-1');
            assert.equal(body.get('funId'), 'sample');
            const {script} = JSON.parse(body.get('funScript'));
            assert.equal(body.has('prodScript'), false);
            platform = {...platform,version:newVersion,content:script};
            const rowPath = path.join(home, 'database-fixture.json');
            const row = JSON.parse(fs.readFileSync(rowPath,'utf8'));
            fs.writeFileSync(rowPath, JSON.stringify({...row,version_mac:newVersion,source_content:script}));
            writes++;
            return {ok:true,json:async () => ({code:0})};
          }
        }
        const responses = {
          '/develop/procedure/admin/getProcTree.htm':{list:[{procedureId:'PR-1',procedureAliasId:'pkg.fixture'}]},
          '/develop/procedure/admin/getFunList.htm':{list:[{funId:'sample'}]},
          '/develop/procedure/admin/getFunInfo.htm':{bean:{procedureId:'PR-1',funId:'sample',versionMac:platform.version,funScript:platform.content}},
        };
        assert.ok(responses[url], url);
        assert.ok(body.get('dataSourceId') === '0001' || body.get('procedureId') === 'PR-1');
        return {ok:true,text:async () => JSON.stringify({code:0,data:responses[url]}),
          json:async () => ({code:0,data:responses[url]})};
      }});
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/native-metadata.js'), 'utf8'), native);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/page-lifecycle.js'), 'utf8'), native);
    if (nativeProcedure) vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/database-procedure.js'), 'utf8'), native);

    let onMessage, ready;
    const readyPromise = new Promise(resolve => {ready = resolve;});
    worker = vm.createContext({importScripts() {}, runPageLifecycle:native.runPageLifecycle,
      URL, AbortController, setTimeout, clearTimeout, TextEncoder, crypto:webcrypto,
      fetch(url,options) {
        if (url.endsWith('/navigationResult') && options?.body) {
          const receipt=JSON.parse(options.body);
          if (receipt.data?.action === 'inspect-database-procedure') preflightReceipts.push(receipt.data);
        }
        return fetch(url,options);
      },
      GuthonBridgeHost:{isAllowed:url => url === tab.url}, GuthonBridgeEvents:{
        consume(response, callback) {
          ready();
          return consume(response, (event, command) => {
            if (isPage) {
              if (event === 'database-page') assert.equal(command.target.evidence, undefined);
              return callback(event, command);
            }
            if (nativeProcedure) return callback(event, command);
            return callback(event, command, async (action, target, evidence) => {
            if (target.procedureId || evidence || action === 'save') assert.equal(target.procedureId, 'PR-1');
            assert.equal(target.sourceId, 'FN-ROW');
            assert.equal(command.target.evidence, undefined);
            await assert.rejects(bridge('/databaseProcedurePayload', {requestId:command.requestId,
              clientId:identity,tabId:2,workspaceKey:key}), /身份不匹配/);
            await assert.rejects(bridge(`/navigationResult?workspaceKey=${key}&requestId=${command.requestId}`), /定位请求/);
            if (action === 'read') {
              if (missingProcedureBody) throw new Error('谷神未返回过程函数正文（funScript），无法核对源码');
              if (evidence) readbacks++;
              return {...target, ...platform, procedureId:'PR-1', canSave:true,
                ...(letReadProveOperation ? {appliedOperationId} : {})};
            }
            writes++;
            assert.equal(evidence.expectedVersion, platform.version);
            assert.equal(evidence.content.trimEnd(), frozen.trimEnd());
            appliedOperationId = evidence.operationId;
            platform = {version:'native-v2', content:evidence.content};
            throw new Error('simulated response loss after saving');
            });
          });
        }},
      chrome:{runtime:{id:identity, getURL:name => `chrome-extension://${identity}/${name}`,
        onInstalled:{addListener() {}},onMessage:{addListener(fn) {onMessage = fn;}}},
      storage:{local:{get:async () => ({guthonBridgeToken:pairingToken,guthonBridgePort:port,guthonBridgeClientId:identity})}},
      tabs:{get:async () => tab,sendMessage:async () => ({ok:true,data:metadata})},
      scripting:{async executeScript({args,func}) {
        if (!args) return [];
        if (nativeProcedure && args[0].target?.funId) {
          return [{result:await vm.runInContext(`(${func.toString()})`, native)(...args)}];
        }
        return [{result:await (isPage ? native.runPageLifecycle(args[0]) : native.runNativeMetadata(args[0]))}];
      }}}});
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/background.js'), 'utf8'), worker);
    const published = await new Promise(resolve => onMessage({type:'publish-page-context', payload:{workspaceKey:key,metadata}},
      {id:identity,tab},resolve));
    assert.equal(published.ok, true, published.message);
    await readyPromise;
    const {contexts} = await bridge('/pageContext?workspaceKey=' + key);
    browserContextId = contexts[0].contextId;
    if (!isPage) {
      assert.equal(contexts[0].systemId, '');
      assert.deepEqual(contexts[0].databaseProcedureSystemIds, ['SYS-1','SYS-2']);
    }
  }

  // The server belongs to a different window. This Nexus window has never started it.
  const nexusBridge = createBridgeProcess({getPort: () => port});
  const inheritanceViews = [];
  let expandingInNexus = false;
  let diff, pageDiff, sourceMode = 'database', submittedApproval, reviewHook;
  const legacy = registerLegacyProjects({
    async reviewDatabaseUpload(_vscode, entries, openDiff) {
      const paths = entries.map(({path}) => path);
      await reviewHook?.(paths, openDiff);
      return paths;
    },
    context:{subscriptions}, getTool:() => tool, getWorkspaces:async () => [{...workspace,sourceMode}],
    getSelected:async () => ({...workspace,sourceMode}),
    sourceTree:{refresh() {}, openReadonly(_key, uri, content) {
        assert.equal(expandingInNexus, true);
        inheritanceViews.push({uri, content});
    }}, processClient:client,
    getOutput:() => ({
      show() {},
      appendLine:line => outputLines.push(line),
      showResult:(title, lines) => summaries.push([title, ...lines].filter(Boolean).join('\n')),
    }),
    openToolDiagnostic:operation => {
        const log = openDiagnosticLog(path.join(home, 'editor logs'), operation, assert.fail);
        diagnosticFiles.push(log.url);
        return log;
    },
    databasePublicationMode:async (toolHome, workspaceKey) => {
        return (await nexusBridge.request(toolHome, `/databaseProcedureCapabilities?${new URLSearchParams({workspaceKey})}`)).mode;
    },
    async databaseBridgeRequest(toolHome, route, input) {
        const result = await nexusBridge.request(toolHome, route, input);
        if (route === '/databaseSourcePreflight') preflightReceipts.push(result.native);
        return result;
    },
    databasePublicationRequest:(toolHome, route, input) => {
        if (route === '/databaseProcedurePublish') submittedApproval = input;
        return nexusBridge.request(toolHome, route, input);
    },
    vscode:{EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
      Uri:{from:value => value}, workspace:{textDocuments:[],openTextDocument:async doc => doc,
        registerFileSystemProvider() {return {dispose() {}};},
        registerTextDocumentContentProvider(scheme, provider) {
        if (scheme === 'guthon-database-review-diff') diff = provider;
        if (scheme === 'guthon-database-page-diff') pageDiff = provider;
        return {dispose() {}};
      }}, commands:{async executeCommand(command, left, right, title) {
        assert.equal(command, 'vscode.diff');
        if (left.scheme === 'guthon-database-page-diff') {
          assert.ok(isPage && !isService);
          assert.equal(right.scheme, left.scheme);
          assert.match(title, /PAGE 可读差异/);
          assert.match(pageDiff.provideTextDocumentContent(left), /^# PAGE 可读差异/);
          assert.match(pageDiff.provideTextDocumentContent(right), /afterSaveScript\n```guthon-gss\n\/\/ Save event\n#return\("提交候选"\)/);
          return;
        }
        if (right.scheme === 'guthon-database-edit') {
          const actual = diff.provideTextDocumentContent(left);
          if (isService) assert.equal(actual, JSON.parse(platform.content).compScript);
          else assert.equal(actual, platform.content);
          return;
        }
        const actual = [left,right].map(uri => diff.provideTextDocumentContent(uri));
        const expected = [baseline.content,(await edit('edit-read')).content];
        if (isService) assert.deepEqual(actual, expected.map(content => JSON.parse(content).compScript));
        else assert.deepEqual(actual, expected);
      }}, window:{
        async showTextDocument(document) {
          assert.ok(expandingInNexus && document.scheme === 'guthon-database-edit',
              'Publication results belong in the output channel');
        },
        async showQuickPick(items, options) {
          if (typeof items[0] === 'string') return items[1];
          return options?.canPickMany ? [items[0]] : items.find(item => choice === 'verify' && item.verify) || items[0];
        },
        async showInformationMessage(message, options, confirm) {
          messages.push(message);
          if (expandingInNexus) return '展开到项目源码';
          return options?.modal ? confirm : message.startsWith('本地候选检查通过') ? options : undefined;
        },
        async showWarningMessage(_message, options, confirm) {
          if (expandingInNexus) {
              assert.equal(confirm, '已核对控制流并展开');
              assert.match(options.detail, /return inherit/);
              return confirm;
          }
          if (!isPage && confirm === '保存到谷神平台') assert.match(options.detail, /数据源 0001 · pkg\.fixture\/sample/);
          if (firstPageSave && confirm === '保存到谷神平台') assert.match(options.detail, /谷神源码版本为空（首次保存）/);
          await confirmHook?.();
          return simulateConfirm ? confirm : undefined;
        },
        showErrorMessage:message => errors.push(message),
      }},
  });
  const openChanges = () => legacy.action(workspace, choice === 'verify' ? 'changes' : 'upload');
  const list = () => bridge('/databaseProcedureOperations', {workspaceKey:key});
  const verify = operationId => bridge('/databaseProcedureVerify', {workspaceKey:key,contextId:browserContextId,operationId});
  if (materializeProcedure) {
      expandingInNexus = true;
      await legacy.sourceMenuAction('inheritance', {workspace, record});
      expandingInNexus = false;
      assert.deepEqual(inheritanceViews.map(({content}) => content), [product, product]);
      const expanded = await edit('edit-read');
      assert.equal(expanded.content, product);
      saved = await edit('edit-save', {sourceHash:expanded.sourceHash, content:frozen});
  }
  await startBridge(false, false);
  assert.equal((await bridge(capabilities)).mode, 'closed');
  await assert.rejects(bridge('/databaseProcedurePublish', {workspaceKey:key}), /当前项目已关闭源码上传/);
  assert.deepEqual((await list()).operations, []);
  workspace.sourceUpload = (await setUpload(true)).sourceUpload;
  assert.equal(workspace.sourceUpload.origin, origin);
  assert.equal((await bridge(capabilities)).mode, 'manual', 'packaged Bridge picks up the project setting without restart');
  await stopBridge();
  if (sourceType === 'form') {
    await startBridge(false, true, 'source-development');
    const review = await edit('publish-preview', {compareMirror:true});
    const configFile = workspace.configuration.path;
    const original = fs.readFileSync(configFile, 'utf8');
    const document = JSON.parse(original);
    const alternate = 'https://alternate.test';
    document.workspaces[key].page_origins.push(alternate);
    fs.writeFileSync(configFile, JSON.stringify(document));
    try {
      await setUpload(false);
      assert.equal((await bridge(capabilities)).mode, 'closed', 'development also obeys the project switch');
      await assert.rejects(bridge('/databaseProcedurePublish', {...source, workspaceKey:key}), /当前项目已关闭源码上传/);
      await setUpload(true, alternate);
      const selected = await edit('publish-preview', {compareMirror:true});
      assert.notEqual(selected.reviewId, review.reviewId);
      await assert.rejects(bridge('/databaseProcedurePublish', {...source, workspaceKey:key, contextId:browserContextId,
        reviewId:selected.reviewId, sourceHash:selected.sourceHash, compareMirror:true,
        native:{origin, systemId:'SYS-1', pageId:sourceId, pageAlias:sourceId, pageType:'1', version:oldVersion}}),
      /配对页签地址与当前项目的上传地址不一致/);
      assert.equal(writes, 0);
    } finally {
      fs.writeFileSync(configFile, original);
    }
    await stopBridge();
  }
  await startBridge(true);

  if (inheritedProcedure) {
      const review = await edit('publish-preview', {compareMirror:true});
      const mode = materializeProcedure ? 'materialize' : 'preserve';
      assert.equal(review.procedureInheritance.mode, mode);
      assert.equal(review.baseContent, baseline.content);
      const approval = {...source, contextId:browserContextId, workspaceKey:key,
          sourceHash:review.sourceHash, reviewId:review.reviewId, compareMirror:true};
      platform.product = product + '\n// changed by product release';
      await assert.rejects(bridge('/databaseSourcePreflight', approval), /产品层源码与本地基线不一致/);
      assert.equal(checkoutOwner, undefined);
      platform.product = product;
      simulateConfirm = true;
      if (!materializeProcedure) {
          productAfterCheckout = product + '\n// changed during checkout';
          await openChanges();
          assert.equal(writes, 0);
          const {operations:[rejected]} = await list();
          assert.equal(rejected.state, 'NOT_WRITTEN');
          assert.equal(rejected.reason, 'PROCEDURE_PRODUCT_CHANGED');
          productAfterCheckout = undefined;
          platform.product = product;
      }
      await openChanges();
      assert.deepEqual(errors, []);
      assert.equal(writes, 1);
      assert.equal(readbacks, 1);
      const {operations} = await list();
      const verified = operations.find(operation => operation.state === 'VERIFIED');
      assert.ok(verified);
      assert.equal(verified.state, 'VERIFIED');
      assert.equal(verified.workcopyState, 'CLEAN');
      assert.equal(platform.content, frozen);
      assert.equal(platform.product, product);
      assert.equal(fs.readFileSync(workcopy, 'utf8'), frozen);
      assert.deepEqual((await call('legacy-source', ['review-workcopies'])).items, []);
      return;
  }

  if (emptyProcedure) {
    assert.equal(baseline.content, '');
    const review = await edit('publish-preview', {compareMirror:true});
    assert.equal(review.emptyBaseVersion, oldVersion);
    const approval = {...source, contextId:browserContextId, workspaceKey:key,
      sourceHash:review.sourceHash, reviewId:review.reviewId, compareMirror:true};
    platform.version = 'unsynced-version';
    await assert.rejects(bridge('/databaseSourcePreflight', approval), /未返回过程函数正文/);
    assert.equal(checkoutOwner, undefined);
    platform.version = oldVersion;
    simulateConfirm = true;
    await openChanges();
    assert.deepEqual(errors, []);
    assert.equal(writes, 1);
    assert.equal(readbacks, 1);
    const {operations:[verified]} = await list();
    assert.equal(verified.state, 'VERIFIED');
    assert.equal(verified.platformVersion, newVersion);
    assert.equal(verified.workcopyState, 'CLEAN');
    assert.equal(fs.readFileSync(workcopy,'utf8'), frozen);
    return;
  }

  if (!isPage) {
    const current = await bridge('/routeWorkspace', {...metadata, pageOrigin:origin, workspaceKey:key});
    assert.deepEqual(current.databaseProcedureSystemIds, ['SYS-1','SYS-2']);
    await assert.rejects(bridge('/databaseProcedurePreflight', {workspaceKey:key, contextId:browserContextId,
      target:{action:'inspect-database-procedure', systemId:'SYS-1', dataSourceId:'0001',
        procedureAlias:'pkg.fixture', funId:'sample', includeSourceHash:true}}), /无法唯一对应目标子系统/);
    const review = await edit('publish-preview', {compareMirror:true});
    assert.equal(review.databaseIdentity.system_id, '', 'procedure rows have no owning system');
    const selected = {...source, workspaceKey:key, contextId:browserContextId, reviewId:review.reviewId,
      sourceHash:review.sourceHash, compareMirror:true};
    const cachePath = path.join(home, 'config/system-data.json');
    const originalCache = fs.readFileSync(cachePath, 'utf8');
    const cache = JSON.parse(originalCache);
    for (const system of cache.datasources[''].systems) system.DATA_SOURCE_ID = '0002';
    fs.writeFileSync(cachePath, JSON.stringify(cache));
    try {
      await assert.rejects(bridge('/databaseSourcePreflight', selected), /同步范围内核对数据源 0001/);
      assert.equal(writes, 0);
    } finally {
      fs.writeFileSync(cachePath, originalCache);
    }
  }
  await openChanges();
  assert.deepEqual(errors, []);
  assert.deepEqual((await list()).operations, []);
  assert.equal(writes, 0);
  if (!isPage) {
    assert.equal(preflightReceipts[0].dataSourceId, '0001');
    assert.equal(preflightReceipts[0].systemId, undefined);
  }
  if (merges) {
    const draftBefore = fs.readFileSync(workcopy, 'utf8');
    if (sourceType === 'form-merge') {
      const addDetail = (sourceText, guid) => {
        const model = JSON.parse(sourceText);
        model.views.rows.push({guid:`row-${guid}`, component:{type:'table-item', id:'parameterTable', guid}});
        return JSON.stringify(model);
      };
      const draft = addDetail(draftBefore, 'local-detail');
      fs.writeFileSync(workcopy, draft);
      platform = {version:'page-v1-remote', content:addDetail(baseline.content, 'remote-detail')};
      simulateConfirm = true;
      await openChanges();
      assert.ok(outputLines.some(line => /控件 ID 重复 "parameterTable" · \/views\/rows\/1\/component\/id · \/views\/rows\/2\/component\/id/.test(line)));
      assert.deepEqual((await list()).operations, []);
      assert.equal(writes, 0);
      assert.equal(fs.readFileSync(workcopy, 'utf8'), draft);
      fs.writeFileSync(workcopy, draftBefore);
      simulateConfirm = false;
    }
    platform = {version:'page-v1-remote', content:JSON.stringify({...JSON.parse(baseline.content), title:'Platform title'})};
    await openChanges();
    assert.match(preflightReceipts.at(-1).merge.reviewId, /^[a-f0-9]{64}$/);
    assert.equal(writes, 0);
    assert.equal(fs.readFileSync(workcopy, 'utf8'), draftBefore);
    const readyPlatform = platform;
    simulateConfirm = true;
    confirmHook = () => {
      platform = {version:'page-raced', content:JSON.stringify({...JSON.parse(readyPlatform.content), title:'Changed again'})};
    };
    await openChanges();
    assert.match(outputLines.at(-1), /未收到 Bridge 保存结果.*合并结果已变化/);
    assert.equal(writes, 0);
    assert.equal(fs.readFileSync(workcopy, 'utf8'), draftBefore);
    confirmHook = undefined;
    platform = readyPlatform;
    await openChanges();
    assert.deepEqual(errors, []);
    assert.equal(writes, 1);
    assert.equal(fs.readFileSync(workcopy, 'utf8'), draftBefore);
    const {operations:[operation]} = await list();
    assert.equal(operation.state, 'MIRROR_PENDING');
    assert.equal((await bridge('/databaseProcedurePublish', submittedApproval)).operationId, operation.operationId);
    if (laterDuringMerge) await edit('edit-save', {sourceHash:(await edit('edit-read')).sourceHash,content:later});
    const dbRowFile = path.join(home, `${sourceId}.json`);
    const dbRow = JSON.parse(fs.readFileSync(dbRowFile,'utf8'));
    const stored = JSON.parse(platform.content);
    assert.deepEqual(stored.modalSaveBnt, {name:'Save', ...modalSaveDefaults});
    stored.modalSaveBnt = {name:'Save'};
    fs.writeFileSync(dbRowFile, JSON.stringify({...dbRow, source_content:JSON.stringify(stored), version_mac:newVersion}));
    const priorReadbacks = readbacks;
    await stopBridge();
    await startBridge(true, false);
    choice = 'verify';
    await openChanges();
    assert.deepEqual(errors, []);
    assert.match(messages.at(-1), /谷神与本地源码均已更新/);
    const {operations:[verified]} = await list();
    assert.equal(verified.operationId, operation.operationId);
    assert.equal(verified.state, 'VERIFIED');
    assert.equal(verified.platformVersion, newVersion);
    assert.deepEqual(await verify(operation.operationId), {ok:true, ...verified});
    if (laterDuringMerge) {
      const actual = JSON.parse(fs.readFileSync(workcopy,'utf8'));
      assert.equal(actual.buttons[0].name, 'later');
      assert.equal(actual.title, 'Platform title');
      assert.equal(verified.workcopyState, 'EDITED');
    } else {
      assert.deepEqual(JSON.parse(fs.readFileSync(workcopy,'utf8')), stored);
      assert.equal(verified.workcopyState, 'CLEAN');
    }
    assert.equal(writes, 1);
    assert.equal(readbacks, priorReadbacks);
    return;
  }
  if (firstPageSave) {
    const review = await edit('publish-preview', {compareMirror:true});
    assert.equal(review.databaseBaseVersion, '');
    assert.equal(review.sourceHash, saved.sourceHash);
    assert.equal(review.pageType, String(pageType));
    const originalDraft = fs.readFileSync(workcopy, 'utf8');
    simulateConfirm = true;
    if (sourceType === 'first-form') {
      confirmHook = () => edit('edit-save', {sourceHash:saved.sourceHash, content:later});
      await openChanges();
      assert.match(errors.pop(), /源码已发生变化/);
      assert.deepEqual((await list()).operations, []);
      await edit('edit-save', {sourceHash:(await edit('edit-read')).sourceHash, content:frozen});
      confirmHook = () => {platform.version = 'created-after-review';};
      await openChanges();
      assert.match(messages.at(-1), /源码版本与审阅时不同/);
      platform.version = oldVersion;
      confirmHook = () => {platform.content = editPage(JSON.parse(baseline.content), 'Changed after review');};
      await openChanges();
      assert.match(messages.at(-1), /源码正文与审阅时不同/);
      platform.content = baseline.content;
      confirmHook = undefined;
      pageSaveRejection = {code:17};
      await openChanges();
      assert.match(messages.at(-1), /拒绝空版本 PAGE 的首次保存.*保留本地修改/);
      assert.match(messages.at(-1), /查询谷神服务端日志/);
      pageSaveRejection = {code:17, message:'页面配置校验失败\nAuthorization: private-fixture'};
      await openChanges();
      assert.match(messages.at(-1), /谷神提示：页面配置校验失败/);
      const rejected = (await list()).operations.find(item => item.platformMessage);
      assert.equal(rejected.state, 'NOT_WRITTEN');
      assert.equal(rejected.platformMessage, '页面配置校验失败');
      assert.deepEqual(await verify(rejected.operationId), {ok:true, ...rejected});
      pageSaveRejection = undefined;
      assert.equal(writes, 0);
      assert.equal(fs.readFileSync(workcopy, 'utf8'), originalDraft);
    }
    holdPageReadback = true;
    await openChanges();
    assert.deepEqual(errors, []);
    assert.equal(writes, 1);
    const operation = (await list()).operations.find(item => item.state === 'PLATFORM_UNKNOWN');
    assert.equal(operation.platformVersion, newVersion);
    assert.equal((await edit('publish-preview', {compareMirror:true})).databaseBaseVersion, '');
    assert.equal(fs.readFileSync(workcopy, 'utf8'), originalDraft);

    holdPageReadback = false;
    const pending = await verify(operation.operationId);
    assert.equal(pending.state, 'MIRROR_PENDING');
    assert.equal(pending.operationId, operation.operationId);
    if (pageType === 3) assert.equal(pending.platformDiffers, true);
    const dbRowFile = path.join(home, `${sourceId}.json`);
    const dbRow = JSON.parse(fs.readFileSync(dbRowFile, 'utf8'));
    fs.writeFileSync(dbRowFile, JSON.stringify({...dbRow, source_content:persisted, version_mac:newVersion}));
    await stopBridge();
    await startBridge(true, false);
    choice = 'verify';
    await openChanges();
    assert.deepEqual(errors, []);
    const verified = (await list()).operations.find(item => item.operationId === operation.operationId);
    assert.equal(verified.state, pageType === 3 ? 'SAVED_WITH_DIFFERENCES' : 'VERIFIED');
    assert.equal(verified.platformVersion, newVersion);
    assert.equal(verified.workcopyState, 'CLEAN');
    assert.equal(writes, 1);
    assert.deepEqual((await call('legacy-source', ['review-workcopies'])).items, []);
    return;
  }
  if (isPage) {
    assert.equal(readbacks, 0);
    simulateConfirm = true;
    platform.content = editPage(JSON.parse(baseline.content), 'Changed in the designer');
    await openChanges();
    assert.match(outputLines.at(-1), /三方合并冲突/);
    assert.equal(writes, 0);
    platform.content = baseline.content;
    if (sourceType === 'form') {
      confirmHook = async () => { await setUpload(false); };
      await openChanges();
      assert.match(outputLines.at(-1), /未收到 Bridge 保存结果.*当前项目已关闭源码上传/);
      assert.equal(writes, 0);
      await setUpload(true);
      confirmHook = undefined;
      pageSaveRejection = {code:1, message:'主表格必须关联查询条件', isZip:0, isDes:0};
      await openChanges();
      const receipt = (await list()).operations.find(item => item.platformMessage === pageSaveRejection.message);
      assert.equal(receipt?.state, 'NOT_WRITTEN');
      assert.match(summaries.at(-1), /返回码 1.*谷神提示：主表格必须关联查询条件/);
      assert.match(summaries.at(-1), new RegExp(receipt.operationId));
      assert.equal(writes, 0);
      pageSaveRejection = undefined;
    }
    confirmHook = () => {
      platform.version = 'page-stale';
      platform.content = editPage(JSON.parse(baseline.content), 'Changed after review');
    };
    await openChanges();
    assert.deepEqual(errors, []);
    assert.match(messages.at(-1), /未保存到谷神/);
    assert.equal(writes, 0);
    platform.content = baseline.content;
    confirmHook = () => {platform.version = 'page-v1-current';};
    const reviewedVersion = platform.version;
    const outputStart = outputLines.length;
    await openChanges();
    confirmHook = undefined;
    assert.deepEqual(errors, []);
    assert.equal(writes, 1);
    assert.ok(readbacks > 0);
    assert.match(messages.at(-1), /本地源码待核验更新.*继续检查上传结果/);
    const {operations} = await list();
    const operation = operations.find(item => item.state === 'MIRROR_PENDING');
    assert.equal(operation.state, 'MIRROR_PENDING');
    assert.equal(operation.saveBaseVersion, 'page-v1-current');
    assert.equal(operation.target.pageId, sourceId);
    assert.equal(operation.target.pageAlias, pageAlias);
    assert.equal(JSON.stringify(operation).includes('提交候选'), false);
    if (differs) {
      assert.deepEqual(operation.pageDifferences, {total:2, changes:[
        {pointer:'/buttons/0/name', kind:'modified'},
        {pointer:'/buttons/0/serviceEvents/afterSaveScript', kind:'modified'},
      ]});
      const progress = outputLines.slice(outputStart);
      assert.equal(progress.length, 3);
      assert.ok(progress[0].includes(`诊断文件 ${diagnosticFiles.at(-1)}`));
      assert.ok(progress[1].includes(`预检通过 · 谷神版本 ${reviewedVersion} · 与同步镜像一致 · 耗时`));
      assert.match(progress[2], /已确认上传/);
      const summary = summaries.at(-1);
      assert.match(summary, new RegExp(`操作编号：${operation.operationId}`));
      assert.match(summary, /回读正文有 2 项差异/);
      assert.match(summary, /保存与核对耗时 .* · 总耗时/);
      const output = [...progress, summary].join('\n');
      assert.doesNotMatch(output, /\/buttons\/0\/|平台回读undefined/);
      assert.doesNotMatch(output, /提交候选|实际保存的内容|#return\(/);
      const detail = fs.readFileSync(new URL(diagnosticFiles.at(-1)), 'utf8');
      assert.match(detail, /读取已保存的本地候选及同步基线[\s\S]+请求 Bridge 平台预检[\s\S]+Bridge 预检已返回/);
      assert.match(detail, new RegExp(`请求 Bridge 保存并回读[\\s\\S]+操作编号：${operation.operationId}`));
      const prefix = '[谷神 DATABASE] ';
      const phases = bridgeOutput.join('').split('\n').filter(line => line.startsWith(prefix))
          .map(line => JSON.parse(line.slice(prefix.length))).filter(event => event.operationId === operation.operationId);
      assert.deepEqual(phases.map(({phase,status}) => [phase,status]), [
        ['保存前回读','STARTED'], ['保存前回读','RETURNED'], ['平台保存','STARTED'], ['平台保存','RETURNED'],
        ['保存后回读','STARTED'], ['保存后回读','RETURNED'], ['源库核验与回拉','STARTED'], ['源库核验与回拉','RETURNED'],
      ]);
      assert.ok(phases.filter(event => event.status === 'RETURNED').every(event => Number.isInteger(event.elapsedMs)));
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(workcopy, 'utf8')), JSON.parse(frozen));
    if (isService) await edit('edit-save', {sourceHash:(await edit('edit-read')).sourceHash,content:later});
    const dbRowFile = path.join(home, `${sourceId}.json`);
    const dbRow = JSON.parse(fs.readFileSync(dbRowFile,'utf8'));
    fs.writeFileSync(dbRowFile, JSON.stringify({...dbRow, source_content:persisted, version_mac:newVersion}));
    const priorReadbacks = readbacks;
    await stopBridge();
    await startBridge(true, false);
    choice = isService || differs ? 'candidate' : 'verify';
    await openChanges();
    assert.deepEqual(errors, []);
    assert.match(messages.at(-1), differs ? /保存结果与上传候选不同.*查看上传回读差异/
        : isService ? /谷神与本地源码均已更新.*上传后新增的本地修改已保留/ : /谷神与本地源码均已更新/);
    const verified = (await list()).operations.find(item => item.operationId === operation.operationId);
    assert.equal(verified.state, differs ? 'SAVED_WITH_DIFFERENCES' : 'VERIFIED');
    assert.deepEqual(verified.pageDifferences, operation.pageDifferences);
    if (differs) {
      const comparison = await bridge('/databaseProcedureDifferences', {workspaceKey:key, operationId:operation.operationId});
      assert.deepEqual(comparison.sourceIdentity, source);
      assert.deepEqual(comparison.pageDifferences, operation.pageDifferences);
      assert.deepEqual(JSON.parse(comparison.submittedContent), JSON.parse(frozen));
      const {sourceHash} = require('./database-source-publish');
      assert.equal(sourceHash(comparison.target, comparison.actualContent), sourceHash(comparison.target, persisted));
      assert.ok(comparison.pageComparison.submitted.total > 0);
      const before = await bridge('/databaseProcedureDifferences', {workspaceKey:key, operationId:operation.operationId, includeBefore:true});
      assert.equal(sourceHash(comparison.target, before.baseContent), sourceHash(comparison.target, baseline.content));
      await assert.rejects(bridge('/databaseProcedureDifferences', {workspaceKey:key, operationId:operation.operationId},
        {Origin:origin}), /不允许的请求来源|仅接受本机 Nexus 请求/);
      await assert.rejects(bridge('/databaseProcedureDifferences', {workspaceKey:'projects.other', operationId:operation.operationId}));
    }
    assert.equal(verified.workcopyState, isService ? 'EDITED' : 'CLEAN');
    assert.deepEqual(JSON.parse(fs.readFileSync(workcopy,'utf8')), JSON.parse(isService ? later : persisted));
    assert.equal(writes, 1);
    assert.equal(readbacks, priorReadbacks);
    if (aliasedForm) {
      assert.equal(JSON.parse(platform.content).pageAliasId, pageAlias);
      assert.deepEqual((await call('legacy-source', ['review-workcopies'])).items, []);
      const local = await edit('edit-read');
      const differences = await edit('edit-comparison', {design:true, sourceHash:local.sourceHash});
      assert.equal(differences.changes.total, 0);
      const saved = await edit('edit-save', {sourceHash:local.sourceHash, content:later});
      const next = await edit('publish-preview', {compareMirror:true});
      assert.equal(JSON.parse(next.content).buttons[0].name, 'later');
      await edit('edit-save', {sourceHash:saved.sourceHash, content:JSON.stringify({...JSON.parse(later), pageAliasId:'fixture.other'})});
      await assert.rejects(edit('publish-preview', {compareMirror:true}), /PAGE 工作副本修改了平台身份/);
    }
    if (isService) {
      const next = await edit('publish-preview');
      assert.equal(next.databaseBaseVersion,newVersion);
      assert.deepEqual(JSON.parse(next.baseContent),JSON.parse(persisted));
    }
    if (differs) {
      const request = {operationId:operation.operationId, paths:['/buttons/0/name']};
      const preview = await edit('reapply-preview', request);
      assert.equal(preview.state, 'READY');
      assert.equal(JSON.parse(preview.content).buttons[0].name, '提交候选');
      assert.equal(JSON.parse(preview.content).buttons[0].serviceEvents.afterSaveScript,
        JSON.parse(persisted).buttons[0].serviceEvents.afterSaveScript);
      const applied = await edit('reapply-confirm', {...request, reviewId:preview.reviewId});
      assert.ok(applied.sourceHash);
      const local = JSON.parse(fs.readFileSync(workcopy, 'utf8'));
      assert.equal(local.buttons[0].name, '提交候选');
      assert.equal(local.buttons[0].serviceEvents.afterSaveScript,
        JSON.parse(persisted).buttons[0].serviceEvents.afterSaveScript);
      const remaining = await edit('publish-preview', {compareMirror:true}).catch(error => {
        throw new Error(`reapply 后上传审阅失败：${error.message}`);
      });
      assert.equal(JSON.parse(remaining.baseContent).buttons[0].name, '实际保存的内容');
      assert.equal(JSON.parse(remaining.content).buttons[0].name, '提交候选');
    }
    return;
  }
  assert.equal(preflightReceipts.at(-1).procedureId,'PR-1');
  assert.equal('content' in preflightReceipts.at(-1),false);

  platform.content = 'unreviewed platform source';
  await openChanges();
  assert.match(outputLines.at(-1), /三方合并冲突/);
  assert.equal(writes,0);
  assert.deepEqual((await list()).operations,[]);
  platform.content = baseline.content;
  simulateConfirm = true;
  confirmHook = () => edit('edit-save', {sourceHash:saved.sourceHash, content:later});
  await openChanges();
  assert.match(errors.pop(), /源码已发生变化/);
  assert.deepEqual((await list()).operations, []);
  assert.equal(writes, 0);
  confirmHook = () => {sourceMode = 'svn';};
  await openChanges();
  assert.match(errors.pop(), /项目来源已变化/);
  assert.deepEqual((await list()).operations, []);
  assert.equal(writes, 0);
  sourceMode = 'database';
  confirmHook = undefined;
  await edit('edit-save', {sourceHash:(await edit('edit-read')).sourceHash,content:frozen});
  const review = await edit('publish-preview', {compareMirror:true});
  const approval = {...source, contextId:browserContextId, workspaceKey:key,
    sourceHash:review.sourceHash, reviewId:review.reviewId, compareMirror:true, native:{origin, dataSourceId:'0001',
      procedureId:'PR-1',procedureAlias:'pkg.fixture',funId:'sample',version:'native-v1'}};
  await assert.rejects(bridge('/databaseProcedurePublish', {...approval, native:{...approval.native, dataSourceId:'DS-OTHER'}}),
    /与本地审阅不一致/);
  missingProcedureBody = true;
  await assert.rejects(bridge('/databaseSourcePreflight', approval), /未返回过程函数正文（funScript）/);
  assert.equal(writes, 0);
  assert.deepEqual((await list()).operations, []);
  missingProcedureBody = false;

  await edit('edit-save', {sourceHash:(await edit('edit-read')).sourceHash,content:later});
  if (!platform.content.endsWith('\n')) platform.content += '\r\n';
  reviewHook = async ([sourcePath], openDiff) => {
    await openDiff(sourcePath);
    await edit('edit-save', {sourceHash:(await edit('edit-read')).sourceHash,content:frozen});
    reviewHook = undefined;
  };
  await openChanges();
  assert.deepEqual(errors, []);
  assert.equal(writes, 1);
  assert.match(messages.at(-1), /尚未确认谷神是否保存成功.*继续检查上传结果/);
  const {operations:[operation]} = await list();
  assert.equal(operation.state, 'PLATFORM_UNKNOWN');
  assert.equal(operation.target.dataSourceId, '0001');
  assert.equal(operation.target.systemId, undefined);
  assert.equal(JSON.stringify(operation).includes('提交候选'), false);
  assert.equal(fs.readFileSync(workcopy, 'utf8'), frozen);
  assert.match(submittedApproval.confirmationId, /^[a-z0-9-]{36}$/);
  const competing = await bridge('/databaseProcedurePublish', {...submittedApproval, confirmationId:webcrypto.randomUUID()});
  assert.equal(competing.state, 'NOT_WRITTEN');
  assert.equal(competing.originalOperationId, operation.operationId);
  assert.equal((await list()).operations.length, 1);
  assert.equal((await bridge('/databaseProcedurePublish', submittedApproval)).operationId, operation.operationId);
  assert.equal(writes, 1);

  await stopBridge();
  await startBridge(true);
  assert.equal((await verify(operation.operationId)).state, 'PLATFORM_UNKNOWN',
    'matching content alone cannot prove which request wrote it');
  if (sourceType === 'procedure-archive') {
    choice = 'verify';
    simulateConfirm = false;
    await openChanges();
    assert.match(messages.at(-1), /缺少可匹配的保存回执.*native-v2.*正文与上传候选一致.*保留原记录/);
    assert.doesNotMatch(messages.at(-1), /继续检查上传结果/);
    assert.equal((await list()).operations[0].state, 'PLATFORM_UNKNOWN');
    simulateConfirm = true;
    await openChanges();
    assert.deepEqual(errors, []);
    assert.match(messages.at(-1), /已归档未确认记录.*同步此节点源码/);
    assert.equal((await verify(operation.operationId)).state, 'CLOSED_UNATTRIBUTED');
    assert.deepEqual((await bridge('/databaseProcedureOperations', {workspaceKey:key, pendingOnly:true})).operations, []);
    assert.equal((await list()).operations.length, 1);
    assert.equal(writes, 1);
    assert.equal(fs.readFileSync(workcopy, 'utf8'), frozen);
    return;
  }
  letReadProveOperation = true;
  choice = 'verify';
  await setUpload(false);
  await openChanges();
  assert.deepEqual(errors, []);
  assert.match(messages.at(-1), /本地源码待核验更新.*继续检查上传结果/);
  const pendingRecord = (await list()).operations[0];
  assert.equal(pendingRecord.state, 'MIRROR_PENDING');
  assert.equal(pendingRecord.canCompareReadback, true);
  const snapshots = await bridge('/databaseProcedureDifferences', {workspaceKey:key, operationId:operation.operationId});
  assert.equal(snapshots.actualContent, platform.content);
  assert.equal(snapshots.submittedContent, frozen.replaceAll('\r\n', '\n'));
  assert.equal(writes, 1);
  for (const [command, input] of [['workspace-source-mode', {expectedMode:'database',sourceMode:'api'}],['workspace-delete', {}]]) {
    await assert.rejects(call(command, [], {workspaceKey:key, checkOnly:true, ...input}), /待核验的源码上传/);
  }

  await edit('edit-save', {sourceHash:(await edit('edit-read')).sourceHash,content:later});
  const dbRowFile = path.join(home, 'database-fixture.json');
  const dbRow = JSON.parse(fs.readFileSync(dbRowFile, 'utf8'));
  const storedSource = platform.content.endsWith('\n') ? platform.content.slice(0,-1) : platform.content + '\n';
  fs.writeFileSync(dbRowFile, JSON.stringify({...dbRow, source_content:storedSource, version_mac:'db-v2'}));
  const readbacksBeforeMirror = readbacks;
  await stopBridge();
  await startBridge(true, false);
  const config = workspace.configuration.path;
  const originalConfig = fs.readFileSync(config, 'utf8');
  const changedConfig = JSON.parse(originalConfig);
  changedConfig.workspaces[key].systems.include.mappings.fixture.system_id = 'SYS-OTHER';
  fs.writeFileSync(config, JSON.stringify(changedConfig));
  await assert.rejects(bridge('/databaseProcedureVerify', {workspaceKey:key, operationId:operation.operationId}),
    /数据源配置已变化/);
  assert.equal(fs.readFileSync(workcopy, 'utf8'), later);
  fs.writeFileSync(config, originalConfig);
  const priorPreflights = preflightReceipts.length;
  choice = 'candidate';
  await openChanges();
  assert.deepEqual(errors, []);
  assert.equal(preflightReceipts.length, priorPreflights);
  assert.deepEqual((await bridge('/databaseProcedureOperations', {workspaceKey:key, pendingOnly:true})).operations, []);
  assert.match(messages.at(-1), /谷神与本地源码均已更新.*上传后新增的本地修改已保留/);
  assert.equal(writes, 1);
  assert.equal(readbacks, readbacksBeforeMirror);
  assert.equal(fs.readFileSync(workcopy, 'utf8'), later);
  const nextReview = await edit('publish-preview');
  assert.equal(nextReview.databaseBaseVersion, 'db-v2');
  assert.equal(nextReview.baseContent, storedSource);
  assert.equal(nextReview.content, later);
}
