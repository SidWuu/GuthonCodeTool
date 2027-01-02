const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {ApiSourceUI} = require('../src/api/source-ui');
const {cardModel, projectCardHtml} = require('../src/api/project-card');
const {uploadResultLines} = require('../src/api/source-results');

test('verified uploads separate index recovery from retrying a save', () => {
  const lines = uploadResultLines({stage:'REMOTE_READBACK_VERIFIED',complete:false,index:{complete:false},
    results:[{path:'a.gss',stage:'REMOTE_READBACK_VERIFIED'}]}).join('\n');
  assert.match(lines,/上传已核验，本地索引待处理/);
  assert.match(lines,/无需再上传.*项目源码/);
  assert.doesNotMatch(lines,/总体结果：未完成/);
});

const key = 'projects.example', source = 'datasources/D/procedures/order/calculate.gss';
const workspace = {workspaceKey:key, name:'演示项目', checkoutPath:'/checkout', sourceMode:'api', sourceUpload:{enabled:true}};
const settings = {serverUrl:'https://example.invalid', systemIds:['S1'], allSystems:false};
const hash = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const calls=[], notices=[], diffs=[], choices=[], reports=[];
  const vscode={
    Uri:{from:x=>x}, workspace:{textDocuments:[],registerTextDocumentContentProvider:()=>({dispose(){}})},
    commands:{executeCommand:async(name,...args)=>{if(name==='vscode.diff')diffs.push(args);}},
    window:{
      showQuickPick:async items=>{choices.push(items);return items[0];},
      showInformationMessage:async (...args)=>{notices.push(args);},
      showWarningMessage:async (...args)=>{notices.push(args);},
    },
  };
  const pending={kind:'upload',operationId:'current',stage:'PARTIAL',paths:[source]};
  const review={operationId:'current',workspaceKey:key,path:source,submitted:'local',remote:'remote',
    submittedHash:hash('local'),remoteHash:hash('remote'),reviewHash:hash('review'),sourceType:'procedure',
    canResolve:true,readonly:true,remoteVersion:'V7',reason:'核对平台修改历史'};
  const result={workspaceKey:key, operationId:'current',kind:'upload',stage:'PARTIAL',complete:false,mutationRetried:false,
    paths:[source,'next.gss'],results:[{path:source,stage:'UNKNOWN',code:'API_REMOTE_RESULT_UNKNOWN'}]};
  const rows=[{path:source,state:'MODIFIED',sourceType:'procedure',uploadPending:true}];
  const run=async(k,action,payload)=>{
    assert.equal(k,key);calls.push({action,payload});
    if(action==='status')return {checkoutPath:'/checkout',files:rows,settings};
    if(action==='history')return {pendingUploads:[{...pending,operationId:'another',paths:['pages/p.xml']},pending]};
    if(action==='verify-upload')return result;
    if(action==='review-upload')return review;
    if(action==='resolve-upload')return {workspaceKey:key,operationId:'current',path:source,stage:'CONFIRMED_NOT_SAVED',mutationRetried:false};
    if(action==='read')return {path:source,reviewHash:hash('review'),metadata:{sourceType:'procedure'},initialProcedure:true,sourceHash:hash('local'),baseHash:hash('remote')};
    if(action==='upload-reviewed')return {complete:true,stage:'REMOTE_READBACK_VERIFIED',results:[{path:source,stage:'REMOTE_READBACK_VERIFIED'}]};
    throw new Error(action);
  };
  const ui=new ApiSourceUI({vscode,run,getOutput:()=>({showResult:(_,lines)=>reports.push(lines.join('\n'))})});
  ui.syncWorkspaces([workspace]);ui.updateScm=async()=>{};
  ui.sourceChanges.set(key,new Map([[source,'MODIFIED']]));
  t.after(()=>ui.dispose());
  return {ui,vscode,calls,notices,diffs,choices,reports,review,result,rows};
}

test('a stale AI session is not a project card warning or a manual upload failure',()=>{
  const html=projectCardHtml(cardModel(workspace,{settings,summary:{changedCount:1,uploadableCount:1}},
    {authenticated:true},{governance:{installed:true,status:'warning',hookRuntime:{versionMatchesBootstrap:false}}}));
  assert.doesNotMatch(html,/团队插件已变更|Codex|GUTHON901|\/hooks/);
  assert.match(html,/审阅上传/);
  const lines=uploadResultLines({results:[{stage:'FIRST_SAVE_READY',path:source,procedureProtocol:'native-first',
    saveError:'API_CONNECTION_FAILED',message:'平台未返回应答即断开'}]}).join('\n');
  assert.match(lines,/首次保存未完成.*1 项/);
  assert.doesNotMatch(lines,/可首次保存|核对差异并确认/);
});

test('card distinguishes impacted files, historical operations and unrelated health',()=>{
  const model=cardModel(workspace,{settings,unverifiedUploadCount:5,
    summary:{sourceCount:100,changedCount:1,pendingChangeCount:1,uploadableCount:0}},
    {authenticated:true},{pendingOperations:{count:8,items:[]},governance:{status:'conflict',gitHook:{gitConfigConflict:'.git/hooks'}}});
  const html=projectCardHtml(model);
  assert.match(html,/1 项修改需核对/);
  assert.doesNotMatch(html,/无可上传修改/);
  assert.match(html,/data-action="verifyCurrent"/);
  assert.match(html,/待回读 5/);
  assert.match(html,/Git 钩子冲突/);
  assert.doesNotMatch(html,/data-action="upload"/);
  assert.equal((html.match(/data-action="verifyCurrent"/g)||[]).length,1);
  assert.match(html,/data-action="teamReport"/);
  const other=projectCardHtml(cardModel(workspace,{settings,unverifiedUploadCount:5,
    summary:{sourceCount:9,changedCount:1,pendingChangeCount:0,uploadableCount:1}}));
  assert.doesNotMatch(other,/data-action="verifyCurrent"/);
  assert.match(other,/审阅上传/);
});

test('current-only recovery targets the changed function, not the newest PAGE',async t=>{
  const f=fixture(t);
  await f.ui.verifyUpload(key,undefined,undefined,{currentOnly:true});
  assert.equal(f.calls.find(c=>c.action==='verify-upload').payload.operationId,'current');
  assert.match(f.reports[0],/原提交.*平台/);
  assert.doesNotMatch(f.reports[0],/请按原操作编号回读核对/);
  assert.match(f.notices[0][0],/calculate.gss/);
  assert.equal(f.diffs.length,1);
  assert.ok(f.notices[0].includes('已核实未保存'));
  assert.ok(!f.calls.some(c=>['upload','upload-reviewed','resolve-upload'].includes(c.action)));
});

test('the pending picker shows object names first and prioritizes the changed file',async t=>{
  const f=fixture(t);
  await f.ui.verifyUpload(key);
  assert.match(f.choices[0][0].label,/calculate.gss/);
  assert.match(f.choices[0][0].detail,/current/);
  assert.match(f.choices[0][1].label,/p.xml/);
});

test('single ordinary change opens a diff with one decision and cancellation never posts',async t=>{
  const f=fixture(t);
  f.rows[0].uploadPending=false;
  let compared=0;
  f.ui.diffProvider.open=async()=>{compared++;};
  f.ui.reviewUpload=async()=>assert.fail('redundant picker');
  await f.ui.upload(key,undefined,{interactive:true});
  assert.equal(compared,1);
  assert.equal(f.notices.length,1);
  assert.ok(!f.calls.some(c=>c.action==='upload-reviewed'));
});

test('normal upload and SCM default both route a pending change straight to its own review',async t=>{
  for(const scm of [true,false]) {
    const f=fixture(t);
    f.review.canResolve=false;
    if(scm)await f.ui.uploadScm(key);
    else await f.ui.upload(key,undefined,{interactive:true});
    assert.equal(f.diffs.length,1);
    assert.equal(f.choices.length,0);
    assert.equal(f.calls.find(c=>c.action==='verify-upload').payload.operationId,'current');
    assert.ok(!f.calls.some(c=>['upload-reviewed','resolve-upload'].includes(c.action)));
  }
});

test('an unversioned function offers normal first-save review without a manual decision or retry',async t=>{
  const f=fixture(t);
  f.result.results[0].stage='FIRST_SAVE_READY';
  delete f.result.results[0].code;
  f.rows[0].uploadPending=false;
  f.ui.diffProvider.open=async()=>{};
  f.vscode.window.showInformationMessage=async()=>assert.fail('no extra first-save prompt');
  f.vscode.window.showWarningMessage=async message=>{assert.match(message,/首次保存/);return '上传';};
  await f.ui.verifyUpload(key,undefined,undefined,{path:source});
  const sent=f.calls.filter(c=>c.action==='upload-reviewed');
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].payload.paths,[source]);
  assert.deepEqual(sent[0].payload.initialProcedurePaths,[source]);
  assert.notEqual(sent[0].payload.operationId,'current');
  assert.ok(!f.calls.some(c=>c.action==='resolve-upload'));
});

test('native first save failure checks its own ID once and stops without reopening upload',async t=>{
  const f=fixture(t);
  f.rows[0].uploadPending=false;
  f.ui.diffProvider.open=async()=>{};
  const run=f.ui.run.bind(f.ui);
  const events=[];
  let id;
  f.ui.run=async(k,action,input)=>{
    if(!['upload-reviewed','verify-upload'].includes(action))return run(k,action,input);
    events.push(action);
    if(action==='upload-reviewed')id=input.operationId;
    assert.equal(input.operationId,id);
    return {...f.result,operationId:id,paths:[source],results:[{path:source,procedureProtocol:'native-first',
      saveHttpStatus:502,code:'API_REMOTE_RESULT_UNKNOWN',stage:action==='upload-reviewed'?'UNKNOWN':'FIRST_SAVE_READY'}]};
  };
  f.vscode.window.showWarningMessage=async (msg,...options)=>{
    if(options.includes('上传'))return '上传';
    f.notices.push(msg);
  };
  await f.ui.upload(key,[source]);
  assert.deepEqual(events,['upload-reviewed','verify-upload']);
  assert.match(f.reports.at(-1),/已自动核对本次保存，未重发/);
  assert.doesNotMatch(f.reports.at(-1),/本次仅核对原上传/);
  assert.match(f.notices[0],/HTTP 502.*保留/);
  Object.assign(f.result.results[0],{procedureProtocol:'native-first',stage:'FIRST_SAVE_READY'});
  f.ui.run=run;
  await f.ui.verifyUpload(key,undefined,undefined,{path:source});
  assert.ok(!f.calls.some(c=>c.action==='upload-reviewed'));
});

test('native PAGE mismatch explains version history and cannot submit manual closure',async t=>{
  const f=fixture(t);
  f.result.results[0].code='API_PAGE_NATIVE_READBACK_MISMATCH';
  f.review.sourceType='page';f.review.canResolve=false;
  f.vscode.window.showWarningMessage=async message=>{assert.match(message,/版本/);return '查看提交差异';};
  await f.ui.verifyUpload(key,undefined,undefined,{path:source});
  assert.equal(f.diffs.length,1);
  assert.deepEqual(f.diffs[0].slice(0,2).map(uri=>f.ui.diffProvider.provideTextDocumentContent(uri)), ['local','remote']);
  assert.ok(!f.calls.some(c=>c.action==='resolve-upload'));
});

test('decision binds exact project, review and reason, new upload remains separate',async t=>{
  const f=fixture(t);
  const evidence='核对操作日志和修改历史，确认未保存';
  f.vscode.window.showInputBox=async()=>evidence;
  f.vscode.window.showWarningMessage=async (_message,options,...actions)=>options?.modal?actions[0]:options;
  await f.ui.verifyUpload(key,undefined,undefined,{path:source});
  const closed=f.calls.filter(c=>c.action==='resolve-upload');
  assert.equal(closed.length,1);
  assert.deepEqual(closed[0].payload,{path:source,operationId:'current',reviewHash:f.review.reviewHash,evidence,confirm:true});
  assert.ok(!f.calls.some(c=>c.action==='upload-reviewed'));
});

test('stale view, altered comparison or project switch cannot close a receipt',async t=>{
  for(const mode of ['changed','project','dirty']) {
    const f=fixture(t);
    f.vscode.window.showWarningMessage=async (_message,options,...actions)=>options?.modal?actions[0]:options;
    f.vscode.window.showInputBox=async()=>{
      if(mode==='project')f.ui.scopeGeneration++;
      if(mode==='dirty')f.vscode.workspace.textDocuments=[{isDirty:true,uri:{scheme:'file',fsPath:'/checkout/'+source}}];
      return '核对操作日志和修改历史，确认未保存';
    };
    if(mode==='changed')f.review.remote='another';
    await assert.rejects(f.ui.verifyUpload(key,undefined,undefined,{path:source}),/变化|切换|不一致|未保存/);
    assert.ok(!f.calls.some(c=>c.action==='resolve-upload'));
  }
});

test('unattempted files cannot be mistaken for failed uploads',()=>{
  const lines=uploadResultLines({mutationRetried:false,stage:'PARTIAL',paths:['a','b'],
    results:[{stage:'FIRST_SAVE_READY',path:'a'}]}).join('\n');
  assert.match(lines,/可首次保存/);
  assert.match(lines,/未执行.*单独/);
  assert.doesNotMatch(lines,/已回读 1/);
});

test('a verified selection in a partial batch never directs the user to a different receipt',async t=>{
  const f=fixture(t);
  f.result.results[0].stage='REMOTE_READBACK_VERIFIED';
  await f.ui.verifyUpload(key,undefined,undefined,{path:source});
  assert.match(f.notices[0][0],/未执行.*本地修改/);
  assert.ok(!f.calls.some(c=>c.action==='upload-reviewed'));
});

test('module parameters never advertise source comparison',()=>{
  const message=uploadResultLines({kind:'module-upload',mutationRetried:false,stage:'PARTIAL',
    results:[{path:'parameter',stage:'UNKNOWN'}]}).join('\n');
  assert.doesNotMatch(message,/查看提交差异/);
  assert.match(message,/模块参数.*版本/);
});

test('a completed current file never opens the decision for a different unresolved file',async t=>{
  const f=fixture(t);
  f.result.results[0].stage='REMOTE_READBACK_VERIFIED';
  f.result.results.push({path:'next.gss',stage:'UNKNOWN'});
  await f.ui.verifyUpload(key,undefined,undefined,{path:source});
  assert.match(f.notices[0][0],/当前.*已回读.*其他/);
  assert.ok(!f.notices[0].includes('查看提交差异'));
});
