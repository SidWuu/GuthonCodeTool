const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./update-fixture');
const { createUpdateCenter } = require('../src/update-center');
const { withUpdateLock } = require('../src/tool-updater');
const { updateRoot, readJson } = require('../src/component-update');

function host(t, f, loadedVersion = '2.4.0', profile = loadedVersion, options = {}) {
  const home = path.join(f.root, 'home'), storage = path.join(f.root, 'editor-' + profile), development = path.join(f.root, 'development');
  fs.mkdirSync(storage, { recursive: true }); fs.mkdirSync(development, { recursive: true }); fs.writeFileSync(path.join(development, 'VERSION'), '0.4.0');
  fs.copyFileSync(f.trustFile, path.join(storage, 'release-trust.json'));
  const backend = path.join(f.root, 'backend'); fs.writeFileSync(backend, 'fixture backend');
  const values = { toolHome: home, executionMode: 'packaged', developmentRoot: development, updateSource: 'github', autoCheckUpdates: false };
  const commands = [], busy = [], messages = [];
  let requests = 0;
  const vscode = { version: '1.105.0', ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Right: 1, Left: 2 },
    Uri: { file: file => ({ fsPath: file }) }, env: { clipboard: { writeText: async () => {} } },
    workspace: { isTrusted:options.trusted, getConfiguration: () => ({ get: (key, fallback) => values[key] ?? fallback, update: async (key, value) => { values[key] = value; } }) },
    commands: { getCommands: async () => ['workbench.extensions.installExtension'], executeCommand: async (command, uri) => {
      commands.push(command);
      if (command === 'workbench.extensions.installExtension') {
        assert.ok(fs.existsSync(uri.fsPath));
        await withUpdateLock(updateRoot(home), async () => {});
        await withUpdateLock(storage, async () => {});
        options.beforeInstall?.();
      }
    } },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showInformationMessage: async (message, ...actions) => {
          messages.push(message);
          if (options.showInformationMessage) return options.showInformationMessage(message, ...actions);
          return message.includes('确认更新') ? '下载并更新' : '稍后';
      },
      showQuickPick: async list => list[0],
      showWarningMessage: async () => '继续使用核心功能',
      showErrorMessage: async message => { throw new Error(message); },
    } };
  const bridge = { isRunning: () => false, start() {}, stop: async () => {}, request: async () => ({ clients: [] }) };
  const tree = {};
  const center = createUpdateCenter({ vscode, context: { extensionPath: f.root, globalStorageUri: { fsPath: storage } },
    bridge, processClient: options.processClient || { stop: async () => {} }, restartToolHosts: options.restartToolHosts || (async () => true),
    getTool: () => ({ mode: values.executionMode, toolPath: backend, toolHome: home }),
    processRunner: options.processRunner || (async () => ({ stdout: '{"version":"0.4.0"}' })),
    loadedVersion, loadedBuildId: options.loadedBuildId, isBusy: () => false, setBusy: value => busy.push(value), refresh() {}, treeView: tree,
    fetchRelease: async () => { requests++; return f.release; }, verify: async () => f.signed(),
    readLocal: options.readLocal, probeMcp: options.probeMcp,
  });
  t.after(() => center.dispose());
  return { center, tree, commands, busy, messages, values, storage, home, requests: () => requests };
}

test('same-version disk build is independent of a running old ToolHost when checking updates', async t => {
  const disk = 'sha256:' + '3'.repeat(64), running = 'sha256:' + '4'.repeat(64);
  const f = fixture(t, { builds:{tool:disk} });
  const processClient = {backendVersion:'0.4.0',backendBuildId:running,capabilities:new Set(['cancel-index-v1','lint-structured-v1'])};
  const h = host(t, f, '2.5.0', 'disk', {processClient,
    processRunner:async()=>({stdout:JSON.stringify({version:'0.4.0',buildId:disk})})});
  await h.center.check(true);
  assert.equal(h.center.snapshot.rows.find(row=>row.id==='tool').update, false);
  assert.ok(h.center.snapshot.compatibility.warnings.some(issue=>issue.code==='TOOLHOST_BUILD_DRIFT'));
  processClient.backendBuildId=disk;
  await h.center.check(true);
  assert.equal(h.center.snapshot.compatibility.warnings.some(issue=>issue.code==='TOOLHOST_BUILD_DRIFT'), false);
});

test('daily cached signed metadata is shared while each editor computes its actual Nexus version', async t => {
  const f = fixture(t), first = host(t, f);
  await first.center.check(); assert.equal(first.tree.badge.value, 1); assert.equal(first.requests(), 1);
  await first.center.check(); assert.equal(first.requests(), 1);
  const newer = host(t, f, '2.5.0');
  await newer.center.check(); assert.equal(newer.requests(), 0); assert.equal(newer.tree.badge, undefined);
  assert.equal(newer.center.snapshot.rows.find(item => item.id === 'nexus').current, '2.5.0');
});
test('development mode can check again while the first local result is still open', async t => {
    const f = fixture(t);
    const firstNoticeShown = Promise.withResolvers();
    const dismissFirstNotice = Promise.withResolvers();
    let localReads = 0;
    let notices = 0;
    const h = host(t, f, '2.5.0', 'development', {
        readLocal: sourceRoot => {
            localReads++;
            return { origin: 'local', sourceRoot, catalog: { ...f.catalog, local: true },
                release: { version: f.release.version, source: 'local' } };
        },
        showInformationMessage: message => {
            if (++notices === 1) {
                firstNoticeShown.resolve(message);
                return dismissFirstNotice.promise;
            }
        },
    });
    h.values.executionMode = 'source-development';
    const updates = updateRoot(h.home);
    const chrome = path.join(updates, 'chrome', 'extension');
    fs.mkdirSync(chrome, { recursive: true });
    fs.writeFileSync(path.join(chrome, 'manifest.json'), JSON.stringify({ version: f.catalog.components.bridge.version }));
    fs.writeFileSync(path.join(chrome, 'managed-install.json'), JSON.stringify({
        schemaVersion: 1, installId: '7015f486-6de8-45d6-a97f-10d621ab7142', version: f.catalog.components.bridge.version,
    }));

    const first = h.center.open();
    try {
        const firstMessage = await Promise.race([
            firstNoticeShown.promise,
            first.then(() => assert.fail('First check finished without showing a result')),
        ]);
        const readsAfterFirst = localReads;
        const lockPaths = [updates, h.storage].map(directory => path.join(directory, '.application-update.lock'));
        const locksWhileNoticeOpen = lockPaths.map(file => fs.existsSync(file));
        await h.center.open();

        assert.deepEqual(locksWhileNoticeOpen, [false, false]);
        assert.match(firstMessage, /开发模式.*暂无可用更新.*本地源码/);
        assert.ok(firstMessage.includes(h.values.developmentRoot));
        assert.deepEqual(h.messages, [firstMessage, firstMessage]);
        assert.ok(localReads > readsAfterFirst);
        assert.equal(h.requests(), 0);
        assert.equal(h.center.snapshot.source, 'local');
        assert.deepEqual(h.commands, []);
        assert.deepEqual(h.busy, []);
    } finally {
        dismissFirstNotice.resolve();
        await first;
    }
});
test('release modes treat a signed release without catalog as information and never install', async t => {
  const f = fixture(t); f.legacy(); const h = host(t, f);
  await h.center.open();
  assert.equal(h.center.snapshot.error, undefined);
  assert.equal(h.center.snapshot.unavailable, true);
  assert.equal(h.center.snapshot.current.toolVersion, '0.4.0');
  assert.equal(h.center.snapshot.rows.find(row => row.id === 'nexus').current, '2.4.0');
  assert.ok(h.messages.some(message => message.includes('尚未提供三组件更新信息')));
  assert.deepEqual(h.commands, []); assert.deepEqual(h.busy, []);
  const calls = h.requests(); await h.center.check(false);
  assert.equal(h.requests(), calls);
  assert.equal(h.center.snapshot.error, undefined);
});
test('tampered cached catalog is rejected rather than trusted for badges', async t => {
  const f = fixture(t), h = host(t, f); await h.center.check();
  const file = path.join(updateRoot(h.home), 'check.json'), state = readJson(file);
  state.bytes.catalogBytes = Buffer.from('{"schemaVersion":1}').toString('base64');
  fs.writeFileSync(file, JSON.stringify(state));
  await h.center.check(true);
  assert.equal(h.center.snapshot.error, undefined);
  // Force uses fresh signed metadata. Corrupt only the cache for the quiet path.
  fs.writeFileSync(file, JSON.stringify(state));
  const result = await h.center.check(false); assert.match(result.error, /哈希/);
});
function serveFixtureDownloads(t, f) {
  const https = require('node:https'), { PassThrough } = require('node:stream'), original = https.get;
  https.get = (url, _options, respond) => {
    const stream = new PassThrough(); stream.statusCode = 200; stream.headers = {};
    const request = { setTimeout() {}, on() {}, destroy() {} };
    queueMicrotask(() => { respond(stream); stream.end(f.data[new URL(url).pathname.slice(1)]); });
    return request;
  };
  t.after(() => { https.get = original; });
}
test('component update waits for dedicated ToolHosts before applying any prepared files', async t => {
  const f = fixture(t);
  let pending = true;
  const h = host(t, f, '2.4.0', 'busy', { restartToolHosts: async () => !pending });
  serveFixtureDownloads(t, f);
  await assert.rejects(h.center.open(), /ToolHost 正在处理请求/);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.busy, [true, false]);
  assert.equal(h.values.toolPath, undefined);
  assert.equal(fs.existsSync(path.join(updateRoot(h.home), 'operation.json')), false);
  pending = false;
  await h.center.open();
  assert.deepEqual(h.commands, ['workbench.extensions.installExtension']);
  assert.deepEqual(h.busy, [true, false, true, false]);
});
test('self-install releases data locks; installation is pending until reload and is not repeated', async t => {
  const f = fixture(t), h = host(t, f);
  serveFixtureDownloads(t, f);
  await h.center.open();
  assert.ok(h.commands.includes('workbench.extensions.installExtension'));
  assert.deepEqual(h.busy, [true, false]);
  assert.equal(readJson(path.join(updateRoot(h.home), 'operation.json')).pendingReload, true);
  assert.equal(h.center.snapshot.count, 0); assert.equal(h.center.snapshot.pending, true);
  await h.center.open();
  assert.equal(h.commands.filter(command => command === 'workbench.extensions.installExtension').length, 1);
  const buddy = host(t, f, '2.4.0', 'codebuddy');
  await buddy.center.check();
  assert.equal(buddy.center.snapshot.rows.find(item => item.id === 'nexus').update, true);
});
test('host replacement leaves no data locks and the new host reconciles its own installation', async t => {
  const f = fixture(t);
  let h;
  h = host(t, f, '2.4.0', 'same-profile', { beforeInstall: () => h.center.dispose() });
  const https = require('node:https'), { PassThrough } = require('node:stream'), original = https.get;
  https.get = (url, _options, respond) => {
    const stream = new PassThrough(); stream.statusCode = 200; stream.headers = {};
    queueMicrotask(() => { respond(stream); stream.end(f.data[new URL(url).pathname.slice(1)]); });
    return { setTimeout() {}, on() {}, destroy() {} };
  };
  t.after(() => { https.get = original; });
  await h.center.open();
  assert.equal(fs.existsSync(path.join(updateRoot(h.home), '.application-update.lock')), false);
  assert.equal(fs.existsSync(path.join(h.storage, '.application-update.lock')), false);
  assert.equal(readJson(path.join(h.storage, 'nexus-install.json')).phase, 'INSTALLING');
  const next = host(t, f, '2.5.0', 'same-profile');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(readJson(path.join(next.storage, 'nexus-install.json')).phase, 'ACTIVE');
});
test('same-version online Nexus changes wait for the installed build to load', async t => {
  const before = 'sha256:' + 'a'.repeat(64), target = 'sha256:' + 'b'.repeat(64);
  const f = fixture(t, { builds: { nexus: target } });
  const h = host(t, f, '2.5.0', 'same-version', { loadedBuildId: before });
  const https = require('node:https'), { PassThrough } = require('node:stream'), original = https.get;
  https.get = (url, _options, respond) => {
    const stream = new PassThrough(); stream.statusCode = 200; stream.headers = {};
    queueMicrotask(() => { respond(stream); stream.end(f.data[new URL(url).pathname.slice(1)]); });
    return { setTimeout() {}, on() {}, destroy() {} };
  };
  t.after(() => { https.get = original; });
  await h.center.check(true);
  assert.equal(h.center.snapshot.rows.find(row => row.id === 'nexus').status, '同版本有新构建');
  await h.center.open();
  assert.equal(h.center.snapshot.pending, true);
  await h.center.open();
  assert.equal(h.commands.filter(command => command === 'workbench.extensions.installExtension').length, 1);
  assert.ok(h.messages.includes('更新已安装，等待重新加载窗口'));
  h.center.dispose();
  const next = host(t, f, '2.5.0', 'same-version', { loadedBuildId: target });
  await next.center.check(true);
  assert.equal(next.center.snapshot.pending, false);
  assert.equal(next.center.snapshot.rows.find(row => row.id === 'nexus').update, false);
});

test('explicit update checks probe source-helper even without a version change, background checks stay quiet', async t => {
  const f = fixture(t);
  const probes = [];
  const h = host(t, f, '2.5.0', 'mcp', {trusted:true,
    probeMcp:async server=>{
      probes.push(server);
      return {version:'0.5.0',tools:41,names:['source_search','source_read','source_relations']};
    }});
  const chrome = path.join(updateRoot(h.home), 'chrome', 'extension');
  fs.mkdirSync(chrome, {recursive:true});
  fs.writeFileSync(path.join(chrome, 'manifest.json'), JSON.stringify({version:f.catalog.components.bridge.version}));
  fs.writeFileSync(path.join(chrome, 'managed-install.json'), JSON.stringify({
    schemaVersion:1,installId:'7015f486-6de8-45d6-a97f-10d621ab7142',version:f.catalog.components.bridge.version,
  }));
  await h.center.check();
  assert.equal(probes.length,0);
  await h.center.open();
  assert.equal(probes.length,1);
  assert.ok(h.messages.some(message=>message.includes('新进程') && message.includes('41 个工具') && message.includes('外部客户端')));
  assert.deepEqual(probes[0].args,['mcp','--home',h.home,'--','--stdio','--provider','auto','--enable-platform-tools']);
  assert.deepEqual(h.commands,[]);
});
