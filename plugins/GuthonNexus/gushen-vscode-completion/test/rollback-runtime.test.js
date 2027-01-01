const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stopForComponentChange } = require('../src/update-center');
const { normalizeExecutionMode, runtimeConfigurationTarget } = require('../src/tool-runtime');

function rollbackWindow(options = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src/extension.js'), 'utf8');
  const start = source.indexOf("vscode.commands.registerCommand('gushenCompletion.rollbackToolUpdate',");
  const end = source.indexOf("vscode.commands.registerCommand('gushenCompletion.syncTeamRules',", start);
  assert.ok(start >= 0 && end > start);
  const settings = {toolPath:'/current', executionMode:'packaged', toolHome:'/fixture', ...options.settings};
  const calls = [], messages = [], activeToolRuns = new Set();
  const config = {get:(key, fallback) => settings[key] ?? fallback, update:async (key, value) => {
    calls.push('settings'); settings[key] = value;
  }};
  let command, running = Boolean(options.bridge), locked = false;
  const report = message => { messages.push(message); };
  const vscode = {
    commands:{registerCommand:(_, callback) => { command = callback; }},
    workspace:{getConfiguration:() => config},
    window:{
      showInformationMessage:message => {
        report(message);
        if (message.includes('已回退到')) calls.push(locked ? 'notify-while-locked' : 'notify');
      },
      showErrorMessage:report,
      showWarningMessage:async (message, modal) => {
        report(message);
        if (!modal?.modal) return;
        options.duringConfirm?.(settings);
        return options.cancel ? undefined : '回退';
      },
    },
    ConfigurationTarget:{ Global:1 },
  };
  const databaseStatusProcessClient = {};
  const bridge = {
    isRunning:() => running, isShared:() => options.bridge === 'shared',
    request:async (home, route, body) => {
      assert.equal(route, '/updateGuard'); assert.equal(home, '/fixture');
      calls.push(body.action);
      if (options.bridge === 'busy') throw new Error('Bridge 有操作执行中');
      if (body.action === 'release') assert.equal(body.id, 'this-test');
      return {ok:true,id:'this-test'};
    },
    stop:async () => { calls.push('bridge-stop'); running=false; },
    start:() => { calls.push('bridge-start'); running=true; },
  };
  const apiServices = {
    sourceUpdateInProgress:() => false,
    restartToolHosts:async hosts => {
      assert.equal(hosts.length,1); assert.equal(hosts[0], databaseStatusProcessClient);
      calls.push('check-hosts'); return !options.pending;
    },
    sourceTree:{refresh(){}},
  };
  const context = { vscode, context:{globalStorageUri:{fsPath:'/test'}}, activeToolRuns, applicationUpdateRunning:false,
    runtimeConfigurationTarget, normalizeExecutionMode, databaseStatusProcessClient, apiServices, bridge,
    stopForComponentChange, processClient:{stop:async()=>calls.push('unchecked-stop')},
    readUpdateState:()=>({activePath:'/current',activeVersion:'0.5.0',previousPath:'/old',previousVersion:'0.4.26'}),
    withUpdateLock:async (_, fn)=>{ locked=true;try{return await fn();}finally{locked=false;} },
    rollbackPackagedTool:async ({stopTool,selectToolPath})=>{
      options.duringVerification?.(settings);
      await stopTool();
      await selectToolPath('/old');
    },
    resolvePackagedTool:value=>value, windowToolHome:()=>settings.toolHome, localWorkspaceFolders:()=>[],
    runtimeMetadata:()=>({}),writeRuntimeDescriptor:()=>calls.push('descriptor'),
    configuredToolFromSettings:()=>({toolPath:settings.toolPath,toolHome:settings.toolHome,mode:settings.executionMode}),
    refreshToolData(){}, refreshApiWorkspaces:async()=>calls.push('refresh'),
  };
  vm.runInNewContext(source.slice(start,end)+'undefined;',context);
  return {command,calls,messages,settings,context};
}

test('a pending dedicated ToolHost leaves the selected application and Bridge intact', async () => {
  const w=rollbackWindow({pending:true,bridge:'owner'});
  await w.command();
  assert.equal(w.settings.toolPath,'/current');
  assert.deepEqual(w.calls,['acquire','check-hosts','release']);
  assert.match(w.messages.at(-1),/ToolHost 正在处理请求/);
  assert.equal(w.context.applicationUpdateRunning,false);
});

test('a busy or shared Bridge is never detached by a rollback', async () => {
  for (const bridge of ['busy','shared']) {
    const w=rollbackWindow({bridge});
    await w.command();
    assert.equal(w.settings.toolPath,'/current');
    assert.deepEqual(w.calls,bridge==='busy'?['acquire']:[]);
    assert.match(w.messages.at(-1),/Bridge/);
  }
});

test('a different active application or a context change during verification cancels rollback', async () => {
  for (const options of [{settings:{executionMode:'script'}}, {settings:{toolPath:'/elsewhere'}},
    {duringConfirm:s=>{s.toolPath='/elsewhere';}}, {duringVerification:s=>{s.toolHome='/another';}}]) {
    const w=rollbackWindow(options);
    await w.command();
    assert.notEqual(w.settings.toolPath,'/old');
    assert.deepEqual(w.calls,[]);
    assert.match(w.messages.at(-1),/入口|配置|发行模式/);
  }
});

test('rollback cancellation is inert and completion notification holds no update lock', async () => {
  const canceled=rollbackWindow({cancel:true});
  assert.equal(await canceled.command(),false);
  assert.deepEqual(canceled.calls,[]);
  const w=rollbackWindow({bridge:'owner'});
  await w.command();
  assert.equal(w.settings.toolPath,'/old');
  assert.deepEqual(w.calls,['acquire','check-hosts','bridge-stop','settings','descriptor','bridge-start','refresh','notify']);
  assert.equal(w.context.applicationUpdateRunning,false);
});
