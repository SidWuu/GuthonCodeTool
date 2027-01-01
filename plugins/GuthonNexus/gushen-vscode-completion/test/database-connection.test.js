const assert = require('node:assert/strict');
const test = require('node:test');
const {promptDatabaseConnection, newTarget} = require('../src/database-connection');
const {databaseHandler, databaseWorkflow} = require('../src/database-query');
const {requestKind} = require('../src/tool-process-client');
const project = {workspaceKey:'projects.demo', name:'Demo'};
const saved = {id:'dev-trade', database:'trade', environment:'dev', endpoint:'db.invalid:3306',
  engine:'mysql', validationScope:'diagnosis-only', builtinAvailable:true};
const statuses = [];
function ui(answers) {
  const calls = [], panels = [], errors = [];
  const vscode = {workspace:{isTrusted:true}, QuickPickItemKind:{Separator:-1}, ViewColumn:{Active:-1}, window:{
    async showQuickPick(items, options) {
      calls.push({items, ...options});
      const select = answers.shift();
      if (!select) return;
      const choice = items.find(typeof select === 'function' ? select : x => x.value === select || x.action === select);
      assert.ok(choice, String(select));
      return choice;
    },
    async showInputBox(options) {
      calls.push(options);
      const answer = answers.shift();
      if (answer === undefined) return;
      const error = options.validateInput?.(answer);
      if (error) throw new Error(error);
      return answer;
    },
    setStatusBarMessage(message) { statuses.push(message); return {dispose(){}}; },
    createWebviewPanel(type,title,column,options) {
      const panel = {title, options, webview:{}};
      panels.push(panel);
      return panel;
    },
    showErrorMessage(message) { errors.push(message); },
  }};
  return {vscode, calls, panels, errors};
}

test('new connection is four native picks at most, with an example and masked final password', async () => {
  for (const env of ['dev','test','prod']) for (const [url, engine, port] of [
    ['mysql://192.0.2.10:3306/basicdata','mysql',3306], ['postgresql://db.invalid/basicdata','postgresql',5432],
    ['jdbc:oracle:thin:@//db.invalid/basicdata?schema=APP','oracle',1521],
  ]) {
    const {vscode,calls} = ui([env,url,' reader ','synthetic-secret']);
    const {definition} = await promptDatabaseConnection(vscode, project, []);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.map(c => [c.step,c.totalSteps]), [[1,4],[2,4],[3,4],[4,4]]);
    assert.ok(calls.every((call,index) => call.title.includes((index+1)+'/4')));
    assert.match(calls[1].placeHolder, /^mysql:\/\/.+:3306\/basicdata/);
    assert.ok(calls[3].password);
    assert.equal(definition.username,'reader');
    assert.equal(definition.password,'synthetic-secret');
    assert.equal(definition.engine,engine);
    assert.equal(definition.port,port);
    assert.equal(definition.environment, env);
    assert.equal(definition.makeDefault, env !== 'prod');
    assert.equal(definition.validationScope,'diagnosis-only');
    assert.equal(definition.schema,engine==='oracle'?'APP':undefined);
    assert.equal(definition.targetId,env+'-basicdata');
  }
});

test('a new automatic ID cannot overwrite an existing target or change existing defaults', async () => {
  assert.deepEqual(newTarget([saved,{id:'DEV-TRADE-2',environment:'dev'}], 'dev', 'trade'),
    {targetId:'dev-trade-3',environment:'dev',validationScope:'diagnosis-only',makeDefault:false});
  for (const [url, expected] of [['mysql://reader:hidden@db.invalid/new',/移除密码/],
    ['oracle://db.invalid/svc',/schema=APP/], ['mysql://db.invalid/trade',/已存在/],
    ['mysql://db.invalid/trade?password=hidden',/移除密码/]]) {
    const {vscode,calls} = ui(['dev',url]);
    await assert.rejects(promptDatabaseConnection(vscode, project, [saved]), expected);
    assert.equal(calls.length,2);
  }
  const {vscode} = ui(['test','mysql://db.invalid/trade']);
  await assert.rejects(promptDatabaseConnection(vscode, project, [saved]), /已登记在开发库/);
});

test('cancel at any of four steps sends no credentials and never configures a target', async () => {
  for (let step=0; step<4; step++) {
    const {vscode,calls} = ui(['test','mysql://db.invalid/trade','reader','secret'].slice(0,step));
    const result = await databaseWorkflow({project,vscode,run:async (command,args,payload) => {
      assert.equal(command,'database-target-list');assert.equal(payload,undefined);
      return {targets:[],revision:'first'};
    }});
    assert.equal(result,false);
    assert.equal(calls.length,step+1);
  }
});

test('quick save uses only stdin, includes revision and checks receipt without a fifth dialog', async () => {
  const {vscode,calls} = ui(['test','mysql://db.invalid/trade','reader','synthetic-secret']);
  let refreshed = false;
  assert.equal(await databaseWorkflow({project,vscode,refresh:()=>{refreshed=true;},run:async (command,args,input) => {
    if (command === 'database-target-list') return {targets:[],revision:'first'};
    assert.equal(command,'database-target-configure');
    assert.deepEqual(args,[]);
    assert.equal(input.expectedRevision,'first');
    assert.equal(input.password,'synthetic-secret');
    return {targetId:input.targetId,environment:'test',probe:{ok:true}};
  }}),true);
  assert.equal(refreshed,true);
  assert.equal(calls.length,4);
  assert.ok(!statuses.join('').includes('synthetic-secret'));
});

test('a saved builtin target queries without DBX and renders untrusted results as inert text', async () => {
  const {vscode,panels,calls} = ui([x => x.target === saved,'SELECT ID FROM DEMO WHERE ID=1']);
  await databaseWorkflow({project,vscode,run:async (command,args,input) => {
    if (command === 'database-target-list') return {targets:[saved],revision:'first'};
    assert.equal(command,'database-diagnose');
    assert.deepEqual(args,['--environment','dev','--target-id','dev-trade','--expected-revision','first','--stdin']);
    assert.match(input.sql,/ID=1/);
    return {target:saved,result:{identityCheck:{ok:true},result:{columns:['id','value'],rows:[{id:null,value:'<script>alert(1)</script>'}],truncation:'unknown'}}};
  }});
  assert.equal(calls.length,2);
  assert.equal(panels.length,1);
  assert.equal(panels[0].options.enableScripts,false);
  assert.match(panels[0].webview.html,/&lt;script&gt;.*不完整|不完整.*&lt;script&gt;/);
  assert.doesNotMatch(panels[0].webview.html,/<script>/);
});

const dbxRow = {connectionId:'fake-db',connectionDigest:'current',database:'trade',name:'fixture',
  host:'db.invalid',port:3306,engine:'mysql'};
test('DBX shortcut directly queries the chosen connection without storing a mapping or asking for credentials', async () => {
  for (const directDbx of [false,true]) {
    const {vscode,calls,panels} = ui([...(directDbx ? [] : ['dbx']), x=>x.row, 'test','SELECT COUNT(*) FROM DEMO']);
    let queries = 0;
    await databaseWorkflow({project,vscode,directDbx,run:async (command,args,input) => {
      if (command === 'database-target-list') return {targets:[],revision:'first'};
      assert.equal(command,'database-dbx-readonly');
      if (args[0] === '--list') return {connections:[dbxRow],queryAvailable:true};
      assert.deepEqual(args, ['--query','--environment','test']);
      assert.deepEqual(input,{connectionId:'fake-db',connectionDigest:'current',database:'trade',sql:'SELECT COUNT(*) FROM DEMO',expectedRevision:'first'});
      queries++;
      return {identityVerified:true,executed:true,database:'trade',environment:'test',result:{columns:['n'],rows:[{n:'1'}],truncation:'none'}};
    }});
    assert.equal(queries,1);
    assert.equal(panels.length,1);
    assert.equal(calls.length,directDbx ? 3 : 4);
    assert.equal(calls.some(call => call.password),false);
  }
});

test('DBX binding is explicit, separate from querying and nonreplayable',async()=>{
  const {vscode,calls,panels} = ui([x=>x.row, x=>x.save && x.value==='test']);
  const result = await databaseWorkflow({project,vscode,directDbx:true,refresh:()=>{},run:async (command,args,input)=>{
    if (command === 'database-target-list') return {targets:[],revision:'first'};
    if (args[0]==='--list') return {connections:[dbxRow],queryAvailable:true};
    assert.deepEqual(args,['--save','--environment','test']);
    assert.equal(requestKind(command,args),'write');
    assert.equal(input.targetId,'test-trade');
    assert.equal(input.sql,undefined);
    return {saved:true,identityVerified:true,targetId:input.targetId,environment:'test'};
  }});
  assert.equal(result,true);
  assert.equal(calls.length,2);
  assert.deepEqual(panels,[]);
});

test('the same project target can retain both adapters, regardless of which was added first', async()=>{
  const dbxOnly = {...saved, builtinAvailable:false, connectionId:dbxRow.connectionId};
  const {vscode,calls} = ui(['dev','mysql://db.invalid/trade','reader','synthetic']);
  const {definition} = await promptDatabaseConnection(vscode, project, [dbxOnly]);
  assert.equal(calls.length,4);
  assert.match(calls[2].prompt,/dev-trade.*保留 DBX MCP/);
  assert.equal(definition.targetId,dbxOnly.id);
  assert.equal(definition.makeDefault,false);
  const first = ui([x=>x.row, x=>x.link===saved]);
  let linked=false;
  await databaseWorkflow({vscode:first.vscode,project,directDbx:true,refresh(){},run:async(command,args,input)=>{
    if(command==='database-target-list') return {targets:[saved],revision:'original'};
    if(args[0]==='--list')return {connections:[dbxRow],queryAvailable:true};
    assert.deepEqual(args,['--save','--environment','dev']);
    assert.equal(input.attachToBuiltin,true);
    assert.equal(input.targetId,saved.id);
    assert.equal(input.expectedRevision,'original');
    assert.equal(input.makeDefault,false);
    linked=true;
    return {identityVerified:true,saved:true,targetId:saved.id,environment:'dev'};
  }});
  assert.ok(linked);
  assert.equal(first.calls.length,2);
  for(const directDbx of [true,false]){
    const next=ui([x=>x.target,'SELECT total FROM DEMO WHERE id=1']);
    const seen=[];
    const target={...saved,connectionId:dbxRow.connectionId};
    await databaseWorkflow({vscode:next.vscode,project,directDbx,run:async(command,args)=>{
      if(command==='database-target-list')return {targets:[target],revision:'both'};
      if(args[0]==='--list')return {connections:[dbxRow],queryAvailable:true};
      assert.equal(args.at(args.indexOf('--target-id')+1),saved.id);
      const result={columns:['total'],rows:[{total:'99.15'}],truncation:'none'};
      seen.push(command);
      return directDbx ? {targetId:saved.id,executed:true,identityVerified:true,result,environment:'dev',database:'trade'}
        : {target,result:{identityCheck:{ok:true},result}};
    }});
    assert.deepEqual(seen,[directDbx?'database-dbx-readonly':'database-diagnose']);
    assert.match(next.panels[0].webview.html,/99\.15/);
  }
});

test('interactive save stops before sending secrets if tool home or selected workspace changes', async () => {
  for (const change of ['home','project','result']) {
    const {vscode,errors} = ui(['dev','mysql://db.invalid/trade','reader','password']);
    const tool={toolHome:'/old',toolPath:'/tool'}, selection={key:project.workspaceKey};
    let released=false, requests=0;
    const handler=databaseHandler({vscode,selectWorkspace:async()=>project,selection,getTool:()=>({...tool}),
      claimToolRun:()=>()=>{released=true;},processClient:{request:async(_tool,command)=>{
        requests++;
        assert.equal(command,'database-target-list');
        if (change==='home') tool.toolHome='/new';
        if (change==='project') selection.key='other';
        return {ok:true,workspaceKey:change==='result'?'other':project.workspaceKey,targets:[],revision:'first'};
      }}});
    await handler(project.workspaceKey);
    assert.equal(requests,1);
    assert.equal(errors.length,1);
    assert.match(errors[0],/切换|不一致/);
    assert.equal(released,true);
  }
});

test('unconfirmed, mismatched or incomplete query receipts never open a results panel', async()=>{
  for (const faulty of [{executed:false}, {identityVerified:'false'}, {schema:'unexpected'},
    {result:{columns:['total'],rows:[{incomplete:1}],truncation:'none'}}]) {
    const {vscode,panels}=ui([x=>x.row,'test','SELECT total FROM DEMO WHERE id=1']);
    await assert.rejects(databaseWorkflow({vscode,project,directDbx:true,run:async(command,args)=>{
      if(command==='database-target-list')return {targets:[],revision:'current'};
      if(args[0]==='--list')return {connections:[dbxRow],queryAvailable:true};
      return {executed:true,identityVerified:true,database:'trade',environment:'test',
        result:{columns:['total'],rows:[{total:'99.15'}],truncation:'none'},...faulty};
    }}),/未确认|有效的只读结果列/);
    assert.deepEqual(panels,[]);
  }
});

test('credential updates select the exact target and never restate or change its address',async()=>{
  for(const environment of ['dev','test','prod']) {
    const target={...saved,environment};
    const {vscode,calls}=ui([x=>x.action==='credentials','new_reader','synthetic-new']);
    const {definition}=await promptDatabaseConnection(vscode,project,[target]);
    assert.equal(calls.length,3);
    assert.match(calls[1].title,/db.invalid:3306/);
    assert.ok(calls[2].password);
    assert.deepEqual(definition,{targetId:target.id,environment,username:'new_reader',password:'synthetic-new',makeDefault:false});
  }
});
