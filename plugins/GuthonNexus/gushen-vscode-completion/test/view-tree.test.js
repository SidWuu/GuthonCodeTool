const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const vm=require('node:vm');
const {ViewTree,contextCommands}=require('../src/view-tree');

test('source view reveal expands its original ancestors and dispatches context actions on the actual node',async()=>{
  const folder={label:'过程函数'},leaf={label:'fixture',key:'project-a',object:{path:'test.gss'}};
  const provider={
    getChildren:async node=>node===folder?[leaf]:node?[]:[folder],
    getParent:node=>node===leaf?folder:undefined,
    getTreeItem:node=>({label:node.label,collapsibleState:node===folder?1:0,contextValue:node===leaf?'guthonApi.procedure':undefined}),
  };
  const messages=[],calls=[];
  const disposable={dispose(){}};
  const vscode={window:{registerWebviewViewProvider:()=>disposable},commands:{executeCommand:async(...args)=>calls.push(args)}};
  const tree=new ViewTree({vscode,id:'gushenCompletion.sourceView',provider,title:'项目源码',
    extensionPath:path.resolve(__dirname,'..')});
  const webview={onDidReceiveMessage:()=>disposable,postMessage:async message=>messages.push(message)};
  const view={webview,onDidDispose(){},show:preserve=>calls.push(['show',preserve])};
  tree.resolveWebviewView(view);
  tree.title='项目源码 · 项目甲';
  assert.equal(view.description,'项目甲');
  await tree.receive({type:'ready'});
  assert.deepEqual(messages.at(-1).rows.map(row=>row.label),['过程函数']);
  await tree.reveal(leaf,{focus:true});
  const {generation,rows,reveal}=messages.at(-1);
  assert(!webview.html.includes('<header'));
  assert(!webview.html.includes('role="toolbar"'));
  assert.equal(rows[1].id,reveal);
  assert.equal(rows[1].parentId,rows[0].id);
  assert.equal(tree.selection[0],leaf);
  await tree.receive({type:'menu',generation,id:reveal});
  assert(messages.at(-1).items.some(item=>item.command==='gushenCompletion.showApiReferences'));
  await tree.receive({type:'context',generation,id:reveal,command:'gushenCompletion.showApiReferences'});
  await tree.receive({type:'context',generation,id:reveal,command:'gushenCompletion.deleteWorkspace'});
  assert.deepEqual(calls,[['show',false],['gushenCompletion.showApiReferences',leaf]]);
  await tree.collapseAll();
  assert.deepEqual(messages.at(-1).rows.map(row=>row.label),['过程函数']);
  await tree.reveal(leaf,{focus:false});
  assert.equal(tree.selection[0],leaf);
  tree.setScope('project-b');
  await tree.receive({type:'context',generation,id:reveal,command:'gushenCompletion.showApiReferences'});
  assert.equal(calls.length,3);
  tree.title='项目源码';
  assert.equal(view.description,undefined);
  tree.dispose();
});

test('first open and expand clicks survive a tree refresh until the new view is presented',async()=>{
  const page={label:'PAGE', key:'project-a', object:{path:'page/raw.json'}};
  const procedure={label:'过程函数', key:'project-a', object:{path:'procedure/source.vm'}};
  const fragment={label:'脚本'};
  const calls=[],messages=[];
  const disposable={dispose(){}};
  let release,hold=false,rendered;
  const tree=new ViewTree({
    vscode:{window:{registerWebviewViewProvider:()=>disposable},commands:{executeCommand:async(...args)=>calls.push(args)}},
    id:'gushenCompletion.sourceView',title:'项目源码',extensionPath:path.resolve(__dirname,'..'),
    provider:{
      getChildren:async item=>item===page?[fragment]:item?[]:[page,procedure],
      getTreeItem:item=>({label:item.label,collapsibleState:item===page?1:0,
        ...(item===procedure?{command:{command:'openProcedure',arguments:[item]}}:{})}),
    },
  });
  tree.resolveWebviewView({onDidDispose(){},webview:{onDidReceiveMessage:()=>disposable,async postMessage(message){
    if(hold){
      hold=false;
      rendered();
      await new Promise(resolve=>{release=resolve;});
    }
    messages.push(message);
  }}});
  tree.setScope('project-a');
  await tree.receive({type:'ready'});
  const previous=messages.at(-1);
  const queued=new Promise(resolve=>{rendered=resolve;});
  hold=true;
  const refreshing=tree.render();
  await queued;
  const {generation,rows}=previous;
  await tree.receive({type:'open',generation,id:rows[1].id});
  assert.deepEqual(calls,[['openProcedure',procedure]]);
  await tree.receive({type:'toggle',generation,id:rows[0].id});
  const current=messages.at(-1);
  assert.equal(current.type,'branch');
  assert.equal(current.id,rows[0].id);
  assert.deepEqual(current.rows.map(item=>item.label),['脚本']);
  release();
  await refreshing;
  await tree.receive({type:'presented',generation:current.generation});
  await tree.receive({type:'open',generation,id:rows[1].id});
  assert.equal(calls.length,1);
  tree.setScope('project-b');
  await tree.render();
  await tree.receive({type:'open',generation:current.generation,id:rows[1].id});
  assert.equal(calls.length,1);
  tree.dispose();
});

test('an expanded branch loads and collapses independently of another pending branch',async()=>{
    const pages={label:'页面'},procedures={label:'过程函数'};
    const calls=[],messages=[];
    const disposable={dispose(){}};
    let started,finish;
    const pending=new Promise(resolve=>{finish=resolve;});
    const reading=new Promise(resolve=>{started=resolve;});
    const tree=new ViewTree({
        vscode:{window:{registerWebviewViewProvider:()=>disposable}},
        id:'gushenCompletion.sourceView',title:'项目源码',extensionPath:path.resolve(__dirname,'..'),
        provider:{
            async getChildren(item) {
                calls.push(item?.label);
                if(item===procedures){started();return pending;}
                return item===pages?[{label:'子系统'}]:[pages,procedures];
            },
            getTreeItem:item=>({label:item.label,collapsibleState:Number(item===pages || item===procedures)}),
        },
    });
    tree.resolveWebviewView({onDidDispose(){},webview:{onDidReceiveMessage:()=>disposable,
        async postMessage(message){messages.push(structuredClone(message));}}});
    await tree.receive({type:'ready'});
    const {generation,rows:[page,procedure]}=messages.at(-1);
    const toggle=id=>tree.receive({type:'toggle',generation,id});
    const outstanding=toggle(procedure.id);
    await reading;
    assert.equal(messages.at(-1).loading,true);
    await toggle(page.id);
    assert.deepEqual(messages.at(-1).rows.map(row=>row.label),['子系统']);
    await toggle(procedure.id);
    finish([{label:'旧分支响应'}]);
    await outstanding;
    assert.deepEqual(calls,[undefined,'过程函数','页面']);
    assert.equal(messages.filter(message=>message.type==='tree').length,1);
    assert.equal(messages.at(-1).open,false);
    assert.equal(tree.nodes.has(messages.find(message=>message.id===page.id && !message.loading).rows[0].id),true);
    tree.dispose();
});

test('a click from the previous tree cannot open a removed or ambiguous node',async()=>{
  const rows=[],calls=[];
  const disposable={dispose(){}};
  let items=[{name:'旧函数',id:'old'}];
  const tree=new ViewTree({
    vscode:{window:{registerWebviewViewProvider:()=>disposable},commands:{executeCommand:async(...args)=>calls.push(args)}},
    id:'gushenCompletion.sourceView',title:'项目源码',extensionPath:path.resolve(__dirname,'..'),
    provider:{
      getChildren:async()=>items,
      getTreeItem:item=>({label:item.name,id:item.id,command:{command:'openProcedure',arguments:[item]}}),
    },
  });
  tree.resolveWebviewView({onDidDispose(){},webview:{onDidReceiveMessage:()=>disposable,
    async postMessage(message){rows.push(message);}}});
  await tree.receive({type:'ready'});
  const previous=rows.at(-1);
  items=[{name:'旧函数',id:'replacement'}];
  await tree.render();
  await tree.receive({type:'open',generation:previous.generation,id:previous.rows[0].id});
  assert.equal(calls.length,0);
  const unique=rows.at(-1);
  items.push({...items[0]});
  await tree.render();
  await tree.receive({type:'open',generation:unique.generation,id:unique.rows[0].id});
  assert.equal(calls.length,0);
  tree.dispose();
});

test('context commands preserve the API layout condition and project capabilities',()=>{
  const vscode={workspace:{getConfiguration:()=>({get:()=> 'tree'})}};
  const source=contextCommands('gushenCompletion.sourceView','guthonApi.category.procedures',vscode).map(action=>action.command);
  assert(source.includes('gushenCompletion.showApiProcedureFlat'));
  assert(!source.includes('gushenCompletion.showApiProcedureTree'));
  for(const mode of ['api','svn','database']) {
    assert.deepEqual(contextCommands('gushenCompletion.projectOverview','guthonProject.project.'+mode,vscode).map(action=>action.label),
      ['更新源码','上传源码','删除工作区']);
  }
  assert.deepEqual(contextCommands('gushenCompletion.projectOverview','guthonProject.project',vscode),[]);
});

test('source menus share procedure operations, synchronize groups and put conflict handling first',()=>{
    const vscode={workspace:{getConfiguration:()=>({get:()=> 'tree'})}};
    const menu=context=>contextCommands('gushenCompletion.sourceView',context,vscode);
    const labels=context=>menu(context).map(item=>item.label);
    const api=labels('guthonApi.procedure');
    assert.deepEqual(api,[
        '复制绝对路径','复制相对路径','在系统文件管理器中显示','打开原文件','复制函数名',
        '复制包名.函数名','查看引用','查看继承源码','在平台定位源码','复制源码定位链接','复制 AI 上下文',
    ]);
    assert.deepEqual(labels('guthonSvnProcedure'),api);
    assert.deepEqual(labels('guthonDatabaseProcedure.workcopy')
        .filter(label=>!['打开本地源码','比较本地源码与基线'].includes(label)),api);
    for(const context of ['guthonApi.category.procedures','guthonApi.directory','guthonApi.procedureScope','guthonApi.procedurePackage',
        'guthonSvnContainer','guthonDatabaseContainer']) {
        assert(labels(context).includes('同步此节点源码'),context);
        assert(labels(context).includes('筛选此节点源码'),context);
    }
    assert(labels('guthonLegacySourceCategory').includes('筛选此节点源码'));
    for(const context of ['guthonApi.page','guthonApi.fragment.script','guthonApi.fragment.fields',
        'guthonSvnPage','guthonSvnPageFragment','guthonDatabasePage.workcopy','guthonDatabaseInheritedFragment'])
        assert(!labels(context).some(label=>['同步此节点源码','筛选此节点源码','复制文件名'].includes(label)),context);
    for(const [context,mode] of [['guthonApi.procedure.conflict','API'],['guthonSvnProcedure.conflict','SVN'],
        ['guthonDatabaseProcedure.merge','DATABASE']]) {
        assert.equal(labels(context)[0],`处理 ${mode} 源码冲突`);
        assert(!labels(context).includes('同步此节点源码'));
        assert(labels(context).includes('查看引用'));
    }
});

test('the webview renders a distinct icon for each API source module separately from its expand arrow',()=>{
  const element=()=>({dataset:{},classList:{add(){}},style:{},children:[],hidden:true,
    setAttribute(){},addEventListener(){},append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
    querySelectorAll(){return [];},contains(){return false;}});
  const tree=element(),menu=element();
  const source=fs.readFileSync(path.join(__dirname,'../src/view-tree-webview.js'),'utf8');
  const sent=[],listeners={};
  const context={acquireVsCodeApi:()=>({postMessage:message=>sent.push(message)}),document:{getElementById:id=>id==='tree'?tree:menu,
    createElement:element,createDocumentFragment:element,addEventListener(){}},
    window:{addEventListener:(name,handler)=>{listeners[name]=handler;}}};
  const icons=['layout','symbol-method','table','symbol-structure','code','settings-gear',
    'symbol-enum','list-selection','book','files'];
  vm.runInNewContext(source,context);
  listeners.message({data:{type:'tree',generation:2,rows:icons.map(id=>({id,icon:id,capable:true,depth:0,
    ...(id==='layout'?{description:'M · 本地修改',color:'gitDecoration.modifiedResourceForeground'}:{})}))}});
  listeners.message({data:{type:'tree',generation:1,rows:[]}});
  assert.deepEqual(sent.map(({type,generation})=>[type,generation]),[['ready',undefined],['presented',2]]);
  const changed=tree.children[0].children[0];
  assert.equal(changed.children[1].style.color,'var(--vscode-gitDecoration-modifiedResourceForeground)');
  assert.equal(changed.children.at(-1).textContent,'M · 本地修改');
  const rendered=tree.children[0].children.map(row=>{
    assert.equal(row.children[0].textContent,'›');
    assert.notEqual(row.children[1].textContent,'▸');
    return row.children[1].textContent;
  });
  assert.equal(new Set(rendered).size,icons.length);
});

test('a single project action uses the menu layout without scrollbars',()=>{
  const toggles=[];
  const menu={classList:{toggle:(name,enabled)=>toggles.push([name,enabled])},style:{},
    offsetWidth:80,offsetHeight:32,replaceChildren(...items){this.firstElementChild=items[0];}};
  const document={getElementById:id=>id==='menu'?menu:{},
    createElement:()=>({setAttribute(){},addEventListener(){},focus(){}})};
  const dir=path.join(__dirname,'../src');
  const js=fs.readFileSync(path.join(dir,'view-tree-webview.js'),'utf8');
  vm.runInNewContext(js.slice(0,js.indexOf('function render('))+
    '\nshowMenu([{label:"删除工作区",command:"gushenCompletion.deleteWorkspace"}],90,50,"fixture");showMenu([],0,0,"legacy")',
    {document,innerWidth:100,innerHeight:60,acquireVsCodeApi:()=>({})});
  assert.deepEqual(toggles,[['single-item',true]]);
  assert.equal(menu.style.top,'28px');
  assert.equal(menu.hidden,true);
  assert.match(fs.readFileSync(path.join(dir,'view-tree.css'),'utf8'),
    /#menu\.single-item\{max-height:none;overflow:hidden\}/);
});
