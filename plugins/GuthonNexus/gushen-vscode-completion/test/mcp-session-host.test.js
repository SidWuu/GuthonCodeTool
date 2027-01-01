const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {McpSessionHost,descriptorName}=require('../src/api/mcp-session-host');

function query(home,key,action='systems',input={}) {
  const root=path.resolve(__dirname,'../../../..');
  const script='import json,sys\nfrom providers.api.session_proxy import execute\nfrom providers.api.client import ApiError\ntry: print(json.dumps(execute(sys.argv[1],sys.argv[2],sys.argv[3],json.loads(sys.argv[4]))))\nexcept ApiError as e: print(json.dumps({"error":e.code}))';
  return new Promise((resolve,reject)=>{
    const child=spawn(path.join(root,'.venv',process.platform==='win32'?'Scripts':'bin',process.platform==='win32'?'python.exe':'python'),['-c',script,home,key,action,JSON.stringify(input)],
      {env:{...process.env,PYTHONPATH:path.join(root,'scripts'),PYTHONDONTWRITEBYTECODE:'1'}});
    let out='',err='';child.stdout.on('data',value=>out+=value);child.stderr.on('data',value=>err+=value);
    child.on('error',reject);child.on('exit',code=>code?reject(Error(err)):resolve(JSON.parse(out)));
  });
}
test('platform failures return only the original operation and safe dispatch evidence', async () => {
  const { Readable } = require('node:stream');
  const key = 'projects.fixture';
  for (const [failure, expected] of [
    [{ code: 'API_CONNECTION_FAILED', dispatched: true, outcomeKnown: true,
       details: { operationId: 'b'.repeat(32), privateValue: 'not for MCP' } }, { operationId: 'b'.repeat(32) }],
    [{ code: 'TOOLHOST_EXIT', dispatched: true, outcomeKnown: false }, { outcomeKnown: false }],
    [{ code: 'QUEUE_FULL', dispatched: false, outcomeKnown: true }, { dispatched: false }],
    [{ code: 'API_INPUT_INVALID', details: { operationId: 'not-an-id' } }, {}],
  ]) {
    let calls = 0;
    const host = new McpSessionHost({ run: async () => {
      calls++;
      throw Object.assign(new Error('fixture'), failure);
    } });
    host.keys.add(key);
    const body = { workspaceKey: key, action: 'platform-request',
      input: { path: '/develop/example.htm', method: 'POST', confirm: true } };
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST', url: '/mcp-api', headers: { authorization: 'Bearer ' + host.token },
    });
    let status, response;
    await host.handle(request, {
      writeHead(code) { status = code; },
      end(raw) { response = JSON.parse(raw); },
    });
    assert.equal(status, 400);
    assert.equal(calls, 1);
    assert.deepEqual(response.error, { code: failure.code, message: 'fixture', ...expected });
  }
});

test('independent Python process reuses only the matching Nexus session; logout and close invalidate access',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'guthon-session-test-'));let authenticated=true,calls=0;
  const host=new McpSessionHost({run:async(key,action)=>{calls++;if(!authenticated)throw Object.assign(Error('请登录'),{code:'API_LOGIN_REQUIRED'});return {key,action,systems:[{systemId:'A'}]};}});
  t.after(async()=>{await host.close();fs.rmSync(home,{recursive:true,force:true});});
  assert.equal((await query(home,'projects.A')).error,'API_MCP_SESSION_REQUIRED');
  await Promise.all([host.sync(home,['projects.A']),host.sync(home,['projects.A'])]);
  assert.deepEqual(await query(home,'projects.A'),{key:'projects.A',action:'systems',systems:[{systemId:'A'}]});
  assert.equal((await query(home,'projects.B')).error,'API_MCP_SESSION_REQUIRED');
  assert.equal(calls,1);
  authenticated=false;assert.equal((await query(home,'projects.A')).error,'API_LOGIN_REQUIRED');
  assert.equal(calls,2);await host.close();
  assert.equal((await query(home,'projects.A')).error,'API_MCP_SESSION_REQUIRED');
});
test('session descriptor is private and old windows cannot delete a replacement registration',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'guthon-session-owner-'));
  const a=new McpSessionHost({run:async()=>({owner:'old'})}),b=new McpSessionHost({run:async()=>({owner:'new'})});
  t.after(async()=>{await a.close();await b.close();fs.rmSync(home,{recursive:true,force:true});});
  await a.sync(home,['projects.A']);await b.sync(home,['projects.A']);await a.close();
  const file=path.join(home,'var','nexus','mcp',descriptorName('projects.A'));
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o777,0o600); // POSIX mode; Windows ACL requires its own acceptance.
  assert.deepEqual(await query(home,'projects.A'),{owner:'new'});
  await b.sync(home,['projects.B']);assert.equal(fs.existsSync(file),false);
});

test('closing or switching the latest owner restores only projects still open in another window', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-session-return-'));
    const a = new McpSessionHost({ run: async key => ({ owner: 'A', key }) });
    const b = new McpSessionHost({ run: async key => ({ owner: 'B', key }) });
    const key = 'projects.A';
    const file = path.join(home, 'var', 'nexus', 'mcp', descriptorName(key));
    t.after(async () => {
        await b.close();
        await a.close();
        fs.rmSync(home, { recursive: true, force: true });
    });
    await a.sync(home, [key]);
    for (const leave of [() => b.sync(home, []), () => b.close()]) {
        await b.sync(home, [key, 'projects.B']);
        assert.deepEqual(await query(home, key), { owner: 'B', key });
        await leave();
        const deadline = Date.now() + 3000;
        while (!fs.existsSync(file) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.deepEqual(await query(home, key), { owner: 'A', key });
        assert.equal((await query(home, 'projects.B')).error, 'API_MCP_SESSION_REQUIRED');
    }
    await a.close();
    assert.equal(fs.existsSync(file), false);
});

test('generated stdio finds the exact workspace mode without an online session',async t=>{
  const {execFile}=require('node:child_process'),{promisify}=require('node:util');
  const {configurationText,probeMcp}=require('../src/api/mcp-configuration');
  const root=path.resolve(__dirname,'../../../..'),home=fs.mkdtempSync(path.join(os.tmpdir(),'guthon config '));
  const python=path.join(root,'.venv',process.platform==='win32'?'Scripts':'bin',process.platform==='win32'?'python.exe':'python');
  const setup=`import os,sys\nfrom pathlib import Path\nimport guthon_tool\nfrom common import gusen_hub\nfrom common.workspace_config import create_workspace\nfrom providers.api import workspace\nhome=Path(sys.argv[1]);os.environ['GUTHON_HOME']=str(home)\nguthon_tool.setup_config(home, workspace_name='研发根')\ncreate_workspace(home,{'id':'probe','name':'Probe'},gusen_hub)\nw=gusen_hub.resolve_workspace(gusen_hub.load_config(),'probe')\nworkspace.configure(w,{'serverUrl':'https://fixture.invalid','systemIds':['A']})`;
  await promisify(execFile)(python,['-c',setup,home],{env:{...process.env,PYTHONPATH:path.join(root,'scripts'),PYTHONDONTWRITEBYTECODE:'1'}});
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  assert(!fs.existsSync(path.join(home,'var')));
  const {server}=configurationText('',{key:'servers'},{toolPath:python,toolEntry:path.join(root,'scripts/guthon_tool.py'),toolHome:home},true);
  const result=await probeMcp(server,'probe');assert.ok(result.workspaceTools>10);assert.equal(result.sourceMode,'api');
  await assert.rejects(probeMcp(server,'missing'));
});

test('the full MCP wizard routes one generated service to independent product and project sources',async t=>{
  const {execFileSync}=require('node:child_process');
  const {createHash}=require('node:crypto');
  const {generateConfiguration,CLIENTS}=require('../src/api/mcp-configuration');
  const root=path.resolve(__dirname,'../../../..');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'nexus full mcp '));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const python=path.join(root,'.venv',process.platform==='win32'?'Scripts':'bin',process.platform==='win32'?'python.exe':'python');
  const tool={toolPath:python,toolEntry:path.join(root,'scripts/guthon_tool.py'),toolHome:home};
  const env={...process.env,PYTHONPATH:path.join(root,'scripts'),PYTHONDONTWRITEBYTECODE:'1'};
  const sourcePath='datasources/D/procedures/sample/read.gss';
  const setup=`
import json, sys
from pathlib import Path
import guthon_tool
from common import config_store, gusen_hub
from common.runtime_paths import runtime_home_context
from common.workspace_config import create_workspace
from providers.api import workspace
from providers.api.download import source_file
from providers.api.store import ApiStore

home = Path(sys.argv[1]).resolve()
source_path = sys.argv[2]
fixtures = []
with runtime_home_context(home):
    guthon_tool.setup_config(home, workspace_name="独立 验证区")
    for kind, name, code in [("product", "样例产品", 101), ("project", "样例项目", 202)]:
        key = kind + "s.sample"
        create_workspace(home, {"id": key, "name": name}, gusen_hub)
        doc = config_store.read(home)
        doc["workspaces"][key]["identity"] = {"kind": kind, "layer": kind.upper()}
        config_store.write(home, doc)
        w = gusen_hub.resolve_workspace(gusen_hub.load_config(), key)
        workspace.configure(w, {"serverUrl": "https://fixture.invalid", "systemIds": ["S"], "dataSourceIds": ["D"]})
        text = f"#set($fixture = {code});\\n"
        file = source_file(source_path, text, "procedure", {
            "dataSourceId": "D", "procedureId": "SAMPLE", "funId": "read", "subPath": "sample",
        })
        ApiStore(w).publish([file])
        fixtures.append({"workspaceKey": key, "sourceMode": w["sourceMode"], "kind": w["kind"],
                         "root": str(w["root"]), "spaceRoot": str(w["spaceRoot"]),
                         "checkoutPath": str(w["providerSourceRoot"]), "source": text})
print(json.dumps(fixtures))
`;
  const fixtures=JSON.parse(execFileSync(python,['-c',setup,home,sourcePath],{env,encoding:'utf8',timeout:15000}));
  assert.deepEqual(fixtures.map(w=>w.kind),['product','project']);
  const client=CLIENTS.find(item=>item.label==='VS Code');
  const opened=fixtures[0].spaceRoot;
  const configs=[];
  for(const workspace of fixtures) {
    let preview;
    const vscode={
      workspace:{workspaceFolders:[{uri:{scheme:'file',fsPath:opened}}],
        openTextDocument:async doc=>({uri:doc.content})},
      window:{
        showQuickPick:async choices=>choices===CLIENTS?client:choices.find(x=>x.label==='完整 MCP 能力'),
        showWarningMessage:async(_text,options)=>{
          assert.match(options.detail,/完整 MCP 能力/);
          return '合并配置';
        },
        showInformationMessage:async()=>{},
      },
      commands:{executeCommand:async(name,_before,after)=>{assert.equal(name,'vscode.diff');preview=after;}},
    };
    const checked=await generateConfiguration({vscode,getTool:async()=>tool,workspaceKey:workspace.workspaceKey,
      selectWorkspace:async key=>{assert.equal(key,workspace.workspaceKey);return workspace;}});
    assert.equal(checked.workspaceTools,25);
    assert.equal(checked.tools,41);
    assert.equal(checked.platformTools,true);
    const written=fs.readFileSync(path.join(opened,client.file),'utf8');
    assert.equal(written,preview);
    const servers=JSON.parse(written).servers;
    assert.deepEqual(Object.keys(servers),['guthon-source-helper']);
    configs.push(servers['guthon-source-helper']);
  }
  assert.deepEqual(configs[0],configs[1]);
  const [server]=configs;
  const messages=[
    {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}},
    {jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',id:10,method:'tools/list'},
    ...fixtures.map(({workspaceKey},i)=>({jsonrpc:'2.0',id:i+2,method:'tools/call',params:{
      name:'source_read',arguments:{workspaceKey,action:'read_source',args:{path:sourcePath}},
    }})),
  ];
  const result=execFileSync(server.command,server.args,{env,timeout:15000,encoding:'utf8',
    input:messages.map(message=>JSON.stringify(message)).join('\n')+'\n'});
  const replies=new Map(result.trim().split('\n').map(JSON.parse).map(item=>[item.id,item.result]));
  const names = replies.get(10).tools.map(tool => tool.name);
  assert.ok(names.includes('api_upload_sources'));
  assert.ok(names.includes('api_verify_source_upload'));
  for(const [i,workspace] of fixtures.entries()) {
    const read=replies.get(i+2).structuredContent;
    const sample=fs.readFileSync(path.join(workspace.checkoutPath,sourcePath));
    assert.equal(read.workspaceKey,workspace.workspaceKey);
    assert.equal(read.data.content,workspace.source);
    assert.equal(read.data.sourceHash,createHash('sha256').update(sample).digest('hex'));
  }
});

test('MCP host cleanup succeeds after a descriptor publication failure',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'guthon-session-failure-'));
  fs.writeFileSync(path.join(home,'var'),'not a directory');
  const host=new McpSessionHost({run:async()=>({})});
  try {await assert.rejects(host.sync(home,['projects.A']));await host.close();assert.equal(host.server,undefined);}
  finally {await host.close();fs.rmSync(home,{recursive:true,force:true});}
});
test('MCP probe reports a missing runtime without an unhandled stdin error',async()=>{
  const {probeMcp}=require('../src/api/mcp-configuration');
  await assert.rejects(probeMcp({command:path.join(os.tmpdir(),'guthon-missing-'+require('node:crypto').randomUUID()),args:[]}),/ENOENT|EPIPE/);
});

test('independent MCP detail load preserves parameter identity and only exposes the typed remote action',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'guthon-module-session-')),seen=[];
 const host=new McpSessionHost({run:async(key,action,input)=>{seen.push({key,action,input});return {path:'systems/A/module-parameters/x.json',complete:true};}});
 t.after(async()=>{await host.close();fs.rmSync(home,{recursive:true,force:true});});
 await host.sync(home,['api-test']);const input={systemId:'A',configId:'x'};
 assert.deepEqual(await query(home,'api-test','module-parameter-load',input),{path:'systems/A/module-parameters/x.json',complete:true});
 assert.deepEqual(seen,[{key:'api-test',action:'module-parameter-load',input}]);
 assert.equal((await query(home,'api-test','module-parameter',{action:'save'})).error,'API_MCP_SESSION_FAILED');assert.equal(seen.length,1);
});

test('the Nexus session forwards exact PAGE edit preparation without exposing generic refresh',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'guthon-page-session-'));
  const calls=[];
  const host=new McpSessionHost({run:async(key,action,input)=>{
    calls.push({key,action,input});
    return {path:input.path,complete:true};
  }});
  t.after(async()=>{await host.close();fs.rmSync(home,{recursive:true,force:true});});
  const key='api-test';
  await host.sync(home,[key]);
  const input={path:'systems/A/pages/main/PG-1/PG-1.xml',expectedSourceHash:'a'.repeat(64)};
  assert.deepEqual(await query(home,key,'prepare-page-edit',input),{path:input.path,complete:true});
  assert.equal((await query(home,key,'refresh',{prefix:'systems/A'})).error,'API_MCP_SESSION_FAILED');
  assert.deepEqual(calls,[{key,action:'prepare-page-edit',input}]);
});

test('CLI and read-only MCP verify the live Nexus session for the selected API project', async t => {
    const { execFile } = require('node:child_process');
    const { promisify } = require('node:util');
    const { activateApi } = require('../src/api/activate');
    const { ToolProcessClient } = require('../src/tool-process-client');
    const root = path.resolve(__dirname, '../../../..');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-nexus-status-'));
    const key = 'projects.fixture';
    const python = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const entry = path.join(root, 'scripts/guthon_tool.py');
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    const run = promisify(execFile);
    const cli = async (args, input) => {
        const child = run(python, [entry, '--home', home, '--json', ...args], { env });
        child.child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
        const { stdout } = await child.catch(error => {
            if (!error.stdout) throw error;
            return error;
        });
        return JSON.parse(stdout);
    };
    const session = ['--workspace', key, 'api', 'session'];
    const check = async () => {
        const messages = [
            { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
            { method: 'notifications/initialized' },
            { id: 2, method: 'tools/call', params: {
                name: 'api_get_nexus_session', arguments: { workspaceKey: key },
            } },
        ];
        const child = run(python, [entry, 'mcp', '--home', home, '--', '--stdio', '--provider', 'auto', '--read-only'], { env });
        child.child.stdin.end(messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n');
        const { stdout } = await child;
        return stdout.trim().split('\n').map(JSON.parse).find(reply => reply.id === 2).result.structuredContent;
    };
    let status = { authenticated: true, session: { userName: 'Fixture', mainVersion: '2.0.0' } };
    t.mock.method(ToolProcessClient.prototype, 'request', async (_tool, command, args, workspaceKey, input) => {
        assert.equal(command, 'api');
        assert.deepEqual(args, ['session']);
        assert.equal(workspaceKey, key);
        assert.equal(input, undefined);
        return { ok: true, ...status };
    });
    const api = activateApi({
        vscode: { workspace: { textDocuments: [] }, commands: { registerCommand: () => ({ dispose() {} }) }, window: {} },
        context: { subscriptions: [] }, getTool: async () => ({ toolPath: python, toolEntry: entry, toolHome: home }),
        loginStore: { canRestore: false },
    });
    t.after(async () => { await api.dispose(); fs.rmSync(home, { recursive: true, force: true }); });
    assert.equal((await cli(['setup', '--no-team-sync'])).ok, true);
    assert.equal((await cli(['workspace-create'], { id: key, name: 'Fixture' })).ok, true);
    assert.equal((await cli(['--workspace', key, 'api', 'configure', '--stdin'], {
        serverUrl: 'https://fixture.invalid', systemIds: ['fixture'],
    })).ok, true);

    const independent = await cli(session);
    assert.equal(independent.authenticated, false);
    assert.equal(independent.sessionScope, 'process');
    assert.match(independent.hint, /api session --nexus-session/);
    assert.equal((await check()).error.code, 'API_MCP_SESSION_REQUIRED');

    await api.syncWorkspaces([key], '');
    const delegated = await cli([...session, '--nexus-session']);
    assert.equal(delegated.sessionScope, 'nexus');
    assert.equal(delegated.authenticated, true);
    const activeCheck = await check();
    assert.equal(activeCheck.data.authenticated, true);
    assert.equal(activeCheck.data.userName, undefined);
    assert.equal(typeof activeCheck.data.ideName, 'string');
    assert.equal((await query(home, key, 'session', { localOnly: true })).error, 'API_INPUT_INVALID');
    assert.equal((await query(home, 'projects.other', 'session')).error, 'API_MCP_SESSION_REQUIRED');

    status = { authenticated: false, session: null };
    const inactiveCheck = await check();
    assert.equal(inactiveCheck.data.authenticated, false);
    assert.equal(inactiveCheck.data.userName, undefined);
    status = { ...status, error: { code: 'API_CONNECTION_FAILED', message: 'Fixture platform unavailable' } };
    const failed = await check();
    assert.equal(failed.error.code, 'API_CONNECTION_FAILED');
    assert.equal(failed.data, undefined);
});

test('the Nexus session accepts exact reviewed uploads and original receipt checks', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-reviewed-upload-'));
    const calls = [];
    const host = new McpSessionHost({ run: async (key, action, input) => {
        calls.push({ key, action, input });
        return { operationId: input.operationId, complete: true };
    } });
    t.after(async () => { await host.close(); fs.rmSync(home, { recursive: true, force: true }); });
    const key = 'api-test';
    const input = {
        operationId: 'a'.repeat(32), paths: ['first.gss'],
        expectedHashes: { 'first.gss': 'b'.repeat(64) }, confirm: true,
    };
    const root = path.resolve(__dirname, '../../../..');
    const python = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const entry = path.join(root, 'scripts/guthon_tool.py');
    function cli(args, payload = null) {
        return new Promise((resolve, reject) => {
            const process = spawn(python, [entry, '--home', home, '--json', ...args]);
            let out = '', err = '';
            process.stdout.on('data', data => { out += data; });
            process.stderr.on('data', data => { err += data; });
            process.stdin.on('error', reject);
            process.on('error', reject);
            process.on('close', () => {
                if (!out) return reject(new Error(err));
                try { resolve(JSON.parse(out)); } catch (error) { reject(error); }
            });
            process.stdin.end(JSON.stringify(payload));
        });
    }
    const project = ['--workspace', key, 'api'];
    assert.equal((await cli(['setup', '--no-team-sync'])).ok, true);
    assert.equal((await cli(['workspace-create'], { id: key, name: 'Fixture' })).ok, true);
    assert.equal((await cli([...project, 'configure', '--stdin'], {
        serverUrl: 'https://fixture.invalid', systemIds: ['fixture'],
    })).ok, true);
    const withoutSession = await cli([...project, 'upload-reviewed', '--stdin'], input);
    assert.equal(withoutSession.error.code, 'API_LOGIN_REQUIRED');
    assert.match(withoutSession.error.message, /--nexus-session/);
    const withSession = [...project, 'upload-reviewed', '--nexus-session', '--stdin'];
    assert.equal((await cli(withSession, input)).error.code, 'API_MCP_SESSION_REQUIRED');
    await host.sync(home, [key]);
    assert.equal((await query(home, key, 'upload', input)).error, 'API_MCP_SESSION_FAILED');
    assert.equal((await query(home, key, 'upload-reviewed', { ...input, confirm: false })).error, 'API_INPUT_INVALID');
    assert.equal((await query(home, key, 'upload-reviewed', { ...input, expectedHashes: {} })).error, 'API_INPUT_INVALID');
    assert.equal((await query(home, 'other-project', 'upload-reviewed', input)).error, 'API_MCP_SESSION_REQUIRED');
    assert.equal(calls.length, 0);
    const uploaded = await cli(withSession, input);
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.operationId, input.operationId);
    const verified = await cli([...project, 'verify-upload', '--nexus-session', '--stdin'], { operationId: input.operationId });
    assert.equal(verified.ok, true);
    assert.equal(verified.operationId, input.operationId);
    assert.deepEqual(calls, [
        { key, action: 'upload-reviewed', input },
        { key, action: 'verify-upload', input: { operationId: input.operationId } },
    ]);
});

test('refreshing a newer Nexus host reclaims a session descriptor overwritten by an older host without allowing capability downgrade', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-session-reclaim-'));
    const newer = new McpSessionHost({ run: async (_key, action) => ({ owner: 'newer', action }) });
    const older = new McpSessionHost({
        run: async (_key, action) => ({ owner: 'older', action }),
        actions: ['systems', 'data-sources', 'prepare-page-edit'],
    });
    t.after(async () => { await newer.close(); await older.close(); fs.rmSync(home, { recursive: true, force: true }); });
    const key = 'projects.A';
    const file = path.join(home, 'var', 'nexus', 'mcp', descriptorName(key));
    await newer.sync(home, [key]);
    const initial = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(initial.actions.includes('upload-reviewed'));
    assert.ok(initial.actions.includes('verify-upload'));
    // Simulate a legacy external IDE process (without actions field) clobbering the descriptor on disk.
    await older.sync(home, [key]);
    const legacyDescriptor = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete legacyDescriptor.actions;
    fs.writeFileSync(file, JSON.stringify(legacyDescriptor));
    assert.equal((await query(home, key, 'verify-upload', { operationId: 'a'.repeat(32) })).error, 'API_MCP_SESSION_FAILED');
    // Re-syncing the already-registered newer host must reclaim the descriptor on disk.
    await newer.sync(home, [key]);
    assert.deepEqual(await query(home, key, 'verify-upload', { operationId: 'a'.repeat(32) }), { owner: 'newer', action: 'verify-upload' });
    // An older host from another live PID must not downgrade a strictly broader live registration.
    const liveNewer = JSON.parse(fs.readFileSync(file, 'utf8'));
    liveNewer.pid = process.ppid;
    fs.writeFileSync(file, JSON.stringify(liveNewer));
    await older.sync(home, [key]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, newer.token);
});
