const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { readWorkspaces, readWorkspaceRegistry, WorkspaceRegistry } = require('../src/workspace-registry');

function spawnResult({ stdout = '', stderr = '', code = 0 } = {}) {
  return (_command, _args, _options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  };
}

test('reads the machine-readable multi-workspace registry', async () => {
  const workspaces = [{ workspaceKey: 'products.a' }, { workspaceKey: 'projects.b' }];
  const result = await readWorkspaces(
    { mode: 'packaged', toolPath: '/tool', toolHome: '/home' },
    spawnResult({ stdout: JSON.stringify({ ok: true, workspaces }) })
  );
  assert.deepEqual(result, workspaces);
});

test('rejects an invalid workspace registry instead of silently showing no projects', async () => {
  await assert.rejects(
    readWorkspaces(
      { mode: 'packaged', toolPath: '/tool', toolHome: '/home' },
      spawnResult({ stdout: JSON.stringify({ ok: true }) })
    ),
    /工作区列表无效/
  );
});

test('preserves project diagnostics without changing list consumers', async () => {
  const snapshot = {workspaces:[{workspaceKey:'ws_ok',sourceMode:'api'}],
    configErrors:[{workspaceKey:'projects.bad',code:'CONFIG_INVALID',message:'需要修复路径'}]};
  const tool = {mode:'packaged',toolPath:'/tool',toolHome:'/home'};
  assert.deepEqual(await readWorkspaceRegistry(tool,spawnResult({stdout:JSON.stringify({ok:true,...snapshot})})),snapshot);
  const registry = new WorkspaceRegistry(async () => snapshot);
  assert.deepEqual(await registry.get(tool),snapshot.workspaces);
  assert.deepEqual(await registry.getSnapshot(tool),snapshot);
});

test('rejects malformed diagnostics instead of losing invalid projects', async () => {
  await assert.rejects(readWorkspaceRegistry({mode:'packaged',toolPath:'/tool',toolHome:'/home'},
    spawnResult({stdout:JSON.stringify({ok:true,workspaces:[],configErrors:{hidden:true}})})),/configErrors/);
});

test('shares one request across views and invalidates after a workspace change', async () => {
  let reads = 0;
  let finish;
  const registry = new WorkspaceRegistry(() => {
    reads += 1;
    return new Promise((resolve) => { finish = resolve; });
  });
  const tool = { toolPath: '/tool', toolHome: '/home' };
  const first = registry.get(tool);
  const second = registry.get(tool);
  await Promise.resolve();
  assert.equal(reads, 1);
  finish({ configErrors: [], workspaces: [{ workspaceKey: 'products.a' }] });
  assert.deepEqual(await first, await second);
  assert.deepEqual(await registry.get(tool), [{ workspaceKey: 'products.a' }]);
  assert.equal(reads, 1);
  registry.invalidate();
  const next = registry.get(tool);
  await Promise.resolve();
  finish({ configErrors: [], workspaces: [{ workspaceKey: 'products.b' }] });
  assert.deepEqual(await next, [{ workspaceKey: 'products.b' }]);
  assert.equal(reads, 2);
});

test('does not cache a failed request or an old result after invalidation', async () => {
  let reads = 0;
  let finish;
  const registry = new WorkspaceRegistry(() => {
    reads += 1;
    return new Promise((resolve, reject) => { finish = { resolve, reject }; });
  });
  const tool = { toolPath: '/tool', toolHome: '/home' };
  const failed = registry.get(tool);
  await Promise.resolve();
  finish.reject(new Error('offline'));
  await assert.rejects(failed, /offline/);
  const stale = registry.get(tool);
  await Promise.resolve();
  registry.invalidate();
  finish.resolve({ configErrors: [], workspaces: [{ workspaceKey: 'products.old' }] });
  await stale;
  const current = registry.get(tool);
  await Promise.resolve();
  finish.resolve({ configErrors: [], workspaces: [{ workspaceKey: 'products.new' }] });
  assert.deepEqual(await current, [{ workspaceKey: 'products.new' }]);
  assert.equal(reads, 3);
});

test('workspace discovery keeps runtime generations separate even at the same path', async () => {
  let reads = 0;
  const registry = new WorkspaceRegistry(async () => ({workspaces:[++reads],configErrors:[]}));
  const tool = {mode:'source-development',toolHome:'/fixture',toolPath:'/python',toolEntry:'/dev',developmentVersion:'0.4.26'};
  assert.deepEqual(await registry.get(tool), [1]);
  const next = {...tool,developmentVersion:'0.5.0'};
  assert.deepEqual(await registry.get(next), [2]);
  assert.deepEqual(await registry.get({...next}), [2]);
  assert.deepEqual(await registry.get({...next,env:{PATH:'/other'}}), [3]);
});

test('a confirmed ToolHost refreshes only its registered entry and never claims another window', t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const {refreshDiscoveredRuntime} = require('../src/workspace-registry');
  const {writeRuntimeDescriptor} = require('../src/tool-runtime');
  const toolHome = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-owner-'));
  t.after(() => fs.rmSync(toolHome,{recursive:true,force:true}));
  const old = {mode:'packaged',toolPath:'/fixture/0.4.26',toolHome};
  const next = {...old,toolPath:'/fixture/0.5.0'};
  const fresh = {toolVersion:'0.5.0',nexusVersion:'3.0.0',buildId:'current',capabilities:['lint-structured-v1']};
  const legacy = {toolVersion:'0.4.26',nexusVersion:'3.0.0',capabilities:['cancel-index-v1']};
  const file = path.join(toolHome,'var','nexus','tool-runtime.json');
  const read = () => JSON.parse(fs.readFileSync(file,'utf8'));
  refreshDiscoveredRuntime(next,old,fresh);
  refreshDiscoveredRuntime(next,undefined,fresh);
  refreshDiscoveredRuntime(next,next,{nexusVersion:'3.0.0'});
  assert.equal(fs.existsSync(file),false);
  refreshDiscoveredRuntime(next,next,fresh);
  const confirmed = read();
  assert.equal(confirmed.toolVersion, '0.5.0');
  assert.equal(confirmed.buildId,'current');
  assert.deepEqual(confirmed.capabilities,['lint-structured-v1']);
  refreshDiscoveredRuntime(old,old,legacy);
  assert.deepEqual(read(),confirmed);
  writeRuntimeDescriptor(old,fresh);
  refreshDiscoveredRuntime(old,old,legacy);
  assert.equal(read().toolVersion,'0.4.26');
  assert.equal(read().buildId,undefined);
  assert.deepEqual(read().capabilities,['cancel-index-v1']);
  assert.equal(read().workspaceResolveCommand[0],old.toolPath);
  fs.writeFileSync(file,'incomplete');
  assert.throws(() => refreshDiscoveredRuntime(old,old,legacy),SyntaxError);
  assert.equal(fs.readFileSync(file,'utf8'),'incomplete');
});
