const assert=require('node:assert/strict');
const test=require('node:test');
const path=require('node:path');
const fs=require('node:fs/promises');
const os=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {SvnVirtualFileSystem}=require('../src/svn/virtual-fs');
const {SvnCatalogTreeProvider}=require('../src/svn/catalog-tree');
const {changeUri}=require('../src/svn/scm-manager');
const {createDatabaseSourceTree}=require('../src/database-source-tree');
const {DatabaseSourceEditor}=require('../src/database-source-editor');
const {registerLegacyProjects}=require('../src/legacy-project');
const {ViewTree,contextCommands}=require('../src/view-tree');
const {createApiNavigation}=require('../src/api/navigation');
const {ApiSourceUI}=require('../src/api/source-ui');
const {quickPickFixture,waitFor}=require('./quick-pick-fixture');

const disposable={dispose(){}};
const vscode={
  EventEmitter:class { event=()=>disposable; fire(){} dispose(){} },
  Uri:{from:fields=>({...fields,toString(){return JSON.stringify(fields);}})},
  TreeItem:class { constructor(label,collapsibleState){Object.assign(this,{label,collapsibleState});} },
  TreeItemCollapsibleState:{Collapsed:1,None:0},
  ThemeIcon:class { constructor(id,color){Object.assign(this,{id,color});} },
  ThemeColor:class { constructor(id){this.id=id;} },
  workspace:{textDocuments:[]},window:{},
};

test('DATABASE checkout opens existing source without creating a workcopy', async () => {
  const workspace={workspaceKey:'projects.fixture',sourceMode:'database',root:'/fixture',databaseCheckout:true,
    checkoutPath:'/fixture/checkout',capabilities:{'workcopy.open':true}};
  const record={sourceType:'procedure',sourceId:'PROC',funId:'run',sourcePath:'procedure/run/source.vm'};
  const item={workspace,record,kind:'legacy-database-object'};
  const calls=[];
  const tree=createDatabaseSourceTree({vscode,getSelected:async()=>workspace,getTool:()=>({toolHome:'/home'}),
    run:async (...args)=>calls.push(args),openCopy:async (selected,chosen)=>calls.push([selected,chosen])});
  await tree.workcopy(item);
  assert.deepEqual(calls,[[workspace,item]]);
});

test('DATABASE checkout loads the requested directory while local change status is pending',async()=>{
    const workspace={workspaceKey:'projects.fixture',sourceMode:'database',root:'/fixture',databaseCheckout:true,index:{ready:true}};
    const record={sourceType:'page',sourceId:'PG',recordId:1,groups:['scope'],sourcePath:'scope/page/PG/raw.json'};
    let finishStatus,statusEvents=0;
    const requests=[];
    const pendingStatus=new Promise(resolve=>{finishStatus=resolve;});
    const tree=createDatabaseSourceTree({vscode,getTool:()=>({toolHome:'/fixture'}),readStatus:()=>pendingStatus,
        onStatusChanged:()=>statusEvents++,async run(_workspace,command,args){
            assert.equal(command,'legacy-source');
            assert.equal(args[0],'catalog');
            if(args.length===1){requests.push('root');return {categories:['page'],exportIndexReady:true,branchCatalog:true};}
            const folders=JSON.parse(args[args.indexOf('--folders')+1]);
            requests.push(folders);
            return folders.length ? {folders:[],items:[record]} : {folders:[{group:'scope',scopeCode:'S'}],items:[]};
        }});
    const [pages]=await tree.children(workspace);
    const [group]=await tree.children(workspace,pages);
    assert.equal(group.modified,false);
    assert.equal((await tree.children(workspace,group))[0].record,record);
    finishStatus([{...record,needsMerge:true}]);
    await tree.loadChanges(workspace);
    const [updated]=await tree.children(workspace,pages);
    assert.equal(updated.conflict,true);
    assert.equal((await tree.children(workspace,updated))[0].conflict,true);
    assert.deepEqual(requests,['root',[],['scope']]);
    assert.equal(statusEvents,1);
});

test('DATABASE PAGE fragments reuse the same checkout version and refresh only changed pages',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'nexus-db-fragments-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const checkoutPath=path.join(root,'checkout');
  const workspace={workspaceKey:'projects.fixture',sourceMode:'database',root,databaseCheckout:true,checkoutPath,index:{ready:true}};
  const calls=[],results=new Map();
  const records=['PG-A','PG-B'].map((sourceId,index)=>({
    sourceType:'page',sourceId,recordId:index+1,sourcePath:`group/page/${sourceId}/raw.json`,
  }));
  for (const record of records) {
    const file=path.join(checkoutPath,record.sourcePath);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,record.sourceId);
    results.set(record.sourceId,{fragments:[{label:record.sourceId,pointer:'/script'}],modifiedPointers:[]});
  }
  const tree=createDatabaseSourceTree({vscode,getTool:()=>({toolHome:root}),async run(_project,_command,[action,_flag,_id,source]){
    assert.equal(action,'fragments');
    const id=source.slice('--source-id='.length);
    calls.push(id);
    return results.get(id);
  }});
  const expand=record=>tree.children(workspace,{kind:'legacy-database-object',workspace,record,label:record.sourceId});
  const [a,b]=records;
  await Promise.all([expand(a),expand(a)]);
  await expand(b);
  await expand(a);
  assert.deepEqual(calls,['PG-A','PG-B']);

  await fs.writeFile(path.join(checkoutPath,a.sourcePath),'modified raw source');
  results.set(a.sourceId,{fragments:[{label:'A changed',pointer:'/script'}],modifiedPointers:['/script']});
  const [,changed]=await expand(a);
  assert.equal(changed.label,'A changed');
  assert.equal(changed.modified,true);
  await expand(b);
  assert.deepEqual(calls,['PG-A','PG-B','PG-A']);

  results.set(a.sourceId,{fragments:[{label:'A changed',pointer:'/script'}],modifiedPointers:[]});
  tree.refreshChanges(workspace.workspaceKey,new Set([a.sourcePath]));
  const [,merged]=await expand(a);
  assert.equal(merged.modified,false);
  await expand(b);
  assert.deepEqual(calls,['PG-A','PG-B','PG-A','PG-A']);

  tree.refresh();
  await expand(b);
  assert.deepEqual(calls,['PG-A','PG-B','PG-A','PG-A','PG-B']);
});

test('DATABASE source sync defers checkout watcher requests and skips files already indexed by sync', async t=>{
  const scenarios=[['project sync',false,false],['node sync',true,false],['failed node sync',true,true]];
  for (const [name,targeted,failed] of scenarios) await t.test(name,async t=>{
    const root=path.resolve('/fixture/project'),checkoutPath=path.join(root,'checkout');
    const workspace={workspaceKey:'projects.fixture',sourceMode:'database',root,databaseCheckout:true,checkoutPath,
      index:{ready:true},capabilities:{'workcopy.open':true}};
    const indexed=path.join(checkoutPath,'group','procedure','indexed','source.vm');
    const external=path.join(checkoutPath,'group','procedure','external','source.vm');
    const events={},calls=[],messages=[],subscriptions=[];
    let releaseSync;
    const heldSync=new Promise(resolve=>{releaseSync=resolve;});
    const host={...vscode,RelativePattern:class {constructor(base,pattern){Object.assign(this,{base,pattern});}},
      scm:{createSourceControl:()=>({inputBox:{},createResourceGroup:()=>({}),dispose(){}})},
      workspace:{...vscode.workspace,createFileSystemWatcher(pattern){
        assert.equal(pattern.base,checkoutPath);
        assert.equal(pattern.pattern,'**/{raw.json,source.vm}');
        return {onDidCreate:handler=>{events.create=handler;},onDidChange:handler=>{events.change=handler;},
          onDidDelete:handler=>{events.delete=handler;},dispose(){}};
      }},window:{showInformationMessage(){},showErrorMessage:assert.fail}};
    const legacy=registerLegacyProjects({vscode:host,context:{subscriptions},getTool:()=>({toolHome:'/fixture'}),
      getSelected:async()=>workspace,sourceTree:{refresh(){}},getOutput:()=>({show(){},append(){},appendLine:line=>messages.push(line)}),
      refreshProjects:()=>legacy.sync(workspace,[workspace]),
      runTool:async command=>{assert.equal(command,'sync-all');calls.push({action:command});await heldSync;return true;},
      processClient:{async request(_tool,command,[action],key,input){
        calls.push({command,action,key,input});
        if(action==='sync-node'){
          await heldSync;
          if(failed)throw new Error('fixture sync failed');
          return {ok:true};
        }
        if(action==='review-workcopies')return {ok:true,items:[]};
        assert.equal(command,'source-direct-edit');
        if(action==='inspect')return {ok:true,files:input.files.map(({path})=>({
          path,ok:true,sourceHash:path===indexed?'already-indexed':'external-edit',indexedHash:'already-indexed',
        }))};
        assert.equal(action,'refresh');
        return {ok:true,files:input.files.map(file=>({...file,ok:true}))};
      }}});
    t.after(()=>{releaseSync();subscriptions.forEach(subscription=>subscription.dispose());});
    await legacy.sync(workspace,[workspace]);
    calls.length=0;
    const running=targeted ? legacy.updateNode(workspace,{workspace,kind:'legacy-database-category',
      sourceType:'procedure',label:'过程函数'}) : legacy.update(workspace);
    await waitFor(()=>calls.length===1);
    for(let batch=0;batch<3;batch++){
      for(let i=0;i<200;i++)events.create({fsPath:path.join(checkoutPath,'group','page',String(i),'raw.json')});
      events.create({fsPath:indexed});
      events.change({fsPath:external});
      await delay(170);
      assert.equal(calls.length,1,'the running sync must own ToolHost');
    }
    assert.match((await legacy.children(workspace))[0].label,/完成后刷新/);
    releaseSync();
    if(failed)await assert.rejects(running,/fixture sync failed/);
    else await running;
    await waitFor(()=>calls.filter(call=>call.action==='review-workcopies').length===(failed?1:2));
    const inspections=calls.filter(call=>call.action==='inspect'),refreshes=calls.filter(call=>call.action==='refresh');
    assert.deepEqual(inspections.map(call=>call.input.files),[[{path:indexed},{path:external}]]);
    assert.deepEqual(refreshes.map(call=>call.input.files),[[{path:external,sourceHash:'external-edit'}]]);
    assert.ok(messages.every(line=>!line.includes('刷新：')));
  });
});

test('SVN expands product code for an opaque workspace key without rewriting the project marker',async()=>{
  const calls=[],marker='@inherit();',body='return 1;';
  const fs=new SvnVirtualFileSystem({vscode,backend:{
    read:async()=>({editable:true,sourceNamespace:'svn:scope',sourceHash:'project',sourcePath:'run.gss',content:marker}),
    pageQuery:async(key,name,input)=>{
      calls.push([key,name,input]);
      return {project:{sourceHash:'project'},product:{sourceHash:'parent'},inheritanceStatus:'ACTIVE',complete:true,
        projectOriginal:{content:marker},productOriginal:{content:body},effective:{content:body},
        segments:[{layer:'project',sourceEnd:0},{layer:'product',start:0,end:body.length},
          {layer:'project',sourceStart:marker.length}]};
    },
  }});
  const uri=fs.uriFor({workspaceKey:'ws_opaque',sourceType:'procedure',sourceId:'PROC',funId:'run',workingCopyId:'root'});
  const result=await fs._load(uri);
  assert.equal(calls[0][0],'ws_opaque');
  assert.equal(calls[0][2].indexedSourceHash,'project');
  assert.equal(result.value.content,body);
  assert.equal(result.inheritance.marker,marker);
  fs.dispose();
});

test('SVN bill types expand directly into named datasource groups with naturally sorted code labels',async()=>{
  const objects=[
    {sourceType:'public',sourceName:'bill-types.json',sourceId:'root:bill-types',sourcePath:'public/bill-types.json',referenceCategory:'bill-type'},
    {sourceType:'procedure',sourceId:'P',treeScopeId:'D1',treePath:['国际贸易','package'],sourcePath:'datasources/D1/procedures/package/save.gss'},
  ];
  const provider=new SvnCatalogTreeProvider({vscode,listSvnWorkspaces:async()=>[{workspaceKey:'ws',displayName:'test'}],
    backend:{catalog:async()=>({objects}),fragments:async()=>({fragments:[
      {label:'后项',code:'B10',jsonPointer:'/comps/0',dataSourceId:'D1',scriptType:'json'},
      {label:'前项',code:'B2',jsonPointer:'/comps/1',dataSourceId:'D1',scriptType:'json'},
    ]})}});
  const [workspace]=await provider.getChildren();
  const category=(await provider.getChildren(workspace)).find(item=>item.category==='bill-type');
  const [group]=await provider.getChildren(category);
  assert.equal(group.label,'贸易系统');
  assert.equal(provider.getTreeItem(group).guthonCode,'D1');
  assert.deepEqual(group.children.map(item=>item.label),['前项','后项']);
  assert.equal(provider.getTreeItem(group.children[0]).guthonCode,'B2');
  assert.equal(group.children[0].command.arguments[0].sourcePath,'public/bill-types.json');
  const procedure={...objects[1],funId:'save',sourceName:'保存基础数据'};
  const leaf=provider.getTreeItem({kind:'source',object:procedure});
  assert.equal(leaf.label,'save');
  assert.equal(leaf.guthonCode,'保存基础数据');
  provider.dispose();
});

test('legacy trees use the current project datasource ID and place unmapped subsystems last',async()=>{
  const navigationGroups={dataSourceIdsBySystem:{'sys-z':'0001','sys-a':'0007'}};
  const objects=['sys-a','sys-custom','sys-z'].map((id,index)=>({
    sourceType:'page',sourceId:`PAGE-${index}`,treeScopeId:id,treePath:[id],sourcePath:`systems/${id}/pages/x.json`,
  }));
  const provider=new SvnCatalogTreeProvider({vscode,listSvnWorkspaces:async()=>[{workspaceKey:'ws',displayName:'test'}],
    backend:{catalog:async()=>({objects,navigationGroups})}});
  const [svn]=await provider.getChildren();
  const [pages]=await provider.getChildren(svn);
  assert.deepEqual((await provider.getChildren(pages)).map(node=>node.code),['sys-z','sys-a','sys-custom']);
  provider.dispose();

  const db={workspaceKey:'ws-db',index:{ready:true}};
  const dbTree=createDatabaseSourceTree({vscode,getTool:()=>({toolHome:'/test'}),run:async(_ws,_command,args)=>
    args[0]==='local-changes' ? {items:[]} : args.length===1 ? {categories:['procedure'],exportIndexReady:true,navigationGroups} : {items:['0007','0001','0002'].map(id=>({
      sourceType:'procedure',sourceId:`FUNC-${id}`,scopeCode:id,groups:[id],sourcePath:`${id}/source.vm`,
    }))}});
  const [procedures]=await dbTree.children(db);
  assert.deepEqual((await dbTree.children(db,procedures)).map(node=>node.code),['0001','0002','0007']);
  const leaf={kind:'legacy-database-object',label:'查询往来单位列表',workspace:db,
    record:{sourceType:'procedure',sourceId:'PROC',funId:'queryCompany'}};
  assert.equal(dbTree.treeItem(leaf).label,'queryCompany');
  assert.equal(dbTree.treeItem(leaf).guthonCode,'查询往来单位列表');
  assert.equal(dbTree.treeItem({...leaf,label:'queryCompany'}).guthonCode,undefined);
});

test('a source group filter stays within the selected branch in API, SVN and DATABASE',async t=>{
    for(const sourceMode of ['api','svn','database','svn-index']) await t.test(sourceMode,async t=>{
        const workspace={workspaceKey:'projects.fixture',name:'筛选夹具',sourceMode:sourceMode==='svn-index'?'svn':sourceMode,
            executionReady:true,index:{ready:true},
            ...(sourceMode==='svn'?{checkoutLayout:'manifest-working-copies',scopeManifestReady:true,capabilities:{'svn.browse':true}}:{})};
        const records=[['0001','first-hit'],['0001','other'],['0002','second-hit']].map(([id,name])=>({
            sourceType:'procedure',sourceId:name.toUpperCase(),funId:name,sourcePath:`datasources/${id}/procedures/${name}.gss`,
            scopeCode:id,groups:[id+'_同名分组'],treeScopeId:id,treePath:['同名分组'],
        }));
        const page={sourceType:'page',sourceId:'PAGE-HIT',sourcePath:'systems/S1/pages/page-hit.gss'};
        const context={subscriptions:[]},commands=new Map(),prompts=[];
        let input=' HiT.GsS ';
        const host={...vscode,commands:{registerCommand:(id,handler)=>(commands.set(id,handler),disposable)},
            window:{showInputBox:async options=>{prompts.push(options);return input;},showErrorMessage:assert.fail},
            workspace:{...vscode.workspace,onDidOpenTextDocument:()=>disposable,onDidChangeTextDocument:()=>disposable,
                onDidCloseTextDocument:()=>disposable},
            languages:{createDiagnosticCollection:()=>disposable,registerCompletionItemProvider:()=>disposable}};
        const getSelected=async()=>workspace,getTool=()=>({toolHome:'/fixture'});
        const run=async()=>({objects:[...records,page].map(item=>({...item,path:item.sourcePath})),
            project:{dataSources:['0001','0002'].map(dataSourceId=>({dataSourceId,dataSourceName:'同名分组'}))}});
        const ui=new ApiSourceUI({vscode:host,run});
        ui.treeView={};
        const legacy=registerLegacyProjects({vscode:host,context,getTool,getSelected,sourceTree:ui,
            processClient:{async request(_tool,command,args,key){
                assert.equal(key,workspace.workspaceKey);
                if(command==='svn')return {ok:true,objects:[...records,page]};
                if(args[0]==='local-changes')return {ok:true,items:[]};
                assert.equal(args[0],'catalog');
                if(args.length===1)return {ok:true,categories:['page','procedure'],exportIndexReady:true};
                if(args[2]==='page')return {ok:true,items:[page]};
                if(sourceMode==='svn-index' && args[4]==='0')return {ok:true,items:[records[1]],next:23};
                return {ok:true,items:sourceMode==='svn-index'?[records[0],records[2]]:records};
            }}});
        createApiNavigation({vscode:host,context,api:{sourceTree:ui},selectWorkspace:async key=>{
            assert.ok(!key || key===workspace.workspaceKey);
            return workspace;
        },getTool});
        t.after(()=>[ui,...context.subscriptions].forEach(subscription=>subscription.dispose()));
        ui.syncWorkspaces([workspace]);
        ui.setSelectedWorkspace(sourceMode==='api'?workspace.workspaceKey:'');
        ui.setProjectPresentation(workspace,undefined,legacy);

        const label=node=>(node.svnNode || node).label;
        const procedures=nodes=>nodes.find(node=>label(node)==='过程函数');
        const category=procedures(await ui.getChildren());
        const target=sourceMode==='svn-index'?category:(await ui.getChildren(category))[0];
        const action=contextCommands('gushenCompletion.sourceView',ui.getTreeItem(target).contextValue,host)
            .find(item=>item.label==='筛选此节点源码');
        let expanded=false;
        ui.treeView.selection=[target];
        ui.treeView.setExpanded=value=>{expanded=value;};
        await commands.get(action.command)(target);
        assert.equal(expanded,true);
        assert.match(prompts[0].title,/过程函数/);
        assert.match(ui.treeView.message,/HiT\.GsS/);
        const categories=await ui.getChildren();
        assert.deepEqual(categories.map(label),['过程函数']);
        const children=await ui.getChildren(categories[0]);
        if(sourceMode==='svn-index') {
            assert.deepEqual(children.map(label),['first-hit','second-hit']);
        } else {
            assert.equal(children.length,1);
            const hits=await ui.getChildren(children[0]);
            assert.equal(hits.length,1);
            assert.match(label(hits[0]),/first-hit/);
        }
        if(sourceMode==='api')await assert.rejects(ui.revealSource(workspace.workspaceKey,records[2].sourcePath),/源码被当前过滤条件隐藏/);
        input=undefined;
        await commands.get(action.command)(target);
        assert.equal((await ui.getChildren()).length,1);
        if(sourceMode!=='svn-index') {
            input='hit.gss';
            await commands.get('gushenCompletion.filterApiSources')();
            assert.equal(prompts.at(-1).value,'HiT.GsS');
            const all=await ui.getChildren();
            assert.deepEqual(all.map(label),['页面','过程函数']);
            assert.equal((await ui.getChildren(procedures(all))).length,2);
        }
        await commands.get('gushenCompletion.clearApiSourceFilter')();
        assert.equal(ui.treeView.message,undefined);
        assert.ok((await ui.getChildren()).some(node=>label(node)==='页面'));
    });
});

test('legacy SCM navigation reveals the exact indexed PAGE and uses its source tree editor',async t=>{
    for(const sourceMode of ['svn','database']) await t.test(sourceMode,async t=>{
        const database=sourceMode==='database';
        const workspace={workspaceKey:'projects.fixture',sourceMode,displayName:'导航夹具',executionReady:true,index:{ready:true},
            capabilities:{'workcopy.open':database,'svn.browse':!database},
            ...(database ? {databaseCheckout:true,checkoutPath:'/fixture/checkout'} : {
                checkoutLayout:'manifest-working-copies',scopeManifestReady:true,workingCopies:[{id:'systems'}],
            })};
        const records=['PG-1','PG-2'].map((sourceId,index)=>({sourceId,sourceType:'page',
            recordId:index+1,sourcePath:`menus/${sourceId}/raw.json`,name:'同名页面',groups:['采购'],sourceHash:`hash-${index}`,
            sourceName:'同名页面',treePath:['采购'],workingCopyId:'systems-local',fragments:null,
        }));
        const target=records[1],commands=[],context={subscriptions:[]};
        const groups=new Map();
        const host={...vscode,window:{registerWebviewViewProvider:()=>disposable,showErrorMessage:assert.fail},
            commands:{executeCommand:async(command,...args)=>{if(command!=='setContext')commands.push([command,...args]);}},
            scm:{createSourceControl:()=>({inputBox:{},dispose(){},createResourceGroup(id){
                const group={resourceStates:[]};groups.set(id,group);return group;
            }})}};
        const ui=new ApiSourceUI({vscode:host,run:()=>assert.fail('legacy navigation used the API')});
        const legacy=registerLegacyProjects({vscode:host,context,sourceTree:ui,getSelected:async()=>workspace,
            getTool:()=>({toolHome:'/fixture'}),processClient:{async request(_tool,command,args,key){
                assert.equal(key,workspace.workspaceKey);
                if(command==='svn') {
                    assert.deepEqual(args,['catalog']);
                    return {ok:true,objects:records};
                }
                if(['review-workcopies','local-changes'].includes(args[0]))return {ok:true,items:[target]};
                assert.equal(args[0],'catalog');
                return args.length===1 ? {ok:true,categories:['page'],exportIndexReady:true} : {ok:true,items:records};
            }}});
        const view=new ViewTree({vscode:host,id:'gushenCompletion.sourceView',title:'项目源码',
            extensionPath:path.resolve(__dirname,'..'),provider:ui});
        ui.treeView=view;
        t.after(()=>[view,ui,...context.subscriptions].forEach(subscription=>subscription.dispose()));
        await legacy.sync(workspace,[workspace]);
        ui.setSelectedWorkspace('');
        ui.setProjectPresentation(workspace,undefined,legacy);
        view.resolveWebviewView({show(){},onDidDispose(){},webview:{onDidReceiveMessage:()=>disposable,postMessage:async()=>true}});
        await view.receive({type:'ready'});
        ui.setFilter(workspace.workspaceKey,'PG-2');
        if(database) {
            const row=groups.get('database-changes').resourceStates[0];
            await legacy.databaseScmAction('stage',[row]);
            await legacy.databaseScmAction('open',[groups.get('database-staged').resourceStates[0]]);
            assert.equal(commands[0][0],'gushenCompletion.openLegacyDocument');
            assert.equal(commands[0][1].record.sourceId,target.sourceId);
            assert.equal(view.selection[0].record.sourcePath,target.sourcePath);
        } else {
            const uri=changeUri(vscode,workspace.workspaceKey,{...target,path:target.sourcePath,
                workingCopyId:'systems',sourceWorkingCopyId:target.workingCopyId});
            await legacy.openSvnChange(workspace,target.sourcePath,new URLSearchParams(uri.query));
            assert.equal(commands[0][0],'gushenCompletion.openLocalPageEditor');
            assert.equal(commands[0][1].object.workingCopyId,target.workingCopyId);
            assert.equal(view.selection[0].svnNode.object.sourcePath,target.sourcePath);
        }
        assert.equal(ui.filters.get(workspace.workspaceKey).text,'PG-2');
        assert.equal(commands.length,1);
    });
});

test('DATABASE tree and search open pages and fragments in the corresponding Nexus editor',async t=>{
  const workspace={workspaceKey:'ws-db',sourceMode:'database',root:'/fixture/project',
    workcopyDir:'/fixture/project/source/workcopy',index:{ready:true},capabilities:{'workcopy.open':true}};
  const records=['PG-Service','PG-Form'].map((sourceId,index)=>({
    sourceId,sourceType:'page',sourcePath:`page/${sourceId}/raw.json`,recordId:index+1,
  }));
  const buttons='/views/rows/0/component/buttons';
  const fragments=[
    {pointer:buttons+'/0/serviceEvents/afterSaveScript',content:'#set($enabled = true)\n#return($enabled)',language:'guthon-gss',extension:'.gss',line:2},
    {pointer:buttons+'/0/pageEvents/clickScript',content:'const enabled = true;\nreturn enabled;',language:'javascript',extension:'.js',line:2},
    {pointer:'/views/rows/0/component/sql',content:'SELECT\n  1 AS enabled',language:'sql',extension:'.sql',line:2},
    {pointer:buttons,content:'[{"name":"enabled"}]',language:'json',extension:'.json'},
  ];
  const procedure={sourceId:'PROC-Save',sourceType:'procedure',funId:'save',name:'保存',
    sourcePath:'procedure/save/source.vm',recordId:3};
  const procedureHit={...procedure,sourceLayer:'workcopy',workcopyPath:procedure.sourcePath,line:2,excerpt:'local'};
  const projectionHit={...records[1],pointer:fragments[0].pointer,sourceLayer:'workcopy',
    workcopyPath:'page/PG-Form/scripts/afterSaveScript.vm',line:2,excerpt:'standalone'};
  const cssHit={sourceId:'30',sourceType:'system-script',name:'CSS',exportKey:'css',
    sourcePath:'System/scripts/30-style/source.css',sourceLayer:'workcopy',
    workcopyPath:'System/scripts/30-style/source.css',line:2,excerpt:'local-css'};
  const subscriptions=[],requests=[],opened=[],documents=[],selections=[];
  let databaseFs,picker;
  const host={...vscode,Uri:{...vscode.Uri,file:fsPath=>({fsPath})},ViewColumn:{Active:1},
    Range:class {constructor(start){this.start=start;}},
    workspace:{textDocuments:documents,onDidChangeTextDocument:()=>disposable,
      registerFileSystemProvider(scheme,provider){
        if (scheme==='guthon-database-edit') databaseFs=provider;
        return disposable;
      },
      async openTextDocument(uri){
        assert.equal(uri.scheme,'guthon-database-edit');
        const text=String(await databaseFs.readFile(uri));
        const doc={uri,lineCount:text.split('\n').length,text};
        documents.push(doc);
        return doc;
      }},
    window:{createQuickPick:()=>picker.picker,showErrorMessage:assert.fail,
      async showTextDocument(doc,options){opened.push(doc);selections.push(options.selection?.start);},
      createWebviewPanel(viewType){
        const panel={viewType,reveal(){},onDidDispose(){},dispose(){},webview:{
          onDidReceiveMessage(){},postMessage:async()=>true,asWebviewUri:uri=>uri.fsPath,
        }};
        opened.push(panel);
        return panel;
      }}};
  const legacy=registerLegacyProjects({
    vscode:host,context:{subscriptions,extensionPath:'/fixture/extension',workspaceState:{get(){}}},
    getTool:()=>({toolHome:'/fixture'}),getSelected:async()=>workspace,getWorkspaces:async()=>[workspace],
    sourceTree:{refresh(){},openReadonly(key,path,content,line){
        opened.push({key,path,text:content,line});
    }},processClient:{async request(_tool,command,args,key,input){
      assert.equal(command,'legacy-source');
      assert.equal(key,workspace.workspaceKey);
      const ok={ok:true};
      if (args[0]==='local-changes') return {...ok,items:[]};
      if (args[0]==='catalog') return args.length===1
        ? {...ok,categories:['page'],exportIndexReady:true} : {...ok,items:records};
      if (args[0]==='search') return {...ok,items:({
        '--keyword=PG-Service':[records[0]],
        '--keyword=local':[procedureHit,{...procedure,line:2}],
        '--keyword=standalone':[projectionHit],
        '--keyword=local-css':[cssHit],
      })[args[1]] || fragments.map(({pointer,line})=>({...records[1],pointer,line,excerpt:'enabled'}))};
      if (args[0]==='read') {
        if (args.includes('--export-key')) {
          assert.deepEqual(args,['read','--export-key','css','--workcopy-path='+cssHit.workcopyPath]);
          return {...ok,content:'body {\n  color: red;\n}',language:'css'};
        }
        assert.deepEqual(args,['read','--record-id','2','--source-id=PG-Form','--pointer='+projectionHit.pointer,
          '--workcopy-path='+projectionHit.workcopyPath]);
        return {...ok,content:'#set($enabled = true)\n#return(standalone)',language:'guthon-gss'};
      }
      requests.push({action:args[0],input});
      if (input.sourceId===procedure.sourceId)
        return {...ok,content:'#set($value = true)\n#return(local)',editable:true,language:'guthon-gss'};
      if (input.resolveDefaultFragment) return {...ok,defaultFragment:input.sourceId==='PG-Service'
        ? {pointer:'/compScript',language:'guthon-gss'} : null};
      if (input.pointer==='/compScript') return {...ok,content:'#return(true)',editable:true,language:'guthon-gss'};
      const fragment=fragments.find(({pointer})=>pointer===input.pointer);
      if (fragment) return {...ok,content:fragment.content,language:fragment.language,editable:true};
      assert.equal(input.sourceId,'PG-Form');
      assert.equal(input.design,true);
      const snapshot={...ok,sourcePath:input.sourcePath,sourceHash:'form'};
      if (args[0]==='edit-comparison') return {...snapshot,available:false};
      return {...snapshot,editable:true,sourceText:JSON.stringify({pageId:input.sourceId}),
        model:{pageId:input.sourceId,collections:[],nodes:[]}};
    }},
  });
  t.after(()=>subscriptions.forEach(subscription=>subscription.dispose()));
  const [pages]=await legacy.children(workspace);
  const [form,service]=await legacy.children(workspace,pages);
  await legacy.openLocal(legacy.treeItem(service).command.arguments[0]);
  assert.equal(opened.length,1);
  assert.match(opened[0].uri.path,/\.gss$/);
  assert.equal(opened[0].text,'#return(true)');
  assert.deepEqual(requests.map(({input})=>input.pointer || input.resolveDefaultFragment),[true,'/compScript']);

  await legacy.openLocal(legacy.treeItem(form).command.arguments[0]);
  assert.equal(opened.length,2);
  assert.equal(opened[1].viewType,'guthon.pageEditor');
  assert.match(opened[1].title,/PG-Form.*本地页面/);

  async function chooseSearchResult(keyword,index,description) {
    picker=quickPickFixture();
    const pending=legacy.action(workspace,'search');
    picker.input(keyword);
    await waitFor(()=>!picker.picker.busy && picker.picker.items.length>index);
    assert.equal(picker.picker.items[index].description,description);
    picker.accept(index);
    return pending;
  }
  await chooseSearchResult('PG-Service',0,records[0].sourcePath);
  assert.equal(opened.at(-1).uri.toString(),opened[0].uri.toString());
  const firstScriptRequest=requests.length;
  for (const [index,fragment] of fragments.entries()) {
    await chooseSearchResult('enabled',index,fragment.pointer);
    const {uri,text}=opened.at(-1);
    assert.equal(uri.scheme,'guthon-database-edit');
    assert.equal(path.extname(uri.path),fragment.extension);
    assert.equal(text,fragment.content);
    assert.equal(selections.at(-1),fragment.line===2 ? 1 : undefined);
  }
  assert.deepEqual(requests.slice(firstScriptRequest).map(({action,input})=>[action,input.pointer]),
    fragments.map(({pointer})=>['edit-read',pointer]));

    await chooseSearchResult('local',0,'Workcopy · '+procedure.sourcePath);
    const workcopyEditor=opened.at(-1);
    assert.equal(workcopyEditor.uri.scheme,'guthon-database-edit');
    assert.equal(workcopyEditor.uri.authority,workspace.workspaceKey);
    assert.equal(workcopyEditor.text,'#set($value = true)\n#return(local)');
    assert.equal(selections.at(-1),1);
    await chooseSearchResult('local',1,procedure.sourcePath);
    assert.equal(opened.at(-1).uri.toString(),workcopyEditor.uri.toString());
    assert.equal(selections.at(-1),1);

    await chooseSearchResult('standalone',0,'Workcopy · '+projectionHit.pointer);
    assert.match(opened.at(-1).path,/^database\/workcopy\/.+\.gss$/);
    assert.match(opened.at(-1).text,/#return\(standalone\)/);
    assert.equal(opened.at(-1).line,2);
    await chooseSearchResult('local-css',0,'Workcopy · '+cssHit.sourcePath);
    assert.match(opened.at(-1).path,/^database\/workcopy\/.+\.css$/);
    assert.match(opened.at(-1).text,/color: red/);
    assert.equal(opened.at(-1).line,2);
});

test('project source refresh rereads DATABASE Workcopy changes without watcher events',async t=>{
  const workspace={workspaceKey:'ws-db',sourceMode:'database',index:{ready:true},capabilities:{'workcopy.open':true}};
  const record={sourceType:'page',sourceId:'PG-A',sourcePath:'group/page/PG-A/raw.json',groups:['group']};
  const context={subscriptions:[],workspaceState:{get(){}}};
  const commands=new Map();
  const host={...vscode,commands:{registerCommand:(id,handler)=>(commands.set(id,handler),disposable)},
    window:{registerWebviewViewProvider:()=>disposable,showErrorMessage:assert.fail},
    workspace:{...vscode.workspace,onDidOpenTextDocument:()=>disposable,onDidChangeTextDocument:()=>disposable,
      onDidCloseTextDocument:()=>disposable},
    languages:{createDiagnosticCollection:()=>disposable,registerCompletionItemProvider:()=>disposable}};
  let changed=false,conflict=false,rows,render;
  const sourceTree={refresh(){render=view.render();},updateScm(){assert.fail('DATABASE used API status');}};
  const getSelected=async()=>workspace,getTool=()=>({toolHome:'/fixture'});
  const legacy=registerLegacyProjects({vscode:host,context,getTool,getSelected,sourceTree,
    processClient:{async request(_tool,command,args,key){
      assert.equal(command,'legacy-source');
      assert.equal(key,workspace.workspaceKey);
      if(args[0]==='local-changes')return {ok:true,items:changed?[{...record,needsMerge:conflict}]:[]};
      if(args[0]==='fragments')return {ok:true,fragments:[{label:'修改',pointer:'/a'},{label:'原文',pointer:'/b'}],modifiedPointers:changed?['/a']:[]};
      assert.equal(args[0],'catalog');
      return args.length===1?{ok:true,categories:['page'],exportIndexReady:true}
        :{ok:true,items:[record,{...record,sourceId:'PG-B',pageType:'0',sourcePath:'group/page/PG-B/raw.json'}]};
    }}});
  createApiNavigation({vscode:host,context,api:{sourceTree},selectWorkspace:getSelected,getTool,legacyAction:legacy.action});
  const refresh=commands.get('gushenCompletion.refreshAllApiSources');
  const [category]=await legacy.children(workspace);
  const [group]=await legacy.children(workspace,category);
  const [page]=await legacy.children(workspace,group);
  await assert.rejects(legacy.updateNode(workspace,page),/在源码分类、目录或过程包上同步/);
  const [,fragment]=await legacy.children(workspace,page);
  const view=new ViewTree({vscode:host,
    id:'gushenCompletion.sourceView',title:'项目源码',extensionPath:path.resolve(__dirname,'..'),provider:{
      getChildren:item=>legacy.children(workspace,item),getTreeItem:legacy.treeItem,getParent:item=>item.parent,
    }});
  t.after(()=>[view,...context.subscriptions].forEach(subscription=>subscription.dispose()));
  view.resolveWebviewView({show(){},onDidDispose(){},webview:{onDidReceiveMessage:()=>disposable,
    postMessage:async message=>{rows=message.rows;}}});
  await view.receive({type:'ready'});
  await view.reveal(fragment);
  assert.ok(rows.every(row=>!row.description));
  assert.equal(rows.find(row=>row.label==='PG-A')?.icon,'layout');
  assert.equal(rows.find(row=>row.label==='PG-B')?.icon,'symbol-event');
  changed=true;
  await refresh();
  await render;
  assert.deepEqual(rows.filter(row=>row.description==='M · 本地修改').map(row=>row.label),['页面','group','PG-A','修改']);
  assert.deepEqual(rows.filter(row=>row.color==='gitDecoration.modifiedResourceForeground').map(row=>row.label),['页面','group','PG-A','修改']);
  for(const name of ['查看原始 JSON','PG-B','原文'])assert.equal(rows.find(row=>row.label===name)?.description,'');
  conflict=true;
  await refresh();
  await render;
  assert.deepEqual(rows.filter(row=>row.color==='gitDecoration.conflictingResourceForeground').map(row=>row.label),['页面','group','PG-A']);
  assert.equal(rows.find(row=>row.label==='PG-A')?.description,'C · 本地和谷神均有改动');
  const conflicted=view.nodes.get(rows.find(row=>row.label==='PG-A').id).item;
  assert.equal(contextCommands('gushenCompletion.sourceView',conflicted.contextValue,host)[0].label,'处理 DATABASE 源码冲突');
  changed=false;
  await refresh();
  await render;
  assert.ok(rows.every(row=>!row.description && row.color!=='gitDecoration.modifiedResourceForeground'));
  assert.ok(rows.some(row=>row.label==='修改'));
});

test('SVN source refresh reads local status and projects its decoration into the source Webview rows',async t=>{
  const workspace={workspaceKey:'ws-svn',sourceMode:'svn',checkoutLayout:'manifest-working-copies',
    scopeManifestReady:true,workingCopies:[{id:'root'}],capabilities:{'svn.browse':true,'svn.status':true}};
  const sourcePath='systems/S1/pages/page.json';
  const context={subscriptions:[],workspaceState:{get(){}}};
  let changes=[];
  const commands=[];
  const host={...vscode,window:{showErrorMessage:assert.fail,showQuickPick:async options=>options[0]},
    Uri:{...vscode.Uri,file:fsPath=>({fsPath})},commands:{executeCommand:(...args)=>commands.push(args)},
    FileDecoration:class {constructor(badge,tooltip,color){Object.assign(this,{badge,tooltip,color});}},
    scm:{createSourceControl:()=>({inputBox:{},createResourceGroup:()=>({dispose(){}}),dispose(){}})}};
  const legacy=registerLegacyProjects({vscode:host,context,getTool:()=>({toolHome:'/fixture'}),
    getSelected:async()=>workspace,sourceTree:{refresh(){}},
    processClient:{async request(_tool,command,args,key){
      assert.equal(command,'svn');
      assert.equal(key,workspace.workspaceKey);
      if(args[0]==='catalog')return {ok:true,objects:[
        {sourceType:'page',sourceId:'PG-A',sourcePath,treeScopeId:'S1',treePath:['S1']},
      ]};
      if(args[0]==='conflict') {
          assert.deepEqual(args,['conflict','--path',sourcePath]);
          return {ok:true,basePath:'/base',input1Path:'/local',input2Path:'/remote',resultPath:'/result'};
      }
      assert.deepEqual(args,['scm-status']);
      return {ok:true,changes,workingCopies:workspace.workingCopies};
    }}});
  t.after(()=>context.subscriptions.forEach(subscription=>subscription.dispose()));
  const [clean]=await legacy.children(workspace);
  assert.equal(legacy.treeItem(clean).description,'1');
  changes=[{path:sourcePath,state:'EXTERNAL_MODIFIED'}];
  await legacy.action(workspace,'refresh-source-view');
  const [modified]=await legacy.children(workspace);
  const node=legacy.treeItem(modified);
  assert.equal(node.description,'M · SVN 本地修改 · 1');
  assert.equal(node.iconPath.color.id,'gitDecoration.modifiedResourceForeground');
  changes=[{path:sourcePath,state:'CONFLICT',conflictKind:'text'}];
  await legacy.action(workspace,'refresh-source-view');
  const [category]=await legacy.children(workspace);
  const [group]=await legacy.children(workspace,category);
  const [page]=await legacy.children(workspace,group);
  const menu=contextCommands('gushenCompletion.sourceView',legacy.treeItem(page).contextValue,host);
  assert.equal(menu[0].label,'处理 SVN 源码冲突');
  await assert.rejects(legacy.updateNode(workspace,page),/在源码分类、目录或过程包上同步/);
  await legacy.resolveSvnSourceConflict(page);
  assert.equal(commands[0][0],'_open.mergeEditor');
  assert.equal(commands[0][1].output.fsPath,'/result');
});

test('DATABASE virtual text editor highlights saved changes and preserves unsaved input on refresh',async t=>{
  const contents='first\nchanged\nlast', ranges=new Map();
  let content=contents,lineChanges=[{kind:'replace',start:1,end:2},{kind:'delete',start:3,end:3}];
  let document, tabsChanged;
  const group={viewColumn:1};
  const editor={viewColumn:1,get document(){return document;},setDecorations(style,value){ranges.set(style.borderColor.id,value);}};
  const host={...vscode,Range:class {constructor(start,_a,end){Object.assign(this,{start,end});}},
    FileChangeType:{Changed:1},workspace:{textDocuments:[],async openTextDocument(uri){
      document={uri,lineCount:3,getText:()=>contents,isDirty:false};this.textDocuments=[document];return document;
    }},window:{visibleTextEditors:[editor],tabGroups:{all:[group],onDidChangeTabs(listener){
      tabsChanged=listener;return {dispose(){}};
    }},createTextEditorDecorationType:style=>({...style,dispose(){}}),
      async showTextDocument(){return editor;}}};
  let reads=0;
  const provider=new DatabaseSourceEditor({vscode:host,getTool:()=>({toolHome:'/fixture'}),
    request:async()=>{reads++;return {content,lineChanges,editable:true,language:'guthon-gss'};},onSave(){}});
  t.after(()=>provider.dispose());
  const identity={workspaceKey:'ws',sourcePath:'group/source.vm',sourceType:'procedure'};
  const [opened,linked]=await Promise.all([provider.open(identity),provider.uriFor(identity)]);
  assert.equal(opened,linked);
  assert.equal(reads,1);
  assert.deepEqual(ranges.get('editorGutter.modifiedBackground').map(({start,end})=>[start,end]),[[1,1]]);
  assert.deepEqual(ranges.get('editorGutter.deletedBackground').map(({start,end})=>[start,end]),[[2,2]]);
  group.activeTab={input:{original:{},modified:document.uri}};
  tabsChanged();
  assert.deepEqual(ranges.get('editorGutter.modifiedBackground'),[]);
  assert.deepEqual(ranges.get('editorGutter.deletedBackground'),[]);
  group.activeTab={input:{uri:document.uri}};
  tabsChanged();
  assert.equal(ranges.get('editorGutter.deletedBackground').length,1);
  document.isDirty=true;
  content='external';lineChanges=[];
  await provider.refresh('ws',new Set([identity.sourcePath]),assert.fail);
  assert.equal(String(await provider.readFile(document.uri)),contents);
  document.isDirty=false;
  await provider.refresh('ws',new Set([identity.sourcePath]),assert.fail);
  assert.equal(String(await provider.readFile(document.uri)),content);
  assert.deepEqual(ranges.get('editorGutter.modifiedBackground'),[]);
});
