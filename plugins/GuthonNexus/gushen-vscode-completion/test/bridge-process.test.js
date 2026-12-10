const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBridgeProcess } = require('../src/bridge-process');

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  return child;
}

test('starts Bridge with the selected application and workspace', () => {
  const calls = [];
  const child = fakeChild();
  const bridge = createBridgeProcess({
    executable: '/vscode/node',
    scriptPath: '/extension/bridge/server.js',
    spawnProcess: (...args) => {
      calls.push(args);
      return child;
    },
  });

  assert.equal(bridge.start({ toolPath: '/tool/GuthonCodeTool', toolHome: '/data/workspace' }), true);
  assert.equal(bridge.isRunning(), true);
  assert.equal(calls[0][0], '/vscode/node');
  assert.deepEqual(calls[0][1], ['/extension/bridge/server.js']);
  assert.equal(calls[0][2].env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(calls[0][2].env.GUTHON_TOOL_PATH, '/tool/GuthonCodeTool');
  assert.equal(calls[0][2].env.GUTHON_TOOL_ENTRY, '');
  assert.equal(calls[0][2].env.GUTHON_TOOL_HOME, '/data/workspace');
});

test('passes the Python entry point to Bridge in development mode', () => {
  const calls = [];
  const bridge = createBridgeProcess({
    scriptPath: '/extension/bridge/server.js',
    spawnProcess: (...args) => {
      calls.push(args);
      return fakeChild();
    },
  });

  bridge.start({
    toolPath: '/repo/.venv/bin/python',
    toolEntry: '/repo/scripts/guthon_tool.py',
    toolHome: '/data/workspace',
  });

  assert.equal(calls[0][2].env.GUTHON_TOOL_PATH, '/repo/.venv/bin/python');
  assert.equal(calls[0][2].env.GUTHON_TOOL_ENTRY, '/repo/scripts/guthon_tool.py');
});

test('restarts Bridge with a switched workspace', async () => {
  const children = [];
  const bridge = createBridgeProcess({
    scriptPath: '/extension/bridge/server.js',
    spawnProcess: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });

  bridge.start({ toolPath: '/tool', toolHome: '/old' });
  await bridge.restart({ toolPath: '/tool', toolHome: '/new' });

  assert.equal(children[0].killed, true);
  assert.equal(children.length, 2);
  assert.equal(bridge.isRunning(), true);
});

test('forces termination when Bridge ignores graceful shutdown', async () => {
  const child = fakeChild();
  const signals = [];
  child.kill = (signal) => { signals.push(signal || 'SIGTERM'); child.killed = true; };
  const bridge = createBridgeProcess({ scriptPath: '/bridge/server.js', spawnProcess: () => child, stopTimeoutMs: 10 });
  bridge.start({ toolPath: '/tool', toolHome: '/home' });
  await assert.rejects(bridge.stop(), /停止超时/);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('an untracked Bridge must match the data home and configured port before it receives the token', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-bridge-'));
    t.after(() => fs.rmSync(home, {recursive: true, force: true}));
    const state = path.join(home, 'var', 'nexus', 'bridge');
    fs.mkdirSync(state, {recursive: true});
    const token = 'b'.repeat(64);
    fs.writeFileSync(path.join(state, 'token'), token);
    const requests = [];
    const server = http.createServer((request, response) => {
        requests.push({url: request.url, authorization: request.headers.authorization});
        response.setHeader('Content-Type', 'application/json');
        if (request.url === '/health') {
            response.end(JSON.stringify({ok: true, instanceId: 'running-bridge'}));
            return;
        }
        response.statusCode = 401;
        response.end(JSON.stringify({ok: false, message: '请在扩展弹窗中配置 Bridge 配对令牌'}));
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    t.after(() => new Promise(resolve => server.close(resolve)));

    const {port} = server.address();
    const bridge = createBridgeProcess({getPort: () => port});
    const request = () => bridge.request(home, '/databaseProcedureCapabilities?workspaceKey=projects.fixture');
    const recordPath = path.join(state, 'port.json');
    await assert.rejects(request, {code: 'BRIDGE_NOT_RUNNING'});
    fs.writeFileSync(recordPath, JSON.stringify({port: port === 17361 ? 17362 : 17361, instanceId: 'running-bridge'}));
    await assert.rejects(request, /请核对端口设置/);
    assert.deepEqual(requests, []);

    fs.writeFileSync(recordPath, JSON.stringify({port, instanceId: 'previous-bridge'}));
    await assert.rejects(request, /实例与当前数据目录不匹配/);
    assert.deepEqual(requests.splice(0), [{url: '/health', authorization: undefined}]);

    fs.writeFileSync(recordPath, JSON.stringify({port, instanceId: 'running-bridge'}));
    await assert.rejects(request, /配对令牌/);
    assert.deepEqual(requests, [
        {url: '/health', authorization: undefined},
        {url: '/databaseProcedureCapabilities?workspaceKey=projects.fixture', authorization: `Bearer ${token}`},
    ]);
});

test('bundled Bridge stays identical to its source after import relocation', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../../GuthonBridge/bridge/server.js'), 'utf8');
  const generated = fs.readFileSync(path.resolve(__dirname, '../bridge/server.js'), 'utf8');
  assert.equal(generated, '// GENERATED FILE - do not edit. Regenerate with: npm run build:bridge\n// Source: plugins/GuthonBridge/bridge/server.js\n' + source.replace('../../GuthonNexus/gushen-vscode-completion/src/tool-process-client', '../src/tool-process-client'));
});

test('Bridge locators round-trip through the Nexus URI contract', () => {
  const bridge = require('../../../GuthonBridge/extension/nexus-locator');
  const { parseSourceLink } = require('../src/api/navigation');
  for (const target of [ {mode:'page-source',pageId:'PG-Demo-01'}, {mode:'procedure',procedureKeyword:'demo.pkg_$',funId:'save_$'} ]) {
    const uri = new URL(bridge.build(target).uri);
    const resolved = parseSourceLink({ authority: uri.host, path: uri.pathname, query: uri.search.slice(1) });
    assert.deepEqual(resolved, target.mode === 'page-source' ? {type:'locate-page',pageId:target.pageId} : {type:'locate-procedure',alias:target.procedureKeyword,funId:target.funId});
  }
});
