const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const test = require('node:test');
const { ToolProcessClient, requestKind, requestTimeoutMs } = require('../src/tool-process-client');

const fakeHost = `
const readline = require('node:readline');
process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({id:request.id,type:'result',ok:true,result:{command:request.command,kind:request.requestKind}})+'\\n');
});
`;

test('reviewed requests require the capability of the actual host before sending any bytes', async () => {
  const { ToolJsonClient } = require('../src/tool-json-client');
  const tool = { toolHome: '/fixture', toolPath: '/unused' };
  const options = { requiredCapability: 'api-source-review-v1' };
  const writes = [];
  let supportsReview = false;
  const client = new ToolProcessClient({ spawnProcess: () => {
    const capabilities = supportsReview ? [options.requiredCapability] : [];
    const code = fakeHost.replace('result:{command:', 'result:{ok:true,command:')
      .replace('protocolVersion:1', 'protocolVersion:1,version:"0.5.0",capabilities:' + JSON.stringify(capabilities));
    const child = spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'pipe'] });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (data, ...args) => {
      writes.push(JSON.parse(data).args[0]);
      return write(data, ...args);
    };
    return child;
  } });
  const api = new ToolJsonClient({ getTool: async () => tool, processClient: client });
  const catalog = () => api.run('projects.demo', 'api', ['systems', '--stdin'], {forScope:true}, options);
  const unsupported = { code:'TOOLHOST_CAPABILITY_REQUIRED', dispatched:false, outcomeKnown:true };
  try {
    await assert.rejects(catalog(), unsupported);
    assert.deepEqual(writes, []);
    await api.run('projects.demo', 'api', ['status']);
    await client.stop();
    supportsReview = true;
    assert.equal((await catalog()).ok, true);
    await client.stop();
    supportsReview = false;
    await assert.rejects(catalog(), unsupported);
    assert.deepEqual(writes, ['status', 'systems']);
    assert.equal(client.hasPendingRequests, false);
  } finally { await client.stop(); }
});

test('a request requiring a host capability never falls back to an unchecked CLI', async () => {
  const { ToolJsonClient } = require('../src/tool-json-client');
  const api = new ToolJsonClient({getTool:async()=>({toolHome:'/fixture',toolPath:'/unused'}),spawnProcess:assert.fail});
  await assert.rejects(api.run('projects.demo', 'api', ['scope-save'], {}, {requiredCapability:'api-source-review-v1'}),
    {code:'TOOLHOST_CAPABILITY_REQUIRED', dispatched:false, outcomeKnown:true});
});

test('ToolHost receives the installed dependency environment explicitly', async () => {
  let environment;
  const client = new ToolProcessClient({ env: { PATH: '/old-parent', KEEP: 'preserved' }, spawnProcess: (_exe, _args, options) => {
    environment = options.env;
    return spawn(process.execPath, ['-e', fakeHost], { stdio: ['pipe', 'pipe', 'pipe'] });
  } });
  try {
    await client.request({ toolPath: '/fixture', toolHome: '/fixture-home', env: { PATH: '/installed-git' } }, 'workspaces');
    assert.equal(environment.PATH, '/installed-git');
    assert.equal(environment.KEEP, 'preserved');
  } finally { await client.stop(); }
});

test('reuses one ToolHost for consecutive requests and stops it on dispose', async () => {
  let starts = 0;
  const client = new ToolProcessClient({
    spawnProcess: () => {
      starts += 1;
      const host = fakeHost.replace('protocolVersion:1', 'protocolVersion:1,version:"0.4.3"');
      return spawn(process.execPath, ['-e', host], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
  });
  const tool = { toolPath: '/unused', toolHome: '/unused-home' };
  const results = await Promise.all([
    client.request(tool, 'workspaces'),
    client.request(tool, 'api', ['catalog'], 'products.a'),
    client.request(tool, 'api', ['write'], 'products.a'),
  ]);
  assert.deepEqual(results.map((result) => result.kind), ['read', 'read', 'write']);
  assert.equal(starts, 1);
  assert.equal(client.backendVersion, '0.4.3');
  await client.stop();
  assert.equal(client.child, null);
});

test('retains the resolved API path conflict from a ToolHost error', async () => {
  const details = { codeRoot: '/tool', apiContextPath: '/tool/project/context/api' };
  const response = {code:'API_PRIVATE_HOME_REQUIRED',message:'API local path conflict',details};
  const host = fakeHost.replace('ok:true,result:{command:request.command,kind:request.requestKind}', 'ok:false,error:' + JSON.stringify(response));
  const client = new ToolProcessClient({
    spawnProcess: () => spawn(process.execPath, ['-e', host], { stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  try {
    await assert.rejects(client.request({toolPath:'/fixture',toolHome:'/data'}, 'api', ['status'], 'ws_fixture'), response);
  } finally {
    await client.stop();
  }
});

test('replaces an idle development ToolHost when VERSION changes at the same path', async t => {
  const children = [];
  const client = new ToolProcessClient({spawnProcess: () => {
    const version = children.length ? '0.4.10' : '0.4.9';
    const host = fakeHost.replace('protocolVersion:1', `protocolVersion:1,version:"${version}"`);
    const child = spawn(process.execPath, ['-e', host], {stdio:['pipe','pipe','pipe']});
    children.push(child);
    return child;
  }});
  t.after(() => client.stop());
  const tool = {toolPath:'/python',toolEntry:'/repo/scripts/guthon_tool.py',toolHome:'/data',developmentVersion:'0.4.9'};
  await client.request(tool, 'api', ['index'], 'products.demo');
  assert.equal(client.backendVersion, '0.4.9');

  const updated = {...tool, developmentVersion:'0.4.10'};
  await Promise.all([
    client.request(updated, 'api', ['index'], 'products.demo'),
    client.request(updated, 'api', ['catalog'], 'products.demo'),
  ]);
  assert.equal(children.length, 2);
  assert.equal(children[0].exitCode, 0);
  assert.equal(client.backendVersion, '0.4.10');
});

test('runtime switches cannot kill in-flight writes and workspace changes keep their captured identities', async () => {
  const host=`const readline=require('node:readline');process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');
    readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
      process.stdout.write(JSON.stringify({type:'progress',message:'started'})+'\\n');
      setTimeout(()=>process.stdout.write(JSON.stringify({id:r.id,type:'result',ok:true,result:{workspaceKey:r.workspaceKey}})+'\\n'),80);});`;
  let starts=0,started;
  const ready=new Promise(resolve=>{started=resolve;});
  const client=new ToolProcessClient({onProgress:message=>{if(message.type==='progress')started();},spawnProcess:()=>{
    starts++;return spawn(process.execPath,['-e',host],{stdio:['pipe','pipe','pipe']});
  }});
  const tool={toolPath:'/tool',toolHome:'/first'};
  const first=client.request(tool,'api',['write'],'products.first');
  await ready;
  await assert.rejects(client.request({...tool,toolHome:'/other'},'api',['write'],'products.other'),/原写入未被中断/);
  const second=client.request(tool,'api',['write'],'products.second');
  assert.equal((await first).workspaceKey,'products.first');
  assert.equal((await second).workspaceKey,'products.second');
  assert.equal(starts,1);
  await client.stop();
});

test('switching runtime during startup cannot strand the original request', async () => {
  const delayed=fakeHost.replace("process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');", "setTimeout(()=>process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n'),80);");
  let starts=0;
  const client=new ToolProcessClient({spawnProcess:()=>{starts++;return spawn(process.execPath,['-e',delayed],{stdio:['pipe','pipe','pipe']});}});
  const tool={toolPath:'/tool',toolHome:'/original'};
  const original=client.request(tool,'api',['write'],'products.first');
  await assert.rejects(client.request({...tool,toolHome:'/other'},'api',['write'],'products.other'),/正在启动或写入/);
  assert.equal((await original).kind,'write');
  assert.equal(starts,1);
  await client.stop();
});

test('active cancellation on an older host waits for the real result without sending unknown frames', async () => {
  const host=`const readline=require('node:readline');process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');
    readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
      if(r.type==='cancel')process.exit(7);
      process.stderr.write('started\\n');setTimeout(()=>process.stdout.write(JSON.stringify({id:r.id,type:'result',ok:true,result:{finished:true}})+'\\n'),80);});`;
  let cancel;
  const messages=[];
  const token={isCancellationRequested:false,onCancellationRequested(callback){cancel=callback;return {dispose(){}};}};
  const client=new ToolProcessClient({spawnProcess:()=>spawn(process.execPath,['-e',host],{stdio:['pipe','pipe','pipe']})});
  const result=await client.request({toolPath:'/tool',toolHome:'/home'},'reindex',[],'products.demo',undefined,
    {token,onOutput:value=>{messages.push(value);if(value.includes('started'))cancel();}});
  assert.equal(result.finished,true);assert.match(messages.join(''),/版本不支持协作式取消/);
  await client.stop();
});

test('classifies API mutations as writes so they cannot be replayed as reads', () => {
  assert.equal(requestKind('api', ['login']), 'write');
  assert.equal(requestKind('api', ['refresh']), 'write');
  assert.equal(requestKind('api', ['status']), 'read');
  assert.equal(requestKind('api', ['search']), 'read');
});

test('allows API synchronization to exceed the normal ToolHost wait', () => {
  assert.equal(requestTimeoutMs('api', ['pull']), 30 * 60 * 1000);
  assert.equal(requestTimeoutMs('api', ['refresh']), 30 * 60 * 1000);
  assert.equal(requestTimeoutMs('api', ['upload']), 30 * 60 * 1000);
  assert.equal(requestTimeoutMs('reindex'), 30 * 60 * 1000);
  assert.equal(requestTimeoutMs('api', ['write']), 120000);
});

test('restarts a crashed read once and never replays an uncertain write', async () => {
  const crashHost = `
const readline = require('node:readline');
process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');
readline.createInterface({input:process.stdin}).on('line', () => process.exit(7));
`;
  let readStarts = 0;
  const readClient = new ToolProcessClient({
    spawnProcess: () => spawn(process.execPath, ['-e', ++readStarts === 1 ? crashHost : fakeHost], {
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  });
  const tool = { toolPath: '/unused', toolHome: '/unused-home' };
  assert.equal((await readClient.request(tool, 'workspaces')).kind, 'read');
  assert.equal(readStarts, 2);
  await readClient.stop();

  let writeStarts = 0;
  const writeClient = new ToolProcessClient({
    spawnProcess: () => {
      writeStarts += 1;
      return spawn(process.execPath, ['-e', crashHost], { stdio: ['pipe', 'pipe', 'pipe'] });
    },
  });
  await assert.rejects(writeClient.request(tool, 'api', ['write']), /写入结果未知/);
  assert.equal(writeStarts, 1);
});

test('terminates a timed-out ToolHost before retrying a read', async () => {
  const idleHost = `
process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');
process.stdin.resume();
`;
  let starts = 0;
  const client = new ToolProcessClient({
    spawnProcess: () => spawn(process.execPath, ['-e', ++starts === 1 ? idleHost : fakeHost], {
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  });
  const tool = { toolPath: '/unused', toolHome: '/unused-home' };
  assert.equal((await client.request(tool, 'workspaces', [], '', undefined, { timeoutMs: 50 })).kind, 'read');
  assert.equal(starts, 2);
  await client.stop();
});

test('oversized unterminated ToolHost output terminates without replaying reads', async () => {
  let starts = 0;
  const client = new ToolProcessClient({ spawnProcess: () => {
    starts += 1;
    return spawn(process.execPath, ['-e', `process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n'); process.stdin.on('data',()=>process.stdout.write('x'.repeat(9*1024*1024)));`], {stdio:['pipe','pipe','pipe']});
  } });
  try {
    await assert.rejects(client.request({toolPath:'/unused',toolHome:'/unused'}, 'workspaces'), /协议输出超过限制/);
    assert.equal(starts, 1);
  } finally { await client.stop(); }
});

test('write timeouts settle even when the host ignores SIGTERM', async () => {
  const client = new ToolProcessClient({ spawnProcess: () => spawn(process.execPath, ['-e', `process.on('SIGTERM',()=>{}); process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n'); process.stdin.resume();`], {stdio:['pipe','pipe','pipe']}) });
  try {
    await assert.rejects(client.request({toolPath:'/unused',toolHome:'/unused'}, 'pull', [], 'products.demo', undefined, {timeoutMs:20}), /写入等待超时，结果未知/);
  } finally { await client.stop(); }
});

test('setup timeout keeps the last matching phase and permits readback after host exit', async () => {
  const waitingHost = `
const readline = require('node:readline');
const { spawn } = require('node:child_process');
process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  // A short-lived descendant keeps the host's stderr pipe open after the host is killed.
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {stdio:['ignore','ignore',2]}).unref();
  for (const [id, phase] of [[request.id, '核对目录'], [request.id, '创建 Git 仓库'], ['unrelated', '团队同步']]) {
    process.stdout.write(JSON.stringify({id,type:'progress',setupPhase:phase,message:phase})+'\\n');
  }
});
`;
  let starts = 0;
  const client = new ToolProcessClient({
    spawnProcess: () => spawn(process.execPath, ['-e', ++starts === 1 ? waitingHost : fakeHost], { stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  const tool = { toolPath: '/fixture', toolHome: '/data' };
  try {
    await assert.rejects(client.request(tool, 'setup', [], '', undefined, { timeoutMs: 350 }), error => {
      assert.equal(error.code, 'SETUP_REQUEST_TIMEOUT');
      assert.match(error.message, /最后进入「创建 Git 仓库」/);
      assert.doesNotMatch(error.message, /团队同步/);
      return true;
    });
    assert.equal((await client.request(tool, 'configuration-info')).kind, 'read');
    assert.equal(starts, 2);
  } finally {
    await client.stop();
  }
});

test('Node command classification and timeouts derive from the Python authority byte for byte', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const authority = fs.readFileSync(path.resolve(__dirname, '../../../../scripts/common/command_metadata.json'));
  const bundled = fs.readFileSync(path.resolve(__dirname, '../data/tool-command-metadata.json'));
  assert.ok(authority.equals(bundled), 'Run npm run build:bridge after editing command_metadata.json');
  const metadata = JSON.parse(authority.toString('utf8'));
  for (const [command, entry] of Object.entries(metadata.commands)) {
    if(command==='api') continue; // API dispatch uses the required action's metadata.
    assert.equal(requestKind(command), entry.kind, command);
    assert.equal(requestTimeoutMs(command), entry.timeoutMs, command);
  }
  for (const [action, entry] of Object.entries(metadata.apiActions)) {
    assert.equal(requestKind('api', [action]), entry.kind, action);
    assert.equal(requestTimeoutMs('api', [action]), entry.timeoutMs, action);
  }
  assert.equal(requestKind('unknown-command'), 'write');
  assert.equal(requestKind('api', ['unknown-action']), 'write');
  assert.equal(requestKind('api', ['toString']), 'write');
  assert.equal(requestTimeoutMs('unknown-command'), metadata.defaultTimeoutMs);
});


test('artifact output flags are non-replayable on both query families', () => {
  assert.equal(requestKind('context-pack', ['--write-context']), 'write');
  assert.equal(requestKind('database-query-readonly', ['--output=result.csv']), 'write');
  assert.equal(requestKind('database-diagnose', ['--output', 'result.csv']), 'write');
  assert.equal(requestKind('context-pack', ['--include-source']), 'read');
});


test('read metadata remains responsive during a long write without replaying it', async()=>{
 const host=`const readline=require('node:readline');let held;
 process.stdout.write(JSON.stringify({type:'ready',protocolVersion:1})+'\\n');
 const done=r=>process.stdout.write(JSON.stringify({id:r.id,type:'result',ok:true,result:{command:r.command}})+'\\n');
 readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
 if(r.releaseTestWrite){done(held);held=null;}else if(r.command==='sync-source')held=r;else done(r);});`;
 let starts=0;const client=new ToolProcessClient({spawnProcess:()=>{starts+=1;return spawn(process.execPath,['-e',host],{stdio:['pipe','pipe','pipe']});}});
 const tool={toolPath:'/unused',toolHome:'/unused-home'};
 const writing=client.request(tool,'sync-source',[],'products.demo');
 writing.catch(()=>{});
 try {
  while(!client.active)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal((await client.request(tool,'workspaces')).command,'workspaces');
  assert.equal(starts,2);assert.equal(client.active.kind,'write');
  client.child.stdin.write(JSON.stringify({releaseTestWrite:true})+'\n');
  assert.equal((await writing).command,'sync-source');
 } finally {await client.stop();}
 assert.equal(client.child,null);assert.equal(client.readClient,null);
});

test('interactive reads use the read lane during a normal-duration background index write',async()=>{
 const host=`const readline=require('node:readline');let held;
 console.log(JSON.stringify({type:'ready',protocolVersion:1}));
 const done=r=>console.log(JSON.stringify({id:r.id,type:'result',ok:true,result:{command:r.command,workspaceKey:r.workspaceKey}}));
 readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
 if(r.release){done(held);held=null;}else if(r.command==='api')held=r;else done(r);});`;
 let starts=0;const client=new ToolProcessClient({spawnProcess:()=>{starts++;return spawn(process.execPath,['-e',host],{stdio:['pipe','pipe','pipe']});}});
 const tool={toolPath:'/fixture',toolHome:'/home'};const writing=client.request(tool,'api',['index'],'products.demo',{paths:['one.json']});
 writing.catch(()=>{});
 try {
   while(!client.active)await new Promise(resolve=>setTimeout(resolve,2));
   const result=await client.request(tool,'search',[],'projects.other',undefined,{timeoutMs:2000});
   assert.equal(result.workspaceKey,'projects.other');assert.equal(starts,2);assert.equal(client.active.kind,'write');
   client.child.stdin.write(JSON.stringify({release:true})+'\n');await writing;
 } finally {await client.stop();}
});


test('workspace identity derives the same public metadata contract as Python',()=>{
 const {isWorkspaceKey}=require('../src/workspace-identity');
 for(const key of ['ws_123','ws_a-b.c','products.demo','projects.123','products.a_b-c.d','products..','projects._bad'])assert.equal(isWorkspaceKey(key),true);
 for(const key of ['',null,undefined,'.hidden','_hidden','-hidden','../path','projects../x','PRD demo'])assert.equal(isWorkspaceKey(key),false);
});

test('queue timeout rejects unsent work without killing or replaying the active write', async () => {
  const slowHost = `
    const readline=require('node:readline');
    console.log(JSON.stringify({type:'ready',protocolVersion:1}));
    readline.createInterface({input:process.stdin}).on('line',line=>{
      const r=JSON.parse(line);
      setTimeout(()=>console.log(JSON.stringify({type:'result',id:r.id,ok:true,result:{command:r.command}})),120);
    });`;
  let starts = 0;
  const client = new ToolProcessClient({ spawnProcess: () => {
    starts++;
    return spawn(process.execPath, ['-e', slowHost], { stdio: ['pipe', 'pipe', 'pipe'] });
  } });
  const tool={toolPath:'/fixture',toolHome:'/fixture'};
  const logs=[];
  try {
    const active=client.request(tool,'api',['refresh'],'projects.demo');
    while (!client.active) await new Promise(resolve=>setTimeout(resolve,5));
    await assert.rejects(client.request(tool,'api',['write'],'projects.demo',undefined,
      {queueTimeoutMs:20,onOutput:value=>logs.push(value)}),error=>error.code==='TOOLHOST_QUEUE_TIMEOUT' && /尚未发送/.test(error.message));
    assert.ok(client.child);
    assert.equal(client.jobs.length,0);
    assert.equal((await active).command,'api');
    assert.equal((await client.request(tool,'workspaces')).command,'workspaces');
    assert.equal(starts,1);
    assert.match(logs.join(''),/请求排队/);
  } finally {await client.stop();}
});

test('stopping and replacing a ToolHost discards the previous runtime identity and capabilities', async t => {
  let boots = 0;
  const client = new ToolProcessClient({spawnProcess() {
    const identity = boots++ === 0
      ? 'version:"0.5.0",buildId:"candidate",capabilities:["cancel-index-v1","lint-structured-v1"]'
      : 'version:"0.4.26",capabilities:["cancel-index-v1"]';
    const host = fakeHost.replace('protocolVersion:1', 'protocolVersion:1,' + identity);
    return spawn(process.execPath, ['-e', host], {stdio:['pipe','pipe','pipe']});
  }});
  t.after(() => client.stop());
  const tool = {mode:'packaged',toolHome:'/fixture/home',toolPath:'/fixture/new'};
  await client.request(tool, 'workspaces');
  assert.equal(client.backendBuildId, 'candidate');
  await client.stop();
  assert.equal(client.backendVersion, undefined);
  assert.equal(client.backendBuildId, undefined);
  assert.equal(client.capabilities.size, 0);
  assert.deepEqual(client.runtimeMetadata(tool), {});
  const previous = {...tool,toolPath:'/fixture/old'};
  await client.request(previous, 'workspaces');
  assert.deepEqual(client.runtimeMetadata(previous), {
    toolVersion:'0.4.26',buildId:undefined,capabilities:['cancel-index-v1'],
  });
  for (const changed of [tool, {...previous,toolHome:'/other'}, {...previous,env:{PATH:'/changed'}},
    {...previous,toolEntry:'new.pyz'}, {...previous,developmentVersion:'0.5.0'}]) {
    assert.deepEqual(client.runtimeMetadata(changed), {});
  }
  const child = client.child;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.end();
  await closed;
  assert.equal(client.backendVersion, undefined);
  assert.equal(client.backendBuildId, undefined);
  assert.equal(client.capabilities.size, 0);
  assert.deepEqual(client.runtimeMetadata(previous), {});
});

test('legacy runtime discovery obtains a missing build from the same host and does not mix versions', async t => {
  const tool = {mode:'packaged',toolHome:'/fixture/home',toolPath:'/fixture/old'};
  const buildId = 'sha256:' + 'a'.repeat(64);
  for (const returned of ['0.4.26','0.5.0']) {
    const host = fakeHost.replace('protocolVersion:1', 'protocolVersion:1,version:"0.4.26",capabilities:["cancel-index-v1"]')
      .replace('result:{command:request.command,kind:request.requestKind}', 'result:' + JSON.stringify({version:returned,buildId}));
    const client = new ToolProcessClient({spawnProcess:() => spawn(process.execPath,['-e',host],{stdio:['pipe','pipe','pipe']})});
    t.after(() => client.stop());
    await client.request(tool,'workspaces');
    assert.equal(client.runtimeMetadata(tool).buildId, undefined);
    if (returned === '0.4.26') {
      const confirmed = await client.confirmRuntime(tool);
      assert.deepEqual(confirmed,{toolVersion:returned,buildId,capabilities:['cancel-index-v1']});
      assert.deepEqual(await client.confirmRuntime(tool),confirmed);
      assert.equal(client.sequence,2,'repeated discovery uses the same confirmed build');
    } else {
      await assert.rejects(client.confirmRuntime(tool),/版本.*不一致/);
      assert.equal(client.backendBuildId,undefined);
    }
    assert.deepEqual(await client.confirmRuntime({...tool,toolHome:'/different'}),{});
    assert.equal(client.sequence,2);
  }
});

test('a delayed version from a stopped host cannot update the replacement', async t => {
  const tool={mode:'packaged',toolHome:'/fixture',toolPath:'/previous'};
  const next={...tool,toolPath:'/current'};
  const client = new ToolProcessClient({spawnProcess: exe => {
    const info = exe === tool.toolPath ? 'version:"0.4.26"' : 'version:"0.5.0",buildId:"current"';
    return spawn(process.execPath,['-e',fakeHost.replace('protocolVersion:1','protocolVersion:1,'+info)],{stdio:['pipe','pipe','pipe']});
  }});
  t.after(() => client.stop());
  await client.request(tool,'workspaces');
  const request=client.request.bind(client);
  let finish;
  client.request=async (runtime,command) => {
    if (command==='version') return new Promise(resolve=>{finish=resolve;});
    return request(runtime,command);
  };
  const pending=client.confirmRuntime(tool);
  await client.stop();
  await request(next,'workspaces');
  finish({version:'0.4.26',buildId:'sha256:'+'a'.repeat(64)});
  assert.deepEqual(await pending,{});
  assert.equal((await client.confirmRuntime(next)).buildId,'current');
  assert.equal(client.backendVersion,'0.5.0');
});

test('a request entering an idle host reserves its runtime before the next microtask', async t => {
  const starts = [];
  const client = new ToolProcessClient({spawnProcess: exe => {
    starts.push(exe);
    const script = fakeHost.replace('kind:request.requestKind', 'kind:request.requestKind,host:' + JSON.stringify(exe));
    return spawn(process.execPath, ['-e', script], {stdio:['pipe','pipe','pipe']});
  }});
  t.after(() => client.stop());
  const tool = {toolPath:'/first',toolHome:'/fixture'};
  await client.request(tool, 'workspaces');
  const write = client.request(tool, 'api', ['write'], 'projects.test');
  const busy = client.hasPendingRequests;
  const change = client.request({...tool,toolPath:'/second'}, 'workspaces');
  const [saved, switched] = await Promise.allSettled([write, change]);
  assert.equal(saved.status, 'fulfilled');
  assert.equal(saved.value.host, '/first');
  assert.equal(busy, true);
  assert.equal(switched.status, 'rejected');
  assert.equal(switched.reason.code, 'TOOLHOST_BUSY');
  assert.equal(switched.reason.dispatched, false);
  assert.deepEqual(starts, ['/first']);
  assert.equal(client.hasPendingRequests, false);
});

test('stop before dispatch rejects the request and never leaves work for a later host', async t => {
  const client = new ToolProcessClient({spawnProcess: () => spawn(process.execPath, ['-e', fakeHost], {stdio:['pipe','pipe','pipe']})});
  t.after(() => client.stop());
  const tool = {toolPath:'/fixture',toolHome:'/fixture-home'};
  await client.request(tool, 'workspaces');
  const result = client.request(tool, 'api', ['write'], 'projects.test').then(value => ({value}), error => ({error}));
  await client.stop();
  assert.equal(client.jobs.length, 0);
  assert.equal(client.hasPendingRequests, false);
  const {error} = await result;
  assert.equal(error.code, 'TOOLHOST_STOPPED_BEFORE_DISPATCH');
  assert.equal(error.dispatched, false);
  assert.equal(error.outcomeKnown, true);
});

test('closing while the previous runtime exits cannot start the replacement afterwards', async t => {
  const starts = [];
  const client = new ToolProcessClient({spawnProcess:exe=>{
    starts.push(exe);
    return spawn(process.execPath, ['-e', fakeHost], {stdio:['pipe','pipe','pipe']});
  }});
  t.after(()=>client.stop());
  const tool={toolPath:'/first',toolHome:'/fixture'};
  await client.request(tool,'workspaces');
  const pending=client.request({...tool,toolPath:'/next'}, 'api', ['write'], 'projects.test');
  const refused=assert.rejects(pending,{code:'TOOLHOST_STOPPED_BEFORE_DISPATCH',dispatched:false,outcomeKnown:true});
  await client.stop();
  await refused;
  assert.deepEqual(starts,['/first']);
  assert.equal(client.child,null);
  assert.equal(client.hasPendingRequests,false);
});
