const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { signingPayload } = require('../src/release-signature');
const { verifiedRelease, ASSETS, CATALOG_ASSET, NEXUS_ID, ReleaseCatalogUnavailable } = require('../src/release-catalog');
const { readArchive, archiveJson } = require('../src/update-archive');
const { updateRoot, saveJson, managedChrome, updatePlan, hostSettings, prepareUpdate, applyUpdate, interruptedUpdate } = require('../src/component-update');
const { localDay, needsDailyCheck, supportsEditor } = require('../src/update-center');

const { fixture, zip, rules } = require('./update-fixture');

test('component checks reject a data directory setting that points at its development root', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-update-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const folder = path.join(home, 'var');
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(home, 'config'));
  fs.writeFileSync(path.join(home, 'config/guthon.json'), '{"schemaVersion":3}');

  assert.throws(() => updateRoot(folder), /请重新连接本地数据目录/);
  assert.equal(updateRoot(home), path.join(folder, 'nexus', 'updates'));
});

test('three-component catalog is signed; versions and per-file hashes cannot be swapped', async t => {
  const f = fixture(t); const verified = await f.signed();
  assert.equal(verified.catalog.components.nexus.version, '2.5.0');
  f.data[CATALOG_ASSET] = Buffer.from(JSON.stringify({ ...f.catalog, releaseVersion: '99.0.0' }));
  await assert.rejects(f.signed(), /哈希/);
});
test('signed catalog accepts the previous macOS archive and uses its signed asset during preparation', async t => {
  const f = fixture(t, { legacyMac: true });
  const verified = await f.signed();
  const plan = [{ id: 'tool', update: true }];
  const result = await prepareUpdate(verified, plan, f.root, { platform: 'darwin', arch: 'arm64', downloader: f.downloader });
  assert.deepEqual(Object.keys(result.files), ['GuthonCodeTool-macos-arm64.zip']);
});
test('Windows ZIP updates the backend and Nexus together using the signed archive', async t => {
  const windowsArchive = zip({
    'GuthonCodeTool/GuthonCodeTool.exe': 'new tool',
    'GuthonCodeTool/_internal/python312.dll': 'dependency',
  });
  const f = fixture(t, { windowsArchive });
  const original = path.join(f.root, 'legacy.exe');
  fs.writeFileSync(original, 'old tool');
  const plan = updatePlan(f.catalog, { ...f.current, chromeVersion: f.release.version });
  const platform = { platform: 'win32', arch: 'x64' };
  const prepared = await prepareUpdate(await f.signed(), plan, f.root, { ...platform, downloader: f.downloader,
    processRunner: async (executable, args) => {
      assert.equal(fs.readFileSync(path.join(path.dirname(executable), '_internal', 'python312.dll'), 'utf8'), 'dependency');
      assert.ok(['version', 'self-test'].includes(args[0]));
      return { stdout: JSON.stringify({ version: f.release.version }) };
    } });
  assert.deepEqual(Object.keys(prepared.files), ['GuthonCodeTool-windows-x64.zip', ASSETS.nexus]);
  const result = await applyUpdate(prepared, f.root, { ...platform, mode: 'packaged', bundledTrustFile: f.trustFile,
    switchBackend: async backend => {
      assert.equal(fs.readFileSync(backend.toolPath, 'utf8'), 'new tool');
      return { toolPath: original, version: f.current.toolVersion };
    }, installNexus: async file => assert.equal(file, prepared.files[ASSETS.nexus]) });
  assert.deepEqual(result.completed, ['tool', 'nexus']);
  assert.equal(result.previousBackend.toolPath, original);
  assert.equal(fs.readFileSync(original, 'utf8'), 'old tool');
});

test('an incomplete Windows ZIP cannot switch the executable or replace an installed directory', async t => {
  const f = fixture(t, { windowsArchive: zip({ 'GuthonCodeTool/GuthonCodeTool.exe': 'missing dependencies' }) });
  const platform = { platform: 'win32', arch: 'x64' };
  const installed = path.join(f.root, 'runtime', f.release.version, 'GuthonCodeTool.exe');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, 'old tool');
  const prepared = await prepareUpdate(await f.signed(), [{ id: 'tool', update: true }], f.root, { ...platform,
    downloader: f.downloader, processRunner: () => assert.fail('incomplete ZIP must never run') });
  await assert.rejects(applyUpdate(prepared, f.root, { ...platform, mode: 'packaged', bundledTrustFile: f.trustFile,
    switchBackend: () => assert.fail('incomplete ZIP must never be selected') }), /缺少 EXE 或 _internal/);
  assert.equal(fs.readFileSync(installed, 'utf8'), 'old tool');
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'runtime')), [f.release.version]);
});
test('missing mirror assets and missing catalog fail before any install', async t => {
  const f = fixture(t); f.release.assets = f.release.assets.filter(item => item.name !== ASSETS.nexus);
  await assert.rejects(f.signed(), /缺少/);
  f.release.assets = f.release.assets.filter(item => item.name !== CATALOG_ASSET);
  await assert.rejects(f.signed(), /缺少/);
});
test('signed older releases return an explicit unsupported capability; unsigned catalog claims still fail', async t => {
  const f = fixture(t); f.legacy();
  await assert.rejects(f.signed(), error => error instanceof ReleaseCatalogUnavailable && error.release.version === '0.4.0');
  f.release.assets.push({ name: CATALOG_ASSET, url: 'https://fixture.example/catalog' });
  await assert.rejects(f.signed(), /未被签名摘要覆盖/);
});
test('missing catalog does not hide an invalid release signature', async t => {
  const f = fixture(t); f.legacy();
  const value = JSON.parse(f.data['GuthonCodeTool-checksums.signature.json']);
  value.signature = Buffer.alloc(64).toString('base64');
  f.data['GuthonCodeTool-checksums.signature.json'] = Buffer.from(JSON.stringify(value));
  await assert.rejects(f.signed(), /signature verification failed/);
});
test('version planning is independent; source checkout is never updated and newer components are kept', t => {
  const f = fixture(t);
  const plan = updatePlan(f.catalog, { mode: 'source-development', nexusVersion: '2.6.0', toolVersion: '0.5.0', chromeVersion: '0.5.0' });
  assert.ok(plan.every(item => !item.update));
  assert.equal(plan[0].status, '工具源码由开发者管理');
});
test('a signed same-version component replacement is recognized and confirmed by build', async t => {
  const previous = 'sha256:' + 'a'.repeat(64);
  const builds = { nexus: 'sha256:' + 'b'.repeat(64), bridge: 'sha256:' + 'c'.repeat(64) };
  const f = fixture(t, { builds }), verified = await f.signed();
  const old = { mode: 'packaged', toolVersion: '0.4.0', nexusVersion: '2.5.0', nexusBuildId: previous,
    chromeVersion: '0.4.0', chromeBuildId: previous };
  const plan = updatePlan(verified.catalog, old);
  assert.deepEqual(plan.filter(row => row.update).map(row => row.id), ['nexus', 'bridge']);
  assert.ok(updatePlan(verified.catalog, { ...old, nexusVersion: '2.6.0', chromeVersion: '0.5.0' }).every(row => !row.update));
  const prepared = await prepareUpdate(verified, plan, f.root, { downloader: f.downloader });
  const result = await applyUpdate(prepared, f.root, { mode: 'packaged', installNexus: async () => {} });
  assert.equal(result.pendingReload, true);
  assert.equal(interruptedUpdate(f.root, '2.5.0', previous).pendingReload, true);
  assert.equal(interruptedUpdate(f.root, '2.5.0', builds.nexus).pendingReload, false);
  const chrome = managedChrome(f.root);
  assert.equal(chrome.sourceBuildId, builds.bridge);
  assert.match(fs.readFileSync(path.join(chrome.directory, 'background.js'), 'utf8'), new RegExp(builds.bridge));
  assert.ok(updatePlan(verified.catalog, { ...old, nexusBuildId: builds.nexus, chromeBuildId: builds.bridge }).every(row => !row.update));
  assert.ok(updatePlan(fixture(t).catalog, old).every(row => !row.update));
});
test('ZIP traversal, symlink and case-collision inputs are rejected before extraction', t => {
  const f = fixture(t);
  for (const [entries, modes] of [[{ '../escape': 'x' }, {}], [{ 'extension/a': 'x', 'extension/A': 'y' }, {}], [{ 'extension/link': 'outside' }, { 'extension/link': 0xa1ff }]]) {
    const file = path.join(f.root, 'bad.zip'); fs.writeFileSync(file, zip(entries, modes));
    assert.throws(() => readArchive(file), /不安全|重复/);
  }
});
test('VSIX manifests over 64 KiB can be read within their own metadata limit', t => {
  const f = fixture(t);
  const file = path.join(f.root, 'metadata.zip');
  const data = JSON.stringify({ name: 'guthon-nexus-vscode', contributes: { text: 'a'.repeat(65 * 1024) } });
  fs.writeFileSync(file, zip({
    'extension/package.json': data,
    'extension/manifest.json': data,
    'too-large/extension/package.json': JSON.stringify({ text: 'a'.repeat(256 * 1024) }),
  }));
  const entries = readArchive(file);
  assert.equal(archiveJson(entries, 'extension/package.json').name, 'guthon-nexus-vscode');
  assert.throws(() => archiveJson(entries, 'extension/manifest.json'), /元数据过大.*manifest\.json/);
  entries.set('extension/package.json', entries.get('too-large/extension/package.json'));
  assert.throws(() => archiveJson(entries, 'extension/package.json'), /元数据过大.*package\.json/);
});
test('downloads and validates all assets before switching; Nexus installs last and partial steps can resume', async t => {
  const f = fixture(t); const verified = await f.signed();
  const plan = updatePlan(f.catalog, f.current);
  const runner = async (_file, args) => ({ stdout: args[0] === 'version' ? '{"version":"0.4.0"}' : '' });
  const prepared = await prepareUpdate(verified, plan, f.root, { platform: 'win32', arch: 'x64', downloader: f.downloader, processRunner: runner });
  const calls = [];
  await assert.rejects(applyUpdate(prepared, f.root, { mode: 'packaged', platform: 'win32', arch: 'x64', bundledTrustFile: f.trustFile,
    switchBackend: async () => { calls.push('tool'); return { toolPath: 'previous' }; },
    installNexus: async () => { calls.push('nexus'); assert.equal(managedChrome(f.root).version, '0.4.0'); throw new Error('fixture editor install failure'); } }), /fixture editor/);
  assert.deepEqual(calls, ['tool', 'nexus']);
  const record = interruptedUpdate(f.root); assert.equal(record.phase, 'PARTIAL'); assert.deepEqual(record.completed, ['tool', 'bridge']);
  const retryPlan = updatePlan(f.catalog, { ...f.current, toolVersion: '0.4.0', chromeVersion: '0.4.0' });
  const retry = await prepareUpdate(verified, retryPlan, f.root, { downloader: f.downloader });
  const done = await applyUpdate(retry, f.root, { mode: 'packaged', installNexus: async () => calls.push('nexus-retry'), switchBackend: async () => assert.fail('already updated') });
  assert.equal(done.phase, 'INSTALLED'); assert.equal(done.pendingReload, true);
  assert.equal(interruptedUpdate(f.root, '2.5.0').pendingReload, false);
});
test('corrupt downloads do not switch runtime or overwrite managed files', async t => {
  const f = fixture(t); const verified = await f.signed();
  await assert.rejects(prepareUpdate(verified, updatePlan(f.catalog, f.current), f.root, { platform: 'win32', arch: 'x64',
    downloader: async (_url, file) => fs.writeFileSync(file, 'tampered') }), /校验/);
  assert.equal(fs.existsSync(path.join(f.root, 'operation.json')), false);
});
test('Chrome host rules and installation identity survive replacement', async t => {
  const f = fixture(t), original = path.join(f.root, 'chrome', 'extension');
  fs.mkdirSync(original, { recursive: true });
  const id = crypto.randomUUID(); saveJson(path.join(original, 'managed-install.json'), { schemaVersion: 1, installId: id, version: '0.3.0' });
  saveJson(path.join(original, 'manifest.json'), { version: '0.3.0' });
  const customized = { ...rules, domainSuffixes: ['custom.example.com'] };
  fs.writeFileSync(path.join(original, 'host-settings.js'), 'globalThis.GuthonBridgeHostSettings = ' + JSON.stringify(customized) + ';');
  const plan = updatePlan(f.catalog, { ...f.current, toolVersion: '0.4.0', nexusVersion: '2.5.0', chromeVersion: '0.3.0' });
  const prepared = await prepareUpdate(await f.signed(), plan, f.root, { downloader: f.downloader });
  await applyUpdate(prepared, f.root, { mode: 'packaged' });
  assert.equal(managedChrome(f.root).installId, id);
  assert.deepEqual(hostSettings(fs.readFileSync(path.join(original, 'host-settings.js'), 'utf8')), customized);
});
test('debug updates prepare the new pyz and dependencies before switching both runtime paths', async t => {
  const f = fixture(t); const plan = updatePlan(f.catalog, { ...f.current, mode: 'script', nexusVersion: '2.5.0', chromeVersion: '0.4.0' });
  let provisioned;
  const prepared = await prepareUpdate(await f.signed(), plan, f.root, { mode: 'script', pythonPath: '/fixture/python', downloader: f.downloader,
    scriptPrepare: async (toolEntry, options) => {
      assert.equal(options.pythonPath, '/fixture/python');
      provisioned = { mode: 'script', toolEntry, toolPath: '/fixture/.venv/python' };
      return { version: '0.4.0', runtime: provisioned };
    } });
  assert.equal(path.basename(provisioned.toolEntry), ASSETS.script);
  assert.ok(fs.existsSync(path.join(prepared.scriptDirectory, ASSETS.requirements)));
  const result = await applyUpdate(prepared, f.root, { mode: 'script', switchBackend: async backend => {
    assert.deepEqual(backend, { ...provisioned, version: '0.4.0' });
    return { mode: 'script' };
  } });
  assert.deepEqual(result.completed, ['tool']);
});
test('interrupted directory swap restores its owned backup and rejects injected paths', t => {
  const f = fixture(t), parent = path.join(f.root, 'chrome'), backup = path.join(parent, '.backup-fixture');
  fs.mkdirSync(backup, { recursive: true });
  saveJson(path.join(f.root, 'operation.json'), { phase: 'APPLYING', chrome: { directory: path.join(parent, 'extension'), backup } });
  interruptedUpdate(f.root); assert.ok(fs.existsSync(path.join(parent, 'extension')));
  saveJson(path.join(f.root, 'operation.json'), { phase: 'APPLYING', chrome: { directory: '/outside', backup } });
  assert.throws(() => interruptedUpdate(f.root), /路径无效/);
});
test('daily check uses local calendar days, retries failures, and changing source bypasses backoff', () => {
  const now = new Date(2026, 9, 5, 12);
  assert.equal(localDay(now), '2026-10-05');
  assert.equal(needsDailyCheck({ source: 'gitee', day: '2026-10-05' }, 'gitee', now), false);
  assert.equal(needsDailyCheck({ source: 'gitee', lastAttempt: now.getTime() - 1000 }, 'gitee', now), false);
  assert.equal(needsDailyCheck({ source: 'gitee', lastAttempt: now.getTime() }, 'github', now), true);
  assert.equal(supportsEditor('^1.75.0', '1.105.0'), true);
  assert.equal(supportsEditor('^1.75.0', '1.74.0'), false);
});
for (const legacyMac of [false, true]) test(`release catalog builder reads packaged component versions with legacyMac=${legacyMac}`, t => {
  const f = fixture(t, { legacyMac, ...(legacyMac ? { windowsArchive: Buffer.from('Windows package') } : {}) }), assets = path.join(f.root, 'release'); fs.mkdirSync(assets);
  for (const name of Object.keys(f.catalog.assets)) fs.writeFileSync(path.join(assets, name), f.data[name]);
  const script = path.resolve(__dirname, '../../../../scripts/build_release_catalog.mjs');
  execFileSync(process.execPath, [script, '--release-dir', assets, '--version', '0.4.0']);
  const built = JSON.parse(fs.readFileSync(path.join(assets, CATALOG_ASSET)));
  assert.equal(built.components.nexus.version, '2.5.0');
  assert.equal(built.components.bridge.protocolVersion, 2);
  assert.equal(built.components.tool.buildId, 'sha256:' + 'c'.repeat(64));
  assert.match(built.components.nexus.buildId, /^sha256:[a-f0-9]{64}$/);
  assert.match(built.components.bridge.buildId, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(built.assets, f.catalog.assets);
});

test('catalog generation rejects a mismatched Python version or backend identity before publication', t => {
  const f = fixture(t);
  const root = path.join(f.root, 'release');
  fs.mkdirSync(root);
  for (const name of Object.keys(f.catalog.assets)) fs.writeFileSync(path.join(root, name), f.data[name]);
  const script = path.resolve(__dirname, '../../../../scripts/build_release_catalog.mjs');
  const good = {component:'tool-backend',buildId:'sha256:'+'7'.repeat(64)};
  for (const [version, identity] of [['0.4.1', good], ['0.4.0', {...good,component:'bridge'}],
    ['0.4.0', {...good,buildId:'unknown'}], ['0.4.0', {...good,buildId:[good.buildId]}]]) {
    fs.writeFileSync(path.join(root, ASSETS.script), zip({VERSION:version, 'BUILD_INFO.json':JSON.stringify(identity)}));
    assert.throws(() => execFileSync(process.execPath, [script, '--release-dir', root, '--version', '0.4.0'],
      {stdio:'pipe'}), /backend identity/i);
    assert.equal(fs.existsSync(path.join(root, CATALOG_ASSET)), false);
  }
});

test('a signed malformed backend build is rejected while an older catalog without the field still works', async t => {
  const invalid = fixture(t, {builds:{tool:'malformed'}});
  await assert.rejects(invalid.signed(), /构建标识无效/);
  const legacy = fixture(t);
  assert.equal((await legacy.signed()).catalog.components.tool.buildId, undefined);
});

test('a new release can retain the tracked Chrome package without proposing a browser update', t => {
  const browser = require('../../../GuthonBridge/extension/manifest.json');
  const f = fixture(t, {version:'9.0.0'});
  const assets = path.join(f.root, 'release');
  fs.mkdirSync(assets);
  for (const name of Object.keys(f.catalog.assets)) fs.writeFileSync(path.join(assets, name), f.data[name]);
  fs.writeFileSync(path.join(assets, ASSETS.bridge), zip({
    'extension/manifest.json': JSON.stringify(browser),
    'extension/background.js': 'fixture',
  }));
  const script = path.resolve(__dirname, '../../../../scripts/build_release_catalog.mjs');
  execFileSync(process.execPath, [script, '--release-dir', assets, '--version', f.release.version]);
  const built = JSON.parse(fs.readFileSync(path.join(assets, CATALOG_ASSET)));
  assert.equal(built.components.bridge.version, browser.version);
  const plan = updatePlan(built, {...f.current, chromeVersion:browser.version, chromeBuildId:built.components.bridge.buildId});
  assert.deepEqual(plan.filter(item=>item.update).map(item=>item.id), ['tool','nexus']);
});

test('a same-version replacement preserves the active Windows bundle and checks the signed build before switching', async t => {
  const buildId='sha256:'+'d'.repeat(64);
  const f=fixture(t,{builds:{tool:buildId},windowsArchive:zip({
    'GuthonCodeTool/GuthonCodeTool.exe':'new tool',
    'GuthonCodeTool/_internal/python312.dll':'new dependency',
  })});
  const version=f.release.version, platform={platform:'win32',arch:'x64'};
  const current=path.join(f.root,'runtime',version,'GuthonCodeTool.exe');
  const dependency=path.join(path.dirname(current),'_internal','python312.dll');
  fs.mkdirSync(path.dirname(dependency),{recursive:true});
  fs.writeFileSync(current,'original');
  fs.writeFileSync(dependency,'original dependency');
  const previousBackend={mode:'packaged',version,toolPath:current};
  const plan=updatePlan(f.catalog,{mode:'packaged',toolVersion:version,toolBuildId:'sha256:'+'e'.repeat(64),
    nexusVersion:f.catalog.components.nexus.version,chromeVersion:f.catalog.components.bridge.version});
  let observed='sha256:'+'1'.repeat(64);
  const prepared=await prepareUpdate(await f.signed(),plan,f.root,{...platform,downloader:f.downloader,
    processRunner:async()=>({stdout:JSON.stringify({version,buildId:observed})})});
  const options={...platform,mode:'packaged',previousBackend,bundledTrustFile:f.trustFile};
  await assert.rejects(applyUpdate(prepared,f.root,{...options,
    switchBackend:async()=>assert.fail('different build must not be selected')}),/构建标识不一致/);
  assert.equal(fs.readFileSync(current,'utf8'),'original');
  observed=buildId;
  const result=await applyUpdate(prepared,f.root,{...options,switchBackend:async backend=>{
    assert.notEqual(backend.toolPath,current);
    assert.equal(fs.readFileSync(backend.toolPath,'utf8'),'new tool');
    return previousBackend;
  }});
  assert.deepEqual(result.completed,['tool']);
  assert.equal(fs.readFileSync(result.previousBackend.toolPath,'utf8'),'original');
  assert.equal(fs.readFileSync(dependency,'utf8'),'original dependency');
});

test('a signed script update requires the expected backend build from the prepared runtime',async t=>{
  const buildId='sha256:'+'b'.repeat(64);
  const f=fixture(t,{builds:{tool:buildId}});
  const signed=await f.signed(), plan=[{id:'tool',update:true}];
  const prepare=observed=>prepareUpdate(signed,plan,f.root,{mode:'script',downloader:f.downloader,
    scriptPrepare:async toolEntry=>({version:f.release.version,buildId:observed,runtime:{toolEntry}})});
  await assert.rejects(prepare('sha256:'+'c'.repeat(64)),/构建标识不一致/);
  await assert.rejects(prepare(undefined),/构建标识不一致/);
  assert.deepEqual(fs.readdirSync(path.join(f.root,'scripts')),[]);
  const prepared=await prepare(buildId);
  assert.equal(path.basename(prepared.scriptRuntime.toolEntry),ASSETS.script);
});
