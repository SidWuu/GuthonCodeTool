'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const taskHistory = require('../extension/task-history');
const { createBrowserUpdates } = require('../bridge/browser-updates');

function httpRequest(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, body: json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForHealth(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpRequest(port, 'GET', '/health');
      if (res.status === 200) return res.body;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Bridge server failed to start');
}

test('P0-06 & P0-10: Bridge /health, /status capacity, /jobHistory pagination & /jobHistoryCleanup', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-bridge-m2-'));
  const port = 27000 + Math.floor(Math.random() * 10000);
  const jobsDir = path.join(home, 'var', 'nexus', 'bridge', 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });

  // Seed 260 completed jobs + 2 failed jobs across two workspaces with exact server job schema.
  const crypto = require('node:crypto');
  const now = Date.now();
  const pageOrigin = 'https://demo.invalid';
  const makeJob = (requestId, workspaceKey, state, extra = {}) => {
    const id = crypto.createHash('sha256').update(JSON.stringify([requestId, workspaceKey, pageOrigin])).digest('hex');
    const fingerprint = crypto.createHash('sha256').update(id).digest('hex');
    fs.writeFileSync(
      path.join(jobsDir, `${id}.json`),
      JSON.stringify({
        id,
        requestId,
        workspaceKey,
        pageOrigin,
        fingerprint,
        operation: 'refresh-api-source',
        state,
        createdAt: now - 5000,
        updatedAt: now - 4000,
        ...extra,
      }),
    );
  };
  for (let i = 0; i < 260; i++) {
    const ws = i % 2 === 0 ? 'projects.alpha' : 'projects.beta';
    const hex = i.toString(16).padStart(12, '0');
    makeJob(`${now}_00000000-0000-4000-8000-${hex}`, ws, 'COMPLETED', { result: { ok: true } });
  }
  for (let i = 0; i < 2; i++) {
    makeJob(`${now}_ffffffff-ffff-4fff-8fff-fffffffffff${i}`, 'projects.alpha', 'FAILED', { message: 'fixture error' });
  }

  const serverPath = path.join(__dirname, 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GUTHON_TOOL_HOME: home,
      GUTHON_BRIDGE_PORT: String(port),
    },
    stdio: 'ignore',
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  });

  const health = await waitForHealth(port);
  assert.equal(health.ok, true);
  assert.equal(health.protocolVersion, 2);
  assert.ok(typeof health.version === 'string' && health.version.length > 0);
  assert.ok(Array.isArray(health.capabilities));

  const token = fs.readFileSync(path.join(home, 'var', 'nexus', 'bridge', 'token'), 'utf8').trim();
  const authHeaders = { Authorization: `Bearer ${token}` };

  const statusRes = await httpRequest(port, 'GET', '/status', undefined, authHeaders);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.protocolVersion, 2);
  assert.ok(statusRes.body.capacity);
  assert.equal(statusRes.body.capacity.queueLimit, 32);
  assert.equal(statusRes.body.capacity.historyByState.COMPLETED, 260);
  assert.equal(statusRes.body.capacity.historyByState.FAILED, 2);

  // Browse paginated history filtered by workspaceKey and state.
  const histRes = await httpRequest(port, 'GET', '/jobHistory?workspaceKey=projects.alpha&state=FAILED&limit=10', undefined, authHeaders);
  assert.equal(histRes.status, 200);
  assert.equal(histRes.body.total, 2);
  assert.equal(histRes.body.items.length, 2);

  // Categorized cleanup removes FAILED for projects.alpha without touching COMPLETED.
  const cleanRes = await httpRequest(port, 'POST', '/jobHistoryCleanup', {
    states: ['FAILED'],
    workspaceKey: 'projects.alpha',
  }, authHeaders);
  assert.equal(cleanRes.status, 200);
  assert.equal(cleanRes.body.removed, 2);
  assert.equal(cleanRes.body.countsByState.FAILED, 0);
  assert.equal(cleanRes.body.countsByState.COMPLETED, 260);

  // Non-v2 heartbeat returns structured BRIDGE_PROTOCOL_MISMATCH.
  const hbRes = await httpRequest(
    port,
    'POST',
    '/componentHeartbeat',
    { clientId: 'client-m2-test-0001', protocolVersion: 1, extensionId: 'a'.repeat(32), version: '0.4.20' },
    { ...authHeaders, Origin: 'chrome-extension://' + 'a'.repeat(32) },
  );
  assert.equal(hbRes.status, 409);
  assert.equal(hbRes.body.code, 'BRIDGE_PROTOCOL_MISMATCH');
  assert.equal(hbRes.body.expectedProtocolVersion, 2);
});

test('history limits and cleanup retain original job results and prevent re-execution after restart', async (t) => {
  const crypto = require('node:crypto');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-bridge-history-'));
  const stateDir = path.join(home, 'var', 'nexus', 'bridge');
  const jobs = path.join(stateDir, 'jobs');
  fs.mkdirSync(jobs, { recursive: true });
  const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const workspaceKey = 'projects.fixture';
  const pageOrigin = 'https://demo.invalid';
  const operation = 'refresh-api-source';
  const now = Date.now();
  function seed(state, age) {
    const createdAt = now - age;
    const requestId = createdAt + '_' + crypto.randomUUID();
    const id = hash([requestId, workspaceKey, pageOrigin]);
    const payload = { sourceId: state, workspaceKey, pageOrigin };
    const body = { requestId, workspaceKey, pageOrigin, operation, payload };
    const job = { id, requestId, workspaceKey, pageOrigin, operation, state, createdAt, updatedAt: createdAt,
      result: { ok: state === 'COMPLETED', sourceId: payload.sourceId }, fingerprint: hash([operation, payload]) };
    fs.writeFileSync(path.join(jobs, id + '.json'), state === 'INVALID' ? '{broken' : JSON.stringify(job));
    return body;
  }
  const completed = seed('COMPLETED', 4000);
  const failed = seed('FAILED', 3000);
  const unknown = seed('UNKNOWN', 2000);
  const invalid = seed('INVALID', 1000);
  const expired = seed('COMPLETED', 8 * 86400000);
  const socket = http.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  let child;
  async function stop() {
    if (child && child.exitCode === null && !child.signalCode) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    }
  }
  t.after(async () => { await stop(); fs.rmSync(home, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { stdio: 'ignore',
      env: { ...process.env, GUTHON_TOOL_HOME: home, GUTHON_BRIDGE_PORT: String(port),
        GUTHON_BRIDGE_MAX_JOB_HISTORY: '1' } });
    await waitForHealth(port);
    const token = fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim();
    return (route, body) => httpRequest(port, body ? 'POST' : 'GET', route, body, { Authorization: 'Bearer ' + token });
  }
  const request = await start();
  const initial = (await request('/jobHistory')).body;
  assert.deepEqual(initial.items.map(x => x.state).sort(), ['FAILED', 'INVALID', 'UNKNOWN']);
  assert.equal((await request('/jobStatus', completed)).body.state, 'COMPLETED');
  assert.equal((await request('/jobStatus', expired)).status, 404);
  assert.equal((await request('/submitJob', expired)).status, 400);
  const clean = await request('/jobHistoryCleanup', {});
  assert.equal(clean.body.removed, 3);
  assert.equal(clean.body.remaining, 0);
  async function checkReceipts(call) {
    for (const [body, state] of [[completed, 'COMPLETED'], [failed, 'FAILED'], [unknown, 'UNKNOWN']]) {
      const status = await call('/jobStatus', body);
      assert.equal(status.body.state, state);
      assert.equal(status.body.result.sourceId, state);
      assert.deepEqual((await call('/submitJob', body)).body, status.body);
    }
    assert.equal((await call('/submitJob', { ...completed, payload: { sourceId: 'other' } })).status, 400);
    assert.equal((await call('/jobStatus', { ...completed, workspaceKey: 'projects.other' })).status, 404);
    assert.equal((await call('/jobStatus', invalid)).body.state, 'UNKNOWN');
    assert.equal((await call('/submitJob', invalid)).status, 400);
    assert.equal((await call('/jobHistory')).body.total, 0);
    assert.equal((await call('/jobHistoryCleanup', {})).body.removed, 0);
    assert.equal((await call('/status')).body.capacity.activeJobs, 0);
  }
  await checkReceipts(request);
  await stop();
  await checkReceipts(await start());
});

test('P0-10: createBrowserUpdates rejects non-v2 heartbeat with structured BRIDGE_PROTOCOL_MISMATCH payload', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-bu-m2-'));
  try {
    const bu = createBrowserUpdates(home, { serverVersion: '0.5.0', serverBuildId: 'b-m2' });
    assert.throws(
      () => bu.heartbeat(
        { clientId: 'client-m2-test-0002', protocolVersion: 1, extensionId: 'a'.repeat(32), version: '0.4.0' },
        'chrome-extension://' + 'a'.repeat(32),
      ),
      (err) => err.payload && err.payload.code === 'BRIDGE_PROTOCOL_MISMATCH' && err.payload.expectedProtocolVersion === 2,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('P0-06: task-history retains FAILED/UNKNOWN entries, redacts secrets, and blocks replaying UNKNOWN', () => {
  const reqId = `${Date.now()}_00000000-0000-4000-8000-000000000001`;
  const failed = taskHistory.create(
    { requestId: reqId, workspaceKey: 'projects.alpha', operation: 'refresh-api-source', payload: { sourceId: 'PG1' } },
    { ok: false, state: 'FAILED', errorCode: 'REFRESH_FAIL', message: 'token=secret123 failed' },
    'https://demo.invalid',
  );
  assert.ok(failed);
  assert.equal(failed.state, 'FAILED');
  assert.ok(!failed.message.includes('secret123'));

  const unknown = taskHistory.create(
    { requestId: `${Date.now()}_00000000-0000-4000-8000-000000000002`, workspaceKey: 'projects.alpha', operation: 'refresh-api-source', payload: { sourceId: 'PG2' } },
    { ok: false, state: 'UNKNOWN', message: 'restarted' },
    'https://demo.invalid',
  );
  assert.ok(unknown);
  assert.equal(unknown.state, 'UNKNOWN');
  assert.throws(() => taskHistory.replay(unknown, 'https://demo.invalid'), /结果未知/);
});
