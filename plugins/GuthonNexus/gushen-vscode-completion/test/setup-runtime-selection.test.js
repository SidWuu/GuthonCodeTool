const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const runtime = require('../src/tool-runtime');
const { workspaceRoot } = require('../src/workspace-root');
const { windowToolHome, workspaceSetupCard, hasWorkspaceConfigFiles, prepareWorkspaceSetup } = require('../src/tool-workspace');
const { databaseSyncProgress } = require('../src/output-logging');
const source = fs.readFileSync(path.join(__dirname, '../src/extension.js'), 'utf8');
const teamSource = 'ssh://git@example.test/team/guthon-team.git';

test('debug mode prompts only for the pyz and returns settings after preparation succeeds', async () => {
  const start = source.indexOf('async function configuredRuntime(');
  const end = source.indexOf('async function initializationRuntime(', start);
  const picked = path.join(os.tmpdir(), '调试文件', 'GuthonCodeTool-python.pyz');
  const storage = path.join(os.tmpdir(), 'Nexus cache');
  const dialogs = [], errors = [];
  let shouldFail = true;
  const context = { module: { exports: {} }, normalizeExecutionMode: runtime.normalizeExecutionMode,
    vscode: {
      window: {
        showOpenDialog: async options => { dialogs.push(options); return [{ fsPath: picked }]; },
        showErrorMessage: message => errors.push(message),
      },
    },
    withOperationProgress: (_vscode, _options, callback) => callback({ report() {} }),
    prepareScriptRuntime: async (file, options) => {
      assert.equal(file, picked);
      assert.equal(options.storageRoot, storage);
      if (shouldFail) throw new Error('fixture install failure');
      return { runtime: { mode: 'script', toolPath: path.join(storage, 'python'), toolEntry: file } };
    },
  };
  vm.runInNewContext(source.slice(start, end) + '\nmodule.exports = configuredRuntime;', context);
  const config = { get: (_key, fallback) => fallback };
  const options = { ...runtime.runtimeSelectionOptions('script'), prepareScript: true, scriptStorageRoot: storage };
  assert.equal(await context.module.exports(config, 'script', options), undefined);
  assert.match(errors[0], /fixture install failure/);
  shouldFail = false;
  const selected = await context.module.exports(config, 'script', options);
  assert.equal(selected.configuration.scriptToolPath, picked);
  assert.equal(selected.configuration.scriptPythonPath, path.join(storage, 'python'));
  assert.equal(dialogs.length, 2);
  for (const dialog of dialogs) assert.equal(Object.values(dialog.filters)[0][0], 'pyz');
});

test('DATABASE source updates stream progress directly to GuthonCodeTool without a log file', async () => {
  const start=source.indexOf('async function runToolCommand(');
  const end=source.indexOf('function configuredToolFromSettings()',start);
  const output=[],messages=[];
  let release, entered;
  const running=new Promise(resolve=>{entered=resolve;});
  const pending=new Promise(resolve=>{release=resolve;});
  const context={module:{exports:{}},toolQueue:Promise.resolve(),TOOL_COMMANDS:{setup:'setup'},
    TOOL_LABELS:{'sync-all':'更新 DATABASE 源码'},claimToolRun:()=>()=>{},
    toolOutput:()=>({show:()=>output.push('shown'),appendLine:value=>output.push(value),
        showResult:(title, lines)=>output.push(title, ...lines)}),
    operationTimer:()=>()=> 'elapsed',indexResultSummary:()=>undefined,databaseSyncProgress,
    vscode:{window:{showInformationMessage(){},showErrorMessage(){}}},
    withOperationProgress:(_vscode,options,callback)=>{
        assert.equal(options.cancellable,false);assert.match(options.title,/DATABASE/);
        return callback({report:({message})=>messages.push(message)});
    },
  };
  vm.runInNewContext(source.slice(start,end)+'\nmodule.exports=runToolCommand;',context);
  const tool = {mode:'source-development'};
  const run = client => context.module.exports(client,'sync-all',[],false,'ws-db',null,undefined,tool);
  const result=run({request:async(_tool,_command,_args,_key,_payload,{onOutput})=>{
    onOutput('[19:48:27.500] [DATA');onOutput('BASE] 主库连接成功\n');
    entered();
    await pending;
    onOutput('[19:48:27.600] [DATABASE] 源码同步完成 · 候选 26 项，更新 3 项，清理 0 项\n'
      + '[19:48:27.601] [DATABASE] [1/6] 拉取 PAGE 与过程函数 · 完成 · 耗时 0.6 秒\n'
      + '表结构未导出 · TABLE_A · 数据源归属冲突\n'
      + '[19:48:27.602] [DATABASE] 本地导出对象索引 · 1002 项 · 解析诊断 1 项\n'
      + '[19:48:27.602] [DATABASE] view · sample.sql · 视图正文为空\n');
    return {ok:true, stdout:'{"table_count":548,"exported_table_count":547,"exported_table_name":"TABLE_LIST"}\n'
      + '{"exported_view_count":175}\n{"exported_system_script_count":33}\n{"exported_bill_type_count":247}\n'};
  }});
  await running;
  assert.deepEqual(messages,['主库连接成功']);
  assert.equal(output[0],'shown');
  assert.equal(output[2],'[19:48:27.500] [DATABASE] 主库连接成功');
  assert.doesNotMatch(output.join('\n'), /诊断文件|源码更新完成/);
  release();
  assert.equal(await result,true);
  const summary = output.join('\n');
  assert.match(summary, /\[1\/6\] 拉取 PAGE 与过程函数 · 完成/);
  assert.match(summary, /表结构未导出 · TABLE_A · 数据源归属冲突/);
  assert.match(summary, /候选 26 项，更新 3 项，清理 0 项/);
  assert.match(summary, /表结构 547\/548 张 · 视图 175 项 · 系统脚本 33 项 · 单据类型 247 项/);
  assert.match(summary, /解析诊断 1 项/);
  assert.match(summary, /view · sample\.sql · 视图正文为空/);
  assert.match(summary, /总耗时 elapsed/);
  assert.doesNotMatch(summary, /exported_table_name|TABLE_LIST/);
  assert.equal(output.filter(line=>line.includes('[1/6]')).length,1);

  output.length = 0;
  const failure = await run({request:async(_tool,_command,_args,_key,_payload,{onOutput})=>{
    onOutput('[19:51:00.000] [DATABASE] Fixture · [2/6] 导出表结构 · 开始\n上一步诊断\n'
      + '[19:51:00.100] [DATABASE] [2/6] 导出表结构 · 完成 · 耗时 0.1 秒\n'
      + '[19:51:00.101] [DATABASE] Fixture · [3/6] 导出视图 · 开始\n'
      + '[19:51:00.102] [DATABASE] 读取视图定义\n'
      + '导出视图失败，退出码 2\n[Errno 13] 无法写入视图导出目录\n'
      + '[19:51:00.190] [DATABASE] [3/6] 导出视图 · 失败 · 耗时 0.1 秒\n底层诊断尾行');
    throw Object.assign(new Error('导出视图失败，退出码 2'), {code:'DATABASE_SYNC_STEP_FAILED'});
  }});
  assert.equal(failure, false);
  const failedOutput = output.join('\n');
  assert.match(failedOutput, /\[DATABASE_SYNC_STEP_FAILED\] 导出视图失败，退出码 2 · \[3\/6\] 导出视图 · 失败/);
  assert.match(failedOutput, /最后进度：读取视图定义/);
  assert.match(failedOutput, /后端信息：\[Errno 13\] 无法写入视图导出目录/);
  assert.match(failedOutput, /后端信息：底层诊断尾行/);
  assert.match(failedOutput, /上一步诊断/);
  assert.doesNotMatch(failedOutput, /诊断文件|后端信息：上一步诊断|后端信息：导出视图失败，退出码 2/);
});

test('setup timeouts read back the exact data directory without replaying setup', async t => {
  for (const [code, status, expected] of [
    ['SETUP_REQUEST_TIMEOUT', { ok: true, initialized: false, path: '/new/config/guthon.json' }, /尚未初始化/],
    ['SETUP_STAGE_TIMEOUT', { ok: true, initialized: true, path: '/new/config/guthon.json', workspaceRoot: '/new/开发' }, /配置可读取.*开发目录/],
    ['SETUP_REQUEST_TIMEOUT', new Error('配置 JSON 无效'), /配置状态无法确认.*JSON 无效/],
  ]) {
    await t.test(String(expected), async () => {
      const start = source.indexOf('async function runToolCommand(');
      const end = source.indexOf('function configuredToolFromSettings()', start);
      const output = [], notices = [], requests = [];
      const channel = { show() {}, append: line => output.push(line), appendLine: line => output.push(line) };
      const tool = { mode: 'script', toolHome: '/new', toolEntry: '/new/tool.pyz', toolPath: '/python' };
      const failure = Object.assign(new Error('超时 · 创建本地 Git 仓库'), { code });
      const context = {
        module: { exports: {} }, toolQueue: Promise.resolve(), TOOL_COMMANDS: { setup: 'setup' },
        TOOL_LABELS: { setup: '设置工作空间' }, claimToolRun: () => () => {},
        toolOutput: () => channel, operationTimer: () => () => 'elapsed',
        vscode: { window: {
          showWarningMessage: async () => '执行',
          showErrorMessage: message => notices.push(message),
        } },
      };
      vm.runInNewContext(source.slice(start, end) + '\nmodule.exports = runToolCommand;', context);
      const client = { request: async (actualTool, command, _args, _key, _payload, options) => {
        assert.equal(actualTool, tool);
        requests.push(command);
        if (command === 'setup') {
          options.onOutput('[初始化] 创建本地 Git 仓库\n');
          throw failure;
        }
        assert.equal(options.timeoutMs, 8000);
        if (status instanceof Error) throw status;
        return status;
      } };
      assert.equal(await context.module.exports(client, 'setup', [], true, '', null, undefined, tool), false);
      assert.deepEqual(requests, ['setup', 'configuration-info']);
      assert.match(output.join('\n'), /创建本地 Git 仓库/);
      assert.match(output.find(line => line.includes('初始化超时后回读')), expected);
      assert.match(notices[0], expected);
    });
  }
});

function fixture(t, {cancel = false, confirmed = false, readError = false, setupMode = 'setup',
  workspaceDirectory, namedRootSupported = true, direct = false, localExecutable = false, badExecutable = false,
  preferredMode = 'packaged', workbenchTargetsNewHome = false, invalidFallback = false, cancelTeam = false,
  unified = true, trusted = true, authAction, selectedMode = 'packaged', reconnectFolder, reconnectError,
  localOnly=false, terminalResult, teamRequired=false, askEntry} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runtime-selection-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const oldHome = path.join(directory, 'old-svn'), newHome = path.join(directory, 'new-api');
  const oldTool = path.join(directory, 'old-svn-tool'), apiTool = path.join(directory, 'api-tool');
  fs.writeFileSync(oldTool, 'old fixture');fs.writeFileSync(apiTool, 'api fixture');
  const oldDescriptor = runtime.writeRuntimeDescriptor({mode:'packaged',toolPath:oldTool,toolHome:oldHome});
  const descriptorBefore = fs.readFileSync(oldDescriptor);
  fs.mkdirSync(path.join(oldHome, 'config'));
  fs.writeFileSync(path.join(oldHome, 'config/guthon.json'), '{}');
  const executableName = process.platform === 'win32' ? 'GuthonCodeTool-windows-x64.exe' : 'GuthonCodeTool';
  const fallbackDir = path.join(directory, 'selected runtime');
  const sibling = path.join(newHome, executableName);
  const fallback = path.join(fallbackDir, executableName);
  const opened = direct ? path.join(newHome, workspaceDirectory || 'var') : oldHome;
  const scriptPath = path.join(newHome, 'GuthonCodeTool-python.pyz');
  if (direct) {
    fs.mkdirSync(opened, { recursive: true });
    if (localExecutable) fs.writeFileSync(sibling, 'sibling application');
  }
  if (direct || workspaceDirectory) {
    fs.mkdirSync(fallbackDir);
    if (!invalidFallback) fs.writeFileSync(fallback, 'fallback application');
  }
  const values = {executionMode:preferredMode,toolPath:oldTool,toolHome:workbenchTargetsNewHome ? newHome : oldHome};
  const local = {}, writes = [];
  const config = {get:(key,fallback)=>local[key] ?? values[key] ?? fallback,inspect:key=>({workspaceValue:local[key]}),
    update:async(key,value,scope)=>{writes.push({key,value,scope});(scope===2?local:values)[key]=value;}};
  let pickerCalls = 0;const invocations=[],probes=[],messages=[],modeChoices=[],teamSourceSelections=[],savedSources=new Map(),terminals=[];
  const requests=[],reselected=[],logs=[],editorCommands=[];
  const vscode = {workspace:{isTrusted:trusted,getConfiguration:()=>config,workspaceFolders:[{uri:{scheme:'file',fsPath:opened}}]},
    ConfigurationTarget:{Global:1,Workspace:2,WorkspaceFolder:3},Uri:{file:fsPath=>({fsPath})},
    window:{showOpenDialog:async options=>{
      pickerCalls++;
      if (reconnectFolder && options.canSelectFolders) return [{fsPath:path.join(newHome,reconnectFolder)}];
      assert.equal(options.canSelectFolders,false);
      const file = selectedMode === 'script' ? scriptPath : (direct || workspaceDirectory) ? fallback : apiTool;
      return cancel ? undefined : [{ fsPath: file }];
    },
      showQuickPick:async modes=>{modeChoices.push(modes.map(mode=>mode.value));return modes.find(mode=>mode.value===selectedMode);},
      showErrorMessage:(message,...actions)=>{
        messages.push(message);
        return actions.includes(authAction) ? authAction : undefined;
      },showInformationMessage:async(message,...actions)=>{
        if (actions.includes('核对并继续') && terminalResult && !requests.some(item=>item.command==='governance-status'))return '核对并继续';
        return '稍后';
      }}};
  const context = {module:{exports:{}},process:{ ...process, env:{ ...process.env, GUTHON_TEAM_MARKETPLACE_URL:teamRequired?teamSource:undefined }},
    path,fs,vscode,...runtime,...require('../src/onboarding-team'),workspaceRoot,windowToolHome,workspaceSetupCard,hasWorkspaceConfigFiles,
    withOperationProgress:async(_vscode,_options,operation)=>operation(),
    toolOutput:()=>({appendLine:line=>logs.push(line)}),
    context:{globalStorageUri:{fsPath:directory},globalState:{get:key=>savedSources.get(key),update:async(key,value)=>savedSources.set(key,value)}},
    configuredToolFromSettings:()=>reconnectFolder ? {mode:'script',toolPath:apiTool,toolEntry:scriptPath,toolHome:oldHome}
      : {mode:'packaged',toolPath:apiTool,toolHome:newHome},
    prepareScriptRuntime: async file => ({ runtime: { mode: 'script', toolPath: apiTool, toolEntry: file } }),
    verifyExecutable:async file=>{probes.push(file);assert.ok(fs.existsSync(file));if(badExecutable)throw Error('fixture rejected');return '0.5.0';},
    prepareWorkspaceSetup:direct || reconnectFolder ? prepareWorkspaceSetup : async()=>({mode:setupMode,toolHome:newHome,workspaceDirectory}),
    workspaceTeamSource:async(_window,configured,edit,options)=>{
      teamSourceSelections.push(configured);
      if (localOnly) return options?.allowLocal ? {local:true} : undefined;
      return cancelTeam ? undefined : edit ? teamSource : configured || (authAction ? 'http://example.test/team.git' : teamSource);
    },
    openTeamSyncTerminal:(_window,tool,args)=>terminals.push({tool,args}),
    selection:{clear(){},select:async(key)=>reselected.push(key)},workspaceRegistry:{invalidate(){}},
    refreshGeneration:0,projectCard:{invalidate(){},askEntry},apiServices:{reset:async()=>{},sourceTree:{refresh(){}},
      hasDifferentBackend:version=>version && context.processClient.backendVersion && context.processClient.backendVersion!==version,
      async restartToolHosts(extra){
        const clients=[context.processClient,...extra];
        if(clients.some(client=>client.hasPendingRequests))return false;
        await Promise.all(clients.map(client=>client.stop()));return true;
      }},
    databaseStatusProcessClient:{stop:async()=>logs.push('status-stop')},
    processClient:{stop:async()=>logs.push('main-stop'),request:async(tool,command,args,key,input)=>{
      requests.push({tool,command,args,key,input});
      if(readError)throw new Error('fixture unreadable');
      if(command==='governance-status')return {ok:true,installed:true,workspaceRoot:path.join(newHome,'var'),
        status:'ready',gitHook:{isGitRepo:true,ready:terminalResult==='ready'},linter:{valid:true}};
      if(reconnectFolder && command==='workspaces') {
        const root=path.join(newHome,'dev/workspace/yh');
        return {ok:true,workspaces:[{workspaceKey:'ws_yh',sourceMode:'api',checkoutPath:path.join(root,'checkout'),contextDir:path.join(root,'context')}]};
      }
      if(reconnectFolder && command==='api') {
        if(reconnectError)throw new Error(reconnectError);
        return {ok:true,workspaceKey:key};
      }
      return {
      ok:true,workspaces:[], ...(command==='configuration-info' && namedRootSupported
        ? {workspaceRoot:path.join(newHome,'var'),initialized:true,mode:unified?'unified':'legacy'} : {})};}},
    configureWorkspaceSound:async()=>{},refreshLocalWorkspaceViews:async()=>{},refreshToolData(){},refreshApiWorkspaces:async()=>{},bridge:{isRunning:()=>false},
    runTool:async(...args)=>{
      invocations.push(args);
      if (authAction && invocations.length===1) {
        throw Object.assign(new Error('Git authentication required'),{code:'TEAM_GIT_AUTH_REQUIRED'});
      }
      if(direct && confirmed) {
        fs.mkdirSync(path.join(newHome,'config'));
        fs.writeFileSync(path.join(newHome,'config/guthon.json'),JSON.stringify({schemaVersion:3,workspaceDirectory:path.basename(opened)}));
      }
      return confirmed;
    },TOOL_COMMANDS:{setup:'setup'}};
  const start = source.indexOf('async function configuredRuntime(');
  const end = source.indexOf('async function runToolCommand(', start);
  vm.runInNewContext(source.slice(start,end)+'\nmodule.exports.configuredTool=configuredTool;',context);
  const handlerStart=source.indexOf("vscode.commands.registerCommand('gushenCompletion.setupTool',");
  const handlerEnd=source.indexOf("vscode.commands.registerCommand('gushenCompletion.addWorkspace',",handlerStart);
  const syncStart=source.indexOf("vscode.commands.registerCommand('gushenCompletion.syncTeamRules',");
  vscode.commands={registerCommand:(_name,handler)=>handler,executeCommand:(...args)=>editorCommands.push(args)};
  const handler=vm.runInNewContext(source.slice(handlerStart,handlerEnd).trim().replace(/,$/,''),context);
  const sync=vm.runInNewContext(source.slice(syncStart,handlerStart).trim().replace(/,$/,''),context);
  const selectModeStart=source.indexOf("vscode.commands.registerCommand('gushenCompletion.selectExecutionMode',");
  const selectModeEnd=source.indexOf("vscode.commands.registerCommand('gushenCompletion.restartDevelopmentToolHost',",selectModeStart);
  const switchMode=vm.runInNewContext(source.slice(selectModeStart,selectModeEnd).trim().replace(/,$/,''),context);
  return {clients:[context.processClient,context.databaseStatusProcessClient],handler,sync,switchMode,modeChoices,teamSourceSelections,configuredTool:context.module.exports.configuredTool,oldHome,newHome,oldTool,apiTool,values,local,writes,
    invocations,probes,messages,sibling,fallback,opened,terminals,scriptPath,requests,reselected,logs,editorCommands,
    pickerCalls:()=>pickerCalls,assertOldDescriptor:()=>assert.deepEqual(fs.readFileSync(oldDescriptor),descriptorBefore)};
}

test('first connection confirms the directory, runtime and team once, then opens creation directly',async t=>{
  const forms=[];
  const f=fixture(t,{direct:true,confirmed:true,localExecutable:true,askEntry:async fields=>{
    forms.push(fields);
    return {source:teamSource,proceed:true};
  }});
  await f.handler('current');
  assert.equal(forms.length,1);
  assert.equal(forms[0].home,f.newHome);
  assert.equal(forms[0].root,f.opened);
  assert.equal(forms[0].runtime,f.sibling);
  assert.equal(f.invocations.length,1);
  assert.deepEqual(Array.from(f.invocations[0][1]),['--team-source',teamSource]);
  assert.equal(f.invocations[0][2],false);
  assert.deepEqual(f.teamSourceSelections,[]);
  assert.deepEqual(f.editorCommands,[['gushenCompletion.addWorkspace']]);
});

test('cancelled combined setup never initializes, persists settings or enters creation',async t=>{
  const f=fixture(t,{direct:true,confirmed:true,localExecutable:true,askEntry:async()=>undefined});
  await f.handler('current');
  assert.deepEqual([f.invocations,f.editorCommands,f.writes],[[],[],[]]);
  f.assertOldDescriptor();
});

test('setup guides an opened data directory with an existing var to the development folder', async t => {
  const f = fixture(t, { confirmed: true });
  const developmentRoot = path.join(f.opened, 'var');
  fs.renameSync(path.join(f.opened, 'config'), path.join(f.opened, 'former-config'));
  fs.writeFileSync(path.join(f.opened, 'GuthonCodeTool-python.pyz'), 'fixture');
  await f.handler('current');
  assert.equal(f.editorCommands[0][0], 'vscode.openFolder');
  assert.equal(f.editorCommands[0][1].fsPath, developmentRoot);
  assert.match(f.logs[0], /当前打开的是数据目录/);
  assert.deepEqual(f.invocations, []);
  assert.deepEqual(f.writes, []);
});

test('setup reports the missing saved pyz and uses the newly selected entry', async t => {
  const f = fixture(t, { direct: true, selectedMode: 'script', confirmed: true });
  f.local.executionMode = 'script';
  f.local.scriptToolPath = path.join(f.oldHome, 'deleted.pyz');
  const missing = f.local.scriptToolPath;
  fs.writeFileSync(f.scriptPath, 'fixture');
  await f.handler('current');
  assert.equal(f.pickerCalls(), 1);
  assert.equal(f.invocations[0].at(-1).toolEntry, f.scriptPath);
  assert.ok(f.logs.some(line => line.includes('调试脚本不存在') && line.includes(missing)));
  assert.ok(f.logs.some(line => line.includes('实际调试入口') && line.includes(f.scriptPath)));
  assert.ok(f.logs.some(line => line.includes('开发目录') && line.includes(f.opened)));
});

test('setup logs an occupied configuration path before starting a backend', async t => {
  const f = fixture(t, { direct: true, confirmed: true });
  const occupied = path.join(f.newHome, 'config');
  fs.writeFileSync(occupied, 'file');
  await f.handler('current');
  assert.ok(f.logs.some(line => line.includes('目录预检失败') && line.includes(occupied)));
  assert.equal(f.pickerCalls(), 0);
  assert.deepEqual(f.invocations, []);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'file');
});

test('setting up a new home explicitly selects an API backend even when the old SVN executable is valid',async t=>{
  const f=fixture(t,{confirmed:true});await f.handler();
  assert.equal(f.pickerCalls(),1);assert.equal(f.invocations.length,1);
  const tool=f.invocations[0].at(-1);assert.equal(tool.toolPath,f.apiTool);assert.equal(tool.toolHome,f.newHome);
  assert.equal(f.local.toolHome,f.newHome);assert.equal(f.local.toolPath,f.apiTool);f.assertOldDescriptor();
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.newHome,'var/nexus/tool-runtime.json'),'utf8')).command[0],f.apiTool);
});

test('first-run setup forwards the opened development directory to a compatible backend',async t=>{
  const f=fixture(t,{confirmed:true,workspaceDirectory:'自主研发'});
  await f.handler();
  assert.equal(f.invocations.length,1);
  assert.deepEqual(Array.from(f.invocations[0][1]),['--workspace-directory','自主研发','--team-source',teamSource]);
  assert.equal(f.local.toolHome,f.newHome);
});

test('cancelling team source selection leaves the workspace association untouched',async t=>{
  const f=fixture(t,{confirmed:true,cancelTeam:true});
  await f.handler();
  assert.equal(f.invocations.length,0);
  assert.equal(f.writes.length,0);
  f.assertOldDescriptor();
});

test('only a permitted local choice runs layout setup and connects the original root',async t=>{
  for(const required of [true,false]) {
    const f=fixture(t,{confirmed:true,localOnly:true,teamRequired:required});
    await f.handler();
    if(required) {
      assert.equal(f.invocations.length,0);
      assert.equal(f.writes.length,0);
    } else {
      assert.deepEqual(f.invocations.map(item=>Array.from(item[1])),[['--no-team-sync']]);
      assert.equal(f.local.toolHome ?? f.values.toolHome,f.newHome);
    }
  }
});

test('initial team authentication continues only from verified terminal results, never repeats setup',async t=>{
  for(const terminalResult of ['ready','failed',undefined]) {
    const f=fixture(t,{confirmed:true,authAction:'在终端认证并同步',terminalResult});
    await f.handler();
    assert.equal(f.invocations.length,1);
    assert.equal(f.terminals.length,1);
    assert.equal(f.local.toolHome ?? f.values.toolHome,terminalResult==='ready' ? f.newHome:f.oldHome);
    assert.deepEqual(f.requests.map(item=>item.command),terminalResult?['configuration-info','governance-status']:[]);
    assert.ok(f.requests.every(item=>item.tool.toolHome===f.newHome));
    f.assertOldDescriptor();
  }
});

test('manual team sync reuses the initialized workspace source and never requests a project',async t=>{
  const f=fixture(t,{confirmed:true});
  await f.handler();
  const settingsWrites=f.writes.length;
  await f.sync();
  assert.deepEqual(f.teamSourceSelections,[undefined,teamSource]);
  const [command,args,confirm,workspaceKey,,,tool]=f.invocations[1];
  assert.equal(command,'setup');
  assert.deepEqual(Array.from(args),['--team-source',teamSource]);
  assert.equal(confirm,false);
  assert.equal(workspaceKey,'');
  assert.equal(tool.toolHome,f.newHome);
  assert.equal(f.writes.length,settingsWrites);
});

test('manual team sync does not write in an untrusted workspace or with legacy configuration',async t=>{
  for(const options of [{trusted:false},{unified:false}]) {
    const f=fixture(t,options);
    await f.sync();
    assert.equal(f.invocations.length,0);
    assert.equal(f.teamSourceSelections.length,0);
    assert.match(f.messages[0],/信任|统一工作空间配置/);
  }
});

test('manual team sync can retry a different repository after HTTP authentication fails',async t=>{
  const f=fixture(t,{confirmed:true,authAction:'更换仓库地址'});
  assert.equal(await f.sync(),true);
  assert.deepEqual(f.invocations.map(call=>Array.from(call[1])),[
    ['--team-source','http://example.test/team.git'],
    ['--team-source',teamSource],
  ]);
  await f.sync();
  assert.equal(f.teamSourceSelections.at(-1),teamSource);
});

test('manual team sync can hand authentication to a terminal without reporting success',async t=>{
  const f=fixture(t,{confirmed:true,authAction:'在终端认证并同步'});
  assert.equal(await f.sync(),false);
  assert.equal(f.invocations.length,1);
  assert.equal(f.terminals.length,1);
  assert.equal(f.terminals[0].tool.toolHome,f.newHome);
  assert.deepEqual(Array.from(f.terminals[0].args), ['--team-source','http://example.test/team.git']);
});

test('an older backend is rejected before setup can create a different development directory',async t=>{
  const f=fixture(t,{confirmed:true,workspaceDirectory:'自主研发',namedRootSupported:false});
  await f.handler();
  assert.equal(f.invocations.length,0);
  assert.equal(f.values.toolHome,f.oldHome);
  assert.equal(fs.existsSync(f.newHome),false);
});

test('direct initialization uses the parent executable without a picker even with an inherited development mode',async t=>{
  for (const name of ['var','自主研发']) {
    const f=fixture(t,{direct:true,workspaceDirectory:name,localExecutable:true,preferredMode:'source-development',confirmed:true});
    await f.handler('current');
    assert.equal(f.pickerCalls(),0);
    assert.deepEqual(f.probes,[f.sibling]);
    const tool=f.invocations[0].at(-1);
    assert.equal(tool.toolPath,f.sibling);assert.equal(tool.toolHome,f.newHome);
    assert.equal(f.local.toolHome,f.newHome);assert.equal(f.local.executionMode,'packaged');
    assert.equal(f.values.toolHome,f.oldHome);assert.equal(f.values.executionMode,'source-development');
    assert(f.writes.every(write=>write.scope===2));
    assert(fs.existsSync(path.join(f.opened,'nexus/tool-runtime.json')));
    f.assertOldDescriptor();
  }
});

test('without a neighboring application a new directory can select a packaged binary despite global debug mode',async t=>{
  const f=fixture(t,{direct:true,workspaceDirectory:'var',preferredMode:'script',confirmed:true,workbenchTargetsNewHome:true});
  await f.handler();
  assert.deepEqual(Array.from(f.modeChoices[0]),['packaged','source-development','script']);
  assert.equal(f.pickerCalls(),1);
  assert.deepEqual(f.probes,[f.fallback]);
  assert.equal(f.invocations[0].at(-1).toolHome,f.newHome);
  assert.equal(f.local.toolPath,f.fallback);
  assert.equal(f.local.toolHome,f.newHome);
  assert.equal(f.local.executionMode,'packaged');
  assert.equal(f.values.executionMode,'script');
  f.assertOldDescriptor();
});

test('switching an unbound demo folder to packaged persists both settings locally and reuses the verified selection at initialization',async t=>{
  const f=fixture(t,{direct:true,workspaceDirectory:'var',preferredMode:'script',confirmed:true});
  await f.switchMode();
  assert.equal(f.local.executionMode,'packaged');
  assert.equal(f.local.toolPath,f.fallback);
  assert.equal(f.values.executionMode,'script');
  assert.equal(f.pickerCalls(),1);
  f.assertOldDescriptor();

  await f.handler('current');
  assert.equal(f.pickerCalls(),1);
  assert.equal(f.modeChoices.length,1);
  assert.equal(f.invocations[0].at(-1).toolPath,f.fallback);
  const descriptor=JSON.parse(fs.readFileSync(path.join(f.opened,'nexus/tool-runtime.json'),'utf8'));
  assert.equal(descriptor.mode,'packaged');
  assert.deepEqual(descriptor.command,[f.fallback]);
});

test('an unbound demo folder prefers its own executable even if the global mode is already packaged',async t=>{
  const f=fixture(t,{direct:true,localExecutable:true,preferredMode:'packaged',confirmed:true});
  await f.switchMode();
  assert.equal(f.pickerCalls(),0);
  assert.deepEqual(f.probes,[f.sibling]);
  assert.equal(f.local.toolPath,f.sibling);
  assert.equal(f.local.executionMode,'packaged');
  assert.equal(f.values.toolPath,f.oldTool);

  await f.handler('current');
  assert.equal(f.invocations[0].at(-1).toolPath,f.sibling);
  assert.equal(f.local.toolHome,f.newHome);
  f.assertOldDescriptor();
});

test('reselecting packaged mode keeps in-flight SCM reads and the current host alive', async t => {
  const f=fixture(t,{direct:true,workspaceDirectory:'var',localExecutable:true,preferredMode:'packaged',confirmed:true});
  await f.handler('current');
  f.logs.length=0;
  f.clients[0].hasPendingRequests=true;
  await f.switchMode();
  assert.deepEqual(f.logs,[]);
  assert.equal(f.local.toolPath,f.sibling);
  assert.equal(f.probes.at(-1),f.sibling);
});

test('a verified new backend version at the same path restarts idle hosts', async t => {
  const f=fixture(t,{direct:true,workspaceDirectory:'var',localExecutable:true,preferredMode:'packaged',confirmed:true});
  await f.handler('current');
  f.logs.length=0;
  f.clients[0].backendVersion='0.4.25';
  await f.switchMode();
  assert.deepEqual(f.logs,['main-stop','status-stop']);
});

test('a mode change waits for both hosts to be idle before changing settings', async t => {
  const f=fixture(t,{direct:true,workspaceDirectory:'var',localExecutable:true,preferredMode:'script'});
  for (const client of f.clients) {
    client.hasPendingRequests=true;
    await f.switchMode();
    assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.logs,[]);
    client.hasPendingRequests=false;
  }
  await f.switchMode();
  assert.deepEqual(f.logs,['main-stop','status-stop']);
  assert.equal(f.local.executionMode,'packaged');
});

test('an attached workspace can replace its broken debug mode without launching Python',async t=>{
  const f=fixture(t,{direct:true,workspaceDirectory:'var',localExecutable:true,preferredMode:'script',confirmed:true});
  await f.handler('current');
  f.local.executionMode='script';
  f.local.scriptPythonPath=path.join(f.newHome,'missing-python');

  await f.switchMode();
  assert.equal(f.pickerCalls(),0);
  assert.equal(f.local.executionMode,'packaged');
  assert.equal(f.values.executionMode,'script');
  const tool=await f.configuredTool({writeDescriptor:false});
  assert.equal(tool.mode,'packaged');
  assert.equal(tool.toolPath,f.sibling);
  assert.equal(tool.toolHome,f.newHome);
  assert.equal(f.local.scriptPythonPath,path.join(f.newHome,'missing-python'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.opened,'nexus/tool-runtime.json'),'utf8')).command,[f.sibling]);
});

test('debug mode reconnects a window whose saved home points at the opened var', async t => {
  const f = fixture(t, { direct: true, preferredMode: 'script', selectedMode: 'script' });
  fs.mkdirSync(path.join(f.newHome, 'config'));
  const configPath = path.join(f.newHome, 'config/guthon.json');
  const settings = '{"schemaVersion":3}';
  fs.writeFileSync(configPath, settings);
  f.local.toolHome = f.opened;

  await f.switchMode();
  assert.equal(fs.existsSync(path.join(f.opened, 'var')), false);

  await f.handler();
  assert.equal(f.local.toolHome, f.newHome);
  assert.equal(f.invocations.length, 0, 'reconnection must not initialize a workspace');
  assert.equal(fs.readFileSync(configPath, 'utf8'), settings);
  const descriptor = JSON.parse(fs.readFileSync(path.join(f.opened, 'nexus/tool-runtime.json'), 'utf8'));
  assert.equal(descriptor.home, f.newHome);
  assert.equal(descriptor.workspaceRoot, f.opened);
  assert.deepEqual(descriptor.command, [f.apiTool, f.scriptPath]);
  assert.equal(fs.existsSync(path.join(f.opened, 'var')), false);
});

test('path recovery normalizes known subdirectories and verifies the same API project before rebinding', async t => {
  for (const [folder,error,written] of [
    ['config',undefined,true],
    ['dev/workspace/yh','fixture path still conflicts',false],
    ['uninitialized',undefined,false],
  ]) {
    await t.test(folder, async t => {
      const f=fixture(t,{preferredMode:'script',reconnectFolder:folder,reconnectError:error});
      const config=path.join(f.newHome,'config/guthon.json');
      fs.mkdirSync(path.dirname(config),{recursive:true});
      fs.writeFileSync(config,'{"schemaVersion":3,"workspaceDirectory":"dev"}');
      for (const part of ['checkout','context']) fs.mkdirSync(path.join(f.newHome,'dev/workspace/yh',part),{recursive:true});
      if(folder==='uninitialized')fs.mkdirSync(path.join(f.newHome,folder));
      await f.handler('reconnect','ws_yh');
      assert.equal(f.pickerCalls(),1);
      assert.equal(f.modeChoices.length,0);
      assert.equal(f.invocations.length,0);
      f.assertOldDescriptor();
      if(folder==='uninitialized') {
        assert.equal(f.requests.length,0);
        assert.match(f.messages[0],/已有本地数据目录/);
      } else {
        assert.deepEqual(f.requests.map(request=>request.command),['workspaces','api']);
        const check=f.requests[1];
        assert.equal(check.tool.toolHome,fs.realpathSync(f.newHome));
        assert.equal(check.tool.mode,'script');
        assert.equal(check.tool.toolEntry,f.scriptPath);
        assert.equal(check.key,'ws_yh');
        assert.equal(check.input.summaryOnly,true);
      }
      if(written) {
        assert.deepEqual(f.writes,[{key:'toolHome',value:fs.realpathSync(f.newHome),scope:2}]);
        assert.deepEqual(f.reselected,['ws_yh']);
        const descriptor=JSON.parse(fs.readFileSync(path.join(f.newHome,'dev/nexus/tool-runtime.json'),'utf8'));
        assert.deepEqual(descriptor.command,[f.apiTool,f.scriptPath]);
      } else {
        assert.deepEqual(f.writes,[]);
        assert.deepEqual(f.reselected,[]);
        if(error)assert.ok(f.messages[0].includes(error));
        assert.equal(fs.existsSync(path.join(f.newHome,'dev/nexus/tool-runtime.json')),false);
      }
    });
  }
});

test('a broken neighboring executable reports its path and never starts setup or falls back to an old runtime',async t=>{
  const f=fixture(t,{direct:true,localExecutable:true,badExecutable:true,confirmed:true});
  await f.handler('current');
  assert.equal(f.pickerCalls(),0);
  assert.equal(f.invocations.length,0);
  assert(f.messages[0].includes(f.sibling));
  assert.match(f.messages[0],/fixture rejected/);
  assert.deepEqual(f.writes,[]);
  assert(!fs.existsSync(path.join(f.newHome,'config')));
});

test('a selected executable that is unavailable produces a path-specific error',async t=>{
  const f=fixture(t,{direct:true,invalidFallback:true,confirmed:true});
  await f.handler('current');
  assert.equal(f.pickerCalls(),1);
  assert.equal(f.invocations.length,0);
  assert.deepEqual(f.probes,[]);
  assert(f.messages[0].includes(path.dirname(f.fallback)));
  assert.deepEqual(f.writes,[]);
});

test('canceling the packaged file chooser leaves the target data folder uninitialized',async t=>{
  const f=fixture(t,{direct:true,cancel:true,confirmed:true});
  await f.handler('current');
  assert.equal(f.pickerCalls(),1);
  assert.equal(f.invocations.length,0);
  assert.deepEqual(f.writes,[]);
  assert(!fs.existsSync(path.join(f.newHome,'config')));
});

test('cancelling the backend picker prevents setup and leaves the old runtime and settings intact',async t=>{
  const f=fixture(t,{cancel:true});await f.handler();
  assert.equal(f.pickerCalls(),1);assert.equal(f.invocations.length,0);
  assert.equal(f.values.toolPath,f.oldTool);assert.equal(f.values.toolHome,f.oldHome);f.assertOldDescriptor();
  assert.equal(fs.existsSync(f.newHome),false);
});

test('ordinary tool calls keep the configured backend without showing a new picker',async t=>{
  const f=fixture(t);const tool=await f.configuredTool({writeDescriptor:false});
  assert.equal(f.pickerCalls(),0);assert.equal(tool.toolPath,f.oldTool);assert.equal(tool.toolHome,f.oldHome);f.assertOldDescriptor();
});

test('cancelling the final setup confirmation keeps both backend and home settings untouched',async t=>{
  const f=fixture(t);await f.handler();
  assert.equal(f.invocations.length,1);assert.equal(f.invocations[0].at(-1).toolPath,f.apiTool);
  assert.equal(f.values.toolPath,f.oldTool);assert.equal(f.values.toolHome,f.oldHome);f.assertOldDescriptor();
  assert.equal(fs.existsSync(f.newHome),false);
});

test('failing to read an existing home does not save the selected runtime',async t=>{
  const f=fixture(t,{setupMode:'switch',readError:true});await f.handler();
  assert.equal(f.pickerCalls(),1);assert.equal(f.invocations.length,0);
  assert.equal(f.values.toolPath,f.oldTool);assert.equal(f.values.toolHome,f.oldHome);f.assertOldDescriptor();
});


test('configured runtime discovery lets the selected backend validate its own legacy layout',()=>{
  const values={toolHome:'/configured/legacy-home',executionMode:'packaged',toolPath:'/configured/api-tool'};
  const context={module:{exports:{}},path,fs:{existsSync:p=>p===values.toolPath},
    vscode:{workspace:{getConfiguration:()=>({get:(key,fallback)=>values[key] ?? fallback})}},
    windowToolHome,hasWorkspaceConfigFiles:home=>home==='/configured/legacy-home',localWorkspaceFolders:()=>[values.toolHome],
    normalizeExecutionMode:mode=>mode,resolvePackagedTool:p=>p,installedToolEnvironment:home=>({GUTHON_HOME:home})};
  const start=source.indexOf('function configuredToolFromSettings()');
  const end=source.indexOf('function activate(',start);
  vm.runInNewContext(source.slice(start,end)+'\nmodule.exports=configuredToolFromSettings;',context);
  const tool=context.module.exports();
  assert.equal(tool.toolPath,values.toolPath);assert.equal(tool.toolHome,values.toolHome);assert.equal(tool.env.GUTHON_HOME,values.toolHome);
  values.toolHome='relative-home';assert.equal(context.module.exports(),undefined);
});
