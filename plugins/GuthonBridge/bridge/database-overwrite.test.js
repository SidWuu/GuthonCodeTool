const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {promisify} = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const {createDatabasePublication} = require('./database-publication');
const {ToolProcessClient} = require('../../GuthonNexus/gushen-vscode-completion/src/tool-process-client');

const root = path.resolve(__dirname, '../../..');
const python = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const fixture = path.join(root, 'tests/ci/fixtures/database_publication.py');
const origin = 'https://platform.test';

async function prepareWorkspace(home) {
  const tool = {toolPath:fs.existsSync(python) ? python : process.platform === 'win32' ? 'python' : 'python3', toolHome:home,
    toolEntry:path.join(root,'scripts/guthon_tool.py'), mode:'packaged', env:{PYTHONDONTWRITEBYTECODE:'1'}};
  const run = async (action, input) => {
    const result = execFile(tool.toolPath, ['-B', fixture, action, home], {encoding:'utf8', timeout:15000});
    result.child.stdin.end(JSON.stringify(input));
    const {stdout} = await result;
    return JSON.parse(stdout.trim().split('\n').at(-1));
  };
  const {workspaceKey, checkoutPath} = await run('setup');
  return {tool, run, workspaceKey, checkoutPath};
}

async function developer(t, page, live, workspace) {
  const {tool, run, workspaceKey, checkoutPath} = workspace;
  const client = new ToolProcessClient();
  t.after(() => client.stop());
  const call = (args,input) => client.request(tool,'legacy-source',args,workspaceKey,input);
  const {items}=await call(['catalog','--type',page ? 'page':'procedure']);
  const {sourceId,sourcePath,recordId}=items.find(x=>x.sourceId===(page || 'FN-ROW'));
  const identity={sourceId,sourcePath,recordId};
  const file=path.join(checkoutPath,sourcePath);
  const read=()=>fs.readFileSync(file,'utf8');
  const sync=()=>run('sync-snapshot',{workspaceKey,sourceId,version:live.version,content:live.content});
  const publication = createDatabasePublication(path.join(tool.toolHome,'journal'),{
    resolveContext:async(_key,_id,_binding,readOnly)=>{
      if(live.disabled && !readOnly)throw new Error('当前项目已关闭源码上传');
      return {pageOrigin:origin};
    },
    authorizeTarget:async()=>{
      live.onAuthorize?.();
      return {workspace:{databaseCheckout:true}};
    },
    confirmCandidate:async(key,input)=>{assert.equal(key,workspaceKey);return call(['publish-confirm'],input);},
    browserRequest:async(_ctx,action,target,evidence)=>{
      if(action==='read' && live.beforeRead) live.beforeRead();
      if(action==='read')return {...target,...(!page?{procedureId:'PR-1'}:{}),version:live.version,content:live.content,canSave:true};
      assert.equal(action,'save');
      assert.equal(evidence.expectedVersion,live.version);
      live.writes++;
      live.content=evidence.content;
      live.version='v'+(live.writes+1);
      return {operationId:evidence.operationId,version:live.version};
    },
    refreshMirror:async(_target,evidence)=>run('refresh-shared',{
      ...evidence,shared:{content:live.content,version:live.version},
    }),
  });
  const inspect=async(threeWay=true)=>{
    const {sourceHash,reviewId}=await call(['publish-preview'],{...identity,compareMirror:true});
    const input={...identity,workspaceKey,contextId:'ctx',sourceHash,reviewId,compareMirror:true};
    const {merge,latestContent,...native}=await publication.inspectSource({...input,threeWay,includeLatest:true});
    return {merge,input:{...input,native,confirmationId:randomUUID(),...(merge?.reviewId?{mergeReviewId:merge.reviewId}:{})}};
  };
  return {file,read,sync,inspect,submit:input=>publication.submit(input),edit:text=>fs.writeFileSync(file,text)};
}

// Prepare the independent homes serially before the concurrent scenarios.
test.describe('two independent DATABASE developers', {concurrency: 3}, () => {
  const scenarios = [null, 'PG-FORM', 'PG-SERVICE'].map(page => ({page}));
  let suiteDir, revocation;
  test.before(async () => {
    suiteDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-cross-')));
    // On Windows, simultaneous setup processes can exceed the per-process timeout.
    for (const scenario of scenarios) {
      const dir = path.join(suiteDir, scenario.page || 'procedure');
      scenario.alice = await prepareWorkspace(path.join(dir, 'alice'));
      scenario.bob = await prepareWorkspace(path.join(dir, 'bob'));
    }
    revocation = await prepareWorkspace(path.join(suiteDir, 'revocation'));
  });
  test.after(() => {
    if (suiteDir) fs.rmSync(suiteDir, {force: true, recursive: true});
  });

  for (const scenario of scenarios) {
    test(`${scenario.page || 'procedure'} stale draft and crossed uploads`, {timeout: 90000}, t => crossedUploads(t, scenario));
  }

  test('DATABASE rechecks upload permission after the final candidate and target checks', async t=>{
    const live={version:'v1',writes:0};
    const dev=await developer(t,null,live,revocation);
    live.content=dev.read();
    dev.edit('local_change();');
    const {input}=await dev.inspect();
    let checks=0;
    live.onAuthorize=()=>{if(++checks===2) live.disabled=true;};
    const error=await dev.submit(input).then(()=>undefined,reason=>reason);
    assert.equal(checks,2);
    assert.equal(live.writes,0,'must not save after revocation');
    assert.match(error?.message,/当前项目已关闭源码上传/);
    assert.equal(dev.read(),'local_change();');
  });
});

async function crossedUploads(t, {page, alice, bob}) {
  const live={version:'v1',writes:0};
  const a = await developer(t, page, live, alice);
  const b = await developer(t, page, live, bob);
  assert.notEqual(a.file,b.file);
  const source=(first,second)=>page==='PG-SERVICE'
    ? JSON.stringify({...JSON.parse(original),compScript:[first,'unchanged();',second].join('\n')})
    : page
    ? JSON.stringify({...JSON.parse(original),title:first,buttons:[{id:'SAVE',bntType:'save',name:second}]})
    : [first,'unchanged();',second].join('\n');
  const original=a.read();
  live.content=source('initial','before');
  await a.sync(); await b.sync();
  a.edit(source('alice','before'));
  b.edit(source('initial','bob'));
  const obsolete=await b.inspect();
  assert.equal((await a.submit((await a.inspect()).input)).state,'VERIFIED');
  assert.equal((await b.submit(obsolete.input)).state,'NOT_WRITTEN');
  assert.equal(live.writes,1);
  const clean=await b.inspect();
  assert.equal(clean.merge.state,'READY');
  assert.equal(clean.merge.overwrite,undefined);
  assert.equal(clean.merge.content,source('alice','bob'));
  await b.sync();
  assert.equal(b.read(),source('alice','bob'));
  b.edit(source('initial','bob')); // stale editor write after a successful sync
  const stale=await b.inspect();
  assert.equal(stale.merge.overwrite.count,1);
  assert.equal(stale.merge.overwrite.protectedContent,source('alice','bob'));
  await assert.rejects(b.submit({...stale.input,mergeReviewId:undefined}),/防覆盖/);
  await assert.rejects(b.submit(stale.input),/单独核对/);
  await assert.rejects(b.submit({...stale.input,mergeReviewId:'0'.repeat(64),overwriteChoice:'replace'}),/合并结果已变化/);
  live.version='v2-later';
  await assert.rejects(b.submit({...stale.input,overwriteChoice:'protect'}),/合并结果已变化/);
  assert.equal(live.writes,1);
  const raced=await b.inspect();
  let reads=0;
  live.beforeRead=()=>{if(++reads===2)live.version='v2-during-save';};
  const stopped=await b.submit({...raced.input,overwriteChoice:'protect'});
  assert.equal(stopped.reason,'PLATFORM_VERSION_CHANGED');
  assert.equal(live.writes,1);
  delete live.beforeRead;
  const next=await b.inspect();
  assert.equal((await b.submit({...next.input,overwriteChoice:'protect'})).state,'VERIFIED');
  assert.equal(live.content,source('alice','bob'));
  assert.equal(live.writes,2);
  assert.equal(b.read(),live.content);
  await a.sync();
  a.edit(source('alice','before'));
  const reverse=await a.inspect();
  assert.equal(reverse.merge.overwrite.protectedContent,undefined);
  await assert.rejects(a.submit({...reverse.input,overwriteChoice:'protect'}),/单独核对/);
  assert.equal(live.writes,2);
  assert.equal((await a.submit({...reverse.input,overwriteChoice:'replace'})).state,'VERIFIED');
  assert.equal(live.content,source('alice','before'));
  assert.equal(live.writes,3);

  // Two incompatible changes at one location must not silently pick either side.
  await a.sync(); await b.sync();
  a.edit(source('new-a','before'));
  b.edit(source('new-b','before'));
  assert.equal((await a.submit((await a.inspect()).input)).state,'VERIFIED');
  const conflict=await b.inspect();
  assert.equal(conflict.merge.state,'CONFLICT');
  assert.equal((await b.submit(conflict.input)).state,'NOT_WRITTEN');
  await b.sync();
  assert.equal(b.read(),source('new-b','before'));
  assert.equal((await b.inspect()).merge.state,'CONFLICT');
  b.edit(source('new-a + new-b','before'));
  const manual=await b.inspect(false);
  assert.equal(manual.merge.overwrite.manual,true);
  await assert.rejects(b.submit({...manual.input,manualReview:true}),/单独核对/);
  await assert.rejects(b.submit({...manual.input,overwriteChoice:'replace'}),/合并结果已变化/);
  assert.equal(live.writes,4);
  assert.equal((await b.submit({...manual.input,manualReview:true,overwriteChoice:'replace'})).state,'VERIFIED');
  assert.equal(live.content,source('new-a + new-b','before'));
  assert.equal(live.writes,5);

  // B can also save a normal automatic merge without first syncing A's changes.
  await a.sync(); await b.sync();
  a.edit(source('final-a','before'));
  b.edit(source('new-a + new-b','final-b'));
  assert.equal((await a.submit((await a.inspect()).input)).state,'VERIFIED');
  const combined=await b.inspect();
  assert.equal(combined.merge.overwrite,undefined);
  assert.equal(combined.merge.content,source('final-a','final-b'));
  const saved=await b.submit(combined.input);
  assert.equal(saved.state,'VERIFIED');
  assert.equal(live.content,source('final-a','final-b'));
  assert.equal(b.read(),live.content);
  await assert.rejects(b.submit(combined.input),/没有.*变更|变化/);
  assert.equal(live.writes,7);
}
