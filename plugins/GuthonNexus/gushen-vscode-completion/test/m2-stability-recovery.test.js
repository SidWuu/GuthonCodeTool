'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { McpSessionHost, shouldYieldToExisting } = require('../src/api/mcp-session-host');
const { evaluateComponentCompatibility, updatePlan } = require('../src/component-update');
const { ToolProcessClient } = require('../src/tool-process-client');
const { ToolJsonClient } = require('../src/tool-json-client');
const { redactSensitiveText, timedOutput, openDiagnosticLog } = require('../src/output-logging');

test('P0-05: multi-window shouldYieldToExisting preserves live authenticated owner over unauthenticated switcher', () => {
  const own = {
    token: 'tok-own',
    pid: process.pid,
    actions: ['session', 'upload-reviewed', 'verify-upload'],
    authenticated: false,
    loadedVersion: '3.0.0',
  };
  const liveAuthenticated = {
    token: 'tok-other',
    pid: process.pid + 1,
    actions: ['session', 'upload-reviewed'],
    authenticated: true,
    loadedVersion: '2.9.23',
  };
  assert.equal(shouldYieldToExisting(liveAuthenticated, own, { isPidAliveFn: () => true }), true);
  // Dead PID owner must NOT block reclamation.
  assert.equal(shouldYieldToExisting(liveAuthenticated, own, { isPidAliveFn: () => false }), false);
});

test('P0-05: McpSessionHost reclaims stale crashed PID descriptor and releases on logout', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-m2-session-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const mcpDir = path.join(home, 'var', 'nexus', 'mcp');
  fs.mkdirSync(mcpDir, { recursive: true });

  let isAuth = true;
  const host = new McpSessionHost({
    run: async () => ({ authenticated: isAuth }),
    ideName: 'VS Code',
    loadedVersion: '3.0.0',
    buildId: 'build-m2-test',
  });
  t.after(() => host.dispose());

  if (typeof host.setAuthenticated === 'function') {
    await host.setAuthenticated('projects.demo', true);
  }
  await host.sync(home, ['projects.demo']);
  const files = fs.readdirSync(mcpDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const descPath = path.join(mcpDir, files[0]);
  const initial = JSON.parse(fs.readFileSync(descPath, 'utf8'));
  assert.equal(initial.ideName, 'VS Code');
  assert.equal(initial.loadedVersion, '3.0.0');
  assert.equal(initial.authenticated, true);

  // Simulate another window crashing and leaving a dead PID file.
  fs.writeFileSync(descPath, JSON.stringify({ ...initial, pid: 999999, token: 'f'.repeat(64) }));
  await host.sync(home, ['projects.demo']);
  const reclaimed = JSON.parse(fs.readFileSync(descPath, 'utf8'));
  assert.equal(reclaimed.pid, process.pid);

  // Logout releases/demotes ownership cleanly.
  isAuth = false;
  if (typeof host.release === 'function') {
    await host.release('projects.demo');
    assert.equal(fs.existsSync(descPath), false);
  } else if (typeof host.setAuthenticated === 'function') {
    await host.setAuthenticated('projects.demo', false);
    const updated = fs.existsSync(descPath) ? JSON.parse(fs.readFileSync(descPath, 'utf8')) : null;
    assert.ok(!updated || updated.authenticated === false);
  }
});

test('P0-10: evaluateComponentCompatibility flags missing capabilities, stale ToolHost, and Bridge protocol mismatch', () => {
  const report = evaluateComponentCompatibility({
    nexusVersion: '3.0.0',
    backendVersion: '0.5.0',
    backendBuildId: 'new-build',
    runningBackendVersion: '0.4.23',
    runningBackendBuildId: 'old-build',
    backendCapabilities: ['cancel-index-v1'],
    bridgeProtocolVersion: 1,
    bridgeVersion: '0.4.22',
  });
  const warnCodes = report.warnings.map((w) => w.code);
  const errCodes = report.errors.map((e) => e.code);
  assert.ok(warnCodes.includes('BACKEND_CAPABILITY_MISSING_LINT_STRUCTURED'));
  assert.ok(warnCodes.includes('TOOLHOST_BUILD_DRIFT'));
  assert.ok(errCodes.includes('TOOLHOST_VERSION_STALE'));
  assert.ok(errCodes.includes('BRIDGE_PROTOCOL_MISMATCH'));
});

test('P0-10: updatePlan detects same-version backend buildId drift', () => {
  const plan = updatePlan(
    {
      release: '0.5.0',
      components: {
        tool: { version: '0.5.0', buildId: 'build-new', asset: 'tool.zip' },
        nexus: { version: '3.0.0', buildId: 'n1', asset: 'nexus.vsix' },
        bridge: { version: '0.5.0', buildId: 'c1', asset: 'chrome.zip' },
      },
    },
    {
      mode: 'packaged',
      toolVersion: '0.5.0',
      toolBuildId: 'build-old',
      nexusVersion: '3.0.0',
      nexusBuildId: 'n1',
      chromeVersion: '0.5.0',
      chromeBuildId: 'c1',
    },
  );
  const toolItem = plan.find((item) => item.id === 'tool');
  assert.ok(toolItem);
  assert.equal(toolItem.update, true);
  assert.equal(toolItem.codeChanged, true);
});

test('P1-09: ToolProcessClient stop() distinguishes queued (not dispatched) from active write', async () => {
  const client = new ToolProcessClient();
  let activeErr = null;
  let queuedErr = null;
  // Stub a running child handle so stop() executes full teardown.
  client.child = {
    killed: false,
    exitCode: null,
    signalCode: null,
    stdin: { destroyed: false, end() {} },
    kill() { this.killed = true; this.exitCode = 0; },
    once(event, cb) { if (event === 'close' || event === 'exit') setImmediate(cb); },
    off() {},
    removeListener() {},
  };
  client.active = {
    id: 'req-1',
    command: 'api',
    kind: 'write',
    reject: (err) => { activeErr = err; },
    timer: null,
  };
  client.jobs.push({
    id: 'req-2',
    command: 'api',
    kind: 'write',
    reject: (err) => { queuedErr = err; },
    queueTimer: null,
  });
  await client.stop();
  assert.ok(activeErr);
  assert.equal(activeErr.code, 'TOOLHOST_STOPPED');
  assert.equal(activeErr.dispatched, true);
  assert.equal(activeErr.outcomeKnown, false);

  assert.ok(queuedErr);
  assert.equal(queuedErr.code, 'TOOLHOST_STOPPED_BEFORE_DISPATCH');
  assert.equal(queuedErr.dispatched, false);
  assert.equal(queuedErr.outcomeKnown, true);
});

test('P1-09: ToolJsonClient forwards cancellation token to processClient', async () => {
  let receivedToken = null;
  const fakeProcess = {
    request: async (_tool, _cmd, _args, _ws, _input, opts) => {
      receivedToken = opts?.token;
      return { ok: true };
    },
  };
  const client = new ToolJsonClient({
    getTool: async () => ({ toolPath: 'py', toolHome: '/tmp' }),
    processClient: fakeProcess,
  });
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  const result = await client.run('', 'version', [], undefined, { token });
  assert.deepEqual(result, { ok: true });
  assert.equal(receivedToken, token);
});

test('P1-10: redactSensitiveText strips credentials and timedOutput/openDiagnosticLog correlate operationId', () => {
  const raw = 'Authorization: Bearer secret_abc password=MyPass123 JSESSIONID=sess999 ok';
  const redacted = redactSensitiveText(raw);
  assert.ok(!redacted.includes('secret_abc'));
  assert.ok(!redacted.includes('MyPass123'));
  assert.ok(!redacted.includes('sess999'));

  const lines = [];
  const fakeChannel = { appendLine: (l) => lines.push(l) };
  const logger = timedOutput(fakeChannel, { operationId: 'op-777' });
  logger.appendLine('failed pwd=Hidden1');
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes('[op:op-777]'));
  assert.ok(!lines[0].includes('Hidden1'));

  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-m2-log-'));
  try {
    const log = openDiagnosticLog(logDir, 'upload', (err) => { throw new Error(err); }, { operationId: 'op-777' });
    const logPath = log?.file || log?.path;
    assert.ok(log && logPath);
    assert.ok(path.basename(logPath).includes('op-777'));
    log.appendLine('token=secret_tok');
    log.appendLine('normal line');
    log.close?.();
    const body = fs.readFileSync(logPath, 'utf8');
    assert.ok(!body.includes('secret_tok'));
    assert.ok(body.includes('normal line'));
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('P0-10: bundled Nexus bridge resolves tool-version.json (0.5.0), not Nexus package.json (3.0.0)', () => {
  const toolVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tool-version.json'), 'utf8')).version;
  const nexusVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
  assert.notEqual(toolVersion, nexusVersion);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-bridge-ver-'));
  try {
    const { createBrowserUpdates } = require('../bridge/browser-updates');
    const updates = createBrowserUpdates(tmpHome);
    const reply = updates.heartbeat({
      clientId: 'client-version-check-0001',
      extensionId: 'a'.repeat(32),
      version: toolVersion,
      protocolVersion: 2,
    });
    assert.equal(reply.ok, true);
    assert.equal(reply.serverVersion, toolVersion);
    assert.notEqual(reply.serverVersion, nexusVersion);

    const compat = evaluateComponentCompatibility({
      nexusVersion,
      backendVersion: toolVersion,
      runningBackendVersion: toolVersion,
      backendCapabilities: ['cancel-index-v1', 'lint-structured-v1'],
      bridgeProtocolVersion: 2,
      bridgeVersion: reply.serverVersion,
      chromeProtocolVersion: 2,
      chromeVersion: toolVersion,
    });
    assert.equal(compat.compatible, true);
    assert.equal(compat.status, 'compatible');
    assert.equal(compat.errors.length, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
