const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {configurationFolder,configurationText,generateConfiguration,CLIENTS}=require('../src/api/mcp-configuration');

test('finds only the opened var, workspace root or checkout for MCP configuration',()=>{
  const tool={toolHome:'/fixture'},workspace={spaceRoot:'/fixture/var',root:'/fixture/var/任意',checkoutPath:'/fixture/var/任意/checkout'};
  for(const name of [workspace.spaceRoot,workspace.root,workspace.checkoutPath]) {
    const folder={uri:{scheme:'file',fsPath:name}};
    assert.equal(configurationFolder({workspace:{workspaceFolders:[folder]}},workspace,tool),folder);
  }
  assert.equal(configurationFolder({workspace:{workspaceFolders:[{uri:{scheme:'file',fsPath:'/other'}}]}},workspace,tool),undefined);
  assert.equal(configurationFolder({workspace:{workspaceFolders:[{uri:{scheme:'file',fsPath:'/fixture/var'}}]}},{root:workspace.root},tool).uri.fsPath,'/fixture/var');
});

test('root-window configuration writes to the opened folder and probes the explicit workspace',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-mcp-root-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const spaceRoot=path.join(home,'var');fs.mkdirSync(spaceRoot);let probeKey,preview=0;
  const workspace={workspaceKey:'ws_a',sourceMode:'api',spaceRoot,root:path.join(spaceRoot,'任意'),checkoutPath:path.join(spaceRoot,'任意','checkout')};
  const vscode={workspace:{workspaceFolders:[{uri:{scheme:'file',fsPath:spaceRoot}}],openTextDocument:async()=>({uri:{id:++preview}})},
    window:{showQuickPick:async items=>items===CLIENTS?items[0]:items[0],showWarningMessage:async()=> '合并配置',showInformationMessage:async()=>{}},
    commands:{executeCommand:async()=>{}}};
  await generateConfiguration({vscode,selectWorkspace:async()=>workspace,getTool:async()=>({mode:'packaged',toolPath:'/fixture/tool',toolHome:home}),probe:async(_server,key)=>{probeKey=key;return {sourceMode:'api',workspaceTools:1};}});
  assert.equal(probeKey,'ws_a');assert.ok(fs.existsSync(path.join(spaceRoot,'.mcp.json')));assert.equal(fs.existsSync(path.join(workspace.root,'.mcp.json')),false);
});

test('the backend probe message requires client approval and does not claim the client is connected',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-mcp-approval-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=path.join(home,'var');fs.mkdirSync(root);const messages=[];
  const workspace={workspaceKey:'ws_fixture',sourceMode:'database',spaceRoot:root,root:path.join(root,'fixture')};
  const vscode={workspace:{workspaceFolders:[{uri:{scheme:'file',fsPath:root}}],openTextDocument:async()=>({uri:{}})},
    window:{showQuickPick:async items=>items[0],showWarningMessage:async()=> '合并配置',showInformationMessage:async message=>messages.push(message)},
    commands:{executeCommand:async()=>{}}};
  await generateConfiguration({vscode,selectWorkspace:async()=>workspace,getTool:async()=>({mode:'packaged',toolPath:'/fixture/api-tool',toolHome:home}),
    probe:async()=>({sourceMode:'database',workspaceTools:6})});
  assert.match(messages[0],/DATABASE 工作区可用 6 个工具/);assert.match(messages[0],/批准项目 guthon-source-helper 服务/);
  assert(!messages[0].includes('客户端已连接'));
});

test('access levels update a single routing service and preserve the other MCP entries', () => {
  const tool={toolHome:'/fixture',toolPath:'/fixture/tool'};
  for (const client of CLIENTS) {
    const original=JSON.stringify({[client.key]:{other:{command:'/fixture/other'}}});
    const full=configurationText(original,client,tool,false,true);
    assert.deepEqual(full.server.args.slice(-4),['--stdio','--provider','auto','--enable-platform-tools']);
    const writable=configurationText(full.text,client,tool,false);
    assert.deepEqual(writable.server.args.slice(-3),['--stdio','--provider','auto']);
    const readonly=configurationText(writable.text,client,tool,true);
    assert.deepEqual(JSON.parse(readonly.text)[client.key],{other:{command:'/fixture/other'},'guthon-source-helper':readonly.server});
    assert.deepEqual(readonly.server.args.slice(-4),['--stdio','--provider','auto','--read-only']);
  }
  assert.throws(()=>configurationText('{}',CLIENTS[0],tool,true,true),/只读配置不能启用平台工具/);
});

const {inspectSourceHelper, showSourceHelper} = require('../src/api/mcp-check');
test('manual source helper check probes a new stdio process and never calls a workspace tool', async t=>{
  const root=path.resolve(__dirname,'../../../..'), home=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-inventory-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const tool={mode:'source-development',toolEntry:path.join(root,'scripts/guthon_tool.py'),toolHome:home,
    toolPath:path.join(root,'.venv',process.platform==='win32'?'Scripts':'bin',process.platform==='win32'?'python.exe':'python')};
  const vscode={workspace:{isTrusted:true},env:{}};
  const result=await inspectSourceHelper({vscode,getTool:()=>tool});
  assert.ok(result.ok, result.message);
  assert.equal(result.tools,41);
  assert.match(result.message,/新进程.*41.*外部客户端/);
  assert.deepEqual(fs.readdirSync(home),[]);
});
test('an old 129-tool inventory, a renamed tool and a switched backend cannot report ready',async()=>{
  const tool={toolPath:'/test/tool',toolHome:'/test/home'};
  const vscode={workspace:{isTrusted:true},env:{}};
  for(const [tools,names] of [[129,['api_search_sources']],[41,['source_search','source_read']]]) {
    const result=await inspectSourceHelper({vscode,getTool:()=>tool,probe:async server=>{
      assert.deepEqual(server.args.slice(-4),['--stdio','--provider','auto','--enable-platform-tools']);
      return {version:'0.5.0',tools,names};
    }});
    assert.equal(result.ok,false);
    assert.match(result.message,/不符/);
  }
  const wrongVersion=await inspectSourceHelper({vscode,getTool:()=>tool,probe:async()=>({
    version:'0.4.25',tools:41,names:['source_read','source_search','source_relations'],
  })});
  assert.equal(wrongVersion.ok,false);
  assert.match(wrongVersion.message,/0\.4\.25.*0\.5\.0.*启动路径/);
  let current=tool;
  assert.match((await inspectSourceHelper({vscode,getTool:()=>current,probe:async()=>{
    current={...tool,toolHome:'/other'};return {};
  }})).message,/已切换/);
  vscode.workspace.isTrusted=false;
  const check=await inspectSourceHelper({vscode,getTool:()=>assert.fail('no check in untrusted workspace')});
  assert.equal(check.ok,false);
});
test('source helper reconnect offers native server controls and copies only a chosen permission level', async()=>{
  const tool={toolPath:'/tool',toolHome:'/fixture'},sent=[],executed=[];
  let choice='打开 VS Code MCP 服务列表';
  const vscode={workspace:{isTrusted:true},env:{clipboard:{writeText:value=>sent.push(JSON.parse(value))}},
    commands:{getCommands:async()=>['workbench.mcp.listServer'],executeCommand:async name=>executed.push(name)},
    window:{showQuickPick:async items=>items[0],setStatusBarMessage:()=>{},showInformationMessage:async(message,{detail},...buttons)=>{
      assert.match(detail,/Magpie.*测试/);assert.match(detail,/重启该服务/);
      assert.ok(buttons.includes(choice));return choice;
    }}};
  const run=()=>showSourceHelper({vscode,getTool:()=>tool,probe:async()=>({
    tools:41,version:'0.5.0',names:['source_read','source_search','source_relations']
  })});
  await run();
  assert.deepEqual(executed,['workbench.mcp.listServer']);
  assert.deepEqual(sent,[]);
  choice='复制启动配置';
  await run();
  const args=sent[0].mcpServers['guthon-source-helper'].args;
  assert.ok(args.includes('--read-only'));assert.ok(!args.includes('--enable-platform-tools'));
});
