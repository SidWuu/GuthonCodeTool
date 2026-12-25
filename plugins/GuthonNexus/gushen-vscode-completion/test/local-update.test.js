const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zip, rules } = require('./update-fixture');
const { localRelease, prepareLocalUpdate, findVsce } = require('../src/local-update');
const { packageFingerprint, chromeFiles } = require('../src/extension-package');
const { updatePlan, applyUpdate, managedChrome } = require('../src/component-update');
const { createUpdateCenter } = require('../src/update-center');
const { extensionBuildInfo } = require('../src/extension-build');
const { readArchive } = require('../src/update-archive');
const { ASSETS, NEXUS_ID } = require('../src/release-catalog');
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-local-update-')); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const source = path.join(home, 'source'), nexus = path.join(source, 'plugins/GuthonNexus/gushen-vscode-completion'), chrome = path.join(source, 'plugins/GuthonBridge/extension');
  function write(relative, value) {
    const file = path.join(source, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value);
  }
  write('VERSION', '0.3.1');
  write('plugins/GuthonNexus/gushen-vscode-completion/package.json', JSON.stringify({ publisher: 'gushen-local', name: 'guthon-nexus-vscode', version: '2.5.0', engines: { vscode: '^1.75.0' } }));
  write('plugins/GuthonNexus/gushen-vscode-completion/src/main.js', 'local nexus');
  write('plugins/GuthonNexus/gushen-vscode-completion/README.md', 'local readme');
  write('plugins/GuthonBridge/bridge/server.js', 'const CLIENT="../../GuthonNexus/gushen-vscode-completion/src/tool-process-client";');
  write('plugins/GuthonBridge/bridge/page-context.js', 'local contexts');
  write('plugins/GuthonBridge/bridge/browser-updates.js', 'local updates');
  for (const name of ['native-metadata.js', 'native-step-registry.js', 'native-source-plan.js', 'database-publication.js', 'database-source-publish.js', 'database-page-comparison.js']) {
    write('plugins/GuthonBridge/bridge/' + name, 'local ' + name);
  }
  write('scripts/common/command_metadata.json', '{"schemaVersion":1,"defaultTimeoutMs":1000,"commands":{},"apiActions":{}}');
  write('scripts/common/database_page_defaults.json', '{"":{"isProduct":0}}');
  write('plugins/GuthonBridge/extension/manifest.json', '{"name":"Guthon Bridge","manifest_version":3,"version":"0.3.1"}');
  write('plugins/GuthonBridge/extension/background.js', 'local chrome');
  write('plugins/GuthonBridge/extension/host-settings.js', 'globalThis.GuthonBridgeHostSettings = ' + JSON.stringify(rules) + ';');
  function runner(_command, args, options) {
    const out = args.includes('package') ? args[args.indexOf('--out') + 1] : args[3];
    const directory = args.includes('package') ? options.cwd : path.join(options.cwd, 'extension');
    const entries = {};
    function walk(dir, relative = '') {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = relative ? relative + '/' + item.name : item.name;
        if (item.isDirectory()) walk(path.join(dir, item.name), name);
        else entries['extension/' + name] = fs.readFileSync(path.join(dir, item.name));
      }
    }
    walk(directory); fs.writeFileSync(out, zip(entries)); return Promise.resolve({ stdout: '' });
  }
  return { home, source, nexus, chrome, write, runner };
}
test('local versions come from the explicit source tree; generated Bridge source is authoritative without repo writes', t => {
  const f = fixture(t), before = fs.readFileSync(path.join(f.nexus, 'src/main.js'));
  const info = localRelease(f.source);
  assert.equal(info.release.source, 'local'); assert.equal(info.catalog.components.nexus.version, '2.5.0');
  assert.ok(info.nexusFiles.get('bridge/server.js').toString().includes('../src/tool-process-client'));
  assert.ok(info.nexusFiles.has('bridge/database-publication.js'));
  assert.equal(info.nexusFiles.get('bridge/database-page-defaults.json').toString(), '{"":{"isProduct":0}}');
  assert.ok(info.nexusFiles.has('bridge/database-source-publish.js'));
  assert.ok(info.nexusFiles.has('bridge/database-page-comparison.js'));
  assert.equal(fs.existsSync(path.join(f.nexus, 'bridge/server.js')), false);
  assert.deepEqual(fs.readFileSync(path.join(f.nexus, 'src/main.js')), before);
  assert.throws(() => localRelease(''), /developmentRoot/);
});
test('the repository Nexus manifest fits the development updater metadata budget', () => {
  const sourceRoot = path.resolve(__dirname, '../../../..');
  assert.equal(localRelease(sourceRoot).catalog.components.nexus.id, NEXUS_ID);
});
test('development checks reject an oversized normalized Nexus manifest before building', t => {
  const f = fixture(t), manifestPath = path.join(f.nexus, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.description = 'x'.repeat(256 * 1024);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => localRelease(f.source), /元数据过大.*extension\/package\.json/);
});
test('same-version code changes are detected, while managed host settings are intentionally preserved', t => {
  const f = fixture(t), original = localRelease(f.source);
  const current = { mode: 'source-development', toolVersion: '0.3.1', nexusVersion: '2.5.0', chromeVersion: '0.3.1',
    nexusBuildId: original.catalog.components.nexus.buildId, chromeBuildId: original.catalog.components.bridge.buildId };
  assert.ok(updatePlan(original.catalog, current).every(row => !row.update));
  f.write('plugins/GuthonNexus/gushen-vscode-completion/src/main.js', 'changed nexus');
  f.write('plugins/GuthonBridge/extension/background.js', 'changed chrome');
  const changed = updatePlan(localRelease(f.source).catalog, current);
  assert.equal(changed[0].update, false); assert.equal(changed[1].codeChanged, true); assert.equal(changed[2].codeChanged, true);
});
test('local build snapshots use installed tools, apply plugin files and never replace backend or source artifacts', async t => {
  const f = fixture(t), local = localRelease(f.source);
  const plan = updatePlan(local.catalog, { mode: 'source-development', nexusVersion: '2.4.0' });
  const before = fs.readFileSync(path.join(f.chrome, 'background.js'));
  const prepared = await prepareLocalUpdate(local, plan, path.join(f.home, 'updates'),
    { pythonPath: '/fixture/python', processRunner: f.runner, packager: '/fixture/vsce' });
  const result = await applyUpdate(prepared, path.join(f.home, 'updates'), { mode: 'source-development',
    installNexus: async file => assert.ok(fs.existsSync(file)), switchBackend: async () => assert.fail('source backend must be retained') });
  assert.deepEqual(result.completed, ['bridge', 'nexus']);
  assert.deepEqual(fs.readFileSync(path.join(f.chrome, 'background.js')), before);
  assert.equal(fs.existsSync(path.join(f.nexus, 'guthon-nexus-vscode.vsix')), false);
  const managed = managedChrome(path.join(f.home, 'updates'));
  assert.equal(packageFingerprint(chromeFiles(managed.directory), new Set(['host-settings.js'])), local.catalog.components.bridge.buildId);
});
test('local snapshot fingerprints the exact installed JSONC runtime and rejects missing or mismatched dependencies', t => {
  const f=fixture(t),manifestPath=path.join(f.nexus,'package.json'),manifest=JSON.parse(fs.readFileSync(manifestPath));
  manifest.dependencies={'jsonc-parser':'3.3.1'};fs.writeFileSync(manifestPath,JSON.stringify(manifest));
  assert.throws(()=>localRelease(f.source),/缺少 Nexus 运行依赖.*npm ci/);
  const dependencyRoot=path.join(f.nexus,'node_modules','jsonc-parser');
  fs.cpSync(path.dirname(require.resolve('jsonc-parser/package.json')),dependencyRoot,{recursive:true});
  const local=localRelease(f.source),original=local.catalog.components.nexus.buildId;
  assert.ok(local.nexusFiles.has('node_modules/jsonc-parser/lib/umd/main.js'));
  assert.ok(local.nexusFiles.has('node_modules/jsonc-parser/LICENSE.md'));
  const code=path.join(dependencyRoot,'lib/umd/impl/edit.js');fs.appendFileSync(code,'\n// changed runtime\n');
  assert.notEqual(localRelease(f.source).catalog.components.nexus.buildId,original);
  fs.rmSync(code);assert.throws(()=>localRelease(f.source),/运行依赖 jsonc-parser 不完整/);
  const depManifest=path.join(dependencyRoot,'package.json'),dependency=JSON.parse(fs.readFileSync(depManifest));
  dependency.version='0.0.0';fs.writeFileSync(depManifest,JSON.stringify(dependency));
  fs.writeFileSync(code,'');assert.throws(()=>localRelease(f.source),/版本或入口不匹配/);
});
test('real local VSIX includes and loads the JSONC runtime and its license', async t => {
  const f=fixture(t);let packager;
  try {packager=findVsce(f.source);} catch {t.skip('installed vsce is unavailable');return;}
  const manifestPath=path.join(f.nexus,'package.json'),manifest=JSON.parse(fs.readFileSync(manifestPath));
  manifest.dependencies={'jsonc-parser':'3.3.1'};manifest.main='./src/main.js';manifest.activationEvents=['onStartupFinished'];fs.writeFileSync(manifestPath,JSON.stringify(manifest));
  fs.cpSync(path.dirname(require.resolve('jsonc-parser/package.json')),path.join(f.nexus,'node_modules','jsonc-parser'),{recursive:true});
  fs.writeFileSync(path.join(f.nexus,'src/main.js'),"module.exports=()=>require('jsonc-parser').parse('{/*comment*/\\\"answer\\\":42,}');\n");
  const local=localRelease(f.source),prepared=await prepareLocalUpdate(local,[{id:'nexus',update:true}],path.join(f.home,'updates'),{packager});
  const entries=readArchive(prepared.files[ASSETS.nexus]);
  assert.deepEqual(entries.get('extension/readme.md').data(),local.nexusFiles.get('readme.md'));
  assert.ok(entries.has('extension/node_modules/jsonc-parser/LICENSE.md'));
  for(const [name,bytes] of local.nexusFiles) if(name.startsWith('node_modules/jsonc-parser/')) assert.deepEqual(entries.get('extension/'+name)?.data(),bytes,name);
  const installed=path.join(f.home,'extracted');
  for(const [name,entry] of entries) if(name.startsWith('extension/') && !entry.directory) {
    const target=path.join(installed,name.slice('extension/'.length));fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,entry.data());
  }
  assert.deepEqual(require(path.join(installed,'src/main.js'))(),{answer:42});
  assert.equal(extensionBuildInfo(installed).buildId,local.catalog.components.nexus.buildId);
});
test('same-version local installation becomes active after reload despite editor metadata', async t => {
  const f = fixture(t), local = localRelease(f.source), installed = path.join(f.home, 'installed');
  for (const [name, bytes] of local.nexusFiles) {
    const file = path.join(installed, name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
  }
  const manifestFile = path.join(installed, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, __metadata: { installedTimestamp: 123, size: 456 } }));
  const storage = path.join(f.home, 'editor'), stateFile = path.join(storage, 'nexus-install.json');
  fs.mkdirSync(storage);
  fs.writeFileSync(stateFile, JSON.stringify({ phase: 'INSTALLED', version: manifest.version,
    buildId: local.catalog.components.nexus.buildId, home: f.home }));
  const values = { executionMode: 'source-development', developmentRoot: f.source, toolHome: f.home, autoCheckUpdates: false };
  function center(loadedBuildId) {
    const result = createUpdateCenter({ vscode: { StatusBarAlignment: { Right: 1 },
      window: { createStatusBarItem: () => ({ show() {}, dispose() {} }) },
      workspace: { getConfiguration: () => ({ get: (key, fallback) => values[key] ?? fallback }) } },
      context: { extensionPath: installed, globalStorageUri: { fsPath: storage } },
      getTool: () => ({ mode: 'source-development' }), loadedVersion: manifest.version, loadedBuildId,
      bridge: { isRunning: () => false }, refresh() {},
      fetchRelease: () => assert.fail('local reload must not contact release sources') });
    t.after(() => result.dispose()); return result;
  }
  const previous = center('previous-build');
  await new Promise(resolve => setTimeout(resolve, 5));
  await previous.check(true);
  assert.equal(previous.snapshot.pending, true);
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).phase, 'INSTALLED');
  previous.dispose();
  const reloaded = center(extensionBuildInfo(installed).buildId);
  await new Promise(resolve => setTimeout(resolve, 5));
  await reloaded.check(true);
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).phase, 'ACTIVE');
  assert.equal(reloaded.snapshot.rows.find(row => row.id === 'nexus').update, false);
  assert.equal(reloaded.snapshot.pending, false);
});
test('changing the source after inspection aborts local compilation', async t => {
  const f = fixture(t), local = localRelease(f.source);
  f.write('plugins/GuthonBridge/extension/background.js', 'changed after check');
  await assert.rejects(prepareLocalUpdate(local, updatePlan(local.catalog, { mode: 'source-development', nexusVersion: '2.4.0' }), path.join(f.home, 'updates'),
    { pythonPath: '/fixture/python', processRunner: () => assert.fail('must not build'), packager: '/fixture/vsce' }), /源码已改变/);
});
test('an incomplete development source reports the missing file and opens the runtime selector', async t => {
  const f = fixture(t);
  const missing = 'plugins/GuthonBridge/bridge/native-metadata.js';
  fs.rmSync(path.join(f.source, missing));
  assert.throws(() => localRelease(f.source), error => {
    assert.equal(error.code, 'LOCAL_UPDATE_SOURCE_INCOMPLETE');
    assert.equal(error.cause.code, 'ENOENT');
    assert.ok(error.message.includes(fs.realpathSync(f.source)));
    assert.ok(error.message.includes(path.normalize(missing)));
    return true;
  });
  const values = { executionMode: 'source-development', developmentRoot: f.source, autoCheckUpdates: false };
  const messages = [], commands = [];
  const center = createUpdateCenter({
    vscode: {
      StatusBarAlignment: { Right: 1, Left: 2 }, env: {},
      window: {
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        showErrorMessage: async (message, action) => { messages.push(message); return action; },
      },
      workspace: { getConfiguration: () => ({ get: (key, fallback) => values[key] ?? fallback }) },
      commands: { executeCommand: async command => commands.push(command) },
    },
    context: { extensionPath: f.nexus, globalStorageUri: { fsPath: path.join(f.home, 'editor') } },
    refresh() {}, fetchRelease: () => assert.fail('must not contact release sources'),
  });
  t.after(() => center.dispose());
  await center.open();
  assert.match(messages[0], /检查更新失败.*开发模式的源码目录不完整.*native-metadata\.js.*调试模式/);
  assert.deepEqual(commands, ['gushenCompletion.selectExecutionMode']);
});
test('development-mode check never calls release providers and reports local code changes without a remote catalog', async t => {
  const f = fixture(t), values = { executionMode: 'source-development', developmentRoot: f.source, toolHome: f.home, autoCheckUpdates: false };
  const storage = path.join(f.home, 'editor');
  const center = createUpdateCenter({ vscode: { StatusBarAlignment: { Right: 1 }, window: { createStatusBarItem: () => ({ show() {}, dispose() {} }) },
    workspace: { getConfiguration: () => ({ get: (key, fallback) => values[key] ?? fallback }) } },
    context: { extensionPath: f.nexus, globalStorageUri: { fsPath: storage } },
    getTool: () => ({ mode: 'source-development' }), loadedVersion: '2.5.0', loadedBuildId: 'previous-build',
    bridge: { isRunning: () => false }, refresh() {}, isBusy: () => false, setBusy() {},
    fetchRelease: () => assert.fail('must not contact release sources'), verify: () => assert.fail('must not verify remote release') });
  t.after(() => center.dispose());
  await center.check(true);
  assert.equal(center.snapshot.error, undefined);
  assert.equal(center.snapshot.source, 'local');
  assert.equal(center.snapshot.rows.find(row => row.id === 'nexus').codeChanged, true);
  assert.ok(center.snapshot.info.includes(f.source));
});
