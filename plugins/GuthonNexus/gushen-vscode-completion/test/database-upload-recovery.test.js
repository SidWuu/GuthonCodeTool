const test = require('node:test');
const assert = require('node:assert/strict');
const {registerLegacyProjects} = require('../src/legacy-project');

const workspace = {capabilities:{'workcopy.open':true}, workspaceKey:'projects.db', sourceMode:'database', root:'/fixture/db',
  sourceUpload:{enabled:true,origin:'https://example.test'},
  displayName:'Fixture', databaseCheckout:true, checkoutPath:'/fixture/db/checkout'};
const fn = {sourceId:'PR-1', funId:'sample', alias:'pkg', sourceType:'procedure', sourcePath:'pkg/sample/source.vm'};
const page = {sourceId:'PG-1', sourceType:'page', sourcePath:'page/raw.json'};
const saved = {workspaceKey:workspace.workspaceKey, operationId:'a'.repeat(64), state:'MIRROR_PENDING',
  target:{sourceId:fn.sourceId, funId:fn.funId, procedureAlias:fn.alias}, sourcePath:fn.sourcePath};
const savedPage = {...saved, operationId:'b'.repeat(64), target:{sourceId:page.sourceId,pageId:page.sourceId},
  sourcePath:page.sourcePath};

function fixture(t, {records=[fn], operations=[saved], current=workspace, documents=[], mode='manual', verifyResult, onNotice, onConfirm, inspect, warning, preview={}}={}) {
  const subscriptions=[], checks=[], notices=[], errors=[], reports=[], menus=[], preflights=[], publishes=[];
  const group = {};
  const submissions=[], comparisons=[], providers=new Map();
  const control = {inputBox:{},createResourceGroup:id=>id==='database-changes'?group:{},dispose(){}};
  const origin = 'https://example.test';
  const legacy = registerLegacyProjects({
    context:{subscriptions}, getTool:()=>({toolHome:'/fixture'}), getSelected:async()=>current,
    getWorkspaces:async()=>[workspace], sourceTree:{refresh(){}},
    getOutput:()=>({appendLine(){},showResult:(_title,lines)=>reports.push(lines.join('\n'))}),
    databasePublicationMode:async()=>mode,
    reviewDatabaseUpload:async(_v, entries)=>entries.map(entry=>entry.path),
    async databasePublicationRequest(_home, route, input) {
      if (route === '/databaseProcedureOperations') {
        assert.equal(input.pendingOnly,true);
        return {operations};
      }
      if (route === '/databaseProcedurePublish') {
        submissions.push(input);
        publishes.push(input.sourcePath);
        return {state:'VERIFIED',target:input.native};
      }
      assert.equal(route,'/databaseProcedureVerify');
      checks.push(input.operationId);
      if (verifyResult) return verifyResult(checks.length);
      return {...operations.find(x=>x.operationId===input.operationId),state:'VERIFIED',workcopyState:'CLEAN'};
    },
    async databaseBridgeRequest(_home,route,input) {
      if (route.startsWith('/pageContext?')) return {contexts:[{contextId:'tab',pageOrigin:origin}]};
      assert.equal(route,'/databaseSourcePreflight');
      preflights.push(input.sourcePath);
      if (inspect) return {native:{origin,procedureAlias:'pkg',funId:'sample',version:'v1',...inspect(input)}};
      return {native:{origin,procedureAlias:'pkg',funId:'next',version:'v1',
        ...(input.sourceId === fn.sourceId ? {merge:{state:'ALREADY_CURRENT'}} : {})}};
    },
    processClient:{async request(_tool,_command,[action]) {
      if (action==='review-workcopies') return {ok:true,items:records};
      return {ok:true,pageOrigins:[origin],sourceHash:'hash',reviewId:'r',baseContent:'platform',content:'local',databaseIdentity:{data_source_id:'D'},...preview};
    }},
    vscode:{scm:{createSourceControl:()=>control},Uri:{from:value=>value},EventEmitter:class {event=()=>({dispose(){}});fire(){}dispose(){}},
      commands:{async executeCommand(command,left,right) {
        if(command==='vscode.diff') comparisons.push([left,right].map(uri=>providers.get(uri.scheme).provideTextDocumentContent(uri)));
      }},
      workspace:{textDocuments:documents,registerTextDocumentContentProvider(scheme,provider){
        providers.set(scheme,provider);return {dispose(){}};
      }},window:{
        showQuickPick:async items=>{menus.push(items);return items[0];},
        showInformationMessage:async message=>{notices.push(message);return onNotice?.();},
        showWarningMessage:warning ?? (async(_message,_options,confirm)=>onConfirm ? onConfirm(confirm) : confirm),
        showErrorMessage:message=>errors.push(message),
      }},
  });
  t.after(()=>subscriptions.forEach(s=>s.dispose()));
  return {legacy,group,submissions,comparisons,run:action=>legacy.action(workspace,action),checks,notices,errors,reports,menus,preflights,publishes};
}

test('local modification offers verification for that file only even when upload is disabled',async t=>{
  const f=fixture(t,{operations:[savedPage,saved],mode:'closed'});
  await f.run('changes');
  assert.match(f.menus[0][0].description,/已保存.*待核验/);
  assert.match(f.menus[1][0].label,/核验原上传记录/);
  assert.deepEqual(f.checks,[saved.operationId]);
  assert.deepEqual(f.publishes,[]);
  assert.deepEqual(f.errors,[]);
});

test('mixed batch verifies only pending objects and publishes only the separate reviewed candidate',async t=>{
  const other={...fn,sourceId:'PR-2',sourcePath:'other/sample/source.vm'};
  const f=fixture(t,{records:[fn,page,other],operations:[saved,savedPage]});
  await f.run('upload');
  assert.deepEqual(f.errors,[]);
  assert.deepEqual(f.checks,[saved.operationId,savedPage.operationId]);
  assert.deepEqual(f.preflights,[other.sourcePath]);
  assert.deepEqual(f.publishes,[other.sourcePath]);
  assert.match(f.reports.at(-1),/已完成 3 项/);
});

test('no publication or automatic closure on ambiguous, unknown or missing operation evidence',async t=>{
  for(const operations of [[],[saved,{...saved,operationId:'c'.repeat(64)}],
      [{...saved,state:'PLATFORM_UNKNOWN'}],[{...saved,sourcePath:'elsewhere'}]]) {
    const f=fixture(t,{operations});
    await f.run('upload');
    assert.deepEqual(f.errors,[]);
    assert.deepEqual(f.checks,[]);
    assert.deepEqual(f.publishes,[]);
    assert.match(f.reports.at(-1),/已完成 0 项/);
    assert.match(f.reports.at(-1),operations.length ? /未核验的原上传记录/ : /同步此节点/);
  }
});

test('pending verification protects unsaved files and rejects a switched workspace',async t=>{
  for(const options of [{current:{...workspace,workspaceKey:'projects.other'}},
      {documents:[{isDirty:true,uri:{scheme:'file',fsPath:workspace.checkoutPath+'/'+fn.sourcePath}}]}]) {
    const f=fixture(t,options);
    await f.run('upload');
    assert.deepEqual(f.checks,[]);
    assert.deepEqual(f.publishes,[]);
    assert.match(f.errors[0],/已切换|未保存/);
  }
});

test('SCM resource verification filters other pending files even for the same project',async t=>{
  const f=fixture(t,{operations:[savedPage,saved],mode:'closed'});
  await f.legacy.sync(workspace,[workspace]);
  await f.legacy.databaseScmAction('verify',[f.group.resourceStates[0]]);
  assert.deepEqual(f.checks,[saved.operationId]);
  assert.deepEqual(f.publishes,[]);
});

test('SCM pending notification releases the lock and retries only the original operation', {timeout:3000}, async t=>{
  let retry;
  const f=fixture(t,{
    verifyResult:count=>count===1 ? saved : {...saved,state:'VERIFIED',workcopyState:'CLEAN'},
    onNotice:()=>new Promise(resolve=>{retry=resolve;}),
  });
  await f.legacy.sync(workspace,[workspace]);
  await f.legacy.databaseScmAction('upload',[]);
  retry('重新核验并更新本地源码');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.errors,[]);
  assert.deepEqual(f.checks,[saved.operationId,saved.operationId]);
  assert.deepEqual(f.publishes,[]);
});

test('SCM upload unlocks after cancellation and a rejected confirmation',async t=>{
  const records=[2,3].map(i=>({...fn,sourceId:'PR-'+i,sourcePath:i+'/sample/source.vm'}));
  let attempts=0;
  const f=fixture(t,{records,operations:[],onConfirm:confirm=>{
    attempts++;
    if(attempts===1) return undefined;
    if(attempts===2) throw new Error('confirmation failed');
    return confirm;
  }});
  await f.legacy.sync(workspace,[workspace]);
  const upload=()=>f.legacy.databaseScmAction('upload-all',[]);
  await upload();
  await assert.rejects(upload(),/confirmation failed/);
  assert.deepEqual(f.publishes,[]);
  await upload();
  assert.deepEqual(f.publishes,records.map(r=>r.sourcePath));
});

test('checking an unknown upload gives a recovery action or a diagnosis, never a circular prompt',async t=>{
  const operation={...saved,state:'PLATFORM_UNKNOWN',target:{...saved.target,origin:'https://example.test'}};
  for (const [reason,expected] of [['READ_TIMEOUT',/回读超时/],['READ_ACCESS_DENIED',/重新登录/],
      ['SAME_VERSION_DIFFERENT_CONTENT',/版本未变但正文改变/],[undefined,/重启 Guthon Bridge/]]) {
    const f=fixture(t,{operations:[operation],verifyResult:()=>({...operation,reason}),
      onConfirm:()=>assert.fail('no archive without valid readback')});
    await f.run('changes');
    assert.deepEqual(f.errors,[]);
    assert.deepEqual(f.checks,[operation.operationId]);
    assert.match(f.notices.at(-1),expected);
    assert.doesNotMatch(f.notices.at(-1),/继续检查上传结果/);
    assert.deepEqual(f.publishes,[]);
  }
});

test('archive confirmation rechecks the original file and refuses a switched operation',async t=>{
  const operation={...saved,state:'PLATFORM_UNKNOWN',target:{...saved.target,origin:'https://example.test'}};
  const proposed={...operation,reason:'NO_MATCHING_RECEIPT',baseVersion:'v1',observedVersion:'v2',
    archiveProof:'f'.repeat(64),matchesCandidate:false};
  for (const switched of [true,false]) {
    const documents=[];
    const f=fixture(t,{operations:[operation],documents,
      verifyResult:()=>switched ? {...proposed,operationId:savedPage.operationId} : proposed,
      onConfirm:confirm=>{
        assert.equal(switched,false);
        documents.push({isDirty:true,uri:{scheme:'file',fsPath:workspace.checkoutPath+'/'+fn.sourcePath}});
        return confirm;
      }});
    await f.run('changes');
    assert.deepEqual(f.checks,[operation.operationId]);
    assert.match(f.reports.at(-1),switched ? /操作编号不一致/ : /未保存/);
    assert.deepEqual(f.publishes,[]);
  }
});

const risky = {state:'READY',reviewId:'checked',content:'rollback',overwrite:{
  count:1,manual:false,locations:[{path:'',start:3,end:3}],versions:['old'],protectedContent:'both',
  liveRevision:{version:'second',author:'developer-a',time:'12:00'},
}};

test('batch skips only the rollback and never includes that item in a normal confirmation',async t=>{
  const other={...fn,sourceId:'PR-2',sourcePath:'other/sample/source.vm'};
  const f=fixture(t,{records:[fn,other],operations:[],inspect:input=>input.sourceId===fn.sourceId?{merge:risky}:{}});
  await f.run('upload');
  assert.deepEqual(f.publishes,[other.sourcePath]);
  assert.match(f.reports.at(-1),/防覆盖检查.*单独审阅/);
});

test('individual overwrite needs a decision, a fresh diff for protection, and final approval',async t=>{
  for(const decision of ['protect','cancel','replace','stop-final']){
    const prompts=[];
    const f=fixture(t,{operations:[],inspect:()=>({merge:risky}),warning:(message,options,...choices)=>{
      prompts.push({message, options, choices});
      if(prompts.length===1) return decision==='cancel'?undefined:decision==='replace'?choices.at(-1):choices[0];
      return decision==='stop-final'?undefined:choices[0];
    }});
    await f.run('upload');
    assert.deepEqual(f.errors,[]);
    assert.match(prompts[0]?.options.detail ?? f.reports.join(' '),/developer-a.*12:00/s);
    assert.match(prompts[0].options.detail,/第 3 行/);
    assert.deepEqual(f.comparisons[0],['platform','rollback']);
    if(['protect','stop-final'].includes(decision))assert.deepEqual(f.comparisons[1],['platform','both']);
    if(['protect','replace'].includes(decision)){
      assert.equal(prompts.length,2);
      assert.equal(f.submissions.length,1);
      assert.equal(f.submissions[0].overwriteChoice,decision);
      assert.equal(f.submissions[0].mergeReviewId,'checked');
    } else assert.deepEqual(f.submissions,[]);
  }
});

test('an outdated local bridge cannot silently bypass a required overwrite review',async t=>{
  const f=fixture(t,{operations:[],preview:{requiresOverwriteCheck:true},inspect:()=>({})});
  await f.run('upload');
  assert.deepEqual(f.submissions,[]);
  assert.match(f.errors.join(' '),/不支持防覆盖检查/);
});

test('a reserved version only points to pending uploads while the owner is pending', () => {
  const {databasePublicationMessage,databasePublicationEvidence} = require('../src/legacy/database-publication-helpers');
  const blocked = {...saved,state:'NOT_WRITTEN',reason:'VERSION_RESERVED',originalOperationId:'b'.repeat(64)};
  for (const originalState of ['PLATFORM_UNKNOWN','MIRROR_PENDING']) {
    assert.match(databasePublicationMessage({...blocked,originalState},workspace),/继续检查上传结果/);
  }
  for (const originalState of ['CLOSED_UNATTRIBUTED','VERIFIED','SAVED_WITH_DIFFERENCES','UNAVAILABLE',undefined]) {
    const result = {...blocked,originalState};
    const detail = databasePublicationMessage(result,workspace);
    assert.doesNotMatch(detail,/继续检查上传结果/);
    assert.match(detail,/同步.*核对/);
    if (originalState === 'CLOSED_UNATTRIBUTED') assert.match(detail,/归档.*勿.*重传/);
    if (originalState === 'UNAVAILABLE') assert.match(detail,/记录缺失.*备份.*勿.*上传/);
    assert.match(databasePublicationEvidence(result),new RegExp(blocked.originalOperationId));
  }
});
