const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const EXPECTED_PROTOCOL_VERSION = 2;

function defaultServerVersion() {
  if (typeof process.env.GUTHON_BRIDGE_VERSION === 'string' && /^\d+\.\d+\.\d+/.test(process.env.GUTHON_BRIDGE_VERSION.trim())) {
    return process.env.GUTHON_BRIDGE_VERSION.trim();
  }
  try {
    const toolMeta = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tool-version.json'), 'utf8'));
    if (typeof toolMeta.version === 'string' && /^\d+\.\d+\.\d+/.test(toolMeta.version)) return toolMeta.version;
  } catch { /* Standalone plugins/GuthonBridge checkout has no tool-version.json. */ }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    if (pkg.name === 'guthon-bridge' && typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version)) {
      return pkg.version;
    }
  } catch { /* ignore */ }
  return '0.0.0';
}

function createProtocolMismatchError(actualProtocolVersion, { serverVersion, serverBuildId }) {
  const actual = actualProtocolVersion === undefined ? null : actualProtocolVersion;
  const message = `Bridge 协议版本不匹配：服务端期望 v${EXPECTED_PROTOCOL_VERSION}，扩展上报 ${actual === null ? '空' : `v${actual}`}`;
  const error = new Error(message);
  error.code = 'BRIDGE_PROTOCOL_MISMATCH';
  error.statusCode = 409;
  error.payload = {
    ok: false,
    code: 'BRIDGE_PROTOCOL_MISMATCH',
    error: message,
    message,
    expectedProtocolVersion: EXPECTED_PROTOCOL_VERSION,
    actualProtocolVersion: actual,
    serverVersion: serverVersion || defaultServerVersion(),
    serverBuildId: serverBuildId || '',
    remediation: '请在 Nexus 更新中心同步最新 Chrome 扩展，或在 chrome://extensions 中重新加载扩展后重试。',
  };
  return error;
}

function createBrowserUpdates(home, {
  now = Date.now,
  busy = () => false,
  spaceRoot = path.join(home, 'var'),
  serverVersion = defaultServerVersion(),
  serverBuildId = '',
} = {}) {
  const clients = new Map();
  const directory = path.join(spaceRoot, 'nexus', 'updates', 'chrome');
  let guard;
  function read(file) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 65536) throw new Error('浏览器更新记录无效');
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  function heartbeat(payload, origin) {
    const keys = ['clientId', 'extensionId', 'version', 'protocolVersion', 'installId', 'sourceBuildId'];
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).some(key => !keys.includes(key))
        || !/^[a-zA-Z0-9-]{16,80}$/.test(payload.clientId || '')
        || !/^[a-p]{32}$/.test(payload.extensionId || '') || !/^\d+\.\d+\.\d+$/.test(payload.version || '')
        || (payload.installId && !/^[a-f0-9-]{36}$/.test(payload.installId))
        || (payload.sourceBuildId && !/^sha256:[a-f0-9]{64}$/.test(payload.sourceBuildId))
        || (origin && origin !== 'chrome-extension://' + payload.extensionId)) throw new Error('Chrome 更新客户端身份无效');
    if (payload.protocolVersion !== EXPECTED_PROTOCOL_VERSION) {
      throw createProtocolMismatchError(payload.protocolVersion, { serverVersion, serverBuildId });
    }
    list();
    if (!clients.has(payload.clientId) && clients.size >= 16) throw new Error('Chrome 更新客户端数量超过限制');
    const item = { ...payload, seenAt: now() }; clients.set(item.clientId, item);
    const request = read(path.join(directory, 'reload-request.json'));
    const marker = read(path.join(directory, 'extension', 'managed-install.json'));
    const manifest = read(path.join(directory, 'extension', 'manifest.json'));
    const reload = Boolean(request && marker && request.installId === payload.installId
      && marker.installId === payload.installId && request.version === marker.version
      && marker.version === manifest?.version && (payload.version !== request.version || (marker.sourceBuildId && payload.sourceBuildId !== marker.sourceBuildId))
      && Number.isFinite(request.requestedAt) && request.requestedAt <= now()
      && now() - request.requestedAt < 7 * 86400000 && !maintenance() && !busy());
    return {
      ok: true,
      reload,
      protocolVersion: EXPECTED_PROTOCOL_VERSION,
      serverVersion,
      serverBuildId,
      targetVersion: reload ? marker.version : undefined,
      targetBuildId: reload ? marker.sourceBuildId : undefined,
    };
  }
  function list() {
    for (const [id, client] of clients) if (now() - client.seenAt > 150000) clients.delete(id);
    return [...clients.values()];
  }
  function maintenance() {
    if (guard && guard.expiresAt <= now()) guard = undefined;
    return Boolean(guard);
  }
  function acquire() {
    if (maintenance() || busy()) throw new Error('Bridge 有操作执行中或已被其他窗口锁定，请稍后更新');
    guard = { id: crypto.randomUUID(), expiresAt: now() + 120000 };
    return { ok: true, ...guard };
  }
  function release(id) {
    if (maintenance() && guard.id !== id) throw new Error('更新维护锁不属于此请求');
    guard = undefined; return { ok: true };
  }
  return { heartbeat, list, acquire, release, maintenance };
}
module.exports = { createBrowserUpdates };
