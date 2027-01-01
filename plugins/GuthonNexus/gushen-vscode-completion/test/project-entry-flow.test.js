const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {ProjectCardProvider}=require('../src/api/project-card');
const {promptWorkspaceCreation,WindowWorkspaceSelection}=require('../src/tool-workspace');
const {selectScope}=require('../src/api/scope-selection');
const {registerLegacyProjects}=require('../src/legacy-project');
const {ApiAuthentication}=require('../src/api/authentication');

function picker(choose) {
  return {
    onDidAccept(callback){this.accept=callback;},
    onDidTriggerButton(callback){this.trigger=callback;},
    onDidHide(callback){this.cancel=callback;},
    show(){choose(this);},
    dispose(){this.disposed=true;},
  };
}
class Emitter {constructor(){this.event=()=>({dispose(){}});}fire(){}dispose(){}}
class ThemeIcon {constructor(id){this.id=id;}}
const root=path.resolve(__dirname,'..');
const source=fs.readFileSync(path.join(root,'src/extension.js'),'utf8');
const begin=source.indexOf("vscode.commands.registerCommand('gushenCompletion.addWorkspace',");
const end=source.indexOf("vscode.commands.registerCommand('gushenCompletion.openProjectDirectory',",begin);

function creation(t,mode='api',onRegister) {
  let active,send,workspace,logged=false;
  const actions=[],calls=[],errors=[],subscriptions=[];
  const key='ws_'+mode;
  const home=path.join(root,'fixture');
  const tool={toolHome:home,toolPath:'/fixture/tool'};
  const getSelected=async()=>active;
  const getWorkspaces=async()=>active?[active]:[];
  const vscode={EventEmitter:Emitter,ThemeIcon,workspace:{isTrusted:true,textDocuments:[]},window:{
    showWarningMessage:async message=>{errors.push(message);},
    showErrorMessage:assert.fail,showInformationMessage(){},
    createQuickPick:()=>picker(p=>{
      assert.equal(p.selectedItems.length,0);
      assert.equal(p.buttons[1].tooltip,'保存并更新源码');
      actions.push('选择范围并更新');
      p.selectedItems=p.items.filter(item=>item.systemId==='S' || item.id==='scope');
      p.trigger(p.buttons[1]);
    }),
  },commands:{
    registerCommand:(_,f)=>f,
    executeCommand:async(command,requested)=>{
      assert.equal(requested,key);
      assert.equal(command,'gushenCompletion.selectApiSystems');
      return selectScope({vscode,key,run:api.run,update:revision=>calls.push(['pull',revision])});
    },
  }};
  const api={
    readProjectSummary:async()=>({settings:{serverUrl:'',allSystems:false,systemIds:[],dataSourceIds:[]}}),
    run:async(requested,action,input)=>{
      assert.equal(requested,key);
      if(action==='session')return {authenticated:logged};
      calls.push([action]);
      if(action==='configure')return {};
      if(action==='login'){assert.equal(input.remember,false);logged=true;return {session:{}};}
      if(action==='systems')return {systems:[{systemId:'S',dataSourceId:'D'}],scopeRevision:'old',
        settings:{systemIds:[],dataSourceIds:[],allSystems:false}};
      if(action==='scope-save'){
        assert.deepEqual(input.systemIds,['S']);
        assert.equal(input.expectedRevision,'old');
        return {changed:true,pendingScope:input,scopeRevision:'saved'};
      }
      assert.fail(action);
    },
  };
  const current={ok:true,workspaceKey:key,sourceMode:mode,revision:'a'.repeat(64),
    systemAliases:[],scopePaths:['.'],scopeConfigured:false,optionsRevision:'options',
    options:[{id:'scope',label:'System',...(mode==='svn'?{paths:['systems/S']}: {})}]};
  const processClient={request:async(_,command,args,requested,input)=>{
    if(command==='configuration-info')return {ok:true,mode:'unified',schemaVersion:3,initialized:true,
      workspaceSourceModes:['api','svn','database']};
    assert.equal(requested,key);
    if(command==='svn'){
      assert.deepEqual(args,['sync-from-config','--expected-source-revision='+'b'.repeat(64)]);
      calls.push(['pull',mode]);return {ok:true};
    }
    assert.equal(command,'workspace-source-settings');
    calls.push([input.action]);
    if(input.action==='login'){
      active={...active,sourceConnection:{ready:true}};
      return current;
    }
    if(input.action==='scope-save'){
      assert.deepEqual(input.selected,mode==='database'?['scope']:['systems/S']);
      return {...current,revision:'b'.repeat(64),changed:true};
    }
    return current;
  }};
  const context={extensionPath:root,subscriptions};
  const legacy=mode==='api'?undefined:registerLegacyProjects({
    vscode,context,getTool:()=>tool,getSelected,getWorkspaces,processClient,sourceTree:{refresh(){}},
    getOutput:()=>({show(){},appendLine(){},showResult(){}}),refreshProjects:async()=>{},
    runTool:async(command,args,confirm,wk)=>{
      assert.equal(command,'sync-all');assert.equal(wk,key);
      assert.deepEqual(args,['--expected-source-revision='+'b'.repeat(64)]);
      assert.equal(confirm,true);
      actions.push('确认全量更新');calls.push(['pull',mode]);
      return false; // End at the full-sync confirmation, without connecting to a database.
    },
  });
  const card=new ProjectCardProvider({vscode,context,api,getWorkspaces,
    onLegacyLogin:legacy?.login,onLegacyAction:legacy?.action});
  const view={show(){},webview:{
    html:'',onDidReceiveMessage:f=>{send=f;return {dispose(){}};},
    postMessage:async message=>errors.push(message.message),
  }};
  card.resolveWebviewView(view);
  t.after(()=>{card.dispose();for(const s of subscriptions)s.dispose();});
  const selection=new WindowWorkspaceSelection({getWorkspaces:async()=>workspace?[workspace]:[],
    getFolders:()=>[],getScope:()=>home,window:vscode.window,onChange:()=>{active=workspace;card.invalidate();}});
  const add=vm.runInNewContext(source.slice(begin,end).trim().replace(/,$/,''),{
    vscode,selection,configuredTool:async()=>tool,processClient,TOOL_COMMANDS:{workspaceCreate:'workspace-create'},
    workspaceRegistry:{invalidate(){}},promptWorkspaceCreation,refreshApiWorkspaces:()=>card.refresh(),
    projectCard:{askEntry:fields=>card.askEntry(fields),focus:()=>card.focus()},
    runTool:async(command,_args,confirm,_key,_release,payload)=>{
      assert.equal(command,'workspace-create');assert.equal(confirm,false);
      assert.deepEqual(Object.keys(payload).sort(),['name','sourceMode']);
      calls.push(['create',payload.name,payload.sourceMode]);
      workspace={workspaceKey:key,name:payload.name,displayName:payload.name,root:home,sourceMode:mode,
        workspaceBinding:{digest:'bound'},configuration:{schemaVersion:3},executionReady:true,sourceConnection:{ready:false},
        databaseScopeReady:false,scopeManifestReady:false,checkoutLayout:'manifest-working-copies'};
      return onRegister?.(workspace,selection) || {ok:true,workspaceKey:key,workspace};
    },
  });
  async function start() {
    actions.push('添加项目');
    const pending=add();
    await new Promise(resolve=>setImmediate(resolve));
    const id=/data-form="([^"]+)"/.exec(view.webview.html)[1];
    const entry={action:'entry',id,name:'Fixture',sourceMode:mode,intent:'continue'};
    return {pending,entry};
  }
  return {start,send,view,actions,calls,errors,selection,card,api,key,
    switchAway:()=>{active={...active,workspaceKey:'another'};}};
}

for(const mode of ['api','svn','database']) test(mode+' creation → current window → login → scope and update',async t=>{
  const f=creation(t,mode);
  const {pending,entry}=await f.start();
  await f.card.refresh();
  assert.match(f.view.webview.html,/创建并在本窗口继续/);
  f.actions.push('创建并继续');
  await f.send(entry);await f.send(entry);
  assert.equal(await pending,true);
  assert.equal(f.selection.key,f.key);await f.card.refresh();
  assert.match(f.view.webview.html,/登录并选择范围/);
  const message={action:'submitLogin',workspaceKey:f.key,chooseScope:true,remember:false,userId:'fixture',password:'synthetic',
    serverUrl:mode==='database'?'mysql://fixture.invalid:3306/master':'https://fixture.invalid/project'};
  f.actions.push('登录');
  await f.send(message);
  assert.equal(message.password,'');
  assert.equal(f.calls.filter(([name])=>name==='create').length,1);
  assert.deepEqual(f.calls.at(-1),['pull',mode==='api'?'saved':mode]);
  assert.equal(f.actions.length,mode==='database'?5:4);
  assert.deepEqual(f.errors,[]);
});

test('selecting the same project preserves the open creation form and the login-to-scope continuation',async t=>{
  const f=creation(t);
  const {pending,entry}=await f.start();await f.send(entry);
  assert.equal(await pending,true);await f.card.refresh();
  const next=await f.start(),revision=f.selection.revision;
  await f.selection.select(f.key,{switchWindow:true});
  assert.equal(f.card.entry?.model.id,next.entry.id);
  assert.equal(f.selection.revision,revision);
  await f.send({...next.entry,intent:'cancel'});assert.equal(await next.pending,false);
  await f.card.refresh();
  const run=f.api.run;
  f.api.run=async(key,action,input)=>{
    const result=await run(key,action,input);
    if(action==='configure'||action==='login')await f.selection.select(f.key,{switchWindow:true});
    return result;
  };
  await f.send({action:'submitLogin',workspaceKey:f.key,chooseScope:true,remember:false,userId:'fixture',
    password:'synthetic',serverUrl:'https://fixture.invalid/project'});
  assert.equal(f.selection.revision,revision);
  for(const step of ['create','login','scope-save','pull'])assert.equal(f.calls.filter(([name])=>name===step).length,1,step);
  assert.deepEqual(f.errors,[]);
});

test('invalid form stays open, stale or duplicate submits and cancellation never register',async t=>{
  const f=creation(t);
  const {pending,entry}=await f.start();
  await f.send({...entry,id:'old'});
  await f.send({...entry,name:'../bad'});
  await f.send({...entry,sourceMode:'invalid'});
  assert.equal(f.errors.length,2);
  await f.send({...entry,intent:'cancel'});
  assert.equal(await pending,false);
  assert.deepEqual(f.calls,[]);
});

for(const mode of ['svn','database'])test(mode+' scope confirmation after switching projects never saves or starts an update',async t=>{
  const f=creation(t,mode);
  const {pending,entry}=await f.start();
  await f.send(entry);
  assert.equal(await pending,true);
  await f.card.refresh();
  const w=f.card.vscode.window;
  w.showErrorMessage=message=>f.errors.push(message);
  w.createQuickPick=()=>picker(p=>{
    p.selectedItems=p.items;
    f.switchAway();
    p.trigger(p.buttons[1]);
  });
  await f.send({action:'submitLogin',workspaceKey:f.key,chooseScope:true,userId:'fixture',password:'synthetic',
    serverUrl:mode==='database'?'mysql://fixture.invalid:3306/master':'https://fixture.invalid/project'});
  assert.equal(f.calls.filter(([name])=>name==='scope-list').length,1);
  assert.deepEqual(f.calls.filter(([name])=>name==='scope-save' || name==='pull'),[]);
  assert.match(f.errors.at(-1),/项目已变化/);
});

test('plain creation, mismatched receipt and a later switch never auto-select',async t=>{
  for(const scenario of ['plain','identity','switched']){
    const f=creation(t,'api',(workspace,selection)=>{
      if(scenario==='switched')selection.clear();
      if(scenario==='identity')return {ok:true,workspaceKey:workspace.workspaceKey,workspace:{...workspace,root:'different'}};
    });
    const {pending,entry}=await f.start();
    await f.send({...entry,intent:scenario==='plain'?'save':'continue'});
    assert.equal(await pending,true);
    assert.equal(f.selection.key,'');
    assert.equal(f.calls.length,1);
    if(scenario!=='plain')assert.match(f.errors.at(-1),/无需重复创建/);
  }
});

test('a known captcha challenge is visible before manual login and never retries stored credentials',async t=>{
  const f=creation(t);
  const {pending,entry}=await f.start();
  await f.send(entry);await pending;
  const auth=new ApiAuthentication({scopeFor:async()=>({workspaceKey:f.key,serverUrl:'https://fixture.invalid',toolHome:root}),
    store:{read:()=>({userId:'fixture',password:'private'})},invoke:async(_,action)=>{
      if(action==='session')return {authenticated:false};
      f.calls.push(['restore']);
      throw new Error('需要验证码 private');
    }});
  f.api.readProjectSummary=async()=>({settings:{serverUrl:'https://fixture.invalid',systemIds:[],allSystems:false}});
  f.api.run=async(key,action)=>{
    if(action==='captcha'){f.calls.push(['captcha']);return {dataURL:'data:image/png;base64,YQ=='};}
    assert.equal(action,'session');return auth.session(key);
  };
  await f.card.refresh();await f.card.refresh();
  assert.match(f.view.webview.html,/id="captcha"/);
  assert.doesNotMatch(f.view.webview.html,/private/);
  assert.equal(f.calls.filter(([k])=>k==='restore').length,1);
  assert.equal(f.calls.filter(([k])=>k==='captcha').length,1);
});

test('new picker accepts save-only with Enter and disposes after cancel or save',async()=>{
  const events=[];
  for(const cancel of [true,false]) {
    const p=picker(item=>{
      item.selectedItems=[item.items[1]];
      if(cancel)item.cancel();else item.accept();
    });
    await selectScope({vscode:{ThemeIcon,window:{createQuickPick:()=>p}},key:'ws',run:async(key,action)=>{
      if(action==='systems')return {systems:[{systemId:'S',dataSourceId:'D'}],scopeRevision:'v',
        settings:{systemIds:[],dataSourceIds:[],allSystems:false}};
      events.push(action);return {changed:false,scopeRevision:'v'};
    },update:assert.fail});
    assert.equal(p.disposed,true);
  }
  assert.deepEqual(events,['scope-save']);
});
