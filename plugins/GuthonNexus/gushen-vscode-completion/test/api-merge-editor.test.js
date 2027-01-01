const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {ApiSourceUI}=require('../src/api/source-ui');
const {ApiEditorState}=require('../src/api/editor-state');
const {MERGE_SCHEME}=require('../src/api/merge-editor');
const {cardModel,projectCardHtml}=require('../src/api/project-card');

const digest=text=>createHash('sha256').update(text).digest('hex');
const key='Product.Mixed';
const file='datasources/D/procedures/pkg/a.gss';
const second='datasources/D/procedures/pkg/b.gss';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const checkoutPath='/checkout';
const workspace={workspaceKey:key,checkoutPath,sourceMode:'api',name:'Fixture',sourceUpload:{enabled:true}};

function fixture(t) {
  const calls=[],prompts=[],windows=[],errors=[],subscriptions=[],documents=[];
  const text={base:'original();\r\n',local:'local();\r\n',remote:'remote();\r\n',candidate:'local();\r\n'};
  const review={path:file,sourceHash:digest(text.local),remoteHash:digest(text.remote),baseHash:digest(text.base),
    baseKnown:true,draftHash:null,reviewHash:digest('review'),metadata:{sourceType:'procedure'}};
  const files=[file,second].map((path,i)=>({path,sourceHash:digest(i?'second':text.local),state:'MODIFIED',sourceType:'procedure'}));
  const state={checkoutPath,files,settings:{serverUrl:'https://fixture.invalid',systemIds:['S']},summary:{changedCount:2,uploadableCount:2}};
  const subscribe=(kind,f)=>{const s={kind,f,dispose(){s.done=true;}};subscriptions.push(s);return s;};
  const vscode={
    FileSystemError:{FileNotFound:()=>new Error('closed')},FileChangeType:{Changed:1},FileType:{File:1,Directory:2},
    ViewColumn:{Beside:-2},EventEmitter:class{constructor(){this.event=()=>({dispose(){}});} fire(){}dispose(){}},
    Uri:{from:value=>({...value,toString(){return this.scheme+':'+this.path;}})},
    workspace:{textDocuments:documents,
      registerTextDocumentContentProvider:(_scheme,p)=>subscribe('diff',p),
      registerFileSystemProvider:(scheme,p)=>subscribe(scheme,p),
      onDidCloseTextDocument:f=>subscribe('close',f),onDidSaveTextDocument:f=>subscribe('save',f),
      onDidChangeTextDocument:f=>subscribe('change',f)},
    window:{tabGroups:{all:[]},showWarningMessage:(title,...args)=>new Promise(resolve=>prompts.push({title,args,resolve})),
      showErrorMessage:message=>errors.push(message),showInformationMessage:async()=>{},showTextDocument:async()=>{}},
    commands:{executeCommand:async(name,left,right,title,options)=>{
      if(name==='setContext')return;
      assert.equal(name,'vscode.diff');
      windows.push({left,right,title,options});
      const groups=vscode.window.tabGroups.all;
      if(!groups.some(group=>group.tabs.some(tab=>tab.input.original===left && tab.input.modified===right))){
        groups.push({viewColumn:groups.length+1,tabs:[{input:{original:left,modified:right}}]});
      }
      if(right.scheme===MERGE_SCHEME && !documents.some(doc=>doc.uri===right))documents.push({uri:right,version:1,isDirty:false});
    }},
  };
  const run=async(k,action,input={})=>{
    assert.equal(k,key);calls.push([action,input]);
    if(action==='status')return state;
    if(action==='read')return {path:input.path,sourceHash:files.find(x=>x.path===input.path).sourceHash,metadata:review.metadata,
      reviewHash:review.reviewHash,baseHash:review.baseHash,readonly:false};
    if(action==='diff')return {path:input.path,view:'raw',offset:0,totalBeforeChars:text.base.length,totalAfterChars:text.local.length,
      nextOffset:null,truncated:false,sourceHash:review.sourceHash,baseHash:review.baseHash,language:'plaintext',readonly:true,
      before:text.base,after:text.local};
    if(action==='conflict'){
      if(input.view==='merge'){
        const {offset,maxChars}=input;
        const lengths=Object.fromEntries(Object.entries(text).map(([name,value])=>[name,[...value].length]));
        const chunk=Object.fromEntries(Object.entries(text).map(([name,value])=>[name,[...value].slice(offset,offset+maxChars).join('')]));
        return {...review,...chunk,offset,lengths,nextOffset:offset+maxChars<Math.max(...Object.values(lengths))?offset+maxChars:null};
      }
      return {...review};
    }
    if(action==='resolve-conflict') {
      if(input.choice==='draft') {
        text.candidate=input.content;
        review.draftHash=digest(input.content);
        return {path:file,reviewHash:review.reviewHash,draftHash:review.draftHash,stage:'DRAFT_SAVED',uploadState:'NOT_PERFORMED'};
      }
      return {path:file,operationId:'op',stage:'LOCAL_WRITE_VERIFIED',uploadState:'NOT_PERFORMED',
        reviewHash:review.reviewHash,afterHash:input.expectedCandidateHash,index:{complete:true}};
    }
    if(action==='upload-reviewed')return {complete:true,results:input.paths.map(path=>({path,stage:'REMOTE_READBACK_VERIFIED'}))};
    assert.fail(action);
  };
  const ui=new ApiSourceUI({vscode,run,reviewUpload:()=>assert.fail('no file picker expected')});
  ui.syncWorkspaces([workspace]);t.after(()=>ui.dispose());
  function emit(kind,doc){for(const s of subscriptions)if(!s.done && s.kind===kind)s.f(doc);}
  return {ui,text,calls,prompts,windows,review,errors,state,documents,emit,subscriptions,
    sends:()=>calls.filter(([name])=>name==='upload-reviewed').map(([,input])=>input),
    writes:()=>calls.filter(([name])=>name==='resolve-conflict').map(([,input])=>input)};
}

test('one file goes directly to the exact final diff, preserves the stage outside this selection and confirms once',async t=>{
  const f=fixture(t);
  await f.ui.applyScmChangeAction(key,'stage',[second]);
  const result=f.ui.upload(key,[file]);
  await tick();
  assert.equal(f.windows.length,1);
  assert.equal(f.ui.diffProvider.provideTextDocumentContent(f.windows[0].right),f.text.local);
  assert.equal(f.prompts.length,1);
  assert.match(f.prompts[0].title,/指定文件 .*a.gss/);
  assert.doesNotMatch(f.prompts[0].title,/b.gss/);
  assert.deepEqual(f.sends(),[]);
  f.prompts[0].resolve('上传');
  await result;
  assert.deepEqual(f.sends().map(input=>input.paths),[[file]]);
  assert.deepEqual([...f.ui.stagedFiles(key,checkoutPath).keys()],[second]);
});

test('staged-only, unstaged and all-changes picker agree with the card and have distinct scopes',async t=>{
  const f=fixture(t);
  await f.ui.applyScmChangeAction(key,'stage',[second]);
  const html=projectCardHtml(cardModel(workspace,{...f.state,stagedCount:1}));
  assert.match(html,/仅上传已暂存 1 项/);assert.match(html,/其他可上传 1 项/);
  assert.match(html,/选择上传范围/);assert.match(html,/默认全选/);
  assert.match(projectCardHtml(cardModel(workspace,f.state)),/全部可上传项（2）/);
  for(const mode of ['staged','unstaged']){
    const pending=f.ui.uploadScm(key,mode);
    await tick();
    const confirm=f.prompts.at(-1);
    assert.equal(confirm.args[0].detail,mode==='staged'?second:file);
    confirm.resolve('取消');
    await pending;
  }
  f.ui.reviewUpload=async(_v,items,_open,{scopeLabel})=>{
    assert.match(scopeLabel,/已暂存 1，其他 1/);
    assert.deepEqual(items.map(item=>item.state),['未暂存','已暂存']);
    return [second];
  };
  const started=f.ui.upload(key);await tick();f.prompts.at(-1).resolve('上传');await started;
  assert.deepEqual(f.sends().map(input=>input.paths),[[second]]);
  assert.equal(f.ui.stagedFiles(key,checkoutPath)?.has(second),false);
  await f.ui.uploadScm(key,'staged');
  assert.equal(f.sends().length,1);
  f.state.files[0].uploadPending=true;
  await assert.rejects(f.ui.upload(key,[file]),/不能重复上传/);
  assert.equal(f.sends().length,1);
});

test('a changed review binding or dirty checkout cancels the single-file operation',async t=>{
  const f=fixture(t);
  const upload=f.ui.upload(key,[file]);await tick();
  f.review.reviewHash=digest('different version');
  f.prompts[0].resolve('上传');
  await assert.rejects(upload,/源码已变化/);
  const secondAttempt=f.ui.upload(key,[file]);await tick();
  f.prompts.at(-1).resolve('取消');await secondAttempt;
  assert.deepEqual(f.sends(),[]);
});

test('two native comparisons, draft save and confirmation stay in place and only resolve locally',async t=>{
  const f=fixture(t);
  f.text.base='😀'.repeat(50001);
  f.review.baseHash=digest(f.text.base);
  await f.ui.resolveConflict(key,file);
  assert.deepEqual(f.calls.filter(([action,input])=>input.view==='merge').map(([,input])=>input.offset),[0,50000]);
  assert.equal(f.windows.length,2);
  const [a,b]=f.windows;
  assert.equal(f.ui.diffProvider.provideTextDocumentContent(a.left),f.text.base);
  assert.equal(f.ui.diffProvider.provideTextDocumentContent(a.right),f.text.local);
  assert.equal(f.ui.diffProvider.provideTextDocumentContent(b.left),f.text.remote);
  assert.equal(b.options.viewColumn,-2);
  const fs=f.ui.mergeEditor;
  assert.equal(fs.readFile(b.right).toString(),f.text.local);
  assert.deepEqual(f.writes(),[]);
  f.documents[0].version++;
  await fs.writeFile(b.right,Buffer.from('edited();\r\n'));
  f.emit('save',f.documents[0]);
  assert.equal(f.windows.length,2);
  assert.deepEqual(f.writes().map(x=>x.choice),['draft']);
  f.prompts.at(-1).resolve('确认解决');await tick();
  assert.deepEqual(f.writes().map(x=>x.choice),['draft','candidate']);
  const resolved=f.writes()[1];
  assert.equal(resolved.expectedCandidateHash,digest('edited();\r\n'));
  assert.equal(resolved.expectedDraftHash,resolved.expectedCandidateHash);
  assert.equal(resolved.expectedReviewHash,f.review.reviewHash);
  assert.equal(resolved.content,undefined);
  assert.deepEqual(f.errors,[]);assert.deepEqual(f.sends(),[]);
  f.prompts[0].resolve('确认解决');await tick();
  assert.equal(f.writes().length,2);
  f.emit('close',f.documents[0]);assert.equal(fs.sessions.size,0);
  assert.throws(()=>fs.readFile(b.right),/closed/);
  f.ui.dispose();assert.ok(f.subscriptions.every(s=>s.done));
});

test('stale metadata, edited candidate, switched window and disposed draft never resolve',async t=>{
  for(const kind of ['binding','dirty','switch','close']){
    const f=fixture(t);
    f.text.candidate='automatically combined';
    await f.ui.resolveConflict(key,file);
    if(kind==='binding')f.review.reviewHash=digest('new-generation');
    if(kind==='dirty')f.documents[0].isDirty=true;
    if(kind==='switch')f.ui.clear();
    if(kind==='close')f.emit('close',f.documents[0]);
    f.prompts.at(-1).resolve('确认解决');await tick();
    assert.deepEqual(f.writes(),[],kind);assert.deepEqual(f.sends(),[]);
    if(kind!=='close')assert.match(f.errors[0],/变化|切换|未保存/);
  }
});

test('dirty merge candidates protect the checkout until saved or closed, including after a project switch',async t=>{
  const f=fixture(t),updates=[];
  const registry=f.ui.editorState=new ApiEditorState({vscode:f.ui.vscode,run:async(k,action,input)=>{
    assert.equal(k,key);assert.equal(action,'editor-state');
    updates.push(input.documents);return {editorToken:'test-editor'};
  }});
  t.after(()=>registry.close());
  await f.ui.resolveConflict(key,file);
  const doc=f.documents[0],provider=f.ui.mergeEditor;
  doc.isDirty=true;doc.version++;
  f.emit('change',{document:doc});await tick();
  assert.equal(updates.at(-1).find(d=>d.path===file)?.dirty,true);
  assert.throws(()=>registry.assertNoConflictingDrafts(key,file),/未保存/);
  f.ui.setSelectedWorkspace(key);
  await assert.rejects(provider.writeFile(doc.uri,Buffer.from('draft')),/切换/);
  await f.ui.resolveConflict(key,file);
  assert.equal(f.documents.length,1);
  await registry.setDraft('other',key,file,true,1,'page');
  await assert.rejects(provider.writeFile(doc.uri,Buffer.from('draft')),/未保存/);
  await registry.setDraft('other',key,file,false,1,'page');
  await provider.writeFile(doc.uri,Buffer.from('draft'));
  assert.equal(f.writes()[0].editorToken,'test-editor');
  doc.isDirty=false;f.emit('save',doc);await tick();
  assert.deepEqual(updates.at(-1),[]);
  doc.isDirty=true;doc.version++;
  f.emit('change',{document:doc});await tick();
  assert.equal(registry.drafts.size,1);
  f.emit('close',doc);await tick();
  assert.equal(registry.drafts.size,0);
  assert.deepEqual(updates.at(-1),[]);
  assert.deepEqual(f.errors,[]);
});

test('a truncated or replaced common ancestor cannot be presented for confirmation',async t=>{
  const f=fixture(t);
  f.review.ancestorHash=digest('other');
  await assert.rejects(f.ui.resolveConflict(key,file),/不一致/);
  assert.equal(f.windows.length,0);
  assert.deepEqual(f.writes(),[]);
});

test('returning to a saved draft restores the missing diff and cannot revive its old confirmation',async t=>{
  const f=fixture(t);
  f.ui.setSelectedWorkspace(key);
  await f.ui.resolveConflict(key,file);
  const [baseline,platform]=f.windows,doc=f.documents[0];
  const editor=f.ui.mergeEditor;
  await editor.writeFile(doc.uri,Buffer.from('saved();\r\n'));
  f.emit('save',doc);
  const old=f.prompts.at(-1);
  f.ui.vscode.window.tabGroups.all.shift();
  f.emit('close',{uri:baseline.left});f.emit('close',{uri:baseline.right});
  f.ui.setSelectedWorkspace(undefined);f.ui.setSelectedWorkspace(key);
  await f.ui.resolveConflict(key,file);
  const fresh=f.prompts.at(-1);
  assert.notEqual(fresh,old);
  old.resolve('确认解决');await tick();
  assert.deepEqual(f.writes().map(x=>x.choice),['draft']);
  assert.match(f.errors.at(-1),/过期|变化|切换/);
  assert.equal(f.documents.length,1);
  assert.equal(editor.find(key,file).uri,doc.uri);
  const restored=f.windows.slice(2).find(w=>w.right.scheme!==MERGE_SCHEME);
  assert.ok(restored);
  assert.equal(f.ui.diffProvider.provideTextDocumentContent(restored.left),f.text.base);
  assert.equal(f.ui.diffProvider.provideTextDocumentContent(restored.right),f.text.local);
  assert.notEqual(restored.options.viewColumn,f.windows.at(-1).options.viewColumn);
  assert.equal(f.windows.at(-1).left,platform.left);
  assert.equal(f.windows.at(-1).right,doc.uri);
  fresh.resolve('确认解决');await tick();
  assert.deepEqual(f.writes().map(x=>x.choice),['draft','candidate']);
  assert.equal(f.writes()[1].expectedCandidateHash,digest('saved();\r\n'));
  assert.deepEqual(f.sends(),[]);
});

test('same conflict reopened during a second confirmation invalidates the previous decision',async t=>{
  const f=fixture(t);
  await f.ui.resolveConflict(key,file);
  f.prompts[0].resolve('采用平台内容');await tick();
  const modal=f.prompts.at(-1);
  assert.equal(modal.args[0].modal,true);
  await f.ui.resolveConflict(key,file);
  modal.resolve('确认解决');await tick();
  assert.deepEqual(f.writes(),[]);
  f.prompts.at(-1).resolve('确认解决');await tick();
  assert.deepEqual(f.writes().map(x=>x.choice),['local']);
});

test('late file events cannot close a new review, mark it dirty or issue another prompt',async t=>{
  const f=fixture(t);
  await f.ui.resolveConflict(key,file);
  const editor=f.ui.mergeEditor,previous=f.documents.shift(),old=f.prompts.at(-1);
  f.emit('close',previous);
  await f.ui.resolveConflict(key,file);
  const live=f.documents[0],fresh=f.prompts.at(-1);
  assert.notEqual(live.uri.path,previous.uri.path);
  for(const stale of [previous,{...live,version:0}]) {
    f.emit('change',{document:{...stale,isDirty:true}});
    f.emit('save',stale);
    f.emit('close',stale);
  }
  old.resolve('确认解决');await tick();
  assert.equal(f.prompts.at(-1),fresh);
  assert.equal(editor.find(key,file)?.uri,live.uri);
  assert.deepEqual(f.writes(),[]);
  fresh.resolve('确认解决');await tick();
  assert.deepEqual(f.writes().map(x=>x.choice),['local']);
});

test('a delayed save event for the same open document cannot issue a new confirmation after re-entry',async t=>{
  const f=fixture(t);
  await f.ui.resolveConflict(key,file);
  const doc=f.documents[0];
  await f.ui.mergeEditor.writeFile(doc.uri,Buffer.from('saved'));
  await f.ui.resolveConflict(key,file);
  const count=f.prompts.length;
  f.emit('save',doc);
  assert.equal(f.prompts.length,count);
  assert.deepEqual(f.writes().map(x=>x.choice),['draft']);
});

test('a missing platform comparison reuses the dirty document without reopening the baseline',async t=>{
  const f=fixture(t);
  await f.ui.resolveConflict(key,file);
  const doc=f.documents[0],platform=f.windows[1];
  doc.isDirty=true;doc.version++;
  f.emit('change',{document:doc});
  f.ui.vscode.window.tabGroups.all.pop();
  f.emit('close',{uri:platform.left});
  await f.ui.resolveConflict(key,file);
  assert.equal(f.windows.length,3);
  assert.equal(f.windows[2].right,doc.uri);
  assert.equal(f.ui.diffProvider.provideTextDocumentContent(f.windows[2].left),f.text.remote);
  assert.deepEqual(f.documents,[doc]);
  assert.equal(doc.isDirty,true);
  assert.equal(f.prompts.length,1);
  assert.deepEqual(f.writes(),[]);
});

test('closing during draft flush prevents a queued write from reaching a reopened conflict',async t=>{
  const f=fixture(t);
  await f.ui.resolveConflict(key,file);
  const editor=f.ui.mergeEditor,old=f.documents.shift();
  let release;
  editor.editorState={flush:()=>new Promise(resolve=>{release=resolve;})};
  const pending=editor.writeFile(old.uri,Buffer.from('late draft'));
  f.emit('close',old);
  await f.ui.resolveConflict(key,file);
  release('old-editor');
  await assert.rejects(pending,/过期|关闭/);
  assert.deepEqual(f.writes(),[]);
  assert.equal(editor.readFile(f.documents[0].uri).toString(),f.text.local);
});

test('reopening the current review reuses the new draft while an older tab stays open',async t=>{
  const f=fixture(t);
  await f.ui.resolveConflict(key,file);
  const old=f.documents[0];
  f.review.reviewHash=digest('new-generation');
  f.text.candidate='other window candidate';
  f.review.draftHash=digest(f.text.candidate);
  await f.ui.resolveConflict(key,file);
  const current=f.documents[1];
  await f.ui.resolveConflict(key,file);
  assert.equal(f.documents.length,2);
  assert.equal(f.ui.mergeEditor.find(key,file).uri,current.uri);
  await assert.rejects(f.ui.mergeEditor.writeFile(old.uri,Buffer.from('stale')),/过期|变化/);
  assert.equal(f.ui.mergeEditor.readFile(old.uri).toString(),f.text.local);
  await f.ui.mergeEditor.writeFile(current.uri,Buffer.from('new draft'));
  assert.deepEqual(f.writes().map(x=>x.content),['new draft']);
  f.emit('close',current);
  assert.equal(f.ui.mergeEditor.find(key,file),undefined);
  assert.deepEqual(f.sends(),[]);
});
